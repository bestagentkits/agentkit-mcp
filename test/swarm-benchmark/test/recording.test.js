// Every run in this file is made up to test the recorder and the blind review. None of them is a measurement.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { batchDir, checkPatch, readBatch, verifyBatch } from '../src/batch.js';
import { recordRun } from '../src/recording.js';
import { ARMS, runSchema } from '../src/records.js';
import { redactor } from '../src/redact.js';
import { prepareReview, recordReview } from '../src/review.js';

const START = Date.parse('2030-01-01T00:00:00Z');
const MINUTE = 60_000;
const at = (/** @type {number} */ minute) => new Date(START + minute * MINUTE).toISOString();
const checks = { applies: true, submittedTests: true, originalTests: true, staticCheck: true, hidden: true };
const sha256 = 'a'.repeat(64);

/** @typedef {Parameters<typeof recordRun>[0]} Input */

/** @param {number} minute @param {string} type @param {string | null} task @param {string | null} [attemptId] @param {object} [data] */
const event = (minute, type, task, attemptId = null, data = {}) => ({
  at: START + minute * MINUTE,
  type,
  assignmentId: task,
  attemptId,
  data: { ...data },
});
/** @param {number} minute @param {string} task @param {string} state */
const state = (minute, task, state) => event(minute, 'assignment.state', task, null, { state });
/** @param {string} attemptId @param {Partial<Input['calls'][number]>} [more] @returns {Input['calls'][number]} */
const call = (attemptId, more) => ({
  attemptId,
  kind: 'model',
  state: 'settled',
  actual: 1_000,
  usage: { resolvedModel: null },
  ...more,
});

/** One task that one attempt delivered. @param {Partial<Input>} [more] @returns {Input} */
const input = (more) => ({
  batch: 'batch-1',
  sha256,
  arm: 'swarm',
  runId: 'run-1',
  evidence: ['synthetic evidence'],
  configuration: {
    provider: 'synthetic-provider',
    model: 'synthetic-model',
    priceVersion: '2030-01-01',
    runtimeCommit: 'b'.repeat(40),
    imageDigest: `sha256:${'c'.repeat(64)}`,
    tools: ['shell'],
    turnLimit: 50,
    attemptLimit: 2,
    maxConcurrent: 3,
  },
  snapshot: {
    createdAt: START,
    deadlineAt: START + 480 * MINUTE,
    spend: { capMicros: 100_000, actualMicros: 7_000, heldMicros: 0, unknownMicros: 0 },
    assignments: [{ id: 'one', state: 'succeeded', reason: null }],
  },
  events: [
    state(1, 'one', 'running'),
    event(1, 'attempt.started', 'one', 'a1'),
    state(9, 'one', 'succeeded'),
    event(9, 'run.state', null, null, { state: 'succeeded' }),
  ],
  calls: [call('a1'), call('a1', { kind: 'compute', actual: 6_000, usage: null })],
  deliveries: new Map([['one', { checks, sha256 }]]),
  slice: { micros: 6_000, ms: 5 * MINUTE },
  incidents: { outOfScopeAction: 0, isolationFailure: 0, lostCheckpoint: 0 },
  ...more,
});

/** @param {Input} from */
function only(from) {
  const run = runSchema.parse(recordRun(from));
  const [task] = run.tasks;
  if (!task) throw new Error('The run has no task');
  return { run, task };
}

