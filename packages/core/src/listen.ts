import type { ServerEvent, ServerEventBus } from '@modelcontextprotocol/server';
import type { CatalogRevision, ChangeFeed } from './modules/module.js';

/**
 * How often an open `subscriptions/listen` stream reads the caller's change counters. Each read is
 * one storage query, so this and {@link LISTEN_MAX_POLLS} bound a stream's cost.
 */
export const LISTEN_POLL_INTERVAL_MS = 30_000;

/**
 * Reads one stream makes at most before it ends gracefully (about 20 minutes at the default
 * interval); the client opens a new stream when this one completes. {@link listenMaxPolls} lowers it
 * so a whole listen invocation stays within {@link LISTEN_INVOCATION_QUERY_BUDGET}.
 */
export const LISTEN_MAX_POLLS = 40;

/** Storage queries one listen invocation may make in all: the Workers Free limit per invocation. */
export const LISTEN_INVOCATION_QUERY_BUDGET = 50;

/**
 * Whether a stream may open after `spent` storage queries in its invocation (schema migration) and
 * the `admitQueries` its admission will make: only when at least one poll would be left after the
 * baseline read. Checked before admission charges the owner's rate limit, so a stream that could
 * never poll does not use up one of the owner's opens; the client re-listens on the warm instance.
 */
export function listenCanOpen(spent: number, admitQueries: number): boolean {
  return listenMaxPolls(spent + admitQueries) > 0;
}

/**
 * Every this many polls a stream re-checks that the caller's token still verifies (signature,
 * issuer key, expiry, owner pin) and still gets a change feed. It costs no storage query.
 */
export const LISTEN_REVALIDATE_POLLS = 10;

/**
 * Listen streams one owner may hold open in one runtime instance. Not a global bound: across
 * instances, opening a stream is also charged to the owner's rate limit by the module offering the
 * feed (see {@link ChangeFeed.admit}).
 */
export const MAX_LISTEN_STREAMS_PER_OWNER = 4;

/**
 * The polls a stream may make after `spent` storage queries in its invocation (schema migration,
 * admission) and its baseline read, capped at `cap`. Zero when nothing is left: the stream is
 * acknowledged and completes at once, and the client re-listens on a warm instance.
 */
export function listenMaxPolls(spent: number, cap: number = LISTEN_MAX_POLLS): number {
  return Math.max(0, Math.min(cap, LISTEN_INVOCATION_QUERY_BUDGET - spent - 1));
}

/** JSON-RPC code the SDK's own listen router answers a full subscription table with. */
const SUBSCRIPTION_LIMIT_CODE = -32603;

export interface ListenOptions {
  feed: ChangeFeed;
  /** When the caller's token expires (epoch milliseconds); the stream ends then. */
  expiresAtMs: number;
  intervalMs?: number;
  maxPolls?: number;
  now?: () => number;
  /** Called once per counter read, for telemetry. */
  onPoll?: (outcome: 'unchanged' | 'changed' | 'error') => void;
  /**
   * Whether the caller is still authorized, asked every {@link LISTEN_REVALIDATE_POLLS} polls; the
   * stream ends when it answers false or throws.
   */
  revalidate?: () => Promise<boolean>;
  revalidateEvery?: number;
}

const EVENTS: readonly [keyof CatalogRevision, ServerEvent][] = [
  ['tools', { kind: 'tools_list_changed' }],
  ['prompts', { kind: 'prompts_list_changed' }],
  ['resources', { kind: 'resources_list_changed' }],
];

/**
 * A {@link ServerEventBus} for one listen stream, fed by polling the caller's change counters. The
 * SDK's listen router subscribes once, after it acknowledged the filter; the bus reads a baseline
 * then, and publishes a `*_list_changed` event for every counter that moved since the previous
 * read. It calls `end` when the stream should complete: at token expiry, after the last poll, or
 * when storage fails (the client re-listens and re-lists, so no change is lost). Never published to
 * from outside.
 */
