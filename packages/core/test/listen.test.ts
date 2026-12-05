import type { ServerEvent } from '@modelcontextprotocol/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LISTEN_INVOCATION_QUERY_BUDGET,
  LISTEN_MAX_POLLS,
  ListenStreamLimiter,
  listenCanOpen,
  listenMaxPolls,
  pollingEventBus,
} from '../src/listen.js';
import { changeFeedFor, type ResolvedRuntime } from '../src/mcp-server.js';
import type { CatalogRevision, ChangeFeed } from '../src/modules/module.js';

// The bus polls on timers and reads the clock, so its tests drive both with fake timers: a slow host
// can never make a poll land outside the window a test waits for.
const settle = async (ms = 30) => {
  await vi.advanceTimersByTimeAsync(ms);
};

function feedOf(values: (CatalogRevision | Error)[]) {
  let reads = 0;
  return {
    get reads() {
      return reads;
    },
    async revision() {
      const value = values[Math.min(reads, values.length - 1)];
      reads += 1;
      if (value instanceof Error) throw value;
      return value as CatalogRevision;
    },
  };
}

const rev = (tools: number, prompts = 0, resources = 0): CatalogRevision => ({ tools, prompts, resources });

describe('pollingEventBus', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('publishes one event per moved counter and nothing while unchanged', async () => {
    const feed = feedOf([rev(1), rev(1), rev(2, 0, 3), rev(2, 0, 3)]);
    const events: ServerEvent[] = [];
    const bus = pollingEventBus({ feed, expiresAtMs: Date.now() + 60_000, intervalMs: 2, maxPolls: 3 }, () => {});
    const unsubscribe = bus.subscribe((event) => events.push(event));
    await settle();
    unsubscribe();
    expect(events.map((event) => event.kind)).toEqual(['tools_list_changed', 'resources_list_changed']);
  });

  it('ends after the last poll, at token expiry and on a storage failure, and stops reading', async () => {
    let ended = 0;
    const exhausted = feedOf([rev(0)]);
    pollingEventBus({ feed: exhausted, expiresAtMs: Date.now() + 60_000, intervalMs: 1, maxPolls: 2 }, () => {
      ended += 1;
    }).subscribe(() => {});
    await settle();
    expect([ended, exhausted.reads]).toEqual([1, 3]);

    const expired = feedOf([rev(0)]);
    pollingEventBus({ feed: expired, expiresAtMs: Date.now() - 1, intervalMs: 1 }, () => {
      ended += 1;
    }).subscribe(() => {});
    await settle();
    expect([ended, expired.reads]).toEqual([2, 1]);

    const failing = feedOf([rev(0), new Error('storage down')]);
    pollingEventBus({ feed: failing, expiresAtMs: Date.now() + 60_000, intervalMs: 1 }, () => {
      ended += 1;
    }).subscribe(() => {});
    await settle();
    expect([ended, failing.reads]).toEqual([3, 2]);
  });

  it('re-checks authorization every few polls and ends when it fails or throws', async () => {
    for (const verdict of [async () => false, async () => Promise.reject(new Error('key set down'))]) {
      let ended = 0;
      let checks = 0;
      const feed = feedOf([rev(0)]);
      pollingEventBus(
        {
          feed,
          expiresAtMs: Date.now() + 60_000,
          intervalMs: 1,
          maxPolls: 10,
          revalidateEvery: 3,
          revalidate: () => {
            checks += 1;
            return verdict();
          },
        },
        () => {
          ended += 1;
        },
      ).subscribe(() => {});
      await settle();
      // The baseline and 3 polls, then the failed check ends the stream before a fourth read.
      expect([ended, checks, feed.reads]).toEqual([1, 1, 4]);
    }

    let checks = 0;
    const kept = feedOf([rev(0)]);
    pollingEventBus(
      {
        feed: kept,
        expiresAtMs: Date.now() + 60_000,
        intervalMs: 1,
        maxPolls: 7,
        revalidateEvery: 3,
        revalidate: async () => {
          checks += 1;
          return true;
        },
      },
      () => {},
    ).subscribe(() => {});
    await settle();
    expect([checks, kept.reads]).toEqual([2, 8]);
  });

  it('ends no later than the token expiry, even mid-interval', async () => {
    let endedAt = 0;
    const expiresAtMs = Date.now() + 15;
    pollingEventBus({ feed: feedOf([rev(0)]), expiresAtMs, intervalMs: 10_000 }, () => {
      endedAt = Date.now();
    }).subscribe(() => {});
    await settle(60);
    expect(endedAt).toBe(expiresAtMs);
  });

  it('ignores outside publishes and stops polling once unsubscribed', async () => {
    const feed = feedOf([rev(0), rev(5)]);
    const events: ServerEvent[] = [];
    const bus = pollingEventBus({ feed, expiresAtMs: Date.now() + 60_000, intervalMs: 50 }, () => {});
    const unsubscribe = bus.subscribe((event) => events.push(event));
    bus.publish({ kind: 'tools_list_changed' });
    await settle(10);
    unsubscribe();
    await settle(80);
    expect(events).toEqual([]);
    expect(feed.reads).toBe(1);
  });
});

