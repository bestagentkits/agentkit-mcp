import type { ServerEvent } from '@modelcontextprotocol/server';
import { describe, expect, it } from 'vitest';
import { ListenStreamLimiter, pollingEventBus } from '../src/listen.js';
import type { CatalogRevision } from '../src/modules/module.js';

const settle = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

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