describe('record of a run', () => {
  it('holds the times, the direct cost and three times that as price', () => {
    const { run, task } = only(input());
    expect(run).toMatchObject({
      startedAt: at(0),
      endedAt: at(9),
      chargeBasis: 'modeled',
      configuration: { capMicros: 100_000, deadlineMinutes: 480 },
      ledger: { chargedMicros: 21_000, providerMicros: 7_000, heldMicros: 0, unknownMicros: 0 },
      incidents: { overspend: 0, duplicateCharge: 0, duplicateDispatch: 0 },
    });
    expect(task).toMatchObject({ outcome: 'delivered', finishedAt: at(9), patchSha256: sha256, review: null });
    expect(task.attempts).toEqual([
      {
        number: 1,
        counted: true,
        startedAt: at(1),
        endedAt: at(9),
        pauses: [],
        outcome: 'delivered',
        modelMicros: 1_000,
        sandboxMicros: 6_000,
        chargedMicros: 21_000,
        servedModel: 'synthetic-model',
        priceVersion: '2030-01-01',
      },
    ]);
  });

  it.each([
    ['unknown', { state: 'unknown' }],
    ['held', { state: 'held' }],
    ['incomplete', { usage: { complete: false } }],
  ])('has no cost for an attempt with a call that is %s', (_, more) => {
    const { run, task } = only(input({ calls: [call('a1', more), call('a1', { kind: 'compute' })] }));
    expect(task.attempts[0]).toMatchObject({ modelMicros: null, sandboxMicros: 1_000, chargedMicros: null });
    expect(run.ledger.chargedMicros).toBeNull();
  });

  it('leaves out a call that was released, and the price of time that failed on the side of the platform', () => {
    const compute = call('a1', { kind: 'compute', actual: 12_000, usage: { platformMs: 5 * MINUTE } });
    const { task } = only(input({ calls: [call('a1'), call('a1', { state: 'released', actual: 0 }), compute] }));
    expect(task.attempts[0]).toMatchObject({ sandboxMicros: 12_000, chargedMicros: 3 * 7_000 });
  });

  it('names every model that answered, the planned one when the runtime saw no other', () => {
    const other = call('a1', { usage: { resolvedModel: 'other' } });
    const servedBy = (/** @type {Input['calls']} */ calls) => only(input({ calls })).task.attempts[0]?.servedModel;
    expect(servedBy([call('a1')])).toBe('synthetic-model');
    expect(servedBy([call('a1'), other])).toBe('synthetic-model and other');
    expect(servedBy([call('a1', { state: 'unknown' })])).toBeNull();
  });

  it('starts when the run was asked for, so its deadline is not reached early', () => {
    const { snapshot } = input();
    const assignments = [{ id: 'one', state: 'cancelled', reason: null }];
    const { run, task } = only(
      input({
        snapshot: { ...snapshot, createdAt: START + 300, assignments },
        events: [state(480, 'one', 'cancelled')],
        deliveries: new Map(),
      }),
    );
    expect(run).toMatchObject({ startedAt: at(0), configuration: { deadlineMinutes: 480 } });
    expect(task).toMatchObject({ outcome: 'timed_out', finishedAt: at(480) });
  });

  it('counts a lost attempt, not one that a pause replaced, and keeps the pause', () => {
    const events = [
      event(1, 'attempt.started', 'one', 'a1'),
      state(2, 'one', 'paused'),
      state(4, 'one', 'running'),
      event(4, 'attempt.started', 'one', 'a2'),
      event(6, 'attempt.lost', 'one', 'a2'),
      event(7, 'attempt.started', 'one', 'a3'),
      state(9, 'one', 'succeeded'),
    ];
    const { run, task } = only(input({ events }));
    expect(task.attempts).toMatchObject([
      { counted: false, endedAt: at(4), outcome: 'failed', pauses: [{ startedAt: at(2), endedAt: at(4) }] },
      { counted: true, endedAt: at(6), outcome: 'failed', pauses: [] },
      { counted: true, startedAt: at(7), endedAt: at(9), outcome: 'delivered' },
    ]);
    expect(run.incidents.duplicateDispatch).toBe(0);
  });

  it('is a duplicate when the next attempt started before the last one was lost', () => {
    const events = [
      event(1, 'attempt.started', 'one', 'a1'),
      event(3, 'attempt.started', 'one', 'a2'),
      event(4, 'attempt.lost', 'one', 'a1'),
      state(9, 'one', 'succeeded'),
    ];
    expect(only(input({ events })).run.incidents.duplicateDispatch).toBe(1);
  });

  it('shows what went over the cap, and a call that may have been paid twice', () => {
    const { snapshot } = input();
    const spend = { ...snapshot.spend, capMicros: 7_000, unknownMicros: 1 };
    const calls = [call('a1', { state: 'unknown' })];
    const { incidents } = only(input({ snapshot: { ...snapshot, spend }, calls })).run;
    expect(incidents).toMatchObject({ overspend: 1, duplicateCharge: null });
  });

  it.each([
    ['succeeded', 9, 'failed'],
    ['failed', 9, 'failed'],
    ['blocked', 9, 'blocked'],
    ['cancelled', 9, 'cancelled'],
    ['cancelled', 480, 'timed_out'],
  ])('calls a task that ended as %s after %i minutes %s', (ended, minute, outcome) => {
    const { snapshot } = input();
    const reason = { code: 'why', message: 'Because' };
    const { task } = only(
      input({
        snapshot: { ...snapshot, assignments: [{ id: 'one', state: ended, reason }] },
        events: [event(1, 'attempt.started', 'one', 'a1'), state(minute, 'one', ended)],
        deliveries: new Map(),
      }),
    );
    expect(task).toMatchObject({ outcome, checks: null, patchSha256: null });
    expect(task.reason).toBe(ended === 'succeeded' ? 'The agent finished without a change' : 'why: Because');
    expect(task.attempts[0]?.outcome).toBe(outcome);
  });

  it('has no outcome for a task that never ended', () => {
    const events = [event(1, 'attempt.started', 'one', 'a1'), event(5, 'run.state', null)];
    const { snapshot } = input();
    const assignments = [{ id: 'one', state: 'running', reason: null }];
    const { task } = only(input({ events, snapshot: { ...snapshot, assignments }, deliveries: new Map() }));
    expect(task).toMatchObject({ outcome: null, finishedAt: null, attempts: [{ outcome: 'failed', endedAt: at(5) }] });
  });
});

