import { describe, expect, it } from 'vitest';
import { findArtifactForPrincipal, findOwnedArtifact } from '../../src/artifacts/artifact-store.js';
import { ensureSchema } from '../../src/store/sql.js';
import { DEFAULT_RETENTION, SWARM_CONTENT_COST, SWARM_LIMITS, SWARM_RUN_COST } from '../../src/swarm/limits.js';
import { countingDatabase } from '../gateway/gateway-harness.js';
import {
  agent,
  code,
  crashing,
  createFilesHarness,
  type OutputFile,
  owner,
  task,
  text,
  value,
} from './swarm-harness.js';

type Harness = Awaited<ReturnType<typeof createFilesHarness>>;

const PATCH: OutputFile = { kind: 'patch', mediaType: 'text/x-diff', content: text('+ MARKER-patch\n') };
const REPORT: OutputFile = { kind: 'report', mediaType: 'text/markdown', content: text('# MARKER-report\n') };
const LOG: OutputFile = { kind: 'log', mediaType: 'text/plain', content: text('MARKER-log\n') };
const TESTS: OutputFile = { kind: 'test_report', mediaType: 'application/json', content: text('{"MARKER-tests":1}') };
const HANGS = [{ do: 'hang' } as const];
const PRIVATE = { privacy: 'private', goal: 'MARKER-goal', instructions: 'MARKER-instructions' };
const HOUR = 3_600_000;
const self = { owner: 'user-1', clientId: 'agent-client', grantId: 'grant-1' };
/** Shaped like a token without one ever being in the source. */
const tokenLike = () => ['ghp', 'A1b2C3d4'.repeat(5).slice(0, 36)].join('_');

/** Look at the run until its files are dealt with, as an agent that polls does. */
async function collected(h: Harness, runId: string, principal = agent()) {
  for (let looks = 0; looks < 20; looks += 1) {
    await h.later();
    const result = await h.service.result(principal, runId);
    if (!result.ok || result.value.content.state === 'collecting') continue;
    // The runtime names files of one moment in any order.
    const files = result.value.files.toSorted((a, b) => a.name.localeCompare(b.name));
    return { ...result.value, files };
  }
  throw new Error('The files were never stored');
}
const find = (h: Harness, id: string, who = self) => findArtifactForPrincipal(h.db, who, id, h.clock.now);
async function read(h: Harness, id: string, who = self): Promise<string | null> {
  const record = await find(h, id, who);
  const bytes = record && (await h.artifacts.readBytes(record));
  return bytes ? new TextDecoder().decode(bytes) : null;
}

