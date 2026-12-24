import type { BrokerStop } from './sandbox-model.js';

/**
 * Admission of sandboxed runs on one gateway instance (ADR 0042, ADR 0043): how many runs the
 * instance holds at once, and how many of them one owner may hold. An owner past their share is
 * refused at once; a run past the instance's capacity waits in a short first-in, first-out queue
 * (at most one waiting run per owner, since an owner with a run in progress is refused before it
 * queues) and is refused if no slot frees in time. Every refusal is `runtime_busy`, retryable, and
 * nothing of the run has started.
 */

export interface AdmissionLimits {
  /** Runs the instance holds at once. */
  maxRuns: number;
  /** Longest wait for a free slot before the run is refused. */
  queueMs: number;
  /** Runs that may wait at once. */
  maxQueued: number;
  /** Of `maxRuns`, how many long runs in the background leave to the requests this instance serves. */
  keptForRequests?: number;
}

/** Who asks for a run, and how many runs at once they may hold. */
export interface RunOwner {
  key: string;
  maxRuns: number;
  /** A long run nobody waits for in a request (ADR 0067). */
  background?: boolean;
}

/** The default share of one owner: one run at a time (`GATEWAY_SANDBOX_RUNS_PER_OWNER`). */
export const DEFAULT_RUNS_PER_OWNER = 1;

/** How long a run in the background waits before it asks for a place again. */
export const BACKGROUND_RETRY_MS = 2_000;
/** One that has not asked for this long gave up, or its runtime is gone. */
const WAITS_NO_MORE_MS = 3 * BACKGROUND_RETRY_MS;

export type Admission = { ok: true; release: () => void } | { ok: false; stop: BrokerStop };

export interface RunAdmission {
  admit(owner: RunOwner | undefined, signal: AbortSignal): Promise<Admission>;
  /** Runs in progress now (for tests and metrics). */
  active(): number;
}

export function ownerBusy(maxRuns: number): BrokerStop {
  return {
    code: 'runtime_busy',
    message:
      maxRuns === 1
        ? 'You already have a sandboxed run in progress on this gateway instance'
        : `You already have ${maxRuns} sandboxed runs in progress on this gateway instance`,
    remediation: 'Wait for your other run to finish, then repeat the request; nothing was run.',
  };
}

export function instanceBusy(maxRuns: number): BrokerStop {
  return {
    code: 'runtime_busy',
    message: `This gateway instance is already running ${maxRuns} sandboxed runs`,
    remediation: 'Repeat the request shortly; nothing was run.',
  };
}

const CANCELLED_BEFORE_START: BrokerStop = {
  code: 'cancelled',
  message: 'The run was cancelled before it started',
  remediation: 'Run the code again if you still need its result.',
};

interface Waiter {
  owner: string | undefined;
  grant: () => void;
  refuse: (stop: BrokerStop) => void;
}

export function createRunAdmission(limits: AdmissionLimits): RunAdmission {
  let running = 0;
  let long = 0;
  const maxLong = Math.max(1, limits.maxRuns - (limits.keptForRequests ?? 0));
  const perOwner = new Map<string, number>();
  const queue: Waiter[] = [];
  /** Owners whose long run found no place: since when, and when it last asked. */
  const waiting = new Map<string, { since: number; asked: number }>();

  const forgetTheGone = (now: number) => {
    for (const [owner, { asked }] of waiting) if (now - asked > WAITS_NO_MORE_MS) waiting.delete(owner);
  };
  /** Whether a long run of somebody else has waited longer than one of `key`, which then lets it go first. */
  const othersFirst = (key: string, now: number) => {
    const since = waiting.get(key)?.since ?? now;
    return [...waiting].some(([owner, other]) => owner !== key && other.since < since);
  };

  const hold = (owner: string | undefined) => {
    running += 1;
    if (owner !== undefined) perOwner.set(owner, (perOwner.get(owner) ?? 0) + 1);
  };
  const letGo = (owner: string | undefined) => {
    running -= 1;
    if (owner !== undefined) {
      const left = (perOwner.get(owner) ?? 1) - 1;
      if (left <= 0) perOwner.delete(owner);
      else perOwner.set(owner, left);
    }
    const next = queue.shift();
    if (next) next.grant();
  };
  const releaser = (owner: string | undefined, onRelease?: () => void) => {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      onRelease?.();
      letGo(owner);
    };
  };

  return {
    active: () => running,
    async admit(owner, signal) {
      if (signal.aborted) return { ok: false, stop: CANCELLED_BEFORE_START };
      const key = owner?.key;
      if (owner?.background) {
        // It never queues: a run in the background asks again by itself, and takes no place meanwhile.
        if ((perOwner.get(owner.key) ?? 0) >= owner.maxRuns) return { ok: false, stop: ownerBusy(owner.maxRuns) };
        const now = Date.now();
        forgetTheGone(now);
        if (long >= maxLong || running >= limits.maxRuns || queue.length > 0 || othersFirst(owner.key, now)) {
          waiting.set(owner.key, { since: waiting.get(owner.key)?.since ?? now, asked: now });
          return { ok: false, stop: instanceBusy(limits.maxRuns) };
        }
        waiting.delete(owner.key);
        hold(key);
        long += 1;
        const release = releaser(key, () => {
          long -= 1;
        });
        return { ok: true, release };
      }
      if (owner && (perOwner.get(owner.key) ?? 0) + queue.filter((w) => w.owner === key).length >= owner.maxRuns) {
        return { ok: false, stop: ownerBusy(owner.maxRuns) };
      }
      if (running < limits.maxRuns && queue.length === 0) {
        hold(key);
        return { ok: true, release: releaser(key) };
      }
      if (queue.length >= limits.maxQueued || limits.queueMs <= 0) {
        return { ok: false, stop: instanceBusy(limits.maxRuns) };
      }
      return new Promise<Admission>((resolve) => {
        const waiter: Waiter = {
          owner: key,
          grant: () => {
            cleanup();
            hold(key);
            resolve({ ok: true, release: releaser(key) });
          },
          refuse: (stop) => {
            cleanup();
            const index = queue.indexOf(waiter);
            if (index >= 0) queue.splice(index, 1);
            resolve({ ok: false, stop });
          },
        };
        const timer = setTimeout(() => waiter.refuse(instanceBusy(limits.maxRuns)), limits.queueMs);
        const onAbort = () => waiter.refuse(CANCELLED_BEFORE_START);
        const cleanup = () => {
          clearTimeout(timer);
          signal.removeEventListener('abort', onAbort);
        };
        signal.addEventListener('abort', onAbort, { once: true });
        queue.push(waiter);
      });
    },
  };
}
