import type { SwarmEventsView, SwarmRunView } from '@agentkit-mcp/core/console-api';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { ApiResult, ConsoleClient, Failure } from './api.js';
import { useConsole } from './state.js';
import type { SwarmEvent } from './swarm.js';

/**
 * Follows one run by polling its numbered events. The cursor is the last event on the page, so a
 * reader that lost the connection, hid the tab or slept continues exactly where it stopped.
 */

const PAGE_SIZE = 100;
/** Leave time for both reads and paint inside the two-second overview target. */
const ACTIVE_GROUP_MS = 1_500;
const FAST_MS = 4_000;
/** While the run waits for something, nothing changes by the second. */
const SLOW_MS = 10_000;
/** Money can move without an event, so the run itself is read at least this often. */
const RUN_MAX_AGE_MS = 12_000;
const RETRY_MAX_MS = 60_000;
/** A read that takes longer counts as unanswered, so a hung connection never passes for a live one. */
export const READ_LIMIT_MS = 20_000;

export type Connection =
  /** Nothing was read yet. */
  | 'loading'
  | 'connected'
  | 'reconnecting'
  /** The run is over and every retained event was read. */
  | 'ended'
  /** Asking again cannot help: signed out, not allowed, or no such run. */
  | 'lost';

export interface RunFeed {
  run: SwarmRunView | null;
  events: SwarmEvent[];
  /** The last event read. */
  cursor: number;
  connection: Connection;
  /** Why the last read failed; null once one worked. */
  failure: Failure | null;
  /** Failures in a row. */
  retries: number;
  /** When the gateway last answered. */
  checkedAt: number | null;
  /** Runtime events can expire before the authorized gateway summary and files do. */
  historyExpired?: boolean;
}

export const EMPTY_FEED: RunFeed = {
  run: null,
  events: [],
  cursor: 0,
  connection: 'loading',
  failure: null,
  retries: 0,
  checkedAt: null,
};

/** This feed requests unfiltered pages. Advance only through a contiguous sequence, even on the last page. */
export function withPage(feed: RunFeed, page: SwarmEventsView, checkedAt: number): RunFeed {
  const events = [...feed.events];
  let { cursor } = feed;
  let gap = false;
  for (const event of [...page.events].sort((a, b) => a.seq - b.seq)) {
    if (event.seq <= cursor) continue;
    if (event.seq !== cursor + 1 || event.seq > page.lastSeq) {
      gap = true;
      break;
    }
    events.push(event);
    cursor = event.seq;
  }
  // A page that promises more but delivers nothing new must also back off. Retrying from the
  // last confirmed event lets the gateway supply the missing step without duplicating earlier ones.
  if (gap || (cursor === feed.cursor && cursor < page.lastSeq) || (page.finished && cursor > page.lastSeq)) {
    return withFailure(
      { ...feed, cursor, events: cursor === feed.cursor ? feed.events : events },
      {
        ok: false,
        kind: 'error',
        status: null,
        code: 'event_gap',
        message: 'Some activity is missing. Trying again from the last confirmed step.',
        receivedAt: checkedAt,
      },
    );
  }
  const over = page.finished && cursor >= page.lastSeq;
  return {
    ...feed,
    events: cursor === feed.cursor ? feed.events : events,
    cursor,
    historyExpired: false,
    connection: over ? 'ended' : 'connected',
    failure: null,
    retries: 0,
    checkedAt,
  };
}

const FINAL_CODES = new Set(['expired', 'not_found']);
const lostAccess = (failure: Failure) =>
  failure.kind === 'signed_out' ||
  failure.kind === 'denied' ||
  failure.kind === 'missing' ||
  FINAL_CODES.has(failure.code);

/** Keep previous reads only through a temporary failure, never after loss of access. */
export function withFailure(feed: RunFeed, failure: Failure): RunFeed {
  const final = lostAccess(failure);
  return {
    ...(final ? EMPTY_FEED : feed),
    connection: final ? 'lost' : 'reconnecting',
    failure,
    retries: feed.retries + 1,
  };
}

const HOUR_MS = 3_600_000;

