import type { SwarmEventsView, SwarmRunView } from '@agentkit-mcp/core/console-api';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type ApiResult, createClient, type Failure } from '../src/app/api.js';
import type { SwarmEvent } from '../src/app/swarm.js';
import {
  EMPTY_FEED,
  followRun,
  nextDelay,
  READ_LIMIT_MS,
  type RunFeed,
  readRuns,
  withFailure,
  withPage,
} from '../src/app/swarm-feed.js';

const event = (seq: number): SwarmEvent => ({
  version: 1,
  seq,
  at: seq,
  type: 'activity',
  assignmentId: 'one',
  attemptId: null,
  text: `step ${seq}`,
  data: {},
});
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => event(from + index));
const page = (events: SwarmEvent[], more: Partial<SwarmEventsView> = {}): SwarmEventsView => ({
  runId: 'run_1',
  state: 'active',
  finished: false,
  events,
  nextAfter: events.at(-1)?.seq ?? 0,
  lastSeq: events.at(-1)?.seq ?? 0,
  ...more,
});
const failure = (kind: Failure['kind'], more: Partial<Failure> = {}): Failure => ({
  ok: false,
  kind,
  status: null,
  code: kind,
  message: kind,
  receivedAt: 0,
  ...more,
});
const seqs = (feed: RunFeed) => feed.events.map(({ seq }) => seq);

describe('the feed of one run', () => {
  it('adds each event once and in order, whatever a page repeats', () => {
    const first = withPage(EMPTY_FEED, page(range(1, 3)), 1);
    const second = withPage(first, page([event(5), event(3), event(4)], { lastSeq: 5, nextAfter: 5 }), 2);
    expect(seqs(second)).toEqual([1, 2, 3, 4, 5]);
    expect(second.cursor).toBe(5);
    expect(withPage(second, page(range(4, 5)), 3).events).toBe(second.events);
  });

  it('keeps what it read through a failure and tells reconnecting from gone', () => {
    const read = withPage(EMPTY_FEED, page(range(1, 2)), 1);
    expect(read.connection).toBe('connected');
    const offline = withFailure(read, failure('offline'));
    expect([offline.connection, seqs(offline), offline.checkedAt]).toEqual(['reconnecting', [1, 2], 1]);
    expect(withPage(offline, page([]), 2)).toMatchObject({ connection: 'connected', failure: null, retries: 0 });
    for (const kind of ['signed_out', 'denied', 'missing'] as const) {
      expect(withFailure(read, failure(kind)), kind).toMatchObject({
        connection: 'lost',
        cursor: 0,
        events: [],
        run: null,
      });
    }
    expect(withFailure(read, failure('error', { status: 410, code: 'expired' })).connection).toBe('lost');
  });

  it('ends only after the last event of a finished run was read', () => {
    const partial = withPage(EMPTY_FEED, page(range(1, 2), { finished: true, lastSeq: 3 }), 1);
    expect(partial.connection).toBe('connected');
    const whole = withPage(partial, page([event(3)], { finished: true }), 2);
    expect(whole.connection).toBe('ended');
    expect(nextDelay(whole)).toBeNull();
  });

  it('cannot retire the cursor across a gap, an empty page with more events or a stale end', () => {
    const first = withPage(EMPTY_FEED, page([event(1), event(3)], { finished: true }), 1);
    expect(first).toMatchObject({ cursor: 1, connection: 'reconnecting', failure: { code: 'event_gap' } });
    expect(seqs(first)).toEqual([1]);
    const empty = withPage(first, page([], { lastSeq: 3 }), 2);
    expect(empty.connection).toBe('reconnecting');
    expect(withPage(empty, page([], { finished: true }), 3).connection).toBe('reconnecting');
    const complete = withPage(empty, page([event(1), event(2), event(3)], { finished: true }), 4);
    expect(seqs(complete)).toEqual([1, 2, 3]);
    expect(complete).toMatchObject({ cursor: 3, connection: 'ended', failure: null, retries: 0 });
  });

  it.each([false, true])('does not commit a step beyond lastSeq even when finished is %s', (finished) => {
    const partial = withPage(EMPTY_FEED, page(range(1, 3), { finished, lastSeq: 2 }), 1);
    expect(partial).toMatchObject({ cursor: 2, connection: 'reconnecting', failure: { code: 'event_gap' } });
    expect(seqs(partial)).toEqual([1, 2]);
    const confirmed = withPage(partial, page([], { finished: true, lastSeq: 2 }), 2);
    expect(confirmed).toMatchObject({ cursor: 2, connection: 'ended', failure: null });
    expect(seqs(confirmed)).toEqual([1, 2]);
  });

  it('reads an ended run on only while its content is being saved or deleted', () => {
    const HOUR = 3_600_000;
    const delay = (content: object, expiresAt = 1_000 * HOUR) =>
      nextDelay({ ...EMPTY_FEED, connection: 'ended', run: { content, expiresAt } as SwarmRunView }, 0);
    const now = { availableUntil: null, runtimeDeletion: null };
    expect(delay({ ...now, state: 'collecting' })).toBe(4_000);
    expect(delay({ ...now, state: 'deleting' })).toBe(4_000);
    expect(delay({ ...now, state: 'deleted' })).toBe(60_000);
    expect(delay({ ...now, state: 'deleted', runtimeDeletion: { confirmed: false } })).toBe(60_000);
    expect(delay({ ...now, state: 'deleted', runtimeDeletion: { confirmed: true } })).toBeNull();
    expect(delay({ ...now, state: 'deleted' }, 0)).toBeNull();
    expect(delay({ ...now, state: 'available', availableUntil: HOUR - 1 })).toBe(60_000);
    expect(delay({ ...now, state: 'available', availableUntil: 720 * HOUR })).toBeNull();
  });

  it('backs off further with each failure, up to a minute, and honors the wait it is told', () => {
    let feed = EMPTY_FEED;
    const delays: (number | null)[] = [];
    for (let i = 0; i < 8; i++) {
      feed = withFailure(feed, failure('offline'));
      delays.push(nextDelay(feed));
    }
    expect(delays).toEqual([2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000, 60_000]);
    expect(nextDelay(withFailure(EMPTY_FEED, failure('rate_limited', { retryAfter: 45 })))).toBe(45_000);
    expect(nextDelay(withFailure(EMPTY_FEED, failure('denied')))).toBeNull();
  });
});