export function pollingEventBus(options: ListenOptions, end: () => void): ServerEventBus {
  const now = options.now ?? Date.now;
  const intervalMs = options.intervalMs ?? LISTEN_POLL_INTERVAL_MS;
  const maxPolls = options.maxPolls ?? LISTEN_MAX_POLLS;
  const revalidateEvery = Math.max(1, options.revalidateEvery ?? LISTEN_REVALIDATE_POLLS);
  return {
    publish() {
      // Events come only from the poll below; nothing else may push into a principal's stream.
    },
    subscribe(listener) {
      let stopped = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let polls = 0;
      let baseline: CatalogRevision | undefined;
      const finish = () => {
        if (stopped) return;
        stopped = true;
        if (timer !== undefined) clearTimeout(timer);
        end();
      };
      const schedule = () => {
        if (stopped) return;
        const remaining = options.expiresAtMs - now();
        if (remaining <= 0 || polls >= maxPolls) {
          finish();
          return;
        }
        timer = setTimeout(() => void tick(), Math.min(intervalMs, remaining));
      };
      const read = async (): Promise<CatalogRevision | undefined> => {
        try {
          return await options.feed.revision();
        } catch {
          options.onPoll?.('error');
          finish();
          return undefined;
        }
      };
      const stillAuthorized = async (): Promise<boolean> => {
        if (!options.revalidate) return true;
        try {
          return await options.revalidate();
        } catch {
          return false;
        }
      };
      const tick = async () => {
        if (stopped) return;
        if (options.expiresAtMs - now() <= 0) {
          finish();
          return;
        }
        if (polls > 0 && polls % revalidateEvery === 0 && !(await stillAuthorized())) {
          finish();
          return;
        }
        if (stopped) return;
        polls += 1;
        const current = await read();
        if (!current || stopped) return;
        const previous = baseline;
        baseline = current;
        const moved = previous ? EVENTS.filter(([key]) => current[key] !== previous[key]) : [];
        options.onPoll?.(moved.length > 0 ? 'changed' : 'unchanged');
        for (const [, event] of moved) listener(event);
        schedule();
      };
      void read().then((first) => {
        if (!first || stopped) return;
        baseline ??= first;
        schedule();
      });
      return () => {
        stopped = true;
        if (timer !== undefined) clearTimeout(timer);
      };
    },
  };
}

/** Counts open listen streams per owner, so one owner cannot hold an unbounded number open. */
export class ListenStreamLimiter {
  readonly #open = new Map<string, number>();
  constructor(readonly perOwner: number = MAX_LISTEN_STREAMS_PER_OWNER) {}

  /** Takes a slot for `owner`; returns its release (idempotent), or undefined when the owner is at the limit. */
  acquire(owner: string): (() => void) | undefined {
    const count = this.#open.get(owner) ?? 0;
    if (count >= this.perOwner) return undefined;
    this.#open.set(owner, count + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (this.#open.get(owner) ?? 1) - 1;
      if (left <= 0) this.#open.delete(owner);
      else this.#open.set(owner, left);
    };
  }
}

/**
 * The answer to a listen request over the owner's limit, shaped as the SDK's own listen router
 * answers it. `retryAfter` (seconds) is set when the owner's rate limit, not the instance's stream
 * cap, refused it.
 */
export function listenLimitResponse(id: unknown, retryAfter?: number): Response {
  return Response.json(
    {
      jsonrpc: '2.0',
      id: typeof id === 'string' || typeof id === 'number' ? id : null,
      error: {
        code: SUBSCRIPTION_LIMIT_CODE,
        message: 'Subscription limit reached',
        ...(retryAfter === undefined ? {} : { data: { retryAfter } }),
      },
    },
    { status: 200 },
  );
}

/**
 * Serves one listen request and frees the owner's slot when its stream ends, however it ends. Anything but an event stream
 * (an error answered as JSON) frees the slot at once.
 */
export async function serveListenStream(serve: () => Promise<Response>, release: () => void): Promise<Response> {
  let response: Response;
  try {
    response = await serve();
  } catch (error) {
    release();
    throw error;
  }
  if (!response.body || !response.headers.get('content-type')?.startsWith('text/event-stream')) {
    release();
    return response;
  }
  const reader = response.body.getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          release();
          controller.close();
        } else controller.enqueue(value);
      } catch (error) {
        release();
        controller.error(error);
      }
    },
    async cancel(reason) {
      release();
      // Cancelling the SDK's stream tears the subscription down, which stops the polling.
      await reader.cancel(reason).catch(() => undefined);
    },
  });
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}
