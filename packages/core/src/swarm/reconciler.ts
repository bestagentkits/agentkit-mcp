import {
  BUDGET_NOTICES,
  isTerminalRunState,
  type Micros,
  type RunAccess,
  type RunSnapshot,
  type SwarmError,
  type SwarmRuntime,
  swarmError,
} from '@agentkit-mcp/swarm';
import type { AuditSink } from '../audit/audit.js';
import type { Principal } from '../auth/principal.js';
import { SCOPES } from '../auth/scopes.js';
import type { SqlDatabase } from '../store/sql.js';
import {
  claimJob,
  createJob,
  findOwnedJob,
  isTerminal,
  type Job,
  type JobSettlement,
  jobError,
  settleJob,
} from '../tasks/job-store.js';
import type { RunBilling } from './ledger.js';
import { SWARM_LIMITS } from './limits.js';
import { capOf, type GatewayRunState, type StoredRun, type SwarmStore } from './store.js';

/** The kind of the one durable job that stands for a run. */
export const SWARM_RUN_JOB = 'swarm_run';

export interface ReconcilerDeps {
  db: SqlDatabase;
  store: SwarmStore;
  runtime: SwarmRuntime;
  billing: RunBilling;
  audit: AuditSink;
  now(): number;
  /** The job quota shared by every kind of job an owner has. */
  maxActiveJobs: number;
  /** Hand the run's attached files to the runtime. Null once they are all there, or without any. */
  sendFiles(run: StoredRun): Promise<SwarmError | null>;
}

interface Ending {
  state: GatewayRunState;
  reason: SwarmError | null;
  actualMicros: Micros;
  unknownMicros: Micros;
  /** The gateway or its connection failed, rather than the run. */
  connectionFailed?: boolean;
}

const NOTHING_SPENT = { actualMicros: 0, unknownMicros: 0 };

/** Which refusals mean that the runtime holds no such run (any more). */
const isGone = (error: SwarmError) => error.code === 'not_found' || error.code === 'expired';

/** How a runtime that is older than this gateway refuses a request, and what a person reads instead. */
const OUTDATED_RUNTIME = [
  {
    refusal: 'budget.priceVersion',
    message:
      'Nothing ran and nothing was spent: the service that runs the agents does not know the current prices yet. The operator of this gateway has to update that service first; then ask again with a new idempotencyKey',
  },
  {
    refusal: 'limits: Unrecognized key',
    message:
      'Nothing ran and nothing was spent: the service that runs the agents cannot limit tokens or tool calls yet. The operator has to update that service first; or ask again without that limit, with a new idempotencyKey',
  },
];

function refusedSubmission(error: SwarmError): SwarmError {
  if (error.code !== 'invalid_request') return error;
  const outdated = OUTDATED_RUNTIME.find(({ refusal }) => error.message.startsWith(refusal));
  return outdated ? swarmError(error.code, outdated.message) : error;
}

/**
 * Moves a stored run forward from wherever the gateway left it: hold the money, create the job,
 * claim it, submit, follow, settle. Each step is safe to repeat with the ids in the run row, so a
 * status read, the scheduled pass and a replayed start all call the same function, at the same time
 * if it happens, and a crash between any two steps costs nothing but the wait for the next call.
 */
