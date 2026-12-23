import type { Scope } from '../auth/scopes.js';
import type { SqlDatabase } from '../store/sql.js';
import {
  claimJob,
  type Job,
  type JobMaintenanceResult,
  type JobSettlement,
  jobError,
  maintainJobs,
  newJobId,
  recoverableJobs,
  releaseJob,
  requestCancel,
  settleJob,
} from './job-store.js';

/**
 * Executes durable jobs. One attempt runs under a fenced lease of {@link JOB_LEASE_MS}; a runtime
 * that stops mid-attempt (a Worker isolate past its `waitUntil`, a restarted Node process) leaves the
 * lease to run out, and the next recovery pass resumes the job only when its kind is idempotent.
 * Otherwise the job is settled `failed` with reason `outcome_unknown`: a write whose outcome is
 * uncertain is never retried blindly.
 */

/** How long one claimed attempt may hold a job before another runner may take it over. */
export const JOB_LEASE_MS = 120_000;
/** Time a new job may wait for the runtime that created it before recovery starts it elsewhere. */
export const JOB_START_GRACE_MS = 30_000;

/** How one attempt runs. */
export interface JobAttemptContext {
  /**
   * True when the attempt runs inside a fixed budget (a scheduled run on a per-invocation limit):
   * the kind keeps to its documented bounded worst case and throws {@link JobDeferred} when the work
   * does not fit, instead of settling the job. False for an attempt a request or poll started.
   */
  readonly bounded: boolean;
}

/**
 * Thrown by a bounded attempt whose work did not fit its bounds. The runner gives the job back
 * unfinished (see `releaseJob`): the next poll resumes it without bounds, or a later recovery pass
 * tries again, and the attempt counts toward the kind's limit.
 */
export class JobDeferred extends Error {
  constructor(message = 'The task did not fit the bounded attempt') {
    super(message);
    this.name = 'JobDeferred';
  }
}

/** One kind of long operation. */
export interface JobKind {
  readonly kind: string;
  /**
   * True when re-running an attempt that may have partly happened is safe (it reads, or it replaces
   * state as a whole). False for writes whose outcome cannot be checked: an interrupted attempt is
   * then never retried.
   */
  readonly idempotent: boolean;
  /** Attempts before an idempotent job gives up; 1 for non-idempotent kinds. */
  readonly maxAttempts: number;
  /** Deadline of one attempt; must leave room within {@link JOB_LEASE_MS}. */
  readonly timeoutMs: number;
  /** Scope a client's token needs to cancel the job, when more than the scope that reads it. */
  readonly cancelScope?: Scope;
  /**
   * Whether the job's result may still be shown to its owner: false once the resource it acted on
   * is gone (for example the connection was deleted), so results do not outlive their source.
   */
  visible(job: Job): Promise<boolean>;
  /**
   * One attempt. Re-validates everything it relies on (the target still exists and is usable) before
   * acting, since a resumed attempt runs without the request that created the job. Resolves the
   * result the original request would have returned; a refusal the original request would have
   * answered with a tool error is a result too. Throws only for gateway faults.
   */
  run(job: Job, signal: AbortSignal, context: JobAttemptContext): Promise<Record<string, unknown>>;
}

export interface JobRunner {
  readonly kinds: ReadonlyMap<string, JobKind>;
  /** Claim and run one attempt of the job, if it is free to claim. Resolves the job as settled. */
  execute(jobId: string): Promise<Job | undefined>;
  /** Request cancellation; aborts the attempt at once when it runs in this runtime. */
  cancel(jobId: string): Promise<Job | undefined>;
  /**
   * Pick up to `limit` abandoned or never-started jobs and run them (one attempt each). With
   * `bounded`, each attempt keeps to its kind's bounded worst case; a job that does not fit is given
   * back unfinished and counted as `deferred`, and a job whose next attempt would be its last is
   * skipped, left for a poll's unbounded attempt.
   */
  recover(limit: number, options?: { bounded?: boolean }): Promise<{ recovered: number; deferred: number }>;
  /** Expire, settle and purge (see {@link maintainJobs}). */
  maintain(options?: { limit?: number; purgeLimit?: number }): Promise<JobMaintenanceResult>;
}

/** Days a job row is kept after it expired, for diagnostics; expired jobs already read as expired. */
export const JOB_PURGE_GRACE_MS = 24 * 60 * 60 * 1000;
/**
 * Rows one maintenance statement touches at most. On the Workers Free run budget the cron (every 15
 * minutes) therefore purges at most about 19,200 expired job rows a day.
 */
export const JOB_MAINTENANCE_LIMIT = 200;
/**
 * Expired job rows one maintenance pass deletes on a run budget at least Workers Paid's (or Node's
 * unbounded one): the same single statement, so the budget charge is unchanged, with ten times the
 * rows, about 192,000 a day on the same cron.
 */
export const JOB_PAID_PURGE_LIMIT = 2_000;

/** How an attempt ended: the job as it was left, and whether it was given back unfinished. */
interface Attempted {
  job: Job | undefined;
  deferred: boolean;
}

/** Attempts in flight in this runtime, so a local cancellation aborts at once. */
const running = new Map<string, AbortController>();

/** Abort the attempts of these cancelled jobs that run in this runtime. */
export function abortAttempts(jobIds: readonly string[]): void {
  for (const id of jobIds) running.get(id)?.abort(new Abort('cancelled'));
}

class Abort extends Error {
  constructor(readonly reason: 'cancelled' | 'timeout') {
    super(reason);
  }
}