describe('ListenStreamLimiter', () => {
  it('caps streams per owner and frees a slot once, however often release is called', () => {
    const limiter = new ListenStreamLimiter(2);
    const first = limiter.acquire('a');
    expect(limiter.acquire('a')).toBeDefined();
    expect(limiter.acquire('a')).toBeUndefined();
    expect(limiter.acquire('b')).toBeDefined();
    first?.();
    first?.();
    expect(limiter.acquire('a')).toBeDefined();
    expect(limiter.acquire('a')).toBeUndefined();
  });
});

describe('listenMaxPolls', () => {
  it('keeps a whole listen invocation within the query budget', () => {
    // Warm instance: one admission query and the baseline read leave room for every poll.
    expect(listenMaxPolls(1)).toBe(LISTEN_MAX_POLLS);
    // Cold instance that applied a migration batch of 22 statements first.
    expect(listenMaxPolls(22 + 1)).toBe(LISTEN_INVOCATION_QUERY_BUDGET - 23 - 1);
    for (const spent of [0, 1, 10, 23, 30, 48, 49, 60]) {
      expect(spent + 1 + listenMaxPolls(spent)).toBeLessThanOrEqual(
        Math.max(LISTEN_INVOCATION_QUERY_BUDGET, spent + 1),
      );
      expect(listenMaxPolls(spent)).toBeGreaterThanOrEqual(0);
    }
    expect(listenMaxPolls(1, 5)).toBe(5);
  });

  it('opens a stream only when a poll would be left after admission and the baseline read', () => {
    expect(listenCanOpen(0, 1)).toBe(true);
    // 47 spent plus one admission query leaves one poll after the baseline read.
    expect(listenCanOpen(47, 1)).toBe(true);
    // 48 or 49 spent would admit (and charge) a stream that completes without polling.
    expect(listenCanOpen(48, 1)).toBe(false);
    expect(listenCanOpen(49, 1)).toBe(false);
    expect(listenCanOpen(46, 2)).toBe(true);
    expect(listenCanOpen(47, 2)).toBe(false);
    expect(listenCanOpen(49, 0)).toBe(false);
    expect(listenCanOpen(48, 0)).toBe(true);
  });
});

describe('combined change feed', () => {
  it('reports the admission cost of every feed before admitting', async () => {
    const feed = (admitQueries: number): ChangeFeed => ({
      admitQueries,
      admit: async () => ({ ok: true, queries: admitQueries }),
      revision: async () => ({ tools: 1, prompts: 0, resources: 0 }),
    });
    const runtime = {
      services: {},
      modules: [1, 2].map((queries) => ({ enabled: true, module: { changeFeed: () => feed(queries) } })),
    } as unknown as ResolvedRuntime;
    const combined = changeFeedFor(runtime, undefined);
    expect(combined?.admitQueries).toBe(3);
    expect(await combined?.admit?.()).toEqual({ ok: true, queries: 3 });
    expect(await combined?.revision()).toEqual({ tools: 2, prompts: 0, resources: 0 });
  });
});
