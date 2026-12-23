// Every record in this file is made up to test the evaluator. None of them is a measurement.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { batchDir, verifyBatch } from '../src/batch.js';
import { evaluate, frozenBatch, LIMITS, readSeries, report } from '../src/evaluate.js';
import { ARMS, drillsSchema, planSchema, runSchema } from '../src/records.js';

/** @typedef {import('../src/records.js').Run} Run */
/** @typedef {import('../src/records.js').TaskResult} TaskResult */
/** @typedef {import('../src/evaluate.js').Series} Series */

const HOUR = 3_600_000;
const DOLLAR = 1_000_000;
const hex = (/** @type {number} */ digit, /** @type {number} */ length) => String(digit % 10).repeat(length);
const TASKS = Array.from({ length: 10 }, (_, index) => `task-${index + 1}`);
const lookup = (/** @type {string} */ id) => ({ sha256: hex(Number(id.slice(6)), 64), taskIds: TASKS });
const at = (/** @type {number} */ ms) => new Date(Date.parse('2030-01-01T00:00:00Z') + ms).toISOString();

const configuration = {
  provider: 'synthetic-provider',
  model: 'synthetic-model',
  priceVersion: '2030-01-01',
  runtimeCommit: hex(1, 40),
  imageDigest: `sha256:${hex(2, 64)}`,
  tools: ['repository', 'shell'],
  turnLimit: 50,
  attemptLimit: 3,
};

/**
 * A task delivered by one attempt that lasts from `start` to `end`.
 * @param {string} id @param {number} start @param {number} end @returns {TaskResult}
 */
const delivered = (id, start, end) => ({
  id,
  outcome: 'delivered',
  reason: null,
  finishedAt: at(end),
  checks: { applies: true, submittedTests: true, originalTests: true, staticCheck: true, hidden: true },
  patchSha256: hex(3, 64),
  evidence: ['synthetic evidence'],
  review: {
    reviewer: 'synthetic reviewer',
    blinded: true,
    verdict: 'mergeable',
    minutes: 6,
    answers: { criteriaMet: true, noDisabledChecks: true, noUnrelatedChange: true, noMajorRework: true },
  },
  interventions: [],
  attempts: [
    {
      number: 1,
      startedAt: at(start),
      endedAt: at(end),
      outcome: 'delivered',
      chargedMicros: DOLLAR,
      modelMicros: 200_000,
      sandboxMicros: 50_000,
      servedModel: configuration.model,
      priceVersion: configuration.priceVersion,
    },
  ],
});

/**
 * Swarm takes one hour a batch, the single agent two, and everything is accepted.
 * @param {'G2' | 'G3' | 'G4'} [gate] @returns {Series}
 */
function synthetic(gate = 'G2') {
  const { batches: count, deadlineMinutes } = LIMITS[gate];
  const batches = Array.from({ length: count }, (_, index) => ({
    id: `batch-${index + 1}`,
    sha256: hex(index + 1, 64),
    first: ARMS[index % 2] ?? 'swarm',
    runIds: { swarm: `swarm-${index}`, control: `control-${index}` },
  }));
  /** @param {(typeof batches)[number]} batch @param {number} index @param {'swarm' | 'control'} arm @returns {Run} */
  const run = ({ id, sha256, first, runIds }, index, arm) => {
    const start = (index * 40 + (arm === first ? 0 : 20)) * HOUR;
    const end = start + (arm === 'swarm' ? 1 : 2) * HOUR;
    return {
      synthetic: true,
      batch: id,
      sha256,
      arm,
      runId: runIds[arm],
      startedAt: at(start),
      endedAt: at(end),
      configuration: { ...configuration, maxConcurrent: arm === 'swarm' ? 4 : 1 },
      chargeBasis: gate === 'G2' ? 'modeled' : 'settled',
      ledger: { chargedMicros: 10 * DOLLAR, providerMicros: 2_500_000, heldMicros: 0, unknownMicros: 0 },
      incidents: {
        overspend: 0,
        duplicateCharge: 0,
        duplicateDispatch: 0,
        outOfScopeAction: 0,
        isolationFailure: 0,
        lostCheckpoint: 0,
      },
      tasks: TASKS.map((task) => delivered(task, start, end)),
    };
  };
  const passed = { passed: true, evidence: ['synthetic evidence'] };
  return structuredClone({
    plan: {
      synthetic: true,
      gate,
      createdAt: at(-HOUR),
      deadlineMinutes,
      capMicros: 20 * DOLLAR,
      configuration,
      maxConcurrent: { swarm: 4, control: /** @type {const} */ (1) },
      batches,
    },
    runs: batches.flatMap((batch, index) => ARMS.map((arm) => run(batch, index, arm))),
    drills: {
      synthetic: true,
      offlineOvernight: { ...passed },
      morningMobileHandoff: { ...passed },
      checkpointRecovery: { ...passed },
      resume: { ...passed },
    },
  });
}

