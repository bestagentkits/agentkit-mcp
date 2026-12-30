import { describe, expect, it } from 'vitest';
import type { AttemptDispatch, AttemptRef, RunAccess, RunRequest, TranscriptDraft } from '../src/index.js';
import { redactedJson, redactedText, redactSecrets, TRANSCRIPT_LIMITS, TranscriptPageSchema } from '../src/index.js';
import { openNodeSyncSql } from '../src/node-sqlite.js';
import { createFakeRuntime, exampleRun } from '../src/testing.js';

const START = 1_800_000_000_000;
const RUN_ID = 'swr_0123456789abcdef';
const OWNER: RunAccess = { as: 'owner', owner: 'owner-1' };

async function setup(overrides: Partial<RunRequest> = {}) {
  const clock = { now: START };
  const calls = { onWork: 0 };
  let ids = 0;
  const sql = openNodeSyncSql();
  const fake = createFakeRuntime({
    sql,
    script: () => [{ do: 'hang' }],
    now: () => clock.now,
    newId: () => String(++ids),
    onWork: () => {
      calls.onWork += 1;
    },
  });
  await fake.runtime.submit(exampleRun({ createdAt: START, ...overrides }));
  await fake.settle();
  const { attemptId, fence } = fake.executor.dispatched[0] as AttemptDispatch;
  const ref: AttemptRef = { attemptId, fence };
  const read = (after = 0, access = OWNER) => fake.runtime.readTranscript(access, RUN_ID, after);
  const page = (after = 0) => {
    const answer = read(after);
    if (!answer.ok) throw new Error(answer.error.code);
    const { ok: _ok, began: _began, ...rest } = answer;
    return TranscriptPageSchema.parse(rest);
  };
  const stored = () =>
    JSON.stringify(
      sql
        .all<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table'`)
        .flatMap(({ name }) => sql.all(`SELECT * FROM ${name}`)),
    );
  return { ...fake, sql, clock, calls, ref, read, page, stored };
}

const message = (id: string, text: string, done = true, at = START): TranscriptDraft => ({
  kind: 'message',
  id,
  at,
  text,
  done,
  usage: null,
});
const code = (result: { ok: true } | { ok: false; error: { code: string } }) => (result.ok ? 'ok' : result.error.code);

