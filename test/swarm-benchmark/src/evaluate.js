// Computes the gates of the Swarm coding benchmark from the raw records of one series. Records that
// do not belong together are refused. Otherwise each gate passes, fails or has not enough data.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { batchDir, readBatch, verifyBatch } from './batch.js';
import { ARMS, drillsSchema, planSchema, runSchema } from './records.js';

/** @typedef {import('./records.js').Plan} Plan */
/** @typedef {import('./records.js').Run} Run */
/** @typedef {import('./records.js').TaskResult} TaskResult */
/** @typedef {import('./records.js').Drills} Drills */
/** @typedef {import('./records.js').Arm} Arm */
/** @typedef {{ plan: Plan, runs: Run[], drills: Drills | null }} Series */
/** @typedef {{ sha256: string, taskIds: string[] }} FrozenBatch */
/** @typedef {'pass' | 'fail' | 'not enough data'} Verdict */
/** @typedef {{ name: string, verdict: Verdict, detail: string }} Gate */

/** The most that one arm may cost a customer for one batch: 20 dollars. */
const PRICE_CAP_MICROS = 20_000_000;
/** The direct cost at which that price is reached, with a price of three times the cost. */
export const CAP_MICROS = Math.floor(PRICE_CAP_MICROS / 3);
export const LIMITS = {
  G2: { batches: 3, accepted: 21, deadlineMinutes: 480, marginPercent: 60, settled: false },
  G3: { batches: 5, accepted: 40, deadlineMinutes: 480, marginPercent: 65, settled: true },
  G4: { batches: 10, accepted: 90, deadlineMinutes: 360, marginPercent: 70, settled: true },
};

/**
 * What the Swarm may need after the deadline to stop its agents and close its books. The runtime takes
 * their authority away at the deadline, so nothing may be delivered any more.
 */
const CLEANUP_MINUTES = 5;

/** The records cannot be judged, so there is no verdict. */
export class RefusedError extends Error {}

/** @param {unknown} holds @param {string} message @returns {asserts holds} */
function must(holds, message) {
  if (!holds) throw new RefusedError(message);
}

/** @param {string} instant */
const ms = (instant) => Date.parse(instant);

/** @param {(number | null)[]} values The sum of what is known, and whether that is everything. */
function total(values) {
  return {
    known: values.reduce((/** @type {number} */ sum, value) => sum + (value ?? 0), 0),
    complete: !values.includes(null),
  };
}

/** Fails as soon as something is wrong for certain, passes only when nothing is missing. @returns {Verdict} */
const judge = (/** @type {boolean} */ failed, /** @type {boolean} */ complete) =>
  failed ? 'fail' : complete ? 'pass' : 'not enough data';

/** @param {string} path @param {import('zod').ZodType} schema */
function readRecord(path, schema) {
  let value;
  try {
    value = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new RefusedError(`${path} cannot be read: ${error instanceof Error ? error.message : error}`);
  }
  const result = schema.safeParse(value);
  const issues = result.error?.issues
    .slice(0, 5)
    .map((issue) => `${issue.path.join('.') || 'record'}: ${issue.message}`);
  must(result.success, `${path} is not a valid record. ${issues?.join('; ')}`);
  return result.data;
}

/** Reads a series from its directory, which holds nothing but its records. @param {string} dir @returns {Series} */
export function readSeries(dir) {
  const plan = /** @type {Plan} */ (readRecord(join(dir, 'plan.json'), planSchema));
  const names = plan.batches.flatMap(({ id }) => ARMS.map((arm) => `${id}-${arm}.json`));
  const extra = readdirSync(dir).filter((name) => !['plan.json', 'drills.json', ...names].includes(name));
  must(extra.length === 0, `The plan does not name ${extra.join(', ')}. Every run counts, so none may be added.`);
  const drills = join(dir, 'drills.json');
  return {
    plan,
    runs: names.map((name) => {
      must(existsSync(join(dir, name)), `${name} is missing. Every planned run needs its record, also a failed one.`);
      const run = /** @type {Run} */ (readRecord(join(dir, name), runSchema));
      must(`${run.batch}-${run.arm}.json` === name, `${name} holds the record of ${run.batch} ${run.arm}.`);
      return run;
    }),
    drills: existsSync(drills) ? /** @type {Drills} */ (readRecord(drills, drillsSchema)) : null,
  };
}