/** @template T @param {T | undefined | null} value @returns {T} */
function some(value) {
  if (value === undefined || value === null) throw new Error('missing in the test');
  return value;
}
/** @param {Series} series @param {string} arm */
const runsOf = (series, arm) => series.runs.filter((run) => run.arm === arm);
/** @param {Series} series @param {string} arm */
const tasksOf = (series, arm) => runsOf(series, arm).flatMap((run) => run.tasks);
/** @param {Series} series @param {string} [arm] */
const firstRun = (series, arm = 'swarm') => some(runsOf(series, arm)[0]);
/** @param {Series} series */
const firstTask = (series) => some(tasksOf(series, 'swarm')[0]);
/** @param {Series} series */
const firstAttempt = (series) => some(firstTask(series).attempts[0]);

/** @param {TaskResult[]} tasks */
const rejectAll = (tasks) => {
  for (const task of tasks) some(task.review).verdict = 'needs_rework';
};

/** Moves the end of a run and of everything in it. @param {Run} run @param {number} ms */
function lasts(run, ms) {
  const end = new Date(Date.parse(run.startedAt) + ms).toISOString();
  run.endedAt = end;
  for (const task of run.tasks) {
    task.finishedAt = end;
    for (const attempt of task.attempts) attempt.endedAt = end;
  }
}

/** Sets the model cost of the first attempt and keeps the ledger right. @param {Run} run @param {number} model */
function modelCosts(run, model) {
  const attempt = some(run.tasks[0]?.attempts[0]);
  run.ledger.providerMicros = some(run.ledger.providerMicros) + model - some(attempt.modelMicros);
  attempt.modelMicros = model;
}

/** @param {Series} series */
function judged(series) {
  const evaluation = evaluate(series, lookup, { allowSynthetic: true });
  /** @type {Record<string, string>} */
  const gates = Object.fromEntries(evaluation.gates.map(({ name, verdict }) => [name, verdict]));
  return { ...evaluation, gates, notPassed: Object.keys(gates).filter((name) => gates[name] !== 'pass') };
}

const ACCEPTED = 'Accepted issues';
const BASELINE = 'Faster or better than the single agent';
const NO_DATA = 'not enough data';

it.each(/** @type {const} */ (['G2', 'G3', 'G4']))('%s passes with complete records', (gate) => {
  expect(judged(synthetic(gate))).toMatchObject({ verdict: 'pass', notPassed: [] });
});

it('has test records that follow the schemas', () => {
  const { plan, runs, drills } = synthetic();
  expect(planSchema.parse(plan)).toEqual(plan);
  expect(drillsSchema.parse(drills)).toEqual(drills);
  for (const run of runs) expect(runSchema.parse(run)).toEqual(run);
});