describe('the transcript of a run', () => {
  it('replaces an entry that is written again, and does not repeat one that stayed the same', async () => {
    const t = await setup();
    t.runtime.transcript(t.ref, [message('a', 'Hel', false), message('b', 'Other')]);
    const first = t.page();
    expect(first.entries.map(({ id, seq }) => [id, seq])).toEqual([
      ['a', 1],
      ['b', 2],
    ]);
    t.runtime.transcript(t.ref, [message('a', 'Hello')]);
    expect(t.page(first.next).entries).toMatchObject([{ id: 'a', text: 'Hello', done: true, seq: 3 }]);
    // A replay after a restart says the same at another time.
    t.runtime.transcript(t.ref, [message('a', 'Hello', true, START + 5), message('b', 'Other', true, START + 5)]);
    expect(t.page(3)).toEqual({ entries: [], next: 3, more: false, trimmed: false });
    expect(t.page().entries).toHaveLength(2);
    expect(t.page().entries[0]).toMatchObject({ assignmentId: 'issue-1', attemptId: t.ref.attemptId });
  });

  it('is no progress of the run', async () => {
    const t = await setup();
    const before = await t.runtime.inspect(OWNER, RUN_ID);
    const events = await t.runtime.events(OWNER, RUN_ID, { after: 0, limit: 100 });
    const woke = t.calls.onWork;
    expect(code(t.runtime.transcript(t.ref, [message('a', 'Hi')]))).toBe('ok');
    t.page();
    expect(t.calls.onWork).toBe(woke);
    expect(await t.runtime.inspect(OWNER, RUN_ID)).toEqual(before);
    expect(await t.runtime.events(OWNER, RUN_ID, { after: 0, limit: 100 })).toEqual(events);
  });

  it('takes nothing from another attempt or a stale fence, and nothing that is too long', async () => {
    const t = await setup();
    expect(code(t.runtime.transcript({ ...t.ref, fence: t.ref.fence - 1 }, [message('a', 'old')]))).toBe(
      'stale_writer',
    );
    expect(code(t.runtime.transcript({ attemptId: 'nobody', fence: 1 }, [message('a', 'x')]))).toBe('stale_writer');
    const long = 'x'.repeat(TRANSCRIPT_LIMITS.messageChars + 1);
    expect(code(t.runtime.transcript(t.ref, [message('a', long)]))).toBe('invalid_request');
    const many = Array.from({ length: TRANSCRIPT_LIMITS.batch + 1 }, (_, i) => message(`m${i}`, 'x'));
    expect(code(t.runtime.transcript(t.ref, many))).toBe('invalid_request');
    expect(t.page().entries).toEqual([]);
  });

  it('is read by the owner alone, and says whether somebody watches', async () => {
    const t = await setup();
    const client: RunAccess = { as: 'client', principal: exampleRun({ createdAt: START }).principal };
    expect(code(t.read(0, client))).toBe('not_found');
    expect(code(t.read(0, { as: 'owner', owner: 'owner-2' }))).toBe('not_found');
    expect(t.runtime.transcript(t.ref, [])).toEqual({ ok: true, watched: false });
    // Watching began, but nothing was handed out yet.
    expect(t.read()).toMatchObject({ ok: true, began: false });
    expect(t.runtime.transcript(t.ref, [])).toEqual({ ok: true, watched: true });
    t.runtime.transcript(t.ref, [message('a', 'words')]);
    expect(t.read()).toMatchObject({ began: true });
    expect(t.read()).toMatchObject({ began: false });
    t.clock.now += 15_000;
    expect(t.runtime.transcript(t.ref, [])).toEqual({ ok: true, watched: false });
    expect(t.read()).toMatchObject({ began: true });
  });

  it('drops the oldest entries over the limit of an assignment and says so', async () => {
    const t = await setup();
    const big = 'y'.repeat(TRANSCRIPT_LIMITS.messageChars);
    const fits = Math.floor(TRANSCRIPT_LIMITS.assignmentChars / big.length);
    for (let i = 0; i < fits + 5; i++) t.runtime.transcript(t.ref, [message(`m${i}`, big)]);
    const ids: string[] = [];
    let after = 0;
    for (;;) {
      const page = t.page(after);
      expect(page.trimmed).toBe(true);
      ids.push(...page.entries.map(({ id }) => id));
      after = page.next;
      if (!page.more) break;
    }
    expect(ids.length).toBeLessThan(fits + 1);
    expect(ids.at(-1)).toBe(`m${fits + 4}`);
    expect(ids).not.toContain('m0');
  });

  it('keeps the state and changes of the writing attempt when older entries are dropped', async () => {
    const t = await setup();
    const changes = { files: 1, added: 1, removed: 0, diff: 'd', truncated: false };
    t.runtime.transcript(t.ref, [{ kind: 'changes', id: 'changes', at: START, ...changes }]);
    const big = 'y'.repeat(TRANSCRIPT_LIMITS.messageChars);
    for (let i = 0; i < 70; i++) t.runtime.transcript(t.ref, [message(`m${i}`, big)]);
    expect(t.page().entries[0]).toMatchObject({ kind: 'changes', added: 1 });
    expect(t.page().trimmed).toBe(true);
  });

  it('takes no write once the content was deleted, and deletes what it held', async () => {
    const t = await setup();
    t.runtime.transcript(t.ref, [message('a', 'private words')]);
    await t.runtime.command(OWNER, RUN_ID, { commandId: 'c1', kind: 'cancel' });
    await t.settle();
    expect(t.runtime.forget(OWNER, RUN_ID)).toMatchObject({ history: 'deleted' });
    expect(code(t.runtime.transcript(t.ref, [message('b', 'late')]))).toBe('stale_writer');
    expect(code(t.read())).toBe('expired');
    expect(t.stored()).not.toContain('private words');
  });

  it('takes no write once the run expired', async () => {
    const t = await setup();
    t.runtime.transcript(t.ref, [message('a', 'kept a while')]);
    t.clock.now = exampleRun({ createdAt: START }).expiresAt;
    expect(code(t.runtime.transcript(t.ref, [message('b', 'late')]))).toBe('stale_writer');
    await t.settle();
    expect(t.stored()).not.toContain('kept a while');
  });

  it('keeps the transcript of a private run in memory only', async () => {
    const t = await setup({ privacy: 'private' });
    t.runtime.transcript(t.ref, [message('a', 'private words')]);
    const first = t.page();
    expect(first.entries).toMatchObject([{ text: 'private words' }]);
    // The count starts at the clock, so a place from before a restart is never ahead.
    expect(first.next).toBeGreaterThan(START);
    expect(t.stored()).not.toContain('private words');
    expect(t.sql.all('SELECT * FROM swarm_transcript')).toEqual([]);
    expect(t.sql.all('SELECT * FROM swarm_transcript_run')).toEqual([]);
  });
});