/** The frozen batch in this repository. @param {string} id @returns {FrozenBatch} */
export function frozenBatch(id) {
  const dir = batchDir(id);
  must(existsSync(dir), `There is no ${id} in this repository.`);
  try {
    return { sha256: verifyBatch(dir), taskIds: readBatch(dir).tasks.map((task) => task.id) };
  } catch (error) {
    throw new RefusedError(`${id}: ${error instanceof Error ? error.message : error}`);
  }
}

/** Refuses a plan that no series can pass or that costs too much. @param {Plan} plan @param {(id: string) => FrozenBatch} lookup */
export function checkPlan(plan, lookup) {
  const limits = LIMITS[plan.gate];
  must(plan.batches.length === limits.batches, `${plan.gate} needs exactly ${limits.batches} batches.`);
  must(new Set(plan.batches.map(({ id }) => id)).size === limits.batches, 'A repeated batch does not count.');
  must(
    plan.deadlineMinutes === limits.deadlineMinutes,
    `The deadline of ${plan.gate} is ${limits.deadlineMinutes} minutes.`,
  );
  must(
    plan.capMicros === CAP_MICROS,
    `The cap is 20 dollars for each arm and batch, so ${dollars(CAP_MICROS)} of direct cost.`,
  );
  const runIds = plan.batches.flatMap(({ runIds }) => ARMS.map((arm) => runIds[arm]));
  must(new Set(runIds).size === runIds.length, 'The same run is planned twice.');
  for (const [index, { id, sha256, first }] of plan.batches.entries()) {
    must(lookup(id).sha256 === sha256, `${id} is not the batch that was planned: its content has changed.`);
    must(first !== plan.batches[index - 1]?.first, 'The arms must take turns in going first.');
  }
}

/** @param {Plan} plan @param {Run} run @param {string[]} taskIds */
function checkRun(plan, run, taskIds) {
  const name = `${run.batch} ${run.arm}`;
  const planned = plan.batches.find(({ id }) => id === run.batch);
  must(planned, `${name} is not in the plan.`);
  must(run.sha256 === planned.sha256, `${name} ran another version of the batch.`);
  must(run.runId === planned.runIds[run.arm], `${name} is not the planned run.`);
  const { capMicros, deadlineMinutes, ...configuration } = run.configuration;
  must(capMicros === plan.capMicros, `${name} had a cap of ${dollars(capMicros)}, not the planned one.`);
  must(
    deadlineMinutes === plan.deadlineMinutes,
    `${name} had a deadline of ${deadlineMinutes} minutes, not the planned one.`,
  );
  must(
    isDeepStrictEqual(configuration, { ...plan.configuration, maxConcurrent: plan.maxConcurrent[run.arm] }),
    `${name} ran with another configuration than planned.`,
  );
  must(ms(plan.createdAt) < ms(run.startedAt), `${name} started before the plan was made.`);
  must(ms(run.startedAt) <= ms(run.endedAt), `${name} ended before it started.`);
  must(
    isDeepStrictEqual(
      run.tasks.map(({ id }) => id),
      taskIds,
    ),
    `${name} must list every task of the batch once, in its order.`,
  );
  for (const task of run.tasks) checkTask(plan, run, task, `${name} ${task.id}`);

  const attempts = run.tasks.flatMap((task) => task.attempts);
  const { maxConcurrent } = run.configuration;
  must(mostAtOnce(attempts) <= maxConcurrent, `${name} worked on more than ${maxConcurrent} at once.`);
  const { chargedMicros, providerMicros } = run.ledger;
  for (const [what, recorded, sum] of /** @type {const} */ ([
    ['charges', chargedMicros, total(attempts.map((attempt) => attempt.chargedMicros))],
    [
      'provider costs',
      providerMicros,
      total(attempts.flatMap((attempt) => [attempt.modelMicros, attempt.sandboxMicros])),
    ],
  ])) {
    const fits = recorded === null || (sum.complete ? sum.known === recorded : sum.known <= recorded);
    must(fits, `${name}: the ${what} of the attempts do not add up to the ledger.`);
  }
}

