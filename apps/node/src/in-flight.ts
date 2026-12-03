type FetchHandler = (request: Request) => Response | Promise<Response>;

export interface InFlightTracker {
  /** Wraps a fetch handler so each request counts until its handler settles and its body is done. */
  track(handler: FetchHandler): (request: Request) => Promise<Response>;
  /**
   * Counts `work` until it settles. Used for tool calls: a streamed response can be cancelled (a
   * closed socket) while its tool call is still waiting on an upstream and has yet to write its
   * audit row.
   */
  hold(work: Promise<unknown>): void;
  /** Requests currently counted. */
  readonly count: number;
  /** Resolves `true` once no request is in flight, or `false` when `timeoutMs` passes first. */
  idle(timeoutMs: number): Promise<boolean>;
}

/**
 * Counts in-flight requests so shutdown can close the database only after handlers stopped using it.
 * A request counts from dispatch until its response body finished streaming or was cancelled (a
 * destroyed socket cancels the body), or until its handler threw. Work handed to `hold` (every tool
 * call) counts separately until it settles, so a cancelled stream does not release a tool call that
 * is still running.
 */
export function createInFlightTracker(): InFlightTracker {
  let count = 0;
  const waiters = new Set<() => void>();
  const release = () => {
    count -= 1;
    if (count === 0) for (const wake of [...waiters]) wake();
  };

  function track(handler: FetchHandler) {
    return async (request: Request): Promise<Response> => {
      count += 1;
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        release();
      };
      let response: Response;
      try {
        response = await handler(request);
      } catch (error) {
        finish();
        throw error;
      }
      if (!response.body) {
        finish();
        return response;
      }
      const reader = response.body.getReader();
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const chunk = await reader.read();
            if (chunk.done) {
              controller.close();
              finish();
            } else controller.enqueue(chunk.value);
          } catch (error) {
            finish();
            controller.error(error);
          }
        },
        async cancel(reason) {
          finish();
          await reader.cancel(reason);
        },
      });
      return new Response(body, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    };
  }

  function hold(work: Promise<unknown>): void {
    count += 1;
    void work.then(release, release);
  }

  function idle(timeoutMs: number): Promise<boolean> {
    if (count === 0) return Promise.resolve(true);
    return new Promise((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        waiters.delete(wake);
        resolve(true);
      };
      const timer = setTimeout(() => {
        waiters.delete(wake);
        resolve(false);
      }, timeoutMs);
      timer.unref?.();
      waiters.add(wake);
    });
  }

  return {
    track,
    hold,
    get count() {
      return count;
    },
    idle,
  };
}