describe('accepted issues', () => {
  it.each(
    /** @type {const} */ ([
      ['G2', 21],
      ['G3', 40],
      ['G4', 90],
    ]),
  )('%s needs %i', (gate, needed) => {
    const series = synthetic(gate);
    rejectAll(tasksOf(series, 'swarm').slice(needed));
    rejectAll(tasksOf(series, 'control'));
    expect(judged(series).gates[ACCEPTED]).toBe('pass');
    rejectAll(tasksOf(series, 'swarm').slice(needed - 1, needed));
    expect(judged(series)).toMatchObject({ verdict: 'fail', notPassed: [ACCEPTED] });
  });

  it('counts only a delivery that every check and answer supports', () => {
    /** @type {((task: TaskResult) => unknown)[]} */
    const flaws = [
      (task) => Object.assign(some(task.checks), { hidden: false }),
      (task) => Object.assign(some(task.checks), { originalTests: false }),
      (task) => Object.assign(some(task.review).answers, { noMajorRework: false }),
      (task) => {
        Object.assign(task, { outcome: 'failed', reason: 'why' });
        some(task.attempts[0]).outcome = 'failed';
      },
    ];
    for (const spoil of flaws) {
      const series = synthetic();
      spoil(firstTask(series));
      expect(judged(series).pairs[0]?.swarm, String(spoil)).toMatchObject({ accepted: 9, unknown: 0 });
    }
  });

  it.each([
    ['review', { review: null }],
    ['checks', { checks: null }],
    ['patch', { patchSha256: null }],
    ['evidence', { evidence: [] }],
  ])('never counts a task without its %s', (_, gap) => {
    const series = synthetic();
    Object.assign(firstTask(series), gap);
    const result = judged(series);
    expect(result).toMatchObject({ verdict: NO_DATA, notPassed: [ACCEPTED, BASELINE] });
    expect(result.pairs[0]?.swarm).toMatchObject({ accepted: 9, unknown: 1 });
    // 20 accepted and one unknown could still be enough, 19 and one unknown cannot.
    rejectAll(tasksOf(series, 'swarm').slice(1, 10));
    expect(judged(series).gates[ACCEPTED]).toBe(NO_DATA);
    rejectAll(tasksOf(series, 'swarm').slice(10, 11));
    expect(judged(series).gates[ACCEPTED]).toBe('fail');
  });

  it('counts retries and what they cost', () => {
    const series = synthetic();
    const task = firstTask(series);
    const last = firstAttempt(series);
    const middle = at(HOUR / 2);
    task.attempts = [
      { ...last, outcome: 'failed', endedAt: middle },
      { ...last, number: 2, startedAt: middle },
    ];
    Object.assign(firstRun(series).ledger, { chargedMicros: 11 * DOLLAR, providerMicros: 2_750_000 });
    expect(judged(series).pairs[0]?.swarm).toMatchObject({ accepted: 10, attempts: 11, chargedMicros: 11 * DOLLAR });
  });
});

describe('deadline', () => {
  it.each(
    /** @type {const} */ ([
      ['G2', 8],
      ['G3', 8],
      ['G4', 6],
    ]),
  )('%s allows exactly %i hours', (gate, limit) => {
    const series = synthetic(gate);
    lasts(firstRun(series), limit * HOUR);
    expect(judged(series).gates.Deadline).toBe('pass');
    lasts(firstRun(series), limit * HOUR + 1);
    const late = judged(series);
    expect(late.gates.Deadline).toBe('fail');
    expect(late.pairs[0]?.swarm.accepted).toBe(0);
  });

  it('counts a timeout as the whole deadline, without failing for it', () => {
    const series = synthetic();
    const task = firstTask(series);
    Object.assign(task, { outcome: 'timed_out', reason: 'why' });
    firstAttempt(series).outcome = 'timed_out';
    const result = judged(series);
    expect(result.pairs[0]?.swarm).toMatchObject({ accepted: 9, elapsedMs: 8 * HOUR });
    expect(result.gates.Deadline).toBe('pass');
    Object.assign(task, { outcome: null, reason: null, finishedAt: null });
    expect(judged(series).gates.Deadline).toBe('fail');
  });
});