/** The most attempts that worked at the same time. A parked attempt does not work. @param {TaskResult['attempts']} attempts */
function mostAtOnce(attempts) {
  const changes = attempts
    .flatMap(({ startedAt, endedAt, pauses }) => [
      { at: ms(startedAt), by: 1 },
      { at: ms(endedAt), by: -1 },
      ...pauses.flatMap((pause) => [
        { at: ms(pause.startedAt), by: -1 },
        { at: ms(pause.endedAt), by: 1 },
      ]),
    ])
    // At the same instant a slot is freed before it is taken again.
    .sort((a, b) => a.at - b.at || a.by - b.by);
  let [now, most] = [0, 0];
  for (const { by } of changes) {
    now += by;
    most = Math.max(most, now);
  }
  return most;
}

/** @param {Plan} plan @param {Run} run @param {TaskResult} task @param {string} name */
function checkTask(plan, run, task, name) {
  const { attempts, outcome } = task;
  must((outcome === null) === (task.finishedAt === null), `${name}: an outcome and its time belong together.`);
  must(outcome === null || outcome === 'delivered' || task.reason, `${name}: say why it was not delivered.`);
  const { attemptLimit } = plan.configuration;
  const counted = attempts.filter((attempt) => attempt.counted).length;
  must(counted <= attemptLimit, `${name} had ${counted} attempts that count, more than ${attemptLimit}.`);
  let previousEnd = ms(run.startedAt);
  for (const [index, attempt] of attempts.entries()) {
    must(attempt.number === index + 1, `${name}: attempt ${index + 1} is missing.`);
    must(ms(attempt.startedAt) >= previousEnd, `${name}: attempt ${attempt.number} started too early.`);
    must(ms(attempt.endedAt) >= ms(attempt.startedAt), `${name}: attempt ${attempt.number} ended before it started.`);
    const moments = [attempt.startedAt, ...attempt.pauses.flatMap((pause) => [pause.startedAt, pause.endedAt])];
    must(
      [...moments, attempt.endedAt].every((moment, i) => i === 0 || ms(moment) >= ms(moments[i - 1] ?? moment)),
      `${name}: the pauses of attempt ${attempt.number} are not in order.`,
    );
    previousEnd = ms(attempt.endedAt);
    must(
      attempt.counted || attempt.outcome !== 'delivered',
      `${name}: attempt ${attempt.number} delivered, so it counts.`,
    );
    const { servedModel, priceVersion } = attempt;
    must(servedModel === null || servedModel === plan.configuration.model, `${name} was served by ${servedModel}.`);
    must(
      priceVersion === null || priceVersion === plan.configuration.priceVersion,
      `${name} was charged by the prices of ${priceVersion}.`,
    );
  }
  must(previousEnd <= ms(run.endedAt), `${name} went on after the end of the run.`);
  if (task.finishedAt) {
    must(ms(task.finishedAt) >= previousEnd, `${name} finished before its last attempt.`);
    must(ms(task.finishedAt) <= ms(run.endedAt), `${name} finished after the end of the run.`);
    must(
      outcome !== 'timed_out' || ms(task.finishedAt) >= deadlineOf(plan, run),
      `${name} timed out before the deadline. Something else ended it.`,
    );
  }
  must(
    (outcome === 'delivered') === (attempts.at(-1)?.outcome === 'delivered'),
    `${name}: the outcome differs from the last attempt.`,
  );
}

/** @param {Plan} plan @param {Run} run */
const deadlineOf = (plan, run) => ms(run.startedAt) + plan.deadlineMinutes * 60_000;

/**
 * Accepted needs everything. `unknown` could still become accepted, but does not count as such.
 * @param {TaskResult} task @param {number} deadline
 * @returns {'accepted' | 'unaccepted' | 'unknown'}
 */
function acceptance({ outcome, finishedAt, checks, patchSha256, evidence, review, attempts }, deadline) {
  if (outcome !== 'delivered' || !finishedAt || ms(finishedAt) > deadline) return 'unaccepted';
  if (checks && Object.values(checks).includes(false)) return 'unaccepted';
  if (review && (review.verdict !== 'mergeable' || Object.values(review.answers).includes(false))) return 'unaccepted';
  const cost = attempts.every((attempt) => attempt.chargedMicros !== null && attempt.modelMicros !== null);
  return checks && review && patchSha256 && evidence.length > 0 && cost ? 'accepted' : 'unknown';
}