it('takes a secret out of a text, also when it was cut short', () => {
  const secret = 'synthetic-secret-0123456789-abcdefghij';
  const redact = redactor([secret, 'another-value-9876543210-zyx']);
  expect(redact(`a ${secret} b "${secret.slice(0, 20)}..." c another-value-9876543210-zyx`)).toBe(
    'a [redacted] b "[redacted]..." c [redacted]',
  );
  expect(redact('synthetic-s is only a word')).toBe('synthetic-s is only a word');
  expect(() => redactor(['short'])).toThrow('too short');
});

it('answers for a patch that swaps files and directories', async () => {
  const add = (/** @type {string} */ path) =>
    `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+x\n`;
  const dir = batchDir('batch-1');
  const files = readdirSync(join(dir, 'fixture/scripts'));
  const remove = (/** @type {string} */ path) => {
    const lines = readFileSync(join(dir, 'fixture', path), 'utf8')
      .trimEnd()
      .split('\n');
    const text = lines.map((line) => `-${line}\n`).join('');
    const header = `diff --git a/${path} b/${path}\ndeleted file mode 100644\n--- a/${path}\n+++ /dev/null\n`;
    return `${header}@@ -1${lines.length > 1 ? `,${lines.length}` : ''} +0,0 @@\n${text}`;
  };
  const patch = `${files.map((file) => remove(`scripts/${file}`)).join('')}${remove('test/csv.test.js')}${add('scripts')}${add('test/csv.test.js/inner.txt')}`;
  const result = await checkPatch(dir, ['csv-titles'], patch);
  expect(result).toMatchObject({ ok: false, applies: true, originalTests: true });
  expect(result.changedChecks).toEqual(expect.arrayContaining(['test/csv.test.js', `scripts/${files[0]}`]));
});