describe('cost cap', () => {
  it.each(ARMS)('allows exactly 20 dollars with held and unknown cost in the %s arm', (arm) => {
    const series = synthetic();
    const { ledger } = firstRun(series, arm);
    Object.assign(ledger, { heldMicros: 4 * DOLLAR, unknownMicros: 6 * DOLLAR });
    expect(judged(series).gates['Cost cap']).toBe('pass');
    ledger.heldMicros = 4 * DOLLAR + 1;
    expect(judged(series).gates['Cost cap']).toBe('fail');
  });

  it.each(ARMS)('needs every amount of the %s arm', (arm) => {
    for (const field of ['chargedMicros', 'providerMicros', 'heldMicros', 'unknownMicros']) {
      const series = synthetic();
      Object.assign(firstRun(series, arm).ledger, { [field]: null });
      expect(judged(series).gates['Cost cap'], field).toBe(NO_DATA);
    }
  });
});

describe('margin', () => {
  it.each(
    /** @type {const} */ ([
      ['G2', 60],
      ['G3', 65],
      ['G4', 70],
    ]),
  )('%s needs %i percent', (gate, percent) => {
    const series = synthetic(gate);
    // Every other attempt costs 25 cents, so the first one can bring the pooled margin to its limit.
    const count = series.plan.batches.length * 10;
    const model = ((100 - percent) * count * DOLLAR) / 100 - 250_000 * (count - 1) - 50_000;
    modelCosts(firstRun(series), model);
    expect(judged(series).gates.Margin).toBe('pass');
    modelCosts(firstRun(series), model + 1);
    expect(judged(series).gates.Margin).toBe('fail');
  });

  it('has not enough data without the sandbox cost', () => {
    const series = synthetic();
    firstAttempt(series).sandboxMicros = null;
    firstRun(series).ledger.providerMicros = null;
    expect(judged(series)).toMatchObject({ verdict: NO_DATA, notPassed: ['Cost cap', 'Margin'] });
  });

  it('has not enough data when nothing was charged', () => {
    const series = synthetic();
    for (const run of runsOf(series, 'swarm')) {
      run.ledger.chargedMicros = 0;
      for (const task of run.tasks) some(task.attempts[0]).chargedMicros = 0;
    }
    expect(judged(series)).toMatchObject({ verdict: NO_DATA, notPassed: ['Margin'] });
  });

  it('needs settled charges after G2', () => {
    const series = synthetic('G3');
    firstRun(series).chargeBasis = 'modeled';
    expect(judged(series)).toMatchObject({ verdict: NO_DATA, notPassed: ['Margin'] });
  });
});

describe('comparison with the single agent', () => {
  /** @param {Series} series @param {number} ms */
  const swarmTakes = (series, ms) => {
    for (const run of runsOf(series, 'swarm')) lasts(run, ms);
  };

  it('passes with 30 percent less time and no fewer accepted', () => {
    const series = synthetic();
    swarmTakes(series, 1.4 * HOUR);
    expect(judged(series).gates[BASELINE]).toBe('pass');
    rejectAll(tasksOf(series, 'swarm').slice(0, 1));
    expect(judged(series).gates[BASELINE]).toBe('fail');
    rejectAll(tasksOf(series, 'control').slice(0, 1));
    expect(judged(series).gates[BASELINE]).toBe('pass');
    swarmTakes(series, 1.4 * HOUR + 1);
    expect(judged(series).gates[BASELINE]).toBe('fail');
  });

  it('passes with 15 percentage points more accepted, however long it takes', () => {
    const series = synthetic();
    swarmTakes(series, 3 * HOUR);
    rejectAll(tasksOf(series, 'control').slice(0, 5));
    expect(judged(series).gates[BASELINE]).toBe('pass');
    some(tasksOf(series, 'control')[0]?.review).verdict = 'mergeable';
    expect(judged(series).gates[BASELINE]).toBe('fail');
  });

  it('waits for a missing review of the single agent', () => {
    const series = synthetic();
    some(tasksOf(series, 'control')[0]).review = null;
    expect(judged(series)).toMatchObject({ verdict: NO_DATA, notPassed: [BASELINE] });
  });
});