export function createReconciler(deps: ReconcilerDeps) {
  const { db, store, runtime, billing, now } = deps;

  const reload = async (run: StoredRun): Promise<StoredRun> => (await store.run({ owner: run.owner }, run.id)) ?? run;
  const ownerOf = (run: StoredRun): RunAccess => ({ as: 'owner', owner: run.owner });

  async function wait(run: StoredRun, reason: SwarmError | null): Promise<StoredRun> {
    await store.touch(run, reason, now());
    return reload(run);
  }

  /** The run's job, created on the first call. The run id is the job's idempotency key. */
  async function jobFor(run: StoredRun): Promise<Job | null> {
    if (run.jobId) {
      const found = await findOwnedJob(db, run.owner, run.jobId, now());
      return found.found ? found.job : null;
    }
    const { principal } = run.request;
    const created = await createJob(
      db,
      {
        principal,
        requiredScope: SCOPES.swarmRead,
        kind: SWARM_RUN_JOB,
        target: null,
        params: { runId: run.id },
        idempotencyKey: run.id,
        origin: run.origin,
        ttlMs: Math.max(1, run.expiresAt - now()),
        pollIntervalMs: SWARM_LIMITS.pollIntervalMs,
        statusMessage: 'Swarm run',
        maxActivePerOwner: deps.maxActiveJobs,
      },
      now(),
    );
    if (!created.ok) return null;
    await store.setJob(run, created.job.id);
    return created.job;
  }

  /** Hold the job for the whole run: the lease is only a fence that keeps recovery away from it. */
  async function claim(run: StoredRun, job: Job): Promise<boolean> {
    if (job.leaseId === run.leaseId) return true;
    if (await claimJob(db, job.id, { id: run.leaseId, until: run.expiresAt }, now())) return true;
    const again = await findOwnedJob(db, run.owner, job.id, now());
    return again.found && again.job.leaseId === run.leaseId;
  }

  async function finish(run: StoredRun, end: Ending): Promise<StoredRun> {
    // The hold can be above the cap the run ended with, when the runtime never confirmed a raise.
    const cap = capOf(run);
    const chargedMicros = cap === null ? end.actualMicros : Math.min(end.actualMicros, cap);
    const settled = await billing.settle({
      runId: run.id,
      actualMicros: chargedMicros,
      unknownMicros: cap === null ? end.unknownMicros : Math.min(end.unknownMicros, cap - chargedMicros),
    });
    // `not_found`: ended before anything was held. Any other refusal needs a person, not a retry
    // that would guess: the ledger keeps showing the amount as held.
    if (!settled.ok && settled.error.retryable) return wait(run, settled.error);
    // An amount above the cap changes no charge, but the owner still sees it until the runtime settled it.
    const isOpen = settled.ok && (settled.hold.state === 'reconciling' || end.unknownMicros > 0);
    const reconciling = isOpen && now() < run.expiresAt;
    if (run.jobId) {
      const settlement: JobSettlement = end.connectionFailed
        ? {
            status: 'failed',
            error: jobError('outcome_unknown', end.reason?.message ?? 'The Swarm runtime lost this run'),
            message: 'The connection to the Swarm runtime failed',
          }
        : end.state === 'cancelled'
          ? { status: 'cancelled', message: 'The run was cancelled' }
          : {
              status: 'completed',
              result: {
                runId: run.id,
                state: end.state,
                reason: end.reason,
                actualMicros: end.actualMicros,
                chargedMicros,
              },
              message: `The run ended: ${end.state}`,
            };
      await settleJob(db, run.jobId, run.leaseId, settlement, now());
    }
    await store.finish(
      run,
      { phase: reconciling ? 'reconciling' : 'ended', state: end.state, reason: end.reason },
      now(),
    );
    return reload(run);
  }

  /**
   * End a run the runtime never heard of. Another caller may be submitting it at this moment, so the
   * ending is claimed in the row first: either this or the submission wins, never both.
   */
  async function finishUnsubmitted(run: StoredRun, end: Ending): Promise<StoredRun> {
    return (await store.claimUnsubmitted(run, now())) ? finish(run, end) : reconcile(run);
  }

  /** Everything up to the runtime's confirmation. */
  async function start(stored: StoredRun): Promise<StoredRun> {
    let run = stored;
    if (run.submittedAt === null) {
      const held = await billing.hold({
        runId: run.id,
        owner: run.owner,
        capMicros: run.request.budget.capMicros,
        priceVersion: run.priceVersion,
      });
      if (!held.ok) {
        return held.error.retryable
          ? wait(run, held.error)
          : finishUnsubmitted(run, { state: 'failed', reason: held.error, ...NOTHING_SPENT });
      }
      const job = await jobFor(run);
      run = await reload(run);
      if (run.phase !== 'starting') return reconcile(run);
      if (run.submittedAt === null) {
        const claimed = job !== null && (await claim(run, job));
        const over = endedBeforeSubmission(run, job);
        if (over) return finishUnsubmitted(run, over);
        if (!claimed) return wait(run, swarmError('limit_reached', 'Waiting for a free job slot'));
        if (!(await store.markSubmitted(run, now()))) return reconcile(run);
      }
    }
    // A submission marker also covers a lost reply. Follow a stop directly, even if we never
    // saw the first submission succeed. Retrying submit could start work after revocation.
    if (run.ending) return run;
    const unsent = await deps.sendFiles(run);
    run = await reload(run);
    if (run.phase !== 'starting' || run.ending) return run;
    const answer = unsent ? { ok: false as const, error: unsent } : await runtime.submit(run.request);
    if (answer.ok) return observed(run, answer.run);
    if (answer.error.retryable) return unanswered(run, answer.error);
    // Refused, but an earlier submission may have been stored without us hearing of it.
    const known = await runtime.inspect(ownerOf(run), run.id);
    if (known.ok) return observed(run, known.run);
    if (!isGone(known.error)) return unanswered(run, known.error);
    const existed = known.error.code === 'expired' || answer.error.code === 'expired';
    return finish(run, {
      state: 'failed',
      reason: known.error.code === 'expired' ? known.error : refusedSubmission(answer.error),
      actualMicros: 0,
      // Without a cap there is no amount to name; the result says that the cost is not final.
      unknownMicros: existed ? (run.capMicros ?? 0) : 0,
      connectionFailed: true,
    });
  }

  function endedBeforeSubmission(run: StoredRun, job: Job | null): Ending | null {
    if (run.ending === 'revoke') {
      return { state: 'cancelled', reason: swarmError('access_revoked', 'Access was revoked'), ...NOTHING_SPENT };
    }
    if (run.ending === 'cancel' || job?.status === 'cancelled' || (job && job.cancelRequestedAt !== null)) {
      return { state: 'cancelled', reason: swarmError('cancelled', 'The run was cancelled'), ...NOTHING_SPENT };
    }
    if (run.ending === 'fail' || now() >= run.deadlineAt || (job && isTerminal(job.status))) {
      const reason = swarmError('deadline_exceeded', 'The run could not start in time');
      return { state: 'failed', reason, ...NOTHING_SPENT, connectionFailed: true };
    }
    return null;
  }

  /** The runtime did not answer. Keep trying until its own record of the run would be gone too. */
  async function unanswered(run: StoredRun, error: SwarmError): Promise<StoredRun> {
    return now() < run.expiresAt ? wait(run, error) : lost(run, error);
  }

  /**
   * The runtime no longer knows the run: what it last reported is final, the rest stays unknown. The
   * rest is what was left of the cap or, without one, what was reserved.
   */
  function lost(run: StoredRun, reason: SwarmError): Promise<StoredRun> {
    const spend = run.snapshot?.spend;
    const actualMicros = spend?.actualMicros ?? 0;
    const cap = capOf(run);
    // Without a report, a final `reason` would read as if the runtime had refused the run and it cost nothing.
    const isMistakable = !run.snapshot && !reason.retryable && reason.code !== 'expired';
    const reserved = spend ? spend.heldMicros + spend.unknownMicros : 0;
    return finish(run, {
      state: 'failed',
      reason: isMistakable ? swarmError('runtime_unavailable', reason.message) : reason,
      actualMicros,
      unknownMicros: cap === null ? reserved : Math.max(0, cap - actualMicros),
      connectionFailed: true,
    });
  }

  async function observed(run: StoredRun, snapshot: RunSnapshot): Promise<StoredRun> {
    await store.saveSnapshot(run, snapshot, now());
    await notice(run, snapshot);
    const saved = await reload(run);
    return outcomeOf(saved) ?? saved;
  }

  /** Record that the run passed 50, 80 or 95 percent of its cap, once each. */
  async function notice(run: StoredRun, { spend }: RunSnapshot): Promise<void> {
    if (spend.capMicros === null) return;
    const used = ((spend.actualMicros + spend.unknownMicros) / spend.capMicros) * 100;
    const percent = [...BUDGET_NOTICES].reverse().find((level) => used >= level);
    if (percent === undefined || percent <= run.noticePercent || !(await store.reachNotice(run, percent))) return;
    const { owner, clientId } = run;
    await deps.audit.record(
      { subject: owner, clientId, scopes: [], kind: 'system', expiresAt: 0 } satisfies Principal,
      { action: 'swarm.run.budget_notice', outcome: 'success', target: run.id, detail: { percent } },
    );
  }

  /** Settle a run whose stored snapshot is final. */
  function outcomeOf(run: StoredRun): Promise<StoredRun> | null {
    const { snapshot } = run;
    if (!snapshot || !isTerminalRunState(snapshot.state)) return null;
    return finish(run, {
      state: snapshot.state,
      reason: snapshot.reason,
      actualMicros: snapshot.spend.actualMicros,
      unknownMicros: snapshot.spend.unknownMicros + snapshot.spend.heldMicros,
    });
  }

  async function follow(stored: StoredRun): Promise<StoredRun> {
    let run = stored;
    // A final answer stored before a crash is enough to settle the run, whether or not the runtime
    // can be reached now. Only money that stayed unclear is asked about again.
    const known = run.phase === 'running' ? outcomeOf(run) : null;
    if (known) return known;
    if (!run.ending && run.jobId) {
      // Cancelling the job over the Tasks API only records the wish; carry it to the runtime.
      const job = await findOwnedJob(db, run.owner, run.jobId, now());
      if (job.found && job.job.cancelRequestedAt !== null) {
        await store.requestCancel(run, now());
        run = await reload(run);
      }
    }
    if (run.ending === 'cancel' || run.ending === 'revoke') {
      const sent = await runtime.command(ownerOf(run), run.id, {
        kind: run.ending,
        commandId: `${run.ending}:${run.id}`,
      });
      if (!sent.ok && sent.error.retryable) return unanswered(run, sent.error);
    }
    const answer = await runtime.inspect(ownerOf(run), run.id);
    if (answer.ok) return observed(run, answer.run);
    if (!isGone(answer.error)) return unanswered(run, answer.error);
    // A submit already in flight can still arrive after this inspection. Keep trying to
    // revoke it rather than marking an unconfirmed run finished while it can still start.
    if (run.phase === 'starting' && run.ending && answer.error.code === 'not_found' && now() < run.deadlineAt)
      return unanswered(run, swarmError('runtime_unavailable', 'Waiting for confirmation that the run stopped'));
    return outcomeOf(run) ?? lost(run, answer.error);
  }

  /** Bring one run up to date. Safe to call at any time, more than once and with an old copy. */
  async function reconcile(stored: StoredRun): Promise<StoredRun> {
    // Another caller may have moved the run on since `stored` was read.
    const run = await reload(stored);
    if (run.phase === 'ended') return run;
    if (run.phase === 'starting') {
      const next = await start(run);
      // Cancelled or revoked while it was being submitted: end it now, not at the next check.
      const submitted = next.phase === 'running' || (next.phase === 'starting' && next.submittedAt !== null);
      return submitted && next.ending ? follow(next) : next;
    }
    if (run.phase === 'reconciling' && now() >= run.expiresAt) {
      // Nobody can clear it up any more: the ledger keeps the amount as unknown.
      await store.finish(run, { phase: 'ended', state: run.state, reason: run.reason }, now());
      return reload(run);
    }
    return follow(run);
  }

  return { reconcile, observe: observed };
}