describe('following a run', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function follow(log: SwarmEvent[], tasks = 1, initialFailure: Failure | null = null) {
    const state = {
      visible: true,
      down: initialFailure,
      hung: false,
      runHung: false,
      runFailure: null as Failure | null,
      statusReads: 0,
      signal: undefined as AbortSignal | undefined,
      finished: false,
      after: [] as number[],
      open: 0,
      content: { state: 'available', availableUntil: null, runtimeDeletion: null } as SwarmRunView['content'],
    };
    let feed = EMPTY_FEED;
    const follower = followRun({
      events: async (after, limit, signal): Promise<ApiResult<SwarmEventsView>> => {
        state.after.push(after);
        state.signal = signal;
        if (state.hung) return new Promise(() => undefined);
        state.open += 1;
        expect(state.open).toBe(1);
        await Promise.resolve();
        state.open -= 1;
        if (state.down) return state.down;
        const events = log.filter(({ seq }) => seq > after).slice(0, limit);
        const data = page(events, { lastSeq: log.length, finished: state.finished });
        return { ok: true, data, status: 200, receivedAt: 0 };
      },
      run: async () => {
        state.statusReads++;
        if (state.runFailure) return state.runFailure;
        if (state.runHung) return new Promise(() => undefined);
        return {
          ok: true,
          data: {
            state: 'active',
            assignments: Array.from({ length: tasks }, (_, i) => ({ id: String(i) })),
            finished: state.finished,
            content: state.content,
            expiresAt: Number.MAX_SAFE_INTEGER,
          } as SwarmRunView,
          status: 200,
          receivedAt: 0,
        };
      },
      visible: () => state.visible,
      now: Date.now,
      onChange: (next) => {
        feed = next;
      },
    });
    return { state, follower, feed: () => feed };
  }

  it('polls active groups faster, still respecting Retry-After and tab visibility', async () => {
    const log = range(1, 1);
    const s = follow(log, 50);
    await vi.advanceTimersByTimeAsync(1_499);
    expect(s.state.after).toEqual([0]);
    log.push(event(2));
    await vi.advanceTimersByTimeAsync(1);
    expect(seqs(s.feed())).toEqual([1, 2]);
    s.state.down = failure('rate_limited', { retryAfter: 30 });
    await vi.advanceTimersByTimeAsync(1_500);
    expect(s.feed().connection).toBe('reconnecting');
    s.state.down = null;
    await vi.advanceTimersByTimeAsync(29_999);
    expect(s.state.after).toEqual([0, 1, 2]);
    await vi.advanceTimersByTimeAsync(1);
    expect(s.feed().connection).toBe('connected');
    s.state.visible = false;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s.state.after).toEqual([0, 1, 2, 2]);
    s.follower.stop();
  });

  it('reads page after page until it caught up, then only what is new', async () => {
    const log = range(1, 250);
    const s = follow(log);
    await vi.advanceTimersByTimeAsync(0);
    expect(s.state.after).toEqual([0, 100, 200]);
    expect(seqs(s.feed())).toEqual(log.map(({ seq }) => seq));
    log.push(event(251));
    await vi.advanceTimersByTimeAsync(4_000);
    expect(s.state.after.at(-1)).toBe(250);
    expect(s.feed().events).toHaveLength(251);
    s.follower.stop();
  });

  it('continues at its cursor after an outage, with no row twice and none missing', async () => {
    const log = range(1, 3);
    const s = follow(log);
    await vi.advanceTimersByTimeAsync(0);
    s.state.down = failure('offline');
    await vi.advanceTimersByTimeAsync(4_000);
    expect(s.feed()).toMatchObject({ connection: 'reconnecting', cursor: 3 });
    log.push(event(4), event(5));
    s.state.down = null;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(s.feed().connection).toBe('connected');
    expect(seqs(s.feed())).toEqual([1, 2, 3, 4, 5]);
    s.follower.stop();
  });

  it('backs off on a missing event and recovers a finished run from the last confirmed step', async () => {
    const log = [event(1)];
    const s = follow(log, 10);
    await vi.advanceTimersByTimeAsync(0);
    s.state.finished = true;
    log.push(event(2), event(4));
    await vi.advanceTimersByTimeAsync(1_500);
    expect(s.feed()).toMatchObject({ cursor: 2, connection: 'reconnecting', retries: 1 });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(s.feed()).toMatchObject({ cursor: 2, connection: 'reconnecting', retries: 2 });
    log.splice(2, 0, event(3));
    await vi.advanceTimersByTimeAsync(3_999);
    expect(s.state.after).toEqual([0, 1, 2]);
    await vi.advanceTimersByTimeAsync(1);
    expect(s.state.after).toEqual([0, 1, 2, 2]);
    expect(s.feed()).toMatchObject({ cursor: 4, connection: 'ended', retries: 0 });
    expect(seqs(s.feed())).toEqual([1, 2, 3, 4]);
  });

  it('asks nothing while the tab is hidden and catches up when it returns', async () => {
    const log = range(1, 1);
    const s = follow(log);
    await vi.advanceTimersByTimeAsync(0);
    const before = s.state.after.length;
    s.state.visible = false;
    await vi.advanceTimersByTimeAsync(600_000);
    expect(s.state.after).toHaveLength(before);
    log.push(event(2));
    s.state.visible = true;
    s.follower.poke();
    await vi.advanceTimersByTimeAsync(0);
    expect(seqs(s.feed())).toEqual([1, 2]);
    s.follower.stop();
  });

  it.each(['hung', 'runHung'] as const)('gives up a read that never answers and continues (%s)', async (which) => {
    const log = range(1, 2);
    const s = follow(log);
    await vi.advanceTimersByTimeAsync(0);
    s.state[which] = true;
    log.push(event(3));
    await vi.advanceTimersByTimeAsync(4_000);
    expect(s.feed().connection).toBe('connected');
    await vi.advanceTimersByTimeAsync(READ_LIMIT_MS);
    expect(s.feed()).toMatchObject({ connection: 'reconnecting', failure: { code: 'no_answer' }, retries: 1 });
    if (which === 'hung') expect(s.state.signal?.aborted).toBe(true);
    s.state[which] = false;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(s.feed().connection).toBe('connected');
    expect(seqs(s.feed())).toEqual([1, 2, 3]);
    s.follower.stop();
  });

  it('follows a deletion to its confirmed end, and lets go of the deleted events', async () => {
    const s = follow(range(1, 2));
    s.state.finished = true;
    await vi.advanceTimersByTimeAsync(0);
    expect(s.feed().connection).toBe('ended');
    s.state.down = failure('error', { status: 410, code: 'content_deleted' });
    s.state.content = { ...s.state.content, state: 'deleting' };
    s.follower.poke();
    await vi.advanceTimersByTimeAsync(0);
    expect(s.feed()).toMatchObject({ connection: 'ended', failure: null, events: [] });
    expect(s.feed().run?.content.state).toBe('deleting');
    s.state.content = { ...s.state.content, state: 'deleted' };
    await vi.advanceTimersByTimeAsync(10_000);
    expect(s.feed().run?.content.state).toBe('deleted');
    s.state.content = { ...s.state.content, runtimeDeletion: { confirmed: true } as never };
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s.feed().run?.content.runtimeDeletion?.confirmed).toBe(true);
    const reads = s.state.after.length;
    await vi.advanceTimersByTimeAsync(600_000);
    expect(s.state.after).toHaveLength(reads);
  });

  it('opens a run whose events were deleted before', async () => {
    const s = follow([]);
    s.state.finished = true;
    s.state.down = failure('error', { status: 410, code: 'content_deleted' });
    await vi.advanceTimersByTimeAsync(0);
    expect(s.feed()).toMatchObject({ connection: 'ended', events: [] });
    expect(s.feed().run).not.toBeNull();
    s.follower.stop();
  });

  it('uses a newly authorized summary after history expires and clears the old timeline', async () => {
    const s = follow(range(1, 2));
    await vi.advanceTimersByTimeAsync(0);
    expect(seqs(s.feed())).toEqual([1, 2]);
    s.state.down = failure('error', { status: 410, code: 'expired' });
    s.state.finished = true;
    s.follower.poke();
    await vi.advanceTimersByTimeAsync(0);
    expect(s.state.statusReads).toBe(2);
    expect(s.feed()).toMatchObject({
      connection: 'ended',
      historyExpired: true,
      events: [],
      run: { finished: true, content: { state: 'available' } },
    });
    expect(nextDelay(s.feed())).toBeNull();
  });

  it.each(['denied', 'signed_out', 'missing'] as const)(
    'never treats %s as permission to show retained content',
    async (kind) => {
      const direct = follow(
        [],
        1,
        failure(kind, { status: kind === 'denied' ? 403 : kind === 'signed_out' ? 401 : 404, code: 'expired' }),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(direct.feed().connection).toBe('lost');
      expect(direct.state.statusReads).toBe(0);
      direct.follower.stop();
      const expired = follow(range(1, 2));
      await vi.advanceTimersByTimeAsync(0);
      expired.state.down = failure('error', { status: 410, code: 'expired' });
      expired.state.runFailure = failure(kind);
      expired.follower.poke();
      await vi.advanceTimersByTimeAsync(0);
      expect(expired.feed()).toMatchObject({ connection: 'lost', run: null, events: [], failure: { kind } });
      expect(nextDelay(expired.feed())).toBeNull();
      expired.follower.stop();
    },
  );

  it('keeps checking an unfinished summary after history expires, without assuming it is over', async () => {
    const s = follow([]);
    await vi.advanceTimersByTimeAsync(0);
    s.state.down = failure('error', { status: 410, code: 'expired' });
    s.follower.poke();
    await vi.advanceTimersByTimeAsync(0);
    expect(s.feed()).toMatchObject({ connection: 'reconnecting', run: { finished: false } });
    s.state.finished = true;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(s.feed()).toMatchObject({ connection: 'ended', run: { finished: true } });
  });

  it('recovers all events if a temporary expiry is followed by a readable history', async () => {
    const log = range(1, 2);
    const s = follow(log);
    await vi.advanceTimersByTimeAsync(0);
    s.state.down = failure('error', { status: 410, code: 'expired' });
    s.follower.poke();
    await vi.advanceTimersByTimeAsync(0);
    expect(s.feed()).toMatchObject({ cursor: 0, events: [], connection: 'reconnecting' });
    s.state.down = null;
    log.push(event(3));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(seqs(s.feed())).toEqual([1, 2, 3]);
    expect(s.feed()).toMatchObject({ connection: 'connected', historyExpired: false });
    s.follower.stop();
  });

  it('never reads twice at once and stops for good at the end of the run', async () => {
    const s = follow(range(1, 2));
    s.follower.poke();
    s.follower.poke();
    await vi.advanceTimersByTimeAsync(0);
    s.state.finished = true;
    await vi.advanceTimersByTimeAsync(4_000);
    expect(s.feed().connection).toBe('ended');
    const reads = s.state.after.length;
    await vi.advanceTimersByTimeAsync(600_000);
    expect(s.state.after).toHaveLength(reads);
  });
});

