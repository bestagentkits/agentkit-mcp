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
  /** The run is over and every event was read. */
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

/** Add a page. An event that is already here, or was superseded by the cursor, is dropped. */
export function withPage(feed: RunFeed, page: SwarmEventsView, checkedAt: number): RunFeed {
  const events = [...feed.events];
  let { cursor } = feed;
  for (const event of [...page.events].sort((a, b) => a.seq - b.seq)) {
    if (event.seq <= cursor) continue;
    events.push(event);
    cursor = event.seq;
  }
  const over = page.finished && cursor >= page.lastSeq;
  return {
    ...feed,
    events: cursor === feed.cursor ? feed.events : events,
    cursor,
    connection: over ? 'ended' : 'connected',
    failure: null,
    retries: 0,
    checkedAt,
  };
}

const FINAL_CODES = new Set(['expired', 'not_found']);

/** What was read stays on the page; only the connection changes. */
export function withFailure(feed: RunFeed, failure: Failure): RunFeed {
  const final = failure.kind === 'signed_out' || failure.kind === 'denied' || failure.kind === 'missing';
  return {
    ...feed,
    connection: final || FINAL_CODES.has(failure.code) ? 'lost' : 'reconnecting',
    failure,
    retries: feed.retries + 1,
  };
}

/** How long to wait before the next read, or null when there is nothing left to ask. */
export function nextDelay(feed: RunFeed): number | null {
  if (feed.connection === 'ended' || feed.connection === 'lost') return null;
  if (feed.failure) {
    const backoff = Math.min(RETRY_MAX_MS, 1_000 * 2 ** feed.retries);
    return feed.failure.retryAfter ? Math.max(backoff, feed.failure.retryAfter * 1_000) : backoff;
  }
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

/** The answer of one read, or a failure once it took too long; the request itself is then given up. */
function inTime<T>(ask: (signal: AbortSignal) => Promise<ApiResult<T>>, now: () => number): Promise<ApiResult<T>> {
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
    const page = await inTime((signal) => ports.events(feed.cursor, PAGE_SIZE, signal), ports.now);
    if (stopped) return false;
    if (!page.ok) {
      show(withFailure(feed, page));
      return false;
    }
    const known = feed;
    const next = withPage(feed, page.data, ports.now());
    const moved =
      next.cursor !== known.cursor || page.data.state !== known.run?.state || ports.now() - runReadAt >= RUN_MAX_AGE_MS;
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
    return next.connection !== 'ended' && next.cursor < page.data.lastSeq && next.cursor > known.cursor;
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
    const delay = nextDelay(feed);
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

/**
 * The newest runs as they are now. The list alone is each run as the gateway last saw it, so a run
 * could wait for the person unseen; reading an unfinished run asks the service that runs it.
 */
export async function readRuns(client: ConsoleClient, limit: number): Promise<ApiResult<{ runs: SwarmRunView[] }>> {
  const list = await client.get('GET /swarm/runs', {}, { limit });
  if (!list.ok) return list;
  const runs = await Promise.all(
    list.data.runs.map(async (run) => {
      if (run.finished) return run;
      const answer = await client.get('GET /swarm/runs/{runId}', { runId: run.runId });
      return answer.ok ? answer.data : run;
    }),
  );
  return { ...list, data: { runs } };
}