/**
 * From the start of the batch to its last outcome, and never more than the deadline. Work that was left
 * open counts as the whole deadline: stopping the slow tasks must not make the Swarm look faster.
 * `baselineGate` does the same for a single agent that was broken off. @param {Plan} plan @param {Run} run
 */
function elapsedMs(plan, run) {
  const limit = plan.deadlineMinutes * 60_000;
  const open = run.tasks.some(({ outcome }) => outcome === null || (outcome === 'cancelled' && run.arm === 'swarm'));
  const ends = run.tasks.map(({ finishedAt }) => (finishedAt ? ms(finishedAt) - ms(run.startedAt) : 0));
  return open ? limit : Math.min(limit, Math.max(...ends));
}

/**
 * The tasks whose result says nothing about the single agent, because its run was broken off or nobody
 * knows whether the model answered. They are missing data: an outage must not count as an advantage of
 * the Swarm. Not reaching a task before the deadline or the cap is a fair result.
 * @param {Plan} plan @param {Run} run
 */
function untriedTasks(plan, run) {
  const deadline = deadlineOf(plan, run);
  const attempts = run.tasks.flatMap((task) => task.attempts);
  // Only a cost that is known and not 0 proves that the model answered.
  const worked = (/** @type {TaskResult['attempts']} */ list) => list.some(({ modelMicros }) => (modelMicros ?? 0) > 0);
  const { providerMicros, heldMicros, unknownMicros } = run.ledger;
  const spent = total([providerMicros, heldMicros, unknownMicros]).known;
  const costOf = (/** @type {TaskResult['attempts'][number]} */ { modelMicros, sandboxMicros }) =>
    total([modelMicros, sandboxMicros]).known;
  // At the cap means that another attempt like the dearest one would not have fitted in.
  const dearest = Math.max(0, ...attempts.map(costOf));
  // A limit explains only what ended when it was reached, not an outage hours before.
  const atLimit = (/** @type {TaskResult} */ { finishedAt, attempts: own }) => {
    const ended = Math.min(...[run.endedAt, finishedAt ?? run.endedAt, ...own.map(({ endedAt }) => endedAt)].map(ms));
    const later = attempts.filter(({ startedAt }) => ms(startedAt) >= ended);
    const before = spent - total(later.map(costOf)).known;
    return ended >= deadline || before + dearest > plan.capMicros;
  };
  return run.tasks.filter(
    (task) =>
      task.outcome === 'cancelled' ||
      !worked(attempts) ||
      (task.outcome === null && ms(run.endedAt) < deadline) ||
      // The deadline can cut off a call before its cost is known. The cap only stops the next call.
      task.attempts.some(({ modelMicros, endedAt }) => modelMicros === null && ms(endedAt) < deadline) ||
      (!worked(task.attempts) && !atLimit(task)),
  );
}

/** @param {Plan} plan @param {Run} run */
function summarize(plan, run) {
  const deadline = deadlineOf(plan, run);
  const untried = run.arm === 'control' ? untriedTasks(plan, run) : [];
  const results = run.tasks.map((task) => ({
    id: task.id,
    outcome: task.outcome,
    acceptance: untried.includes(task) ? 'unknown' : acceptance(task, deadline),
  }));
  const attempts = run.tasks.flatMap((task) => task.attempts);
  const reviews = run.tasks.flatMap(({ review }) => (review ? [review] : []));
  const interventions = run.tasks.flatMap((task) => task.interventions);
  const minutes = (/** @type {{ minutes: number | null }[]} */ list) => total(list.map((entry) => entry.minutes)).known;
  return {
    accepted: results.filter((result) => result.acceptance === 'accepted').length,
    unknown: results.filter((result) => result.acceptance === 'unknown').length,
    elapsedMs: elapsedMs(plan, run),
    untried: untried.length,
    late:
      ms(run.endedAt) > deadline + CLEANUP_MINUTES * 60_000 ||
      run.tasks.some(
        ({ outcome, finishedAt }) => !finishedAt || (outcome === 'delivered' && ms(finishedAt) > deadline),
      ),
    attempts: attempts.length,
    uncounted: attempts.filter(({ counted }) => !counted).length,
    ...run.ledger,
    reviews: reviews.length,
    blinded: reviews.filter(({ blinded }) => blinded).length,
    byAgent: reviews.filter(({ kind }) => kind === 'agent').length,
    reviewMinutes: minutes(reviews),
    interventions: interventions.length,
    interventionMinutes: minutes(interventions),
    results,
  };
}