describe('redaction of what the owner reads', () => {
  // Built at runtime, so that no scanner takes them for real ones.
  const secrets = [
    ['ghp', 'a'.repeat(36)].join('_'),
    ['akema', 'b'.repeat(24)].join('_'),
    ['eyJ' + 'a'.repeat(20), 'eyJ' + 'b'.repeat(20), 'c'.repeat(20)].join('.'),
    ['-----BEGIN', 'PRIVATE KEY-----\nMIIabc\n-----END PRIVATE KEY-----'].join(' '),
  ];

  it.each(secrets.map((secret, index) => [index, secret]))('removes a secret of shape %i', (_index, secret) => {
    const clean = redactSecrets(`before ${secret} after`);
    expect(clean).toBe('before [secret removed] after');
  });

  // What stands before a secret in encoded text: the escape ends in a letter or digit.
  const escapes = ['\\n', '\\t', '\\r', '\\u000a', '%3D', '%0A', '%253D'];
  const tokens = [
    ['ghp', 'a'.repeat(36)].join('_'),
    ['akema', 'b'.repeat(24)].join('_'),
    ['sk', 'ant', 'c'.repeat(30)].join('-'),
    'AKIA' + 'D'.repeat(16),
    ['eyJ' + 'a'.repeat(20), 'eyJ' + 'b'.repeat(20), 'c'.repeat(20)].join('.'),
  ];

  it.each(escapes)('finds a secret right after %s', (before) => {
    for (const token of tokens) {
      const clean = redactSecrets(`x=${before}${token} end`);
      expect(clean).toBe(`x=${before}[secret removed] end`);
    }
  });

  it('finds a secret after a colour code, a code escape or an underscore', () => {
    const esc = String.fromCharCode(27);
    for (const token of tokens) {
      expect(redactSecrets(`${esc}[1;32m${token}${esc}[0m end`)).toBe('[secret removed] end');
      expect(redactSecrets(`${token.slice(0, 8)}${esc}[0m${token.slice(8)}`)).toBe('[secret removed]');
      expect(redactSecrets(`${esc}]8;;x://y${String.fromCharCode(7)}${token}`)).toBe('[secret removed]');
      for (const before of ['\\x3d', '\\u001b[32m', '\\x1b[0;1m', '\\033[m', '\\e[31m', 'KEY_']) {
        expect(redactSecrets(`x=${before}${token} end`)).toBe(`x=${before}[secret removed] end`);
      }
    }
  });

  it('keeps ordinary words and names', () => {
    const text = [
      'task_sk-estimate-of-the-remaining-work disk_usage_report sk_test_ npm_config_registry',
      'AWS_ASIAPACIFICSOUTHEAST x_ghp_short MASK_AKIAABCDEFGH \\x3dvalue monkey_business',
    ].join(' ');
    expect(redactSecrets(text)).toBe(text);
  });

  it('cleans strings before they are encoded, and JSON that a tool printed', () => {
    const token = tokens[0] as string;
    const key = ['-----BEGIN', 'PRIVATE KEY-----\nMIIabc\n-----END PRIVATE KEY-----'].join(' ');
    const json = redactedJson({ command: `a\n${token}\t${token}`, [token]: [key] }, redactSecrets);
    expect(JSON.parse(json)).toEqual({
      command: 'a\n[secret removed]\t[secret removed]',
      '[secret removed]': ['[secret removed]'],
    });
    const output = redactedText(JSON.stringify({ log: `\n${token}` }), redactSecrets);
    expect(JSON.parse(output)).toEqual({ log: '\n[secret removed]' });
    // A text without a secret keeps its own layout, and one that only looks like JSON is cleaned as text.
    expect(redactedText('{ "a":  1.50 }', redactSecrets)).toBe('{ "a":  1.50 }');
    expect(redactedText(`[note] ${token}`, redactSecrets)).toBe('[note] [secret removed]');
  });

  it('stays quick on long text of escapes', () => {
    const started = Date.now();
    for (const piece of ['%25', '\\n', '%3D', '\\u000a', 'ghp_', 'eyJ.']) redactSecrets(piece.repeat(16_000));
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('removes the password of a URL', () => {
    const url = `postgres://admin:${'p'.repeat(12)}@db.test/app`;
    expect(redactSecrets(url)).toBe('postgres://admin:[secret removed]@db.test/app');
  });
});
