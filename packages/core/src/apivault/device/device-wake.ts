/**
 * In-process wake-ups for the device route (ADR 0041). A queued grant wakes a long poll of the same
 * device, and a device's answer wakes the call waiting for it, when both run in this process (Node).
 * Across processes or Workers isolates nothing is shared and both sides fall back to their bounded
 * database reads, so a wake-up is only ever a shortcut, never needed for correctness.
 */

const waiters = new Map<string, Set<() => void>>();

export function wake(key: string): void {
  const set = waiters.get(key);
  if (!set) return;
  waiters.delete(key);
  for (const resolve of set) resolve();
}

/** Resolve after `ms`, on `wake(key)`, or when `signal` aborts, whichever comes first. */
export function sleepUnlessWoken(key: string, ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    let set = waiters.get(key);
    if (!set) {
      set = new Set();
      waiters.set(key, set);
    }
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      const current = waiters.get(key);
      current?.delete(done);
      if (current?.size === 0) waiters.delete(key);
      resolve();
    };
    const timer = setTimeout(done, Math.max(0, ms));
    set.add(done);
    if (signal?.aborted) done();
    else signal?.addEventListener('abort', done, { once: true });
  });
}

export const deviceQueueKey = (owner: string, deviceId: string) => `q\u0000${owner}\u0000${deviceId}`;
export const jobKey = (owner: string, jobId: string) => `j\u0000${owner}\u0000${jobId}`;
