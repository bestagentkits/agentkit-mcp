import type { Scope } from '../auth/scopes.js';
import type { SqlDatabase } from '../store/sql.js';
import {
  claimJob,
  endCancelledJob,
  findOwnedJob,
  type Job,
  type JobMaintenanceResult,
  type JobSettlement,
  jobError,
  maintainJobs,
  newJobId,
  recoverableJobs,
  releaseJob,
  renewLease,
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

/** How often a long attempt renews its lease: two renewals may fail before another runner takes over. */
export const JOB_HEARTBEAT_MS = 50_000;

/** How far an attempt got, as its upstream tells it. */
export interface JobProgress {
  progress: number;
  total?: number | undefined;
  message?: string | undefined;
}

/** How one attempt runs. */
export interface JobAttemptContext {
  /**
   * True when the attempt runs inside a fixed budget (a scheduled run on a per-invocation limit):
   * the kind keeps to its documented bounded worst case and throws {@link JobDeferred} when the work
   * does not fit, instead of settling the job. False for an attempt a request or poll started.
   */
  readonly bounded: boolean;
  /**
   * Tell whoever waits for this attempt how far it got. The job keeps the numbers only: a message is
   * the upstream's text, and is passed on to a waiting caller without being stored.
   */
  report(progress: JobProgress): void;
  /**
   * Leave something for whoever waits for the attempt when it ends, in memory only: what is too large
   * to store. Lost when nobody asks within {@link HANDED_OVER_MS}.
   */
  handOver(value: unknown): void;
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

/**
 * Thrown by a long kind that stored how far it got and wants a fresh attempt: the job stays `working`,
 * and whoever runs it starts it again at once.
 */
export class JobPaused extends Error {
  constructor() {
    super('The task goes on in another attempt');
    this.name = 'JobPaused';
  }
}

/** One kind of long operation. */
export interface JobKind {
  readonly kind: string;
  /**
   * True when re-running an attempt that may have partly happened is safe (it reads, or it replaces
   * state as a whole). False for writes whose outcome cannot be checked: an interrupted attempt is
   * then never retried. A function when it depends on the job.
   */
  readonly idempotent: boolean | ((job: Job) => boolean);
  /** Attempts before an idempotent job gives up; 1 for non-idempotent kinds. */
  readonly maxAttempts: number;
  /** Deadline of one attempt; must leave room within {@link JOB_LEASE_MS} unless `long`. */
  readonly timeoutMs: number;
  /**
   * An attempt that may outlast the lease: it renews the lease while it runs, and learns that way of a
   * cancellation another runtime recorded. Never resumed by a scheduled run, which has no time for it.
   */
  readonly long?: true;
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
  /** Records what is known of an attempt that was interrupted and is not repeated. Best effort. */
  interrupted?(job: Job): Promise<void>;
  /** Ends what the job stands for once it failed or was cancelled, if that did not end itself. Best effort. */
  left?(job: Job): Promise<void>;
}

export interface JobRunner {
  readonly kinds: ReadonlyMap<string, JobKind>;
  /**
   * Claim and run one attempt of the job, if it is free to claim. Resolves the job as settled.
   * `takeover` when the attempt that holds it is known to have died.
   */
  execute(jobId: string, options?: { takeover?: boolean }): Promise<Job | undefined>;
  /** Request cancellation; aborts the attempt at once when this runtime can reach it. */
  cancel(jobId: string): Promise<Job | undefined>;
  /**
   * Pick up to `limit` abandoned or never-started jobs and run them (one attempt each). With
   * `bounded`, each attempt keeps to its kind's bounded worst case; a job that does not fit is given
   * back unfinished and counted as `deferred`, and a job whose next attempt would be its last is
   * skipped, left for a poll's unbounded attempt.
   */
  recover(limit: number, options?: { bounded?: boolean }): Promise<{ recovered: number; deferred: number }>;
  /** Record a job that was cancelled while no attempt ran, when its kind has something to say about it. */
  recordCancelled(job: Job): Promise<void>;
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
  /** It goes on at once in another attempt, so whoever watches it goes on watching. */
  paused?: true;
}

/** Attempts in flight in this runtime, so a local cancellation aborts at once. */
const running = new Map<string, AbortController>();

/** Abort the attempts of these cancelled jobs that run in this runtime; the ids it found here. */
export function abortAttempts(jobIds: readonly string[]): Set<string> {
  const here = new Set(jobIds.filter((id) => running.has(id)));
  for (const id of here) running.get(id)?.abort(new Abort('cancelled'));
  return here;
}

/** What a watcher learns: that the attempt ended, how far it is, or neither within its wait. */
export interface AttemptNews {
  ended: boolean;
  progress?: JobProgress;
  /** Counts the reports of the attempt, so the next watch asks only for a later one. */
  seen: number;
  /** What the attempt left for its watchers when it ended (`JobAttemptContext.handOver`). */
  handedOver?: unknown;
}

/** The latest report of each attempt in this runtime. */
const reports = new Map<string, { progress: JobProgress; seen: number }>();
/** Between two pieces of news a watcher gets, so that watching a chatty call stays cheap. */
const PROGRESS_SPACING_MS = 2_000;
const watchers = new Map<string, Set<() => void>>();
/** Attempts that ended here lately, for a watcher that comes a moment after the end. */
const ended = new Set<string>();
const MAX_ENDED = 200;

function wake(jobId: string): void {
  for (const watcher of watchers.get(jobId) ?? []) watcher();
}

/** Long enough for a watcher that was just between two watches. */
const HANDED_OVER_MS = 10_000;
const handedOver = new Map<string, unknown>();

function noteEnded(jobId: string): void {
  reports.delete(jobId);
  ended.add(jobId);
  if (ended.size > MAX_ENDED) ended.delete(ended.values().next().value as string);
  const awaited = watchers.has(jobId);
  wake(jobId);
  if (!handedOver.has(jobId)) return;
  if (awaited) {
    handedOver.delete(jobId);
    return;
  }
  // Not a reason for a Node process to stay up.
  (setTimeout(() => handedOver.delete(jobId), HANDED_OVER_MS) as { unref?: () => void }).unref?.();
}

/**
 * Wait up to `waitMs` for the attempt of a job this runtime runs, or is about to run, to end or to
 * report something after `seen`. Costs no query.
 */
export function watchAttempt(jobId: string, options: { waitMs: number; seen: number }): Promise<AttemptNews> {
  const news = (): AttemptNews | undefined => {
    if (ended.has(jobId)) {
      const left = handedOver.get(jobId);
      return { ended: true, seen: options.seen, ...(left === undefined ? {} : { handedOver: left }) };
    }
    const report = reports.get(jobId);
    return report && report.seen > options.seen ? { ended: false, ...report } : undefined;
  };
  const known = news();
  if (known && (known.ended || options.seen === 0)) return Promise.resolve(known);
  return new Promise((resolve) => {
    const group = watchers.get(jobId) ?? new Set();
    const finish = (answer: AttemptNews) => {
      clearTimeout(timer);
      clearTimeout(spacing);
      group.delete(check);
      if (group.size === 0) watchers.delete(jobId);
      resolve(answer);
    };
    const readyAt = Date.now() + (options.seen > 0 ? PROGRESS_SPACING_MS : 0);
    const check = () => {
      const now = news();
      if (!now) return;
      const early = readyAt - Date.now();
      if (now.ended || early <= 0) finish(now);
      else if (!spacing) spacing = setTimeout(() => finish(news() ?? now), early);
    };
    let spacing: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(() => finish({ ended: false, seen: options.seen }), options.waitMs);
    group.add(check);
    watchers.set(jobId, group);
    check();
  });
}

class Abort extends Error {
  constructor(readonly reason: 'cancelled' | 'timeout' | 'lost') {
    super(reason);
  }
}

/** Whether the attempt with this signal was aborted because another one has its job now. */
export const hasLostLease = (signal: AbortSignal): boolean =>
  signal.aborted && signal.reason instanceof Abort && signal.reason.reason === 'lost';

/** The numbers of a report, as the job's status message keeps them. */
function progressText({ progress, total }: JobProgress): string {
  return total === undefined ? `Running, progress ${progress}` : `Running, ${progress} of ${total}`;
}

const isIdempotent = (kind: JobKind, job: Job): boolean =>
  typeof kind.idempotent === 'function' ? kind.idempotent(job) : kind.idempotent;

export function createJobRunner(options: {
  db: SqlDatabase;
  kinds: readonly JobKind[];
  now: () => number;
  /** Reaches the attempt of a cancelled job that runs in another runtime. Best effort. */
  abortElsewhere?: (job: Job) => Promise<void>;
}): JobRunner {
  const { db, now } = options;
  const kinds = new Map<string, JobKind>();
  for (const kind of options.kinds) {
    if (kind.timeoutMs <= 0 || (!kind.long && kind.timeoutMs > JOB_LEASE_MS / 2)) {
      throw new RangeError(`job kind ${kind.kind} needs a timeout within half the lease`);
    }
    kinds.set(kind.kind, kind);
  }
  const attemptLimits = new Map(
    [...kinds.values()].filter((kind) => !kind.long).map((kind) => [kind.kind, kind.maxAttempts]),
  );

  /** Store how a job ended; once more when the database did not answer, because it is known here only. */
  const settle = async (job: Job, leaseId: string, settlement: JobSettlement): Promise<Job | undefined> => {
    const store = () => settleJob(db, job.id, leaseId, settlement, now());
    try {
      return await store();
    } catch {
      const settled = await store();
      if (settled) return settled;
      // The first time may have counted.
      const found = await findOwnedJob(db, job.owner, job.id, now());
      return found.found && found.job.status === settlement.status ? found.job : undefined;
    }
  };

  /** Tell the kind of an attempt that may have applied its change and whose outcome nobody will learn. */
  async function recordInterrupted(job: Job): Promise<void> {
    const kind = kinds.get(job.kind);
    if (!kind?.interrupted || isIdempotent(kind, job)) return;
    await kind.interrupted(job).catch((error: unknown) => {
      console.error('interrupted job not recorded', error instanceof Error ? error.name : 'unknown');
    });
  }

  async function recordCancelled(job: Job): Promise<void> {
    if (job.attempts > 0) await recordInterrupted(job);
    await endLeft(job);
  }

  async function endLeft(job: Job): Promise<void> {
    await kinds
      .get(job.kind)
      ?.left?.(job)
      .catch((error: unknown) => {
        console.error('what a job left was not ended', error instanceof Error ? error.name : 'unknown');
      });
  }

  async function attempt(job: Job, leaseId: string, bounded: boolean): Promise<Attempted> {
    const done = async (settlement: JobSettlement): Promise<Attempted> => {
      const settled = await settle(job, leaseId, settlement);
      if (settled && settlement.status !== 'completed') await endLeft(settled);
      return { job: settled, deferred: false };
    };
    const kind = kinds.get(job.kind);
    if (!kind) {
      return done({
        status: 'failed',
        error: jobError('internal', 'This gateway cannot run this kind of task'),
        message: 'Unknown task kind',
      });
    }
    const idempotent = isIdempotent(kind, job);
    // The claim already counted this attempt, so more than one means an earlier one may have run.
    if (job.attempts > 1 && !idempotent) {
      await recordInterrupted(job);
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
    const context: JobAttemptContext = {
      bounded,
      report(progress) {
        reports.set(job.id, { progress, seen: (reports.get(job.id)?.seen ?? 0) + 1 });
        wake(job.id);
      },
      handOver(value) {
        handedOver.set(job.id, value);
      },
    };
    const heartbeat = kind.long
      ? setInterval(async () => {
          const report = reports.get(job.id);
          try {
            const lease = await renewLease(
              db,
              job.id,
              leaseId,
              now() + JOB_LEASE_MS,
              report ? progressText(report.progress) : null,
              now(),
            );
            if (!lease.held) controller.abort(new Abort('lost'));
            else if (lease.cancelled) controller.abort(new Abort('cancelled'));
          } catch (error) {
            // The next beat tries again; the lease outlasts two of them.
            console.error('job lease not renewed', error instanceof Error ? error.name : 'unknown');
          }
        }, JOB_HEARTBEAT_MS)
      : undefined;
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
          message: idempotent
            ? 'Cancelled while running'
            : 'Cancelled while running; part of its work may have been applied',
        });
      }
      if (error instanceof JobPaused && !(reason instanceof Abort && reason.reason === 'lost')) {
        return { job: await releaseJob(db, job.id, leaseId, 'Running', now()), deferred: true, paused: true };
      }
      if (reason instanceof Abort && reason.reason === 'timeout') {
        return done({
          status: 'failed',
          error: jobError(
            idempotent ? 'timeout' : 'outcome_unknown',
            idempotent
              ? `The task did not finish within ${kind.timeoutMs} ms`
              : `The task did not finish within ${kind.timeoutMs} ms and may have applied part of its change`,
          ),
          message: 'Timed out',
        });
      }
      // Another runner took the job over and settles it.
      if (reason instanceof Abort && reason.reason === 'lost') return { job: undefined, deferred: false };
      if (error instanceof JobDeferred && bounded) {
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
      clearInterval(heartbeat);
      if (running.get(job.id) === controller) running.delete(job.id);
    }
  }

  async function claimAndRun(jobId: string, bounded: boolean, takeover = false): Promise<Attempted | undefined> {
    const leaseId = newJobId();
    const at = now();
    const claimed = await claimJob(db, jobId, { id: leaseId, until: at + JOB_LEASE_MS }, at, takeover);
    if (!claimed) return undefined;
    ended.delete(jobId);
    let attempted: Attempted | undefined;
    try {
      attempted = await attempt(claimed, leaseId, bounded);
      return attempted;
    } finally {
      if (!attempted?.paused) noteEnded(jobId);
    }
  }

  async function execute(jobId: string, attemptOptions: { takeover?: boolean } = {}): Promise<Job | undefined> {
    const attempted = await claimAndRun(jobId, false, attemptOptions.takeover);
    if (attempted) return attempted.job;
    // Nothing to claim: it ended, runs elsewhere, or its runner stopped while it was being cancelled.
    const cancelled = await endCancelledJob(db, jobId, now(), attemptOptions.takeover);
    if (cancelled) await recordCancelled(cancelled);
    return cancelled;
  }

  return {
    kinds,
    execute,
    async cancel(jobId) {
      const job = await requestCancel(db, jobId, now());
      // An attempt of this runtime that only lost its lease still ends by itself and records how.
      const here = abortAttempts([jobId]).has(jobId);
      // Cancelled at once: it never began, waits for its next attempt, or its runner is gone.
      if (!here && job?.status === 'cancelled') await recordCancelled(job);
      if (job && job.status === 'working') {
        await options.abortElsewhere?.(job).catch((error: unknown) => {
          console.error('running job not told of its cancellation', error instanceof Error ? error.name : 'unknown');
        });
      }
      return job;
    },
    async recover(limit, recovery = {}) {
      const bounded = recovery.bounded ?? false;
      // A bounded attempt never takes a job's last attempt: a pause there would stop the job at
      // its limit, so that attempt is left to a poll, which runs without the bounds.
      const due = await recoverableJobs(db, now(), JOB_START_GRACE_MS, limit, {
        ...(bounded ? { beforeLastAttempt: attemptLimits } : {}),
      });
      let recovered = 0;
      let deferred = 0;
      for (const job of due) {
        const outcome = await claimAndRun(job.id, bounded);
        if (outcome?.deferred) deferred += 1;
        else if (outcome?.job) recovered += 1;
      }
      return { recovered, deferred };
    },
    recordCancelled,
    maintain(maintenance = {}) {
      return maintainJobs(db, now(), {
        purgeGraceMs: JOB_PURGE_GRACE_MS,
        limit: maintenance.limit ?? JOB_MAINTENANCE_LIMIT,
        purgeLimit: maintenance.purgeLimit ?? maintenance.limit ?? JOB_MAINTENANCE_LIMIT,
      });
    },
  };
}