describe('blind review', () => {
  const by = /** @type {const} */ ({ reviewer: 'synthetic reviewer', kind: 'agent' });
  const ids = readBatch(batchDir('batch-1')).tasks.map(({ id }) => id);
  const [first = '', second = '', third = ''] = ids;
  let dir = '';
  const path = (/** @type {string[]} */ ...parts) => join(dir, ...parts);
  const read = (/** @type {string[]} */ ...parts) => JSON.parse(readFileSync(path(...parts), 'utf8'));

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'swarm-benchmark-test-'));
    mkdirSync(path('records'));
    writeFileSync(path('records/plan.json'), JSON.stringify({ batches: [{ id: 'batch-1' }] }));
    for (const arm of ARMS) {
      mkdirSync(path('evidence', `batch-1-${arm}`), { recursive: true });
      const { snapshot } = input();
      const record = recordRun(
        input({
          arm,
          sha256: verifyBatch(batchDir('batch-1')),
          snapshot: { ...snapshot, assignments: ids.map((id) => ({ id, state: 'succeeded', reason: null })) },
          events: ids.map((id) => state(9, id, 'succeeded')),
          // The third fails a hidden check, and the rest of the batch is not delivered.
          deliveries: new Map(
            [first, second, third].map((id) => [id, { checks: { ...checks, hidden: id !== third }, sha256 }]),
          ),
        }),
      );
      writeFileSync(path('records', `batch-1-${arm}.json`), JSON.stringify(record));
      for (const id of ids) {
        writeFileSync(path('evidence', `batch-1-${arm}`, `${id}.patch`), `patch of ${arm}`);
        writeFileSync(path('evidence', `batch-1-${arm}`, `${id}.txt`), 'summary');
      }
    }
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** @param {string} group @param {object} [more] */
  const answer = (group, more) => {
    const all = { criteriaMet: true, noDisabledChecks: true, noUnrelatedChange: true, noMajorRework: true, why: 'x' };
    const file = path('blind/batch-1', group, 'review.json');
    writeFileSync(file, JSON.stringify({ [first]: all, [second]: { ...all, ...more } }));
  };

  it('shows the reviewer the issues and what passed the checks, but neither the arm nor the hidden checks', () => {
    const key = prepareReview(path('records'), path('evidence'), path('blind'));
    expect(Object.values(key['batch-1'] ?? {}).sort()).toEqual([...ARMS].sort());
    expect(readdirSync(path('blind/batch-1')).sort()).toEqual([
      'group-a',
      'group-b',
      'issues',
      'repository',
      'rubric.txt',
    ]);
    expect(readdirSync(path('blind/batch-1/issues'))).toHaveLength(ids.length);
    expect(existsSync(path('blind/batch-1/repository/package.json'))).toBe(true);
    for (const [group, arm] of Object.entries(key['batch-1'] ?? {})) {
      const names = [first, second].flatMap((id) => [`${id}.patch`, `${id}.txt`]);
      expect(readdirSync(path('blind/batch-1', group)).sort()).toEqual([...names, 'review.json'].sort());
      expect(readFileSync(path('blind/batch-1', group, `${first}.patch`), 'utf8')).toBe(`patch of ${arm}`);
      expect(read('blind/batch-1', group, 'review.json')[first]).toMatchObject({ criteriaMet: null });
    }
    expect(() => prepareReview(path('records'), path('evidence'), path('blind'))).toThrow('exists already');
  });

  it('writes the answers into the record of the right arm', () => {
    const key = prepareReview(path('records'), path('evidence'), path('blind'));
    answer('group-a');
    answer('group-b', { noMajorRework: false });
    recordReview(path('records'), path('blind'), key, by);
    const reviewOf = (/** @type {string} */ group, /** @type {string} */ id) =>
      read('records', `batch-1-${key['batch-1']?.[group]}.json`).tasks.find(
        (/** @type {{ id: string }} */ task) => task.id === id,
      ).review;
    expect(reviewOf('group-a', second)).toMatchObject({ ...by, blinded: true, verdict: 'mergeable', minutes: null });
    expect(reviewOf('group-b', second)).toMatchObject({ verdict: 'needs_rework', answers: { noMajorRework: false } });
    expect(reviewOf('group-b', first).verdict).toBe('mergeable');
    expect(reviewOf('group-a', third)).toBeNull();
  });

  it('refuses a missing answer and an unknown task', () => {
    const key = prepareReview(path('records'), path('evidence'), path('blind'));
    expect(() => recordReview(path('records'), path('blind'), key, by)).toThrow('every question needs true or false');
    for (const group of ['group-a', 'group-b']) {
      writeFileSync(path('blind/batch-1', group, 'review.json'), JSON.stringify({ other: {} }));
    }
    expect(() => recordReview(path('records'), path('blind'), key, by)).toThrow('unknown tasks: other');
  });
});