export function createJobRunner(options: { db: SqlDatabase; kinds: readonly JobKind[]; now: () => number }): JobRunner {
  const { db, now } = options;
  const kinds = new Map<string, JobKind>();
  for (const kind of options.kinds) {
    if (kind.timeoutMs <= 0 || kind.timeoutMs > JOB_LEASE_MS / 2) {
      throw new RangeError(`job kind ${kind.kind} needs a timeout within half the lease`);
    }
    kinds.set(kind.kind, kind);
  }
  const attemptLimits = new Map([...kinds.values()].map((kind) => [kind.kind, kind.maxAttempts]));

  const settle = (job: Job, leaseId: string, settlement: JobSettlement) =>
    settleJob(db, job.id, leaseId, settlement, now());

  async function attempt(job: Job, leaseId: string, context: JobAttemptContext): Promise<Attempted> {
    const done = async (settlement: JobSettlement): Promise<Attempted> => ({
      job: await settle(job, leaseId, settlement),
      deferred: false,
    });
    const kind = kinds.get(job.kind);
    if (!kind) {
      return done({
        status: 'failed',
        error: jobError('internal', 'This gateway cannot run this kind of task'),
        message: 'Unknown task kind',
      });
    }
    // The claim already counted this attempt, so more than one means an earlier one may have run.
    if (job.attempts > 1 && !kind.idempotent) {
      return done({
        status: 'failed',
        error: jobError(
          'outcome_unknown',
          'An earlier attempt was interrupted and may have applied its change; it is not retried. Check the target before trying again.',
        ),
        message: 'Outcome unknown after an interrupted attempt',
      });
    }
    if (job.attempts > kind.maxAttempts) {
      return done({
        status: 'failed',
        error: jobError(
          'attempts_exhausted',
          `The task was interrupted or paused ${kind.maxAttempts} times and was stopped`,
        ),
        message: 'Stopped after repeated interruptions or pauses',
      });
    }
    const controller = new AbortController();
    running.set(job.id, controller);
    const timer = setTimeout(() => controller.abort(new Abort('timeout')), kind.timeoutMs);
    const abortReason = () => (controller.signal.aborted ? (controller.signal.reason as unknown) : undefined);
    try {
      const result = await kind.run(job, controller.signal, context);
      // Work that finished is reported as finished, even when a cancellation arrived meanwhile. A
      // tool error after an abort is the abort surfacing through the operation, not its outcome.
      const aborted = abortReason();
      if (!(aborted instanceof Abort && result.isError === true)) {
        return await done({ status: 'completed', result });
      }
      throw aborted;
    } catch (error) {
      const reason = abortReason();
      if (reason instanceof Abort && reason.reason === 'cancelled') {
        return done({
          status: 'cancelled',
          message: kind.idempotent
            ? 'Cancelled while running'
            : 'Cancelled while running; part of its work may have been applied',
        });
      }
      if (reason instanceof Abort && reason.reason === 'timeout') {
        return done({
          status: 'failed',
          error: jobError(
            kind.idempotent ? 'timeout' : 'outcome_unknown',
            kind.idempotent
              ? `The task did not finish within ${kind.timeoutMs} ms`
              : `The task did not finish within ${kind.timeoutMs} ms and may have applied part of its change`,
          ),
          message: 'Timed out',
        });
      }
      if (error instanceof JobDeferred && context.bounded) {
        const released = await releaseJob(
          db,
          job.id,
          leaseId,
          'Paused: it did not fit the scheduled run; the next status poll resumes it',
          now(),
        );
        return { job: released, deferred: true };
      }
      console.error('job attempt failed', error instanceof Error ? error.name : 'unknown');
      return done({
        status: 'failed',
        error: jobError('internal', 'The gateway could not complete this task'),
        message: 'Internal error',
      });
    } finally {
      clearTimeout(timer);
      if (running.get(job.id) === controller) running.delete(job.id);
    }
  }

  async function claimAndRun(jobId: string, context: JobAttemptContext): Promise<Attempted | undefined> {
    const leaseId = newJobId();
    const at = now();
    const claimed = await claimJob(db, jobId, { id: leaseId, until: at + JOB_LEASE_MS }, at);
    if (!claimed) return undefined;
    return attempt(claimed, leaseId, context);
  }

  async function execute(jobId: string): Promise<Job | undefined> {
    return (await claimAndRun(jobId, { bounded: false }))?.job;
  }

  return {
    kinds,
    execute,
    async cancel(jobId) {
      const job = await requestCancel(db, jobId, now());
      abortAttempts([jobId]);
      return job;
    },
    async recover(limit, recovery = {}) {
      const context: JobAttemptContext = { bounded: recovery.bounded ?? false };
      // A bounded attempt never takes a job's last attempt: a pause there would stop the job at
      // its limit, so that attempt is left to a poll, which runs without the bounds.
      const due = await recoverableJobs(db, now(), JOB_START_GRACE_MS, limit, {
        ...(context.bounded ? { beforeLastAttempt: attemptLimits } : {}),
      });
      let recovered = 0;
      let deferred = 0;
      for (const job of due) {
        const outcome = await claimAndRun(job.id, context);
        if (outcome?.deferred) deferred += 1;
        else if (outcome?.job) recovered += 1;
      }
      return { recovered, deferred };
    },
    maintain(maintenance = {}) {
      return maintainJobs(db, now(), {
        purgeGraceMs: JOB_PURGE_GRACE_MS,
        limit: maintenance.limit ?? JOB_MAINTENANCE_LIMIT,
        purgeLimit: maintenance.purgeLimit ?? maintenance.limit ?? JOB_MAINTENANCE_LIMIT,
      });
    },
  };
}