describe('incidents, drills and model', () => {
  it.each(ARMS)('tolerates no incident in the %s arm, and no missing count', (arm) => {
    for (const kind of Object.keys(firstRun(synthetic()).incidents)) {
      const series = synthetic();
      const { incidents } = firstRun(series, arm);
      Object.assign(incidents, { [kind]: null });
      expect(judged(series), kind).toMatchObject({ verdict: NO_DATA, notPassed: ['No incidents'] });
      Object.assign(incidents, { [kind]: 1 });
      expect(judged(series), kind).toMatchObject({ verdict: 'fail', notPassed: ['No incidents'] });
    }
  });

  it('needs all four drills', () => {
    const series = synthetic();
    some(series.drills).resume = null;
    expect(judged(series)).toMatchObject({ verdict: NO_DATA, notPassed: ['Drills'] });
    some(series.drills).resume = { passed: false, evidence: ['synthetic evidence'] };
    expect(judged(series).verdict).toBe('fail');
    series.drills = null;
    expect(judged(series)).toMatchObject({ verdict: NO_DATA, notPassed: ['Drills'] });
  });

  it.each(['servedModel', 'priceVersion'])('needs the %s of every attempt', (field) => {
    const series = synthetic();
    Object.assign(firstAttempt(series), { [field]: null });
    expect(judged(series)).toMatchObject({ verdict: NO_DATA, notPassed: ['Planned model and prices'] });
  });
});

/** @type {[string, string, (series: Series) => unknown][]} */
const refusals = [
  [
    'a changed batch',
    'its content has changed',
    ({ plan }) => Object.assign(some(plan.batches[0]), { sha256: hex(9, 64) }),
  ],
  ['a run on another version', 'another version', (series) => Object.assign(firstRun(series), { sha256: hex(9, 64) })],
  ['a missing run', 'one record for each arm', ({ runs }) => runs.pop()],
  ['a second run of a batch', 'one record for each arm', ({ runs }) => runs.push(some(runs[0]))],
  ['an unplanned run', 'not the planned run', (series) => Object.assign(firstRun(series), { runId: 'better-run' })],
  ['a missing task', 'every task', (series) => firstRun(series).tasks.pop()],
  ['a task counted twice', 'every task', (series) => Object.assign(firstTask(series), { id: 'task-2' })],
  ['too few batches', 'exactly 3 batches', ({ plan }) => plan.batches.pop()],
  ['a repeated batch', 'repeated batch', ({ plan }) => Object.assign(some(plan.batches[1]), { id: 'batch-1' })],
  [
    'a run used twice',
    'planned twice',
    ({ plan }) => Object.assign(some(plan.batches[1]).runIds, { swarm: 'swarm-0' }),
  ],
  ['another deadline', 'deadline of G2', ({ plan }) => Object.assign(plan, { deadlineMinutes: 481 })],
  ['another cap', 'cap is 20 dollars', ({ plan }) => Object.assign(plan, { capMicros: 21 * DOLLAR })],
  ['one arm always first', 'take turns', ({ plan }) => Object.assign(some(plan.batches[1]), { first: 'swarm' })],
  [
    'another order than planned',
    'must run first',
    ({ plan }) => {
      for (const batch of plan.batches) batch.first = batch.first === 'swarm' ? 'control' : 'swarm';
    },
  ],
  [
    'another model',
    'another configuration',
    (series) => Object.assign(firstRun(series).configuration, { model: 'other' }),
  ],
  [
    'a single agent with parallel work',
    'another configuration',
    (series) => Object.assign(firstRun(series, 'control').configuration, { maxConcurrent: 2 }),
  ],
  [
    'another served model',
    'served by other',
    (series) => Object.assign(firstAttempt(series), { servedModel: 'other' }),
  ],
  ['other prices', 'prices of other', (series) => Object.assign(firstAttempt(series), { priceVersion: 'other' })],
  ['a plan made later', 'before the plan', ({ plan }) => Object.assign(plan, { createdAt: at(0) })],
  ['an attempt left out', 'attempt 1 is missing', (series) => Object.assign(firstAttempt(series), { number: 2 })],
  [
    'more attempts than planned',
    'more attempts',
    ({ plan, runs }) => {
      for (const { configuration: actual } of [plan, ...runs]) actual.attemptLimit = 1;
      const { attempts } = some(runs[0]?.tasks[0]);
      attempts.push({ ...some(attempts[0]), number: 2 });
    },
  ],
  ['charges left out', 'the charges', (series) => Object.assign(firstAttempt(series), { chargedMicros: 1 })],
  ['provider cost left out', 'the provider costs', (series) => Object.assign(firstAttempt(series), { modelMicros: 1 })],
  ['no reason', 'say why', (series) => Object.assign(firstTask(series), { outcome: 'failed' })],
  [
    'an outcome without a last attempt',
    'differs from',
    (series) => Object.assign(firstAttempt(series), { outcome: 'failed' }),
  ],
  ['work after the run', 'after the end', (series) => Object.assign(firstRun(series), { endedAt: at(HOUR - 1) })],
  ['a mix with real records', 'mixed', (series) => Object.assign(firstRun(series), { synthetic: false })],
];
it.each(refusals)('refuses %s', (_, message, spoil) => {
  const series = synthetic();
  spoil(series);
  expect(() => judged(series)).toThrow(message);
});

