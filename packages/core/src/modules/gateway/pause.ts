/** Waits `ms`, or less when `signal` aborts first, with the injected `sleep` when there is one. */
export function pause(ms: number, sleep?: (ms: number) => Promise<void>, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const end = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
    };
    const done = () => {
      end();
      resolve();
    };
    signal?.addEventListener('abort', done, { once: true });
    if (!sleep) {
      timer = setTimeout(done, ms);
      return;
    }
    sleep(ms).then(done, (error: unknown) => {
      end();
      reject(error);
    });
  });
}