/** A run that ended is read on only while its content is being saved or deleted, or soon will be. */
function contentDelay({ content, expiresAt }: SwarmRunView, now: number): number | null {
  const { state, availableUntil, runtimeDeletion } = content;
  if (state === 'collecting' || state === 'deleting') return FAST_MS;
  if (state === 'available') return availableUntil !== null && availableUntil - now < HOUR_MS ? RETRY_MAX_MS : null;
  return state === 'deleted' && !runtimeDeletion?.confirmed && now < expiresAt ? RETRY_MAX_MS : null;
}

/** How long to wait after `retries` failures in a row. */
export function backoffMs(retries: number, failure: Failure): number {
  const backoff = Math.min(RETRY_MAX_MS, 1_000 * 2 ** retries);
  return failure.retryAfter ? Math.max(backoff, failure.retryAfter * 1_000) : backoff;
}

/** How long to wait before the next read, or null when there is nothing left to ask. */
export function nextDelay(feed: RunFeed, now = Date.now()): number | null {
  if (feed.connection === 'lost') return null;
  if (feed.connection === 'ended') return feed.run && contentDelay(feed.run, now);
  if (feed.failure) {
    return backoffMs(feed.retries, feed.failure);
  }
  if (feed.run?.state === 'active' && feed.run.assignments.length > 1) return ACTIVE_GROUP_MS;
  const busy = feed.run === null || ['starting', 'planning', 'active', 'recovering'].includes(feed.run.state);
  return busy ? FAST_MS : SLOW_MS;
}

export interface FeedPorts {
  events: (after: number, limit: number, signal: AbortSignal) => Promise<ApiResult<SwarmEventsView>>;
  run: (signal: AbortSignal) => Promise<ApiResult<SwarmRunView>>;
  visible: () => boolean;
  now: () => number;
  onChange: (feed: RunFeed) => void;
}

export interface Follower {
  /** Read now: the tab came back, the network did, or the person changed something. */
  poke: () => void;
  stop: () => void;
}

/**
 * The answer of one read, or a failure once it took too long or `unwanted` fired; the request itself is then
 * given up.
 */
export function inTime<T>(
  ask: (signal: AbortSignal) => Promise<ApiResult<T>>,
  now: () => number,
  unwanted?: AbortSignal,
): Promise<ApiResult<T>> {
  return new Promise((resolve) => {
    const request = new AbortController();
    const giveUp = () => {
      clearTimeout(limit);
      resolve({
        ok: false,
        kind: 'offline',
        status: null,
        code: 'no_answer',
        message: 'The gateway did not answer in time',
        receivedAt: now(),
      });
      request.abort();
    };
    const limit = setTimeout(giveUp, READ_LIMIT_MS);
    unwanted?.addEventListener('abort', giveUp);
    ask(request.signal).then((answer) => {
      clearTimeout(limit);
      resolve(answer);
    }, giveUp);
  });
}

/** Reads one page at a time, never two at once, and nothing at all while the tab is hidden. */
export function followRun(ports: FeedPorts): Follower {
  let feed = EMPTY_FEED;
  let runReadAt = Number.NEGATIVE_INFINITY;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let reading = false;
  let again = false;
  let stopped = false;

  const show = (next: RunFeed) => {
    feed = next;
    if (!stopped) ports.onChange(feed);
  };
  /** Whether another page waits. */
  async function read(refreshRun: boolean): Promise<boolean> {
    const answer = await inTime((signal) => ports.events(feed.cursor, PAGE_SIZE, signal), ports.now);
    if (stopped) return false;
    if (!answer.ok) {
      if (answer.status !== 410 || (answer.code !== 'content_deleted' && answer.code !== 'expired')) {
        show(withFailure(feed, answer));
        return false;
      }
      // The runtime may no longer have events. Ask the gateway under the current session before
      // showing anything retained. An expired history alone proves neither access nor completion.
      const known = { ...EMPTY_FEED, retries: feed.retries };
      const summary = await inTime(ports.run, ports.now);
      if (stopped) return false;
      if (!summary.ok) show(withFailure(known, summary));
      else if (!summary.data.finished)
        show(withFailure({ ...known, run: summary.data }, { ...answer, code: 'event_gap' }));
      else
        show({
          ...EMPTY_FEED,
          run: summary.data,
          checkedAt: ports.now(),
          connection: 'ended',
          historyExpired: answer.code === 'expired',
        });
      return false;
    }
    const known = feed;
    const page = answer.data;
    const next = withPage(known, page, ports.now());
    if (next.failure) {
      show(next);
      return false;
    }
    const moved =
      next.connection === 'ended' ||
      next.cursor !== known.cursor ||
      page.state !== known.run?.state ||
      ports.now() - runReadAt >= RUN_MAX_AGE_MS;
    if (refreshRun || moved) {
      const run = await inTime(ports.run, ports.now);
      if (stopped) return false;
      if (!run.ok) {
        // The page of events is good; only the summary above it is behind.
        show(withFailure(next, run));
        return false;
      }
      runReadAt = ports.now();
      show({ ...next, run: run.data });
    } else show(next);
    return next.connection !== 'ended' && next.cursor < page.lastSeq && next.cursor > known.cursor;
  }

  async function round(): Promise<void> {
    if (stopped || !ports.visible()) return;
    if (reading) {
      again = true;
      return;
    }
    clearTimeout(timer);
    reading = true;
    let poked = again;
    do {
      again = false;
      while ((await read(poked)) && ports.visible()) poked = false;
      poked = true;
    } while (again && !stopped);
    reading = false;
    const delay = nextDelay(feed, ports.now());
    if (!stopped && delay !== null) timer = setTimeout(round, delay);
  }

  void round();
  return {
    poke: () => {
      runReadAt = Number.NEGATIVE_INFINITY;
      void round();
    },
    stop: () => {
      stopped = true;
      clearTimeout(timer);
    },
  };
}