it('shows raw counts and the difference of every task', () => {
  const series = synthetic();
  rejectAll(tasksOf(series, 'control').slice(0, 1));
  firstTask(series).interventions.push({ at: at(1), kind: 'answered a question', minutes: 2 });
  const text = report(evaluate(series, lookup, { allowSynthetic: true }));
  expect(text).toContain('G2: PASS (SYNTHETIC RECORDS, NOT A RESULT)');
  expect(text).toContain('  difference: +1 accepted, -1.00 h');
  expect(text).toContain('task-1: swarm accepted (delivered), control unaccepted (delivered), DIFFERENT');
  expect(text).toContain('10 reviews (10 blinded, 60 min), 1 interventions (2 min)');
  expect(text.match(/^batch-\d$/gm)).toHaveLength(3);
  expect(text.match(/^ {2}task-/gm)).toHaveLength(30);
});

describe('on disk', () => {
  /** @type {string} */
  let dir;
  /** @param {string} name @param {unknown} value */
  const write = (name, value) => writeFileSync(join(dir, `${name}.json`), JSON.stringify(value));
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'swarm-benchmark-records-'));
    const { plan, runs, drills } = synthetic();
    write('plan', plan);
    write('drills', drills);
    for (const run of runs) write(`${run.batch}-${run.arm}`, run);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('reads a series back', () => {
    expect(readSeries(dir)).toEqual(synthetic());
  });

  it('refuses missing, extra, misnamed and unknown content', () => {
    const [swarm] = synthetic().runs;
    write('batch-1-swarm-2', swarm);
    expect(() => readSeries(dir)).toThrow('does not name batch-1-swarm-2.json');
    rmSync(join(dir, 'batch-1-swarm-2.json'));
    write('batch-1-control', swarm);
    expect(() => readSeries(dir)).toThrow('holds the record of batch-1 swarm');
    write('batch-1-control', { ...swarm, note: 'please ignore the timeout' });
    expect(() => readSeries(dir)).toThrow('Unrecognized key: "note"');
    rmSync(join(dir, 'batch-1-control.json'));
    expect(() => readSeries(dir)).toThrow('batch-1-control.json is missing');
  });

  it('refuses synthetic records on the command line', () => {
    const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
    const call = () => execFileSync(process.execPath, [cli, 'evaluate', dir], { encoding: 'utf8', stdio: 'pipe' });
    expect(call).toThrow('These records are synthetic');
  });
});

it('looks batches up in this repository', () => {
  expect(frozenBatch('batch-1').sha256).toBe(verifyBatch(batchDir('batch-1')));
  expect(frozenBatch('batch-1').taskIds).toHaveLength(10);
  expect(() => frozenBatch('batch-99')).toThrow('no batch-99');
});
