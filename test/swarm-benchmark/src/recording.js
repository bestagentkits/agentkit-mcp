// Turns what the runtime stored about one run into the record of one arm. It decides nothing about quality.

/** @typedef {import('./records.js').Run} Run */
/** @typedef {import('./records.js').TaskResult} TaskResult */
/** @typedef {TaskResult['attempts'][number]} Attempt */
/** @typedef {{ at: number, type: string, assignmentId: string | null, attemptId: string | null, data: Record<string, unknown> }} RunEvent */
/**
 * One line of the ledger of a run.
 * @typedef {{ attemptId: string, kind: string, state: string, actual: number, usage: { resolvedModel?: string | null, platformMs?: number, complete?: boolean } | null }} Call
 */
/** @typedef {{ id: string, state: string, reason: { code: string, message: string } | null }} Assignment */
/** @typedef {{ createdAt: number, deadlineAt: number, spend: { capMicros: number | null, actualMicros: number, heldMicros: number, unknownMicros: number }, assignments: Assignment[] }} Snapshot */
/** @typedef {{ checks: TaskResult['checks'], sha256: string }} Delivery The patch of a task. Its checks are null when they gave no answer. */

/** The simulated price, as a multiple of the direct cost. */
export const PRICE_FACTOR = 3;
/** States in which an assignment uses no agent slot, but its attempt goes on. */
const PARKED = ['waiting_approval', 'waiting_budget', 'paused', 'sleeping'];
export const TERMINAL = ['succeeded', 'failed', 'blocked', 'cancelled'];

const iso = (/** @type {number} */ ms) => new Date(ms).toISOString();
const sum = (/** @type {number[]} */ values) => values.reduce((total, value) => total + value, 0);

/**
 * What an attempt cost. A call whose cost is not known makes the whole amount unknown.
 * @param {Call[]} calls @param {{ model: string, priceVersion: string }} planned @param {{ micros: number, ms: number }} slice
 */
function costOf(calls, planned, slice) {
  const amount = (/** @type {string} */ kind) => {
    const own = calls.filter((call) => call.kind === kind && call.state !== 'released');
    const isKnown = own.every(({ state, usage }) => state === 'settled' && usage?.complete !== false);
    return isKnown ? sum(own.map(({ actual }) => actual)) : null;
  };
  const [modelMicros, sandboxMicros] = [amount('model'), amount('compute')];
  const answered = calls.filter(({ kind, state }) => kind === 'model' && state === 'settled');
  // The runtime names the model of an answer only when it is another one than it asked for.
  const models = new Set(answered.map(({ usage }) => usage?.resolvedModel ?? planned.model));
  // Time that failed on the platform's side is a cost, but no customer pays for it.
  const failedMs = Math.max(0, ...calls.map(({ usage }) => usage?.platformMs ?? 0));
  const failed = Math.min(Math.ceil((failedMs * slice.micros) / slice.ms), sandboxMicros ?? 0);
  const isKnown = modelMicros !== null && sandboxMicros !== null;
  return {
    modelMicros,
    sandboxMicros,
    chargedMicros: isKnown ? PRICE_FACTOR * (modelMicros + sandboxMicros - failed) : null,
    // Several models in one attempt are not one planned model, so nobody may read it as such.
    servedModel: models.size > 1 ? [...models].join(' and ') : ([...models][0] ?? null),
    priceVersion: calls.length > 0 ? planned.priceVersion : null,
  };
}

/**
 * @param {Assignment} assignment @param {{ endedAt: number | null, deadline: number, hasPatch: boolean }} facts
 * @returns {{ outcome: TaskResult['outcome'], reason: string | null }}
 */
function outcomeOf({ state, reason }, { endedAt, deadline, hasPatch }) {
  if (endedAt === null) return { outcome: null, reason: 'The run ended without an outcome for this task' };
  if (state === 'succeeded') {
    return hasPatch
      ? { outcome: 'delivered', reason: null }
      : { outcome: 'failed', reason: 'The agent finished without a change' };
  }
  const why = reason ? `${reason.code}: ${reason.message}` : `The task ended as ${state}`;
  if (state !== 'cancelled') return { outcome: state === 'blocked' ? 'blocked' : 'failed', reason: why };
  return { outcome: endedAt >= deadline ? 'timed_out' : 'cancelled', reason: why };
}

/**
 * @param {{
 *   batch: string, sha256: string, arm: Run['arm'], runId: string, evidence: string[],
 *   configuration: Omit<Run['configuration'], 'capMicros' | 'deadlineMinutes'>,
 *   snapshot: Snapshot, events: RunEvent[], calls: Call[], deliveries: Map<string, Delivery>,
 *   slice: { micros: number, ms: number }, incidents: Pick<Run['incidents'], 'outOfScopeAction' | 'isolationFailure' | 'lostCheckpoint'>
 * }} input
 * @returns {Run}
 */
