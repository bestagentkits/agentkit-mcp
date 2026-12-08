import { AsyncLocalStorage } from 'node:async_hooks';

/** The part of the Workers execution context this adapter uses. */
export interface WaitUntil {
  waitUntil(promise: Promise<unknown>): void;
}

/**
 * The execution context of the request whose code is running. Async context follows every await
 * and promise a request's handler starts, so work it schedules finds its own request even while
 * other requests run concurrently in the same isolate (`nodejs_compat` provides the API).
 */
const requestContext = new AsyncLocalStorage<WaitUntil>();

/** Runs `handle` as the code of the request that `ctx` belongs to. */
export function withRequestContext<T>(ctx: WaitUntil | undefined, handle: () => T): T {
  return ctx ? requestContext.run(ctx, handle) : handle();
}

/**
 * Keeps `work` alive past the response under the `waitUntil` of the request that started it. Outside
 * a request nothing holds it: the work still runs, and anything the isolate stops is recovered by the
 * next cron run. Throws when that request already ended, as `waitUntil` does.
 */
export function keepAliveInRequest(work: Promise<unknown>): void {
  requestContext.getStore()?.waitUntil(work);
}