/** @typedef {ReturnType<typeof summarize>} Summary */
/** @typedef {{ id: string, swarm: Summary, control: Summary }} Pair */

/** @param {Pair[]} pairs @param {Arm} arm @param {'accepted' | 'unknown' | 'elapsedMs'} field */
const sum = (pairs, arm, field) => pairs.reduce((value, pair) => value + pair[arm][field], 0);

/** @param {Plan} plan @param {Pair[]} pairs @returns {Gate} */
function acceptanceGate(plan, pairs) {
  const { accepted: needed, batches } = LIMITS[plan.gate];
  const accepted = sum(pairs, 'swarm', 'accepted');
  const unknown = sum(pairs, 'swarm', 'unknown');
  return {
    name: 'Accepted issues',
    verdict: accepted + unknown < needed ? 'fail' : unknown > 0 ? 'not enough data' : 'pass',
    detail: `${accepted}/${batches * 10} accepted, ${unknown} with missing data, at least ${needed} needed`,
  };
}

/**
 * For the Swarm only. A single agent that is too slow is a result: its open tasks are not accepted.
 * @param {Plan} plan @param {Pair[]} pairs @returns {Gate}
 */
function deadlineGate(plan, pairs) {
  const late = pairs.filter(({ swarm }) => swarm.late).map(({ id }) => id);
  return {
    name: 'Deadline',
    verdict: judge(late.length > 0, true),
    detail: `${plan.deadlineMinutes / 60} hours a batch for the Swarm; over it or without an outcome: ${late.join(', ') || 'none'}`,
  };
}

/** @param {Plan} plan @param {Run[]} runs @returns {Gate} */
function capGate(plan, runs) {
  /** @type {string[]} */
  const over = [];
  let complete = true;
  for (const { batch, arm, ledger } of runs) {
    const open = [ledger.heldMicros, ledger.unknownMicros];
    const sums = [total([ledger.chargedMicros]), total([ledger.providerMicros, ...open])];
    const limits = [PRICE_CAP_MICROS, plan.capMicros];
    if (sums.some(({ known }, index) => known > (limits[index] ?? 0))) over.push(`${batch} ${arm}`);
    if (sums.some((value) => !value.complete)) complete = false;
  }
  return {
    name: 'Cost cap',
    verdict: judge(over.length > 0, complete),
    detail: `$20 charged and ${dollars(plan.capMicros)} of cost for each arm and batch, held and unknown cost included; over it: ${over.join(', ') || 'none'}${complete ? '' : '; some cost was not measured'}`,
  };
}

/** @param {Plan} plan @param {Run[]} runs @returns {Gate} */
function marginGate(plan, runs) {
  const { marginPercent, settled } = LIMITS[plan.gate];
  const swarm = runs.filter(({ arm }) => arm === 'swarm');
  const attempts = swarm.flatMap(({ tasks }) => tasks.flatMap((task) => task.attempts));
  const charged = total(attempts.map((attempt) => attempt.chargedMicros));
  const cost = total([
    ...attempts.flatMap((attempt) => [attempt.modelMicros, attempt.sandboxMicros]),
    // Money that is still held may be a cost that nobody has settled yet.
    ...swarm.flatMap(({ ledger }) => [ledger.heldMicros, ledger.unknownMicros]),
  ]);
  const basis = !settled || swarm.every(({ chargeBasis }) => chargeBasis === 'settled');
  const tooLow = 100 * (charged.known - cost.known) < marginPercent * charged.known;
  const gaps = [
    ...(charged.complete ? [] : ['some charges are unknown']),
    ...(cost.complete ? [] : ['some model, sandbox or held cost is unknown']),
    ...(charged.known > 0 ? [] : ['nothing was charged']),
    ...(basis ? [] : ['the charges are modeled, not settled']),
  ];
  return {
    name: 'Margin',
    verdict: judge(charged.complete && charged.known > 0 && basis && tooLow, gaps.length === 0),
    detail: `charged ${dollars(charged.known)}, cost ${dollars(cost.known)} with held and unknown cost, at least ${marginPercent}% needed${gaps.map((gap) => `; ${gap}`).join('')}`,
  };
}