/** The live state of one run, and a way to read it at once after a change. */
export function useRunFeed(runId: string): { feed: RunFeed; refresh: () => void } {
  const { client, onSignedOut } = useConsole();
  const [feed, setFeed] = useState(EMPTY_FEED);
  const follower = useRef<Follower | null>(null);
  useEffect(() => {
    const current = followRun({
      events: (after, limit, signal) =>
        client.get('GET /swarm/runs/{runId}/events', { runId }, { after, limit }, signal),
      run: (signal) => client.get('GET /swarm/runs/{runId}', { runId }, {}, signal),
      visible: () => document.visibilityState === 'visible',
      now: Date.now,
      onChange: (next) => {
        setFeed(next);
        if (next.failure?.kind === 'signed_out') onSignedOut();
      },
    });
    follower.current = current;
    const wake = () => {
      if (document.visibilityState === 'visible') current.poke();
    };
    document.addEventListener('visibilitychange', wake);
    window.addEventListener('online', wake);
    return () => {
      current.stop();
      document.removeEventListener('visibilitychange', wake);
      window.removeEventListener('online', wake);
    };
  }, [client, runId, onSignedOut]);
  return { feed, refresh: () => follower.current?.poke() };
}

/** Most runs the gateway lists at once. */
export const RUNS_PAGE = 50;

/**
 * The newest runs as they are now, and whether older ones may follow. The list alone is each run as the gateway last saw it, so a run
 * could wait for the person unseen; reading an unfinished run asks the service that runs it.
 */
export async function readRuns(
  client: ConsoleClient,
  pages = 1,
): Promise<ApiResult<{ runs: SwarmRunView[]; more: boolean }>> {
  // By id, because a run that starts between two pages moves the last one of the first to the second.
  const listed = new Map<string, SwarmRunView>();
  let list = await client.get('GET /swarm/runs', {}, { limit: RUNS_PAGE });
  for (let page = 1; ; page++) {
    if (!list.ok) return list;
    for (const run of list.data.runs) if (!listed.has(run.runId)) listed.set(run.runId, run);
    if (page >= pages || list.data.runs.length < RUNS_PAGE) break;
    list = await client.get('GET /swarm/runs', {}, { limit: RUNS_PAGE, offset: page * RUNS_PAGE });
  }
  const refreshed = await Promise.all(
    [...listed.values()].map(async (run) => {
      if (run.finished) return run;
      const answer = await client.get('GET /swarm/runs/{runId}', { runId: run.runId });
      if (answer.ok) return answer.data.runId === run.runId ? answer.data : null;
      if (answer.kind === 'signed_out') return answer;
      return answer.status === 410 || lostAccess(answer) ? null : { ...run, stale: true };
    }),
  );
  const runs: SwarmRunView[] = [];
  for (const item of refreshed) {
    if (!item) continue;
    if ('ok' in item) return item;
    runs.push(item);
  }
  return { ...list, data: { runs, more: list.data.runs.length === RUNS_PAGE } };
}