describe('Files a Swarm run hands over', () => {
  it('stores patch, report, tests and log with their provenance, for the client and owner of the run', async () => {
    const h = await createFilesHarness([PATCH, REPORT, TESTS, LOG]);
    const runId = await h.started();
    const { files, content } = await collected(h, runId);
    expect(content).toMatchObject({ state: 'available', availableUntil: expect.any(Number) });
    expect(files.map(({ name, mediaType, version, state }) => [name, mediaType, version, state])).toEqual([
      ['main-log-1.log', 'text/plain', 1, 'ready'],
      ['main-patch-1.patch', 'text/plain', 1, 'ready'],
      ['main-report-1.md', 'text/markdown', 1, 'ready'],
      ['main-test-report-1.json', 'application/json', 1, 'ready'],
    ]);
    const [log, patch] = files;
    if (!patch || !log) throw new Error('Missing files');
    expect(patch).toMatchObject({ assignmentId: 'main', direction: 'output', bytes: PATCH.content.byteLength });
    expect(await read(h, patch.artifactId)).toBe('+ MARKER-patch\n');
    expect(await find(h, patch.artifactId, { ...self, owner: 'user-2' })).toBeNull();
    expect(await find(h, patch.artifactId, { ...self, clientId: 'client-2' })).toBeNull();
    expect((patch.expiresAt ?? 0) - (log.expiresAt ?? 0)).toBe(DEFAULT_RETENTION.filesMs - DEFAULT_RETENTION.logsMs);
    // An authenticated link that expires, for a client that cannot take the file inline.
    const record = await find(h, patch.artifactId);
    if (!record) throw new Error('Missing record');
    const link = await h.artifacts.downloadTarget(record);
    expect(link.url).toMatch(/^https:\/\/gateway\.test\//);
    expect(link.url).not.toContain('MARKER');
  });

  it('keeps the files of a run that ended only partly', async () => {
    const h = await createFilesHarness([PATCH], [{ do: 'fail', code: 'internal', message: 'Broken' }]);
    const runId = await h.started();
    const result = await collected(h, runId);
    expect(result.state).not.toBe('completed');
    expect(result.files[0]).toMatchObject({ kind: 'patch', state: 'ready' });
  });

  it('refuses a file with a credential by name, quarantines HTML and never says the value', async () => {
    const secret = tokenLike();
    const h = await createFilesHarness([
      { kind: 'log', mediaType: 'text/plain', content: text(`token ${secret}\n`) },
      { kind: 'file', mediaType: 'application/octet-stream', content: text('<!doctype html><script>1</script>') },
    ]);
    const { files } = await collected(h, await h.started());
    expect(files[1]).toMatchObject({ name: 'main-log-1.log', state: 'refused', reason: 'holds_secret' });
    expect(files[0]?.state).toBe('quarantined');
    expect(await read(h, files[0]?.artifactId ?? '')).toBeNull();
    expect(await h.everything()).not.toContain(secret);
  });

  it('stores no more files of a run than its limit and says which were left out', async () => {
    const many = Array.from(
      { length: SWARM_LIMITS.filesPerRun + 2 },
      (_, n): OutputFile => ({ kind: 'log', mediaType: 'text/plain', content: text(`line ${n}\n`) }),
    );
    const h = await createFilesHarness(many);
    const runId = await h.started();
    await h.later(60_000);
    await h.maintain();
    const { files } = value(await h.service.result(agent(), runId));
    expect(files.filter((file) => file.state === 'ready')).toHaveLength(SWARM_LIMITS.filesPerRun);
    expect(files.filter((file) => file.reason === 'too_many')).toHaveLength(2);
    expect(h.objects.size).toBe(SWARM_LIMITS.filesPerRun);
  });

  it('says that a file is lost instead of retrying after the runtime dropped it', async () => {
    const h = await createFilesHarness([PATCH]);
    const runId = await h.started();
    await h.store.deleteRun(runId);
    expect((await collected(h, runId)).files[0]).toMatchObject({ state: 'lost', reason: 'not_found' });
  });

  it('never reports a file as ready before its bytes are stored, and tries again', async () => {
    const h = await createFilesHarness([PATCH]);
    const runId = await h.started();
    h.storage.fails = 'put';
    await h.later();
    const early = value(await h.service.result(agent(), runId));
    expect(early.files[0]?.state).toBe('pending');
    expect(early.content.state).toBe('collecting');
    h.storage.fails = null;
    await h.later(HOUR);
    await h.maintain();
    expect((await collected(h, runId)).files[0]?.state).toBe('ready');
    expect(h.objects.size).toBe(1);
  });

  it.each([false, true])(
    'stores every file exactly once whatever statement a crash hits (statement applied: %s)',
    async (applied) => {
      let steps = 0;
      for (let at = 1; ; at += 1) {
        const h = await createFilesHarness([PATCH, REPORT]);
        const runId = await h.started();
        await h.later();
        const broken = crashing(h.db);
        await ensureSchema(broken.db);
        Object.assign(broken.state, { left: at, applied });
        const dying = h.serviceOver(broken.db);
        for (let looks = 0; looks < 4; looks += 1) {
          await dying.result(agent(), runId).catch(() => undefined);
          h.clock.now += 3_000;
        }
        if (!broken.state.crashed) break;
        steps = at;
        await h.later(10 * 60_000);
        await h.maintain();
        await h.maintain();
        const { files } = value(await h.service.result(agent(), runId));
        expect(
          files.map((file) => file.state),
          `statement ${at}`,
        ).toEqual(['ready', 'ready']);
        for (const file of files) expect(await read(h, file.artifactId), `statement ${at}`).not.toBeNull();
        expect(h.objects.size, `objects at ${at}`).toBe(2);
        expect(await h.rows('SELECT id FROM artifacts'), `rows at ${at}`).toHaveLength(2);
      }
      expect(steps).toBeGreaterThan(20);
    },
    60_000,
  );

  it('leaves the files to the owner alone once the client is revoked, before or after they arrive', async () => {
    for (const when of ['before', 'after']) {
      const h = await createFilesHarness([PATCH]);
      const runId = await h.started();
      if (when === 'after') await collected(h, runId);
      else await h.later();
      value(await h.service.revokeClient(owner(), 'agent-client'));
      const { files } = await collected(h, runId, owner());
      const id = files[0]?.artifactId ?? '';
      expect(files[0]?.state, when).toBe('ready');
      expect(await find(h, id), when).toBeNull();
      // The console finds files by their owner, whichever client they belong to.
      const record = await findOwnedArtifact(h.db, 'user-1', id, h.clock.now);
      expect(record && (await h.artifacts.readBytes(record)), when).toEqual(PATCH.content);
    }
  });
});

describe('Files handed to a Swarm run', () => {
  it('gives the agent the attached files before it starts', async () => {
    const h = await createFilesHarness();
    const id = await h.uploaded('data.csv', text('a,b\n'), 'text/csv');
    const input = task('key-1', { files: [id] });
    const quote = value(await h.service.preview(agent(), input));
    expect(quote.terms.files).toMatchObject([{ id, name: 'data.csv', bytes: 4 }]);
    const runId = await h.started(input);
    expect(h.link.state.submitted[0]?.inputs).toMatchObject([{ name: 'data.csv', mediaType: 'text/csv' }]);
    expect([...(h.files.inputs.get(runId)?.files.values() ?? [])]).toEqual([text('a,b\n')]);
    const result = await collected(h, runId);
    expect(result.files).toMatchObject([{ direction: 'input', artifactId: id, state: 'ready' }]);
    // The upload is the caller's: deleting the content of the run does not touch it.
    value(await h.service.control(agent(), runId, { action: 'purge' }));
    expect(await read(h, id)).toBe('a,b\n');
  });

  it('refuses files of somebody else, unknown, expired or with a credential', async () => {
    const h = await createFilesHarness();
    const id = await h.uploaded('data.csv', text('a,b\n'), 'text/csv');
    const secret = tokenLike();
    const leaky = await h.uploaded('notes.txt', text(`key ${secret}`));
    const start = (who: ReturnType<typeof agent>, file: string) =>
      h.service.start(who, task(`key-${file}`, { files: [file] }), 'mcp');
    expect(code(await start(agent({ subject: 'user-2' }), id))).toBe('file_not_usable');
    expect(code(await start(agent({ clientId: 'client-2' }), id))).toBe('file_not_usable');
    expect(code(await start(agent(), 'x'.repeat(43)))).toBe('file_not_usable');
    const refused = await start(agent(), leaky);
    expect(code(refused)).toBe('file_holds_secret');
    expect(JSON.stringify(refused)).toContain('notes.txt');
    expect(JSON.stringify(refused)).not.toContain(secret);
    h.clock.now += 8 * 24 * HOUR;
    expect(code(await start(agent(), id))).toBe('file_not_usable');
    expect(await h.rows('SELECT id FROM swarm_approvals')).toEqual([]);
  });

  it('checks a file again when the run starts and spends nothing without it', async () => {
    const h = await createFilesHarness();
    const id = await h.uploaded('data.csv', text('a,b\n'), 'text/csv');
    const input = task('key-1', { files: [id] });
    const asked = value(await h.service.start(agent(), input, 'mcp'));
    if (asked.status !== 'approval_required') throw new Error('Expected an approval request');
    value(await h.service.decideApproval(owner(), asked.approval.approvalId, 'approved'));
    await h.artifacts.erase('user-1', id);
    const answer = value(await h.service.start(agent(), input, 'mcp'));
    if (answer.status !== 'started') throw new Error('Expected a run');
    expect(answer.run).toMatchObject({ state: 'failed', finished: true });
    expect(h.link.state.submitted).toHaveLength(0);
    expect(await h.ledger(answer.run.runId)).toMatchObject({ settle: 0, open: 0, unknown: 0 });
  });

  it('starts once after the hand-over was interrupted', async () => {
    const h = await createFilesHarness();
    const id = await h.uploaded('data.csv', text('a,b\n'), 'text/csv');
    h.link.state.down = 'after';
    const runId = await h.started(task('key-1', { files: [id] }));
    expect(h.link.state.submitted).toHaveLength(0);
    h.link.state.down = null;
    await h.later(60_000);
    await h.maintain();
    await h.later();
    expect(value(await h.service.status(agent(), runId)).state).toBe('completed');
    expect(h.fake.executor.sent).toHaveLength(1);
  });

  it('says so when this gateway moves no files', async () => {
    const h = await createFilesHarness();
    Object.defineProperty(h.link.runtime, 'files', { value: undefined });
    expect(code(await h.service.preview(agent(), task('key-1', { files: ['x'.repeat(43)] })))).toBe(
      'files_unavailable',
    );
  });
});

describe('Retention and privacy', () => {
  it('shows before any spending who sees the content, how long it stays and what nobody can check', async () => {
    const h = await createFilesHarness();
    const { dataHandling, terms } = value(await h.service.preview(agent(), task('key-1', PRIVATE)));
    expect(terms.retention).toMatchObject({ contentMs: HOUR, runtimeMs: 24 * HOUR });
    expect(dataHandling.sharedWith.map(({ name }) => name)).toContain('deepseek');
    expect(dataHandling.notes.join(' ')).toMatch(/cannot check copies/);
    expect(dataHandling.notes.join(' ')).not.toMatch(/zero|guarantee/i);
    const asked = value(await h.service.start(agent(), task('key-1', PRIVATE), 'mcp'));
    if (asked.status !== 'approval_required') throw new Error('Expected an approval request');
    expect(asked.approval.dataHandling).toEqual(dataHandling);
  });

  it('keeps what was approved when the operator changes the setting later', async () => {
    const h = await createFilesHarness([PATCH], undefined, { retention: { ...DEFAULT_RETENTION, filesMs: 48 * HOUR } });
    const runId = await h.started();
    const { availableUntil } = (await collected(h, runId)).content;
    expect((availableUntil ?? 0) - h.clock.now).toBeLessThanOrEqual(48 * HOUR);
    expect((availableUntil ?? 0) - h.clock.now).toBeGreaterThan(47 * HOUR);
  });

  it('deletes logs before the rest, then everything, and keeps state and cost', async () => {
    const h = await createFilesHarness([PATCH, LOG]);
    const runId = await h.started(task('key-1', { goal: 'MARKER-goal' }));
    const { files } = await collected(h, runId);
    h.clock.now += DEFAULT_RETENTION.logsMs + HOUR;
    await h.maintain();
    expect(h.objects.size).toBe(1);
    expect(await read(h, files[1]?.artifactId ?? '')).toBe('+ MARKER-patch\n');
    h.clock.now += DEFAULT_RETENTION.filesMs;
    await h.maintain();
    expect(h.objects.size).toBe(0);
    expect(await h.everything()).not.toContain('MARKER');
    const run = value(await h.service.status(agent(), runId));
    expect(run).toMatchObject({ state: 'completed', content: { state: 'deleted' }, spend: { chargedMicros: 30_000 } });
    expect(code(await h.service.events(agent(), runId, { after: 0, limit: 10 }))).toBe('content_deleted');
  });

  it('lets a private run be taken out in time, then leaves no content anywhere', async () => {
    const h = await createFilesHarness([PATCH, REPORT, LOG]);
    const upload = await h.uploaded('MARKER-name.csv', text('MARKER-input\n'), 'text/csv');
    const runId = await h.started(task('key-1', { ...PRIVATE, files: [upload] }));
    const { files, content } = await collected(h, runId);
    for (const file of files) expect(await read(h, file.artifactId)).toMatch(/MARKER/);
    // The runtime clears its side as soon as the files are safe here, and says so.
    await h.maintain();
    const during = value(await h.service.status(agent(), runId));
    expect(during.content.runtimeDeletion).toMatchObject({ confirmed: true, areas: { files: { state: 'deleted' } } });
    expect(h.files.inputs.size).toBe(0);

    h.clock.now = (content.availableUntil ?? 0) + 1;
    await h.maintain();
    expect(await h.everything()).not.toContain('MARKER');
    expect(h.objects.size).toBe(0);
    expect(value(await h.service.status(agent(), runId))).toMatchObject({
      content: { state: 'deleted' },
      spend: { chargedMicros: 30_000 },
    });
    // Repeating the start finds the finished run and never works again.
    const again = value(await h.service.start(agent(), task('key-1', { ...PRIVATE, files: [upload] }), 'mcp'));
    expect(again).toMatchObject({ status: 'started', replayed: true, run: { runId } });
    expect(h.link.state.submitted).toHaveLength(1);
  });

  it('deletes a private run at once when it is cancelled', async () => {
    const h = await createFilesHarness([PATCH], HANGS);
    const runId = await h.started(task('key-1', PRIVATE));
    await h.later();
    value(await h.service.control(agent(), runId, { action: 'cancel' }));
    for (let looks = 0; looks < 5; looks += 1) {
      await h.later(60_000);
      await h.maintain();
    }
    expect(value(await h.service.status(agent(), runId))).toMatchObject({
      state: 'cancelled',
      content: { state: 'deleted', runtimeDeletion: { confirmed: true } },
    });
    expect(await h.everything()).not.toContain('MARKER');
  });

  it('deletes a private run that nobody ever looks at, also when the runtime never answers again', async () => {
    const h = await createFilesHarness([PATCH], HANGS);
    const runId = await h.started(task('key-1', PRIVATE));
    await h.later();
    h.link.state.down = 'before';
    for (let hours = 0; hours < 60; hours += 1) {
      h.clock.now += HOUR;
      await h.maintain();
    }
    expect(await h.everything()).not.toContain('MARKER');
    const run = value(await h.service.status(agent(), runId));
    expect(run.content).toMatchObject({ state: 'deleted', runtimeDeletion: null });
  });

  it('drops an unanswered private request once it has expired', async () => {
    const h = await createFilesHarness();
    value(await h.service.start(agent(), task('key-1', PRIVATE), 'mcp'));
    h.clock.now += SWARM_LIMITS.approvalTtlMs + 1;
    await h.maintain();
    expect(await h.everything()).not.toContain('MARKER');
  });

  it.each(['delete', 'pretend'] as const)('owes a deletion until the bytes are gone (storage: %s)', async (fails) => {
    const h = await createFilesHarness([PATCH, REPORT]);
    const runId = await h.started(task('key-1', PRIVATE));
    const { files } = await collected(h, runId);
    h.storage.fails = fails;
    const run = value(await h.service.control(agent(), runId, { action: 'purge' }));
    expect(run.content.state).toBe('deleting');
    expect(h.objects.size).toBe(2);
    // Access ends at once, whatever storage does.
    for (const file of files) expect(await find(h, file.artifactId)).toBeNull();
    await h.later(HOUR);
    await h.maintain();
    expect(value(await h.service.status(agent(), runId)).content.state).toBe('deleting');
    h.storage.fails = null;
    await h.later(7 * HOUR);
    await h.maintain();
    expect(value(await h.service.status(agent(), runId)).content.state).toBe('deleted');
    expect(h.objects.size).toBe(0);
    expect(await h.everything()).not.toContain('MARKER');
  });

  it.each([false, true])(
    'finishes a deletion whatever statement a crash hits (statement applied: %s)',
    async (applied) => {
      let steps = 0;
      for (let at = 1; ; at += 1) {
        const h = await createFilesHarness([PATCH, REPORT]);
        const runId = await h.started(task('key-1', PRIVATE));
        await collected(h, runId);
        h.clock.now += 2 * HOUR;
        const broken = crashing(h.db);
        await ensureSchema(broken.db);
        Object.assign(broken.state, { left: at, applied });
        await h
          .serviceOver(broken.db)
          .maintain({ canAfford: () => true, charge: () => undefined } as never)
          .catch(() => undefined);
        if (!broken.state.crashed) break;
        steps = at;
        h.clock.now += HOUR;
        await h.maintain();
        expect(value(await h.service.status(agent(), runId)).content.state, `statement ${at}`).toBe('deleted');
        expect(h.objects.size, `objects at ${at}`).toBe(0);
        expect(await h.everything(), `content at ${at}`).not.toContain('MARKER');
      }
      expect(steps).toBeGreaterThan(15);
    },
    60_000,
  );

  it('deletes on request right away, long before the retention ends', async () => {
    for (const privacy of ['standard', 'private']) {
      const h = await createFilesHarness([PATCH, REPORT]);
      const runId = await h.started(task('key-1', { privacy }));
      await collected(h, runId);
      await h.maintain();
      value(await h.service.control(agent(), runId, { action: 'purge' }));
      expect(value(await h.service.status(agent(), runId)).content.state, privacy).toBe('deleted');
      expect(h.objects.size, privacy).toBe(0);
    }
  });

  it('deletes on request only what is finished, and only for who may see it', async () => {
    const h = await createFilesHarness([PATCH], HANGS);
    const runId = await h.started();
    expect(code(await h.service.control(agent(), runId, { action: 'purge' }))).toBe('not_finished');
    expect(code(await h.service.control(agent({ subject: 'user-2' }), runId, { action: 'purge' }))).toBe('not_found');
  });

  it('keeps every step within its declared cost, attached files included', async () => {
    const h = await createFilesHarness([PATCH, REPORT, LOG]);
    const ids: string[] = [];
    for (let n = 0; n < 10; n += 1) ids.push(await h.uploaded(`in-${n}.txt`, text(`MARKER-${n}`)));
    const runId = await h.started(task('key-1', { ...PRIVATE, files: ids }));
    const spent: number[] = [];
    const { db, counter } = countingDatabase(h.db);
    const service = h.serviceOver(db);
    let start = 0;
    const budget = {
      canAfford: () => true,
      charge: (cost: { queries: number }) => {
        if (spent.length > 0) expect(counter.calls - start).toBeLessThanOrEqual(spent.at(-1) ?? 0);
        start = counter.calls;
        spent.push(cost.queries);
      },
    };
    for (const ms of [60_000, 60_000, 2 * HOUR]) {
      await h.later(ms);
      await service.maintain(budget as never);
    }
    expect(value(await h.service.status(agent(), runId)).content.state).toBe('deleted');
    expect(spent.filter((queries) => queries === SWARM_CONTENT_COST.queries).length).toBeGreaterThan(14);
    // One run and one step of content fit the smallest budget together.
    expect(SWARM_RUN_COST.queries + SWARM_CONTENT_COST.queries + 2).toBeLessThanOrEqual(43);
  });

  it('takes few statements for a status read that stores files', async () => {
    const h = await createFilesHarness([PATCH, REPORT, LOG]);
    const runId = await h.started();
    await h.later();
    const { db, counter } = countingDatabase(h.db);
    await h.serviceOver(db).result(agent(), runId);
    expect(counter.calls).toBeLessThanOrEqual(45);
  });
});
