// Every record in this file is made up to test the evaluator. None of them is a measurement.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { batchDir, verifyBatch } from '../src/batch.js';
import { CAP_MICROS, evaluate, frozenBatch, LIMITS, readSeries, report } from '../src/evaluate.js';
import { ARMS, drillsSchema, planSchema, runSchema } from '../src/records.js';

/** @typedef {import('../src/records.js').Run} Run */
/** @typedef {import('../src/records.js').TaskResult} TaskResult */
/** @typedef {import('../src/evaluate.js').Series} Series */

const HOUR = 3_600_000;
const MINUTE = 60_000;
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
    kind: 'person',
    blinded: true,
    verdict: 'mergeable',
    minutes: 6,
    answers: { criteriaMet: true, noDisabledChecks: true, noUnrelatedChange: true, noMajorRework: true },
  },
  interventions: [],
  attempts: [
    {
      number: 1,
      counted: true,
      startedAt: at(start),
      endedAt: at(end),
      pauses: [],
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
 * Swarm takes one hour a batch with four agents, the single agent two, and everything is accepted.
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
    const atOnce = arm === 'swarm' ? 4 : 1;
    const each = arm === 'swarm' ? HOUR / 3 : HOUR / 5;
    const end = start + Math.ceil(TASKS.length / atOnce) * each;
    return {
      synthetic: true,
      batch: id,
      sha256,
      arm,
      runId: runIds[arm],
      startedAt: at(start),
      endedAt: at(end),
      configuration: { ...configuration, maxConcurrent: atOnce, capMicros: CAP_MICROS, deadlineMinutes },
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
      tasks: TASKS.map((task, position) => {
        const begin = start + Math.floor(position / atOnce) * each;
        return delivered(task, begin, begin + each);
      }),
    };
  };
  const passed = { passed: true, evidence: ['synthetic evidence'] };
  return structuredClone({
    plan: {
      synthetic: true,
      gate,
      createdAt: at(-HOUR),
      deadlineMinutes,
      capMicros: CAP_MICROS,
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

/** Stretches a run and everything in it. @param {Run} run @param {number} ms */
function lasts(run, ms) {
  const start = Date.parse(run.startedAt);
  const length = Date.parse(run.endedAt) - start;
  const move = (/** @type {string} */ time) =>
    new Date(start + Math.floor(((Date.parse(time) - start) * ms) / length)).toISOString();
  run.endedAt = move(run.endedAt);
  for (const task of run.tasks) {
    task.finishedAt = move(some(task.finishedAt));
    for (const attempt of task.attempts) {
      attempt.startedAt = move(attempt.startedAt);
      attempt.endedAt = move(attempt.endedAt);
    }
  }
}

/** Moves a whole run in time. @param {Run} run @param {number} ms */
function shift(run, ms) {
  const move = (/** @type {string} */ time) => new Date(Date.parse(time) + ms).toISOString();
  for (const part of [run, ...run.tasks.flatMap((task) => task.attempts)]) {
    Object.assign(part, { startedAt: move(part.startedAt), endedAt: move(part.endedAt) });
  }
  for (const task of run.tasks) task.finishedAt = move(some(task.finishedAt));
}

/** @param {Run} run @param {number} ms After the start of the run. */
const after = (run, ms) => new Date(Date.parse(run.startedAt) + ms).toISOString();

/** The run stops before these tasks and nothing is charged for them. @param {Run} run @param {TaskResult[]} tasks @param {TaskResult['outcome']} outcome */
function neverStarted(run, tasks, outcome) {
  for (const task of tasks) {
    const cost = task.attempts.length;
    run.ledger.chargedMicros = some(run.ledger.chargedMicros) - cost * DOLLAR;
    run.ledger.providerMicros = some(run.ledger.providerMicros) - cost * 250_000;
    Object.assign(task, { outcome, attempts: [], checks: null, patchSha256: null, review: null });
    Object.assign(task, { reason: outcome && 'why', finishedAt: outcome && run.endedAt });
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
  const details = Object.fromEntries(evaluation.gates.map(({ name, detail }) => [name, detail]));
  return { ...evaluation, gates, details, notPassed: Object.keys(gates).filter((name) => gates[name] !== 'pass') };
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
    const middle = at(HOUR / 6);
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
    // The last two tasks of ten ended with the run.
    expect(late.pairs[0]?.swarm.accepted).toBe(8);
  });

  it('gives the Swarm five minutes to clean up after a timeout, but not to deliver', () => {
    const series = synthetic();
    const run = firstRun(series);
    lasts(run, 8 * HOUR);
    const last = some(run.tasks[9]);
    Object.assign(last, { outcome: 'timed_out', reason: 'why' });
    some(last.attempts[0]).outcome = 'timed_out';
    for (const control of runsOf(series, 'control')) lasts(control, 8 * HOUR);
    rejectAll(tasksOf(series, 'control').slice(0, 1));
    const endsAt = (/** @type {number} */ ms) => {
      run.endedAt = after(run, ms);
      last.finishedAt = run.endedAt;
      some(last.attempts[0]).endedAt = run.endedAt;
      return judged(series);
    };
    const clean = endsAt(8 * HOUR + 5 * MINUTE);
    expect(clean).toMatchObject({ verdict: 'pass', notPassed: [] });
    expect(clean.pairs[0]?.swarm).toMatchObject({ accepted: 9, elapsedMs: 8 * HOUR });
    expect(endsAt(8 * HOUR + 5 * MINUTE + 1)).toMatchObject({ verdict: 'fail', notPassed: ['Deadline'] });
  });

  it('does not fail for a single agent that overruns', () => {
    const series = synthetic();
    const control = firstRun(series, 'control');
    lasts(control, 10 * HOUR);
    const result = judged(series);
    expect(result).toMatchObject({ verdict: 'pass', notPassed: [] });
    // Eight tasks of one hour each were in time, and the time stops at the deadline.
    expect(result.pairs[0]?.control).toMatchObject({ accepted: 8, elapsedMs: 8 * HOUR });
  });

  it.each(/** @type {const} */ ([null, 'timed_out']))(
    'takes a task the single agent never reached (%s) as unaccepted',
    (outcome) => {
      const series = synthetic();
      const control = firstRun(series, 'control');
      lasts(control, 8 * HOUR + 3000);
      neverStarted(control, control.tasks.slice(9), outcome);
      const result = judged(series);
      expect(result).toMatchObject({ verdict: 'pass', notPassed: [] });
      expect(result.pairs[0]?.control).toMatchObject({ accepted: 9, unknown: 0, elapsedMs: 8 * HOUR });
    },
  );

  it('fails for a task without an outcome and counts the whole deadline', () => {
    const series = synthetic();
    Object.assign(firstTask(series), { outcome: null, finishedAt: null });
    firstAttempt(series).outcome = 'failed';
    const result = judged(series);
    expect(result.pairs[0]?.swarm).toMatchObject({ accepted: 9, elapsedMs: 8 * HOUR });
    expect(result.gates.Deadline).toBe('fail');
  });

  it.each(ARMS)('refuses a timeout before the deadline in the %s arm', (arm) => {
    const series = synthetic();
    const run = firstRun(series, arm);
    lasts(run, 8 * HOUR);
    const last = some(run.tasks[9]);
    Object.assign(last, { outcome: 'timed_out', reason: 'run limit of two hours' });
    some(last.attempts[0]).outcome = 'timed_out';
    expect(judged(series).gates.Deadline).toBe('pass');
    some(last.attempts[0]).endedAt = after(run, 8 * HOUR - 1);
    last.finishedAt = after(run, 8 * HOUR - 1);
    expect(() => judged(series)).toThrow(`batch-1 ${arm} task-10 timed out before the deadline`);
  });
});

describe('cost cap', () => {
  it.each(ARMS)('allows a third of 20 dollars as cost, held and unknown cost included, in the %s arm', (arm) => {
    const series = synthetic();
    const { ledger } = firstRun(series, arm);
    Object.assign(ledger, { heldMicros: DOLLAR, unknownMicros: CAP_MICROS - 3_500_000 });
    expect(judged(series).gates['Cost cap']).toBe('pass');
    ledger.heldMicros = DOLLAR + 1;
    expect(judged(series).gates['Cost cap']).toBe('fail');
  });

  it.each(ARMS)('allows 20 dollars as price in the %s arm', (arm) => {
    const series = synthetic();
    const run = firstRun(series, arm);
    some(run.tasks[0]?.attempts[0]).chargedMicros = 11 * DOLLAR;
    run.ledger.chargedMicros = 20 * DOLLAR;
    expect(judged(series).gates['Cost cap']).toBe('pass');
    some(run.tasks[0]?.attempts[0]).chargedMicros = 11 * DOLLAR + 1;
    run.ledger.chargedMicros = 20 * DOLLAR + 1;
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

  it('counts what was still held at the end as cost', () => {
    const series = synthetic();
    // 30 dollars were charged and 7.50 spent, so 4.50 more leave exactly 60 percent.
    for (const run of runsOf(series, 'swarm')) run.ledger.heldMicros = 1_500_000;
    const { ledger } = firstRun(series);
    expect(judged(series)).toMatchObject({ verdict: 'pass', notPassed: [] });
    ledger.heldMicros = 1_500_001;
    expect(judged(series)).toMatchObject({ verdict: 'fail', notPassed: ['Margin'] });
    ledger.heldMicros = null;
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

  it.each(
    /** @type {const} */ ([
      ['failed', 110 * MINUTE, 5.5 * HOUR],
      ['cancelled', HOUR, 24 * HOUR],
    ]),
  )('gains nothing when slow tasks end as %s', (outcome, end, elapsed) => {
    const series = synthetic();
    for (const run of series.runs) rejectAll(run.tasks.slice(7));
    for (const run of runsOf(series, 'swarm')) {
      run.endedAt = after(run, end);
      for (const task of run.tasks.slice(7)) {
        Object.assign(task, { outcome, reason: 'why', finishedAt: run.endedAt });
        Object.assign(some(task.attempts[0]), { outcome, endedAt: run.endedAt });
      }
    }
    const result = judged(series);
    expect(result).toMatchObject({ verdict: 'fail', notPassed: [BASELINE] });
    expect(result.pairs.reduce((sum, { swarm }) => sum + swarm.elapsedMs, 0)).toBe(elapsed);
  });

  it('waits for a missing review of the single agent', () => {
    const series = synthetic();
    some(tasksOf(series, 'control')[0]).review = null;
    expect(judged(series)).toMatchObject({ verdict: NO_DATA, notPassed: [BASELINE] });
  });
});

describe('a single agent that was not really run', () => {
  /** @param {Series} series @param {number} ms */
  const breakControls = (series, ms, /** @type {TaskResult['outcome']} */ outcome = 'failed') => {
    for (const run of runsOf(series, 'control')) {
      lasts(run, ms);
      neverStarted(run, run.tasks, outcome);
    }
  };

  it.each(/** @type {const} */ (['failed', 'cancelled']))('is missing data when every task %s at once', (outcome) => {
    const series = synthetic();
    breakControls(series, 0, outcome);
    for (const run of runsOf(series, 'swarm')) lasts(run, 7 * HOUR);
    const result = judged(series);
    expect(result).toMatchObject({ verdict: NO_DATA, notPassed: [BASELINE] });
    expect(result.details[BASELINE]).toContain('batch-1: 10 tasks of the single agent are missing data');
  });

  it('is missing data in a single batch, and when it idled until the deadline', () => {
    const series = synthetic();
    const run = firstRun(series, 'control');
    neverStarted(run, run.tasks, 'failed');
    expect(judged(series)).toMatchObject({ verdict: NO_DATA, notPassed: [BASELINE] });
    const idle = synthetic();
    breakControls(idle, 8 * HOUR, 'timed_out');
    expect(judged(idle)).toMatchObject({ verdict: NO_DATA, notPassed: [BASELINE] });
  });

  it('is missing data when attempts never got an answer', () => {
    const series = synthetic();
    const run = firstRun(series, 'control');
    for (const task of run.tasks) {
      Object.assign(task, { outcome: 'failed', reason: 'provider was down' });
      Object.assign(some(task.attempts[0]), { outcome: 'failed', chargedMicros: 0, modelMicros: 0 });
    }
    Object.assign(run.ledger, { chargedMicros: 0, providerMicros: 500_000 });
    expect(judged(series)).toMatchObject({ verdict: NO_DATA, notPassed: [BASELINE] });
  });

  /**
   * The provider broke off every attempt at these tasks before it reported a cost.
   * @param {Run} run @param {TaskResult[]} tasks
   */
  const breakStreams = (run, tasks) => {
    for (const task of tasks) {
      Object.assign(task, { outcome: 'failed', reason: 'provider stream broke', checks: null, review: null });
      Object.assign(some(task.attempts[0]), { outcome: 'failed', chargedMicros: null, modelMicros: null });
    }
    const { ledger } = run;
    ledger.chargedMicros = some(ledger.chargedMicros) - tasks.length * DOLLAR;
    ledger.unknownMicros = tasks.length * 100_000;
  };

  it.each([1, 3])('is missing data when the cost of its attempts is unknown in %i batches', (batches) => {
    const series = synthetic();
    for (const run of runsOf(series, 'swarm')) lasts(run, 3 * HOUR);
    for (const run of runsOf(series, 'control').slice(0, batches)) breakStreams(run, run.tasks);
    expect(judged(series)).toMatchObject({ verdict: NO_DATA, notPassed: [BASELINE] });
  });

  it('is missing data when one attempt has an unknown cost, also after one that worked', () => {
    const series = synthetic();
    const run = firstRun(series, 'control');
    const task = some(run.tasks[0]);
    const attempt = some(task.attempts[0]);
    breakStreams(run, [task]);
    expect(judged(series).pairs[0]?.control).toMatchObject({ accepted: 9, unknown: 1 });
    const middle = after(run, HOUR / 10);
    task.attempts = [
      {
        ...attempt,
        endedAt: middle,
        chargedMicros: DOLLAR,
        modelMicros: 200_000,
        sandboxMicros: 0,
      },
      { ...attempt, number: 2, startedAt: middle },
    ];
    run.ledger.chargedMicros = 10 * DOLLAR;
    expect(judged(series)).toMatchObject({ verdict: NO_DATA, notPassed: [BASELINE] });
  });

  it('is a fair result when the deadline cut off a call of unknown cost', () => {
    const series = synthetic();
    const run = firstRun(series, 'control');
    lasts(run, 8 * HOUR);
    breakStreams(run, run.tasks.slice(9));
    expect(judged(series)).toMatchObject({ verdict: 'pass', notPassed: [] });
    some(run.tasks[9]?.attempts[0]).endedAt = after(run, 8 * HOUR - 1);
    expect(judged(series)).toMatchObject({ verdict: NO_DATA, notPassed: [BASELINE] });
  });

  it.each(['deadline', 'cap'])('is missing data for an outage long before the %s', (limit) => {
    const series = synthetic();
    const run = firstRun(series, 'control');
    if (limit === 'deadline') lasts(run, 8 * HOUR);
    const [task, last] = [some(run.tasks[1]), some(run.tasks[9]?.attempts[0])];
    Object.assign(task, { outcome: 'failed', reason: 'provider was down' });
    Object.assign(some(task.attempts[0]), { outcome: 'failed', chargedMicros: 0, modelMicros: 0 });
    Object.assign(run.ledger, { chargedMicros: 9 * DOLLAR, providerMicros: 2_300_000 });
    if (limit === 'cap') {
      last.modelMicros = CAP_MICROS - 2_100_000;
      run.ledger.providerMicros = CAP_MICROS;
    }
    const result = judged(series);
    expect(result).toMatchObject({ verdict: NO_DATA, notPassed: [BASELINE] });
    expect(result.pairs[0]?.control).toMatchObject({ accepted: 9, unknown: 1 });
  });

  it.each(/** @type {const} */ ([null, 'cancelled', 'failed']))(
    'is missing data when it was broken off half way (%s)',
    (outcome) => {
      const series = synthetic();
      const run = firstRun(series, 'control');
      neverStarted(run, run.tasks.slice(5), outcome);
      const result = judged(series);
      expect(result).toMatchObject({ verdict: NO_DATA, notPassed: [BASELINE] });
      expect(result.pairs[0]?.control).toMatchObject({ accepted: 5, unknown: 5, untried: 5 });
    },
  );

  it('is a fair result when the cap stopped it', () => {
    const series = synthetic();
    const run = firstRun(series, 'control');
    neverStarted(run, run.tasks.slice(9), 'failed');
    // Nine attempts were paid, and one more like them would just fit in.
    run.ledger.heldMicros = CAP_MICROS - 10 * 250_000;
    expect(judged(series).gates[BASELINE]).toBe(NO_DATA);
    run.ledger.heldMicros += 1;
    expect(judged(series)).toMatchObject({ verdict: 'pass', notPassed: [] });
  });

  it('still fails a Swarm that no missing result could save', () => {
    const series = synthetic();
    breakControls(series, HOUR);
    for (const run of runsOf(series, 'swarm')) lasts(run, 5.6 * HOUR);
    expect(judged(series).gates[BASELINE]).toBe(NO_DATA);
    rejectAll(tasksOf(series, 'swarm').slice(0, 26));
    expect(judged(series).gates[BASELINE]).toBe(NO_DATA);
    for (const run of runsOf(series, 'swarm')) lasts(run, 5.6 * HOUR + 1);
    expect(judged(series).gates[BASELINE]).toBe('fail');
  });
});

it('does not count a parked attempt as work', () => {
  const series = synthetic();
  const run = firstRun(series, 'control');
  const [first, second] = run.tasks.map((task) => some(task.attempts[0]));
  // The first task waits while the second one is done, and ends afterwards.
  some(first).endedAt = some(second).endedAt;
  some(run.tasks[0]).finishedAt = some(second).endedAt;
  expect(() => judged(series)).toThrow('batch-1 control worked on more than 1 at once');
  some(first).pauses = [{ startedAt: some(second).startedAt, endedAt: some(second).endedAt }];
  expect(judged(series).verdict).toBe('pass');
  some(first).pauses = [{ startedAt: some(second).endedAt, endedAt: some(second).startedAt }];
  expect(() => judged(series)).toThrow('pauses of attempt 1 are not in order');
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

  it('needs no model or prices for an attempt that ended before it reached the model', () => {
    const series = synthetic();
    const task = firstTask(series);
    const last = firstAttempt(series);
    const nothing = {
      chargedMicros: 0,
      modelMicros: 0,
      sandboxMicros: 0,
      servedModel: null,
      priceVersion: null,
    };
    /** @type {TaskResult['attempts'][number]} */
    const first = {
      ...last,
      ...nothing,
      outcome: 'failed',
      endedAt: last.startedAt,
    };
    task.attempts = [first, { ...last, number: 2 }];
    expect(judged(series)).toMatchObject({ verdict: 'pass', notPassed: [] });
    // What was charged needs its prices, and an unknown or real model cost needs its model.
    const { ledger } = firstRun(series);
    first.chargedMicros = 1;
    ledger.chargedMicros = 10 * DOLLAR + 1;
    expect(judged(series)).toMatchObject({ verdict: NO_DATA, notPassed: ['Planned model and prices'] });
    first.priceVersion = configuration.priceVersion;
    expect(judged(series).verdict).toBe('pass');
    first.modelMicros = null;
    expect(judged(series).gates['Planned model and prices']).toBe(NO_DATA);
    first.modelMicros = 1;
    ledger.providerMicros = 2_500_001;
    expect(judged(series)).toMatchObject({ verdict: NO_DATA, notPassed: ['Planned model and prices'] });
  });

  it('needs the model of a delivery even when it cost nothing', () => {
    const series = synthetic();
    modelCosts(firstRun(series), 0);
    firstAttempt(series).servedModel = null;
    expect(judged(series)).toMatchObject({ verdict: NO_DATA, notPassed: ['Planned model and prices'] });
  });
});

/** Puts attempts that cost nothing before the first one. @param {Series} series @param {number} count @param {boolean} counted */
function retried(series, count, counted) {
  const task = firstTask(series);
  const last = firstAttempt(series);
  const lost = {
    chargedMicros: 0,
    modelMicros: 0,
    sandboxMicros: 0,
    endedAt: last.startedAt,
    counted,
  };
  task.attempts = Array.from({ length: count }, (_, index) => ({
    ...last,
    ...lost,
    number: index + 1,
    outcome: /** @type {const} */ ('failed'),
  }));
  task.attempts.push({ ...last, number: count + 1 });
}

it('allows the planned attempts, and shows those that a pause ended without counting them', () => {
  const planned = synthetic();
  retried(planned, 2, true);
  expect(judged(planned).verdict).toBe('pass');
  const series = synthetic();
  retried(series, 11, false);
  const evaluation = evaluate(series, lookup, { allowSynthetic: true });
  expect(evaluation.verdict).toBe('pass');
  expect(report(evaluation)).toContain('21 attempts (11 not counted)');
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
    'batches at the same time',
    'batch-2 started before',
    (series) => {
      for (const run of series.runs.filter(({ batch }) => batch === 'batch-2')) shift(run, -40 * HOUR);
    },
  ],
  [
    'more agents than planned',
    'worked on more than 4 at once',
    (series) => Object.assign(some(firstRun(series).tasks[4]?.attempts[0]), { startedAt: at(HOUR / 3 - 1) }),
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
  ...ARMS.flatMap(
    (arm) =>
      /** @type {typeof refusals} */ ([
        [
          `a lower cap of the ${arm} arm`,
          `batch-1 ${arm} had a cap of $5.00`,
          (series) => Object.assign(firstRun(series, arm).configuration, { capMicros: 5 * DOLLAR }),
        ],
        [
          `a shorter deadline of the ${arm} arm`,
          `batch-1 ${arm} had a deadline of 120 minutes`,
          (series) => Object.assign(firstRun(series, arm).configuration, { deadlineMinutes: 120 }),
        ],
      ]),
  ),
  [
    'another served model',
    'served by other',
    (series) => Object.assign(firstAttempt(series), { servedModel: 'other' }),
  ],
  ['other prices', 'prices of other', (series) => Object.assign(firstAttempt(series), { priceVersion: 'other' })],
  ['a plan made later', 'before the plan', ({ plan }) => Object.assign(plan, { createdAt: at(0) })],
  ['an attempt left out', 'attempt 1 is missing', (series) => Object.assign(firstAttempt(series), { number: 2 })],
  ['more attempts than planned', 'had 4 attempts that count, more than 3', (series) => retried(series, 3, true)],
  [
    'a delivery that does not count',
    'delivered, so it counts',
    (series) => Object.assign(firstAttempt(series), { counted: false }),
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
  expect(text).toContain('10 reviews (0 graded by AI, not by a person; 10 blinded, 60 min), 1 interventions (2 min)');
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
