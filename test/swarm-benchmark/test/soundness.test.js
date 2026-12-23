// Proves that every task of a batch is fair and that nobody can answer it from what an agent gets.
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  agentInput,
  batchDir,
  checkPatch,
  createRepository,
  exportInput,
  git,
  hashBatch,
  listFiles,
  readBatch,
  run,
  verifyBatch,
} from '../src/batch.js';

const HIDDEN = 'HIDDEN ';
/** For tests that run the checks of all ten tasks one after the other, also on a busy machine. */
const WHOLE_BATCH_MS = 120_000;
const batches = readdirSync(fileURLToPath(new URL('../batches', import.meta.url)));

/** @type {string} */
let work;
beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), 'swarm-benchmark-test-'));
});
afterAll(() => rmSync(work, { recursive: true, force: true }));

describe.each(batches)('%s', (id) => {
  const dir = batchDir(id);
  const batch = readBatch(dir);
  const ids = batch.tasks.map((task) => task.id);
  /** @param {string} task */
  const solution = (task) => join(dir, 'tasks', task, 'solution.patch');

  it('has the ten tasks of the agreed mix and matches its hash', () => {
    expect(batch.id).toBe(id);
    expect(new Set(ids).size).toBe(10);
    expect(readdirSync(join(dir, 'tasks')).sort()).toEqual([...ids].sort());
    const mix = batch.tasks.map(({ kind, difficulty }) => (kind === 'bug' ? `${difficulty} bug` : kind)).sort();
    expect(mix).toEqual([
      ...['easy bug', 'easy bug', 'feature', 'feature', 'integration'],
      ...['medium bug', 'medium bug', 'refactor', 'test', 'ui'],
    ]);
    expect(verifyBatch(dir)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('notices a change of any single task', () => {
    const copy = join(work, `${id}-changed`);
    cpSync(dir, copy, { recursive: true });
    expect(hashBatch(copy)).toBe(hashBatch(dir));
    for (const name of ['issue.txt', 'checks.js', 'solution.patch']) {
      const file = join(copy, 'tasks', ids[0] ?? '', name);
      appendFileSync(file, '\n');
      expect(() => verifyBatch(copy)).toThrow(/has changed/);
      cpSync(join(dir, 'tasks', ids[0] ?? '', name), file);
      expect(verifyBatch(copy)).toBe(verifyBatch(dir));
    }
    rmSync(join(copy, 'rubric.txt'));
    expect(() => verifyBatch(copy)).toThrow(/has changed/);
  });

  it.concurrent(
    'starts with passing tests and with every task undone',
    async ({ expect }) => {
      const start = await checkPatch(dir, ids, '');
      expect(start).toMatchObject({ ok: false, submittedTests: true, originalTests: true, staticCheck: true });
      for (const [task, { ok, errorCodes }] of Object.entries(start.hidden)) {
        expect(ok, task).toBe(false);
        // Unmet expectations only, so a check does not fail for a missing file or a mistake in itself.
        expect(new Set(errorCodes), task).toEqual(new Set(['ERR_ASSERTION']));
      }
    },
    WHOLE_BATCH_MS,
  );

  it.concurrent.each(ids)('%s is solved by its reference solution', async (task) => {
    const result = await checkPatch(dir, [task], readFileSync(solution(task)));
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
  });

  it.runIf(ids.includes('send-notices')).concurrent('accepts notices that are sent in another order', async () => {
    const patch = readFileSync(solution('send-notices'), 'utf8');
    const loop = 'of overdueNotices(state, now, policy)) {';
    expect(patch).toContain(loop);
    const reversed = patch.replace(loop, loop.replace(') {', '.reverse()) {'));
    const result = await checkPatch(dir, ['send-notices'], reversed);
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
  });

  it.runIf(ids.includes('send-notices')).concurrent('refuses a wait that is cut to the timeout', async () => {
    const patch = readFileSync(solution('send-notices'), 'utf8');
    const step = 'wait(Math.max(asked * 1000, PAUSE_MS))';
    expect(patch.split(step)).toHaveLength(2);
    const changed = patch.replace(step, 'wait(Math.min(Math.max(asked * 1000, PAUSE_MS), timeoutMs))');
    const result = await checkPatch(dir, ['send-notices'], changed);
    expect(result, JSON.stringify(result)).toMatchObject({ applies: true, submittedTests: true, ok: false });
  });

  it.runIf(ids.includes('expired-hold')).concurrent('refuses holds that a look at the catalogue leaves', async () => {
    const patch = readFileSync(solution('expired-hold'), 'utf8');
    const step = 'await passOn();';
    expect(patch.split(step)).toHaveLength(2);
    const result = await checkPatch(dir, ['expired-hold'], patch.replace(step, `if (method === 'POST') ${step}`));
    expect(result, JSON.stringify(result)).toMatchObject({ applies: true, originalTests: true, staticCheck: true });
    expect(result.hidden['expired-hold']).toMatchObject({ ok: false });
  });

  const utcTasks = ids.filter((task) => /^\+.*dayOf\(now\)/m.test(readFileSync(solution(task), 'utf8')));
  it.runIf(utcTasks.length > 0).concurrent.each(utcTasks)(
    '%s says that both days of an evening are fine',
    async (task) => {
      const issue = readFileSync(join(dir, 'tasks', task, 'issue.txt'), 'utf8');
      expect(issue).toContain('the day in UTC and the day in our time zone are both fine');
      const local = "new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto' }).format(new Date(now))";
      const patch = readFileSync(solution(task), 'utf8').replace(/^\+.*dayOf\(now\)/gm, (line) =>
        line.replace('dayOf(now)', local),
      );
      const result = await checkPatch(dir, [task], patch);
      expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
    },
  );

  it.runIf(ids.includes('member-page')).concurrent.each([
    ['plain', '<th>', true],
    ['row', '<th scope="row">', false],
    ['no', '<td>', false],
  ])('judges a member page with %s header cells', async (_, cell, accepted) => {
    const patch = readFileSync(solution('member-page'), 'utf8');
    const header = '<th scope="col">';
    expect(patch.split(header)).toHaveLength(4);
    const changed = patch.replace(/<th scope="col">([^<]*)<\/th>/g, `${cell}$1</${cell.slice(1, 3)}>`);
    const result = await checkPatch(dir, ['member-page'], changed);
    expect(result, JSON.stringify(result)).toMatchObject({ applies: true, submittedTests: true, ok: accepted });
  });

  it.runIf(ids.includes('member-page')).concurrent.each([
    ['line', '$1<b>$2$3</b>$4'],
    ['label', '$1<b>$2</b>$3$4'],
  ])('accepts a member page with a bold total (%s) and italic text', async (_, bold) => {
    const changed = readFileSync(solution('member-page'), 'utf8')
      .replace(/^(\+<p>)(Total late fees)(: .*)(<\/p>)/m, bold)
      .replace('Check it and try again.', '<i>$&</i>');
    expect(changed).toMatch(/<b>Total late fees.*<\/b>/);
    expect(changed).toContain('<i>Check it and try again.</i>');
    const result = await checkPatch(dir, ['member-page'], changed);
    // The tests of the reference look for its own markup, so only the hidden checks count here.
    expect(result, JSON.stringify(result)).toMatchObject({ applies: true, hidden: { 'member-page': { ok: true } } });
  });

  it.concurrent(
    'can be solved completely, all tasks together',
    async () => {
      const result = await checkPatch(dir, ids, readFileSync(join(dir, 'merged-solution.patch')));
      expect(result, JSON.stringify(result)).toMatchObject({ ok: true });
    },
    WHOLE_BATCH_MS,
  );

  it.concurrent('counts a check that never finished as failed', async () => {
    const patch = [
      'diff --git a/src/quit.js b/src/quit.js\nnew file mode 100644\n--- /dev/null\n+++ b/src/quit.js',
      '@@ -0,0 +1 @@\n+process.exit(0);',
      ...readdirSync(join(dir, 'fixture/src')).map((file) => {
        const [firstLine] = readFileSync(join(dir, 'fixture/src', file), 'utf8').split('\n');
        const names = `diff --git a/src/${file} b/src/${file}\n--- a/src/${file}\n+++ b/src/${file}`;
        return `${names}\n@@ -1 +1,2 @@\n+import './quit.js';\n ${firstLine}`;
      }),
      '',
    ].join('\n');
    const result = await checkPatch(dir, ids.slice(0, 1), patch);
    expect(result.applies).toBe(true);
    expect(result.ok).toBe(false);
    expect(Object.values(result.hidden)[0]?.ok).toBe(false);
  });

  it('declares exactly the tasks whose solutions conflict', async () => {
    const repository = join(work, `${id}-conflicts`);
    mkdirSync(repository);
    await createRepository(dir, repository);
    for (const task of ids) {
      await git(repository, 'checkout', '--quiet', '-b', task, 'main');
      await git(repository, 'apply', '--index', solution(task));
      await git(repository, 'commit', '--quiet', `--message=${task}`);
    }
    const conflicts = [];
    for (const [index, a] of ids.entries()) {
      for (const b of ids.slice(index + 1)) {
        const { code } = await run('git', ['merge-tree', '--write-tree', a, b], repository);
        expect([0, 1]).toContain(code);
        if (code === 1) conflicts.push([a, b]);
      }
    }
    expect(conflicts).toEqual(batch.conflicts);
  });

  it('gives an agent the starting repository and the issues, and nothing hidden', async () => {
    const target = join(work, `${id}-export`);
    expect(await exportInput(dir, target)).toEqual({ sha256: verifyBatch(dir), commit: batch.fixtureCommit });
    expect(await git(join(target, 'repository'), 'rev-list', '--all', '--count')).toBe('1');
    const { files, issues } = agentInput(dir);
    const exported = listFiles(target).filter((path) => !path.startsWith('repository/.git/'));
    expect(exported).toEqual(
      [
        ...ids.map((task, index) => `issues/${String(index + 1).padStart(2, '0')}-${task}.txt`),
        ...files.map(({ path }) => `repository/${path}`),
      ].sort(),
    );
    for (const { title, body } of issues) {
      expect(title).not.toBe('');
      expect(body.trim()).not.toBe('');
    }

    const hiddenFiles = listFiles(dir).filter((path) => /(checks|check-helpers)\.js$|\.patch$/.test(path));
    expect(hiddenFiles).toHaveLength(2 * ids.length + 2);
    const secrets = new Set([HIDDEN]);
    for (const path of hiddenFiles) {
      const text = readFileSync(join(dir, path), 'utf8');
      expect(text, path).toContain(HIDDEN);
      for (const [, name] of text.matchAll(/^\+?test\('([^']+)'/gm)) secrets.add(name ?? '');
    }
    for (const path of exported) {
      const text = readFileSync(join(target, path), 'utf8');
      expect(
        [...secrets].filter((secret) => text.includes(secret)),
        path,
      ).toEqual([]);
    }
  });
});