describe('the runs list', () => {
  it('shows an unfinished run as it is now, and keeps the listed one when that read fails', async () => {
    const listed = [
      { runId: 'a', state: 'active', finished: false },
      { runId: 'b', state: 'active', finished: false },
      { runId: 'c', state: 'completed', finished: true },
    ];
    const asked: string[] = [];
    const fetch = async (input: RequestInfo | URL) => {
      const { pathname } = new URL(String(input), 'https://console.test');
      asked.push(pathname.split('/').at(-1) ?? '');
      if (pathname.endsWith('/runs')) return Response.json({ runs: listed });
      if (pathname.endsWith('/a')) return Response.json({ ...listed[0], state: 'waiting_approval' });
      return Response.json({ error: 'temporarily_unavailable' }, { status: 503 });
    };
    const answer = await readRuns(createClient({ fetch }));
    expect(answer.ok && answer.data.runs.map(({ state }) => state)).toEqual([
      'waiting_approval',
      'active',
      'completed',
    ]);
    expect(answer.ok && answer.data.runs[1]?.stale).toBe(true);
    expect(asked).not.toContain('c');
    expect(answer.ok && answer.data.more).toBe(false);
  });

  it('removes a vanished or unauthorized run instead of falling back to private details from the list', async () => {
    const runs = ['403', '404', '410', 'wrong'].map((runId) => ({ runId, finished: false }));
    const fetch = async (input: RequestInfo | URL) => {
      const id = new URL(String(input), 'https://console.test').pathname.split('/').at(-1);
      if (id === 'runs') return Response.json({ runs });
      if (id === 'wrong') return Response.json({ runId: 'different' });
      return Response.json({ error: 'unavailable' }, { status: Number(id) });
    };
    const answer = await readRuns(createClient({ fetch }));
    expect(answer.ok && answer.data.runs).toEqual([]);
  });

  it('returns to sign-in when the session ends while refreshing a run', async () => {
    const fetch = async (input: RequestInfo | URL) =>
      new URL(String(input), 'https://console.test').pathname.endsWith('/runs')
        ? Response.json({ runs: [{ runId: 'gone', finished: false }] })
        : Response.json({ error: 'unauthorized' }, { status: 401 });
    const answer = await readRuns(createClient({ fetch }));
    expect(!answer.ok && answer.kind).toBe('signed_out');
  });

  it('reads older runs page by page, each run once, and knows when there are none left', async () => {
    let all = Array.from({ length: 70 }, (_, index) => ({ runId: `run_${index}`, state: 'completed', finished: true }));
    const asked: (string | null)[] = [];
    const fetch = async (input: RequestInfo | URL) => {
      const { searchParams } = new URL(String(input), 'https://console.test');
      const offset = Number(searchParams.get('offset') ?? 0);
      asked.push(searchParams.get('offset'));
      const runs = all.slice(offset, offset + Number(searchParams.get('limit')));
      // A run started between two reads moves every other one down.
      all = [{ runId: 'new', state: 'completed', finished: true }, ...all];
      return Response.json({ runs });
    };
    const client = createClient({ fetch });
    const first = await readRuns(client);
    expect(first.ok && [first.data.runs.length, first.data.more]).toEqual([50, true]);
    const both = await readRuns(client, 2);
    const ids = both.ok ? both.data.runs.map(({ runId }) => runId) : [];
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain('run_69');
    expect(both.ok && both.data.more).toBe(false);
    expect(asked).toEqual([null, null, '50']);
  });
});