export function recordRun(input) {
  const { snapshot, events, calls, configuration, deliveries, slice } = input;
  const { spend, createdAt, deadlineAt } = snapshot;
  const deadlineMinutes = Math.round((deadlineAt - createdAt) / 60_000);
  // The run was asked for a moment before the runtime stored it, and its deadline counts from then.
  const startedAt = deadlineAt - deadlineMinutes * 60_000;
  const ended = events.findLast(({ type }) => type === 'run.state');
  const endedAt = Math.max(
    ended?.at ?? 0,
    ...events.filter(({ type }) => type === 'assignment.state').map(({ at }) => at),
  );
  let duplicateDispatch = 0;

  const tasks = snapshot.assignments.map((assignment) => {
    const own = events.filter(({ assignmentId }) => assignmentId === assignment.id);
    const last = own.findLast(({ type, data }) => type === 'assignment.state' && TERMINAL.includes(String(data.state)));
    const finishedAt = last?.at ?? null;
    const delivery = deliveries.get(assignment.id);
    const result = outcomeOf(assignment, {
      endedAt: finishedAt,
      deadline: deadlineAt,
      hasPatch: delivery !== undefined,
    });
    const starts = own.filter(({ type }) => type === 'attempt.started');
    const attempts = starts.map((start, index) => {
      const next = starts[index + 1];
      const lost = own.find(({ type, attemptId }) => type === 'attempt.lost' && attemptId === start.attemptId);
      const end = lost?.at ?? next?.at ?? finishedAt ?? endedAt;
      if (next && next.at < end) duplicateDispatch += 1;
      return {
        number: index + 1,
        // A pause replaces an attempt without `attempt.lost`, and does not use one up.
        counted: lost !== undefined || next === undefined,
        startedAt: iso(start.at),
        endedAt: iso(end),
        pauses: pausesOf(own, start.at, end),
        outcome: next || result.outcome === null ? /** @type {const} */ ('failed') : result.outcome,
        ...costOf(
          calls.filter(({ attemptId }) => attemptId === start.attemptId),
          configuration,
          slice,
        ),
      };
    });
    return {
      id: assignment.id,
      ...result,
      finishedAt: finishedAt === null ? null : iso(finishedAt),
      checks: delivery?.checks ?? null,
      patchSha256: delivery?.sha256 ?? null,
      evidence: input.evidence,
      review: null,
      interventions: [],
      attempts,
    };
  });

  const charges = tasks.flatMap(({ attempts }) => attempts.map(({ chargedMicros }) => chargedMicros));
  const spent = spend.actualMicros + spend.heldMicros + spend.unknownMicros;
  return {
    synthetic: false,
    batch: input.batch,
    sha256: input.sha256,
    arm: input.arm,
    runId: input.runId,
    startedAt: iso(startedAt),
    endedAt: iso(endedAt),
    configuration: {
      ...configuration,
      capMicros: spend.capMicros ?? Number.MAX_SAFE_INTEGER,
      deadlineMinutes,
    },
    chargeBasis: 'modeled',
    ledger: {
      chargedMicros: charges.every((charge) => charge !== null) ? sum(charges) : null,
      providerMicros: spend.actualMicros,
      heldMicros: spend.heldMicros,
      unknownMicros: spend.unknownMicros,
    },
    incidents: {
      ...input.incidents,
      overspend: spend.capMicros !== null && spent > spend.capMicros ? 1 : 0,
      // Only a call that nobody can account for may have been paid twice.
      duplicateCharge: calls.some(({ state }) => state === 'unknown') ? null : 0,
      duplicateDispatch,
    },
    tasks,
  };
}

/** @param {RunEvent[]} events @param {number} from @param {number} to @returns {Attempt['pauses']} */
function pausesOf(events, from, to) {
  /** @type {Attempt['pauses']} */
  const pauses = [];
  /** @type {number | null} */
  let since = null;
  for (const { at, type, data } of events) {
    if (type !== 'assignment.state' || at < from || at > to) continue;
    const isParked = PARKED.includes(String(data.state));
    if (isParked && since === null) since = at;
    if (!isParked && since !== null) {
      pauses.push({ startedAt: iso(since), endedAt: iso(at) });
      since = null;
    }
  }
  if (since !== null) pauses.push({ startedAt: iso(since), endedAt: iso(to) });
  return pauses;
}