/** @param {Plan} plan @param {Pair[]} pairs @returns {Gate} */
function baselineGate(plan, pairs) {
  const [accepted, controlAccepted] = [sum(pairs, 'swarm', 'accepted'), sum(pairs, 'control', 'accepted')];
  const [unknown, controlUnknown] = [sum(pairs, 'swarm', 'unknown'), sum(pairs, 'control', 'unknown')];
  const [elapsed, controlElapsed] = [sum(pairs, 'swarm', 'elapsedMs'), sum(pairs, 'control', 'elapsedMs')];
  const issues = pairs.length * 10;
  const untried = pairs.filter(({ control }) => control.untried > 0);
  // The best that the missing data could still show. A run that was broken off could have taken longer.
  const longest = pairs.reduce(
    (value, { control }) => value + (control.untried > 0 ? plan.deadlineMinutes * 60_000 : control.elapsedMs),
    0,
  );
  const muchFaster = 10 * elapsed <= 7 * longest;
  const best = accepted + unknown - controlAccepted;
  const reachable = (muchFaster && best >= 0) || 100 * best >= 15 * issues;
  return {
    name: 'Faster or better than the single agent',
    verdict: judge(!reachable, unknown + controlUnknown === 0),
    detail: `elapsed ${hours(elapsed)} against ${hours(controlElapsed)}, accepted ${accepted} against ${controlAccepted} of ${issues}; needed: 30% less time and no fewer accepted, or 15 percentage points more accepted${untried.map(({ id, control }) => `; ${id}: ${control.untried} tasks of the single agent are missing data`).join('')}`,
  };
}

/** @param {Run[]} runs @returns {Gate} */
function incidentGate(runs) {
  const counts = runs.flatMap(({ batch, arm, incidents }) =>
    Object.entries(incidents).map(([kind, count]) => ({ name: `${batch} ${arm} ${kind}`, count })),
  );
  const found = counts.filter(({ count }) => count);
  const unknown = counts.filter(({ count }) => count === null);
  return {
    name: 'No incidents',
    verdict: judge(found.length > 0, unknown.length === 0),
    detail: `${found.map(({ name, count }) => `${name}: ${count}`).join(', ') || 'none recorded'}; ${unknown.length} counts missing`,
  };
}

/** @param {Drills | null} drills @returns {Gate} */
function drillGate(drills) {
  const { synthetic: _, ...named } = drills ?? {
    synthetic: false,
    offlineOvernight: null,
    morningMobileHandoff: null,
    checkpointRecovery: null,
    resume: null,
  };
  const states = Object.entries(named).map(([name, drill]) => ({ name, passed: drill?.passed ?? null }));
  const word = (/** @type {boolean | null} */ passed) => (passed === null ? 'not done' : passed ? 'passed' : 'failed');
  return {
    name: 'Drills',
    verdict: judge(
      states.some(({ passed }) => passed === false),
      states.every(({ passed }) => passed !== null),
    ),
    detail: states.map(({ name, passed }) => `${name} ${word(passed)}`).join(', '),
  };
}

/**
 * An attempt that ended before it reached the model has no served model, and no prices if nothing was charged.
 * @param {Run[]} runs @returns {Gate}
 */
function modelGate(runs) {
  const attempts = runs.flatMap(({ tasks }) => tasks.flatMap((task) => task.attempts));
  const unknown = attempts.filter(({ servedModel, priceVersion, chargedMicros, modelMicros, outcome }) => {
    const called = modelMicros !== 0 || outcome === 'delivered';
    return (called && servedModel === null) || ((called || chargedMicros !== 0) && priceVersion === null);
  }).length;
  return {
    name: 'Planned model and prices',
    verdict: judge(false, unknown === 0),
    detail: `${unknown} of ${attempts.length} attempts without a model or price version that they need`,
  };
}

/**
 * @param {Series} series @param {(id: string) => FrozenBatch} [lookup]
 * @param {{ allowSynthetic?: boolean }} [options] Made-up records are for tests of this evaluator only.
 */
export function evaluate({ plan, runs, drills }, lookup = frozenBatch, { allowSynthetic = false } = {}) {
  const marks = new Set([plan, ...runs, ...(drills ? [drills] : [])].map(({ synthetic }) => synthetic));
  must(marks.size === 1, 'Synthetic and real records are mixed.');
  must(allowSynthetic || !plan.synthetic, 'These records are synthetic. They prove nothing about Swarm.');
  checkPlan(plan, lookup);
  for (const run of runs) checkRun(plan, run, lookup(run.batch).taskIds);
  must(runs.length === plan.batches.length * 2, 'Every planned batch needs one record for each arm.');
  let previousEnd = 0;
  const pairs = plan.batches.map(({ id, first }) => {
    const [swarm, control] = ARMS.map((arm) => runs.find((run) => run.batch === id && run.arm === arm));
    must(swarm && control, `${id} needs one record for each arm.`);
    const [earlier, later] = first === 'swarm' ? [swarm, control] : [control, swarm];
    must(ms(earlier.endedAt) <= ms(later.startedAt), `${id}: the ${first} arm must run first and alone.`);
    must(previousEnd <= ms(earlier.startedAt), `${id} started before the batch planned before it had ended.`);
    previousEnd = ms(later.endedAt);
    return { id, swarm: summarize(plan, swarm), control: summarize(plan, control) };
  });
  const gates = [
    acceptanceGate(plan, pairs),
    deadlineGate(plan, pairs),
    capGate(plan, runs),
    marginGate(plan, runs),
    baselineGate(plan, pairs),
    incidentGate(runs),
    drillGate(drills),
    modelGate(runs),
  ];
  const verdict = judge(
    gates.some((gate) => gate.verdict === 'fail'),
    gates.every((gate) => gate.verdict === 'pass'),
  );
  return { gate: plan.gate, synthetic: plan.synthetic, verdict, gates, pairs };
}

/** @param {number | null} micros */
const dollars = (micros) => (micros === null ? 'unknown' : `$${(micros / 1_000_000).toFixed(6)}`);
/** @param {number} value */
const hours = (value) => `${(value / 3_600_000).toFixed(2)} h`;
/** @param {number} value */
const signed = (value) => (value > 0 ? `+${value}` : String(value));

/** The report as text: the gates, then every raw count, so that nobody has to trust the verdict. @param {ReturnType<typeof evaluate>} evaluation */
export function report({ gate, synthetic, verdict, gates, pairs }) {
  const lines = [`${gate}: ${verdict.toUpperCase()}${synthetic ? ' (SYNTHETIC RECORDS, NOT A RESULT)' : ''}`, ''];
  for (const { name, verdict: result, detail } of gates) lines.push(`${result.toUpperCase()} - ${name}: ${detail}`);
  for (const { id, swarm, control } of pairs) {
    lines.push('', id);
    for (const [arm, value] of /** @type {const} */ ([
      ['swarm', swarm],
      ['control', control],
    ])) {
      lines.push(
        `  ${arm}: ${value.accepted}/10 accepted, ${value.unknown} with missing data, ${hours(value.elapsedMs)}, ${value.attempts} attempts (${value.uncounted} not counted)`,
        `    charged ${dollars(value.chargedMicros)}, provider ${dollars(value.providerMicros)}, held ${dollars(value.heldMicros)}, unknown cost ${dollars(value.unknownMicros)}`,
        `    ${value.reviews} reviews (${value.byAgent} graded by AI, not by a person; ${value.blinded} blinded, ${value.reviewMinutes} min), ${value.interventions} interventions (${value.interventionMinutes} min)`,
      );
    }
    lines.push(
      `  difference: ${signed(swarm.accepted - control.accepted)} accepted, ${hours(swarm.elapsedMs - control.elapsedMs)}`,
    );
    for (const [index, result] of swarm.results.entries()) {
      const other = control.results[index];
      const show = (/** @type {typeof other} */ entry) => `${entry?.acceptance} (${entry?.outcome ?? 'no outcome'})`;
      const mark = result.acceptance === other?.acceptance ? 'same' : 'DIFFERENT';
      lines.push(`  ${result.id}: swarm ${show(result)}, control ${show(other)}, ${mark}`);
    }
  }
  return `${lines.join('\n')}\n`;
}
