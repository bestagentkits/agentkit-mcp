import { describe, expect, it } from 'vitest';
import type { GatewayModuleOptions } from '../../src/modules/gateway/index.js';
import {
  CALL_WAIT_MS,
  MAX_WAITING_CALLS,
  TOOL_CALL_WINDOW_MS,
  TOOL_CALLS_PER_WINDOW,
} from '../../src/modules/gateway/limits.js';
import { consumeOrWait, createRateLimiter, DEFAULT_RATE_LIMITS } from '../../src/modules/gateway/rate-limit.js';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import { ensureSchema } from '../../src/store/sql.js';
import { auditRows, createGatewayHarness, payload } from './gateway-harness.js';

/** A tool call over the short rate limit waits for room inside its own request (ADR 0057). */

const T0 = Date.UTC(2026, 11, 23, 9);
const DAY = 86_400_000;

/** A clock that only waiting moves: every sleeper wakes at its own time. */
async function setup(options: GatewayModuleOptions = {}) {
  const clock = { at: T0 };
  const h = await createGatewayHarness(
    {},
    {
      now: () => clock.at,
      callWaitMs: CALL_WAIT_MS,
      sleep: async (ms) => {
        const until = clock.at + ms;
        await new Promise((resolve) => setTimeout(resolve, 5));
        clock.at = Math.max(clock.at, until);
      },
      ...options,
    },
  );
  expect((await h.addConnection(await h.token('mcp:manage', 'user-1', 'console'))).status).toBe(201);
  const agent = await h.mcp(await h.token('mcp:discover mcp:invoke', 'user-1', 'agent'));
  const call = async (signal?: AbortSignal) => {
    const result = await agent.callTool(
      { name: 'mcp_call_tool', arguments: { server: 'upstream', tool: 'echo', arguments: { text: 'hi' } } },
      signal ? { signal } : undefined,
    );
    return result.isError ? payload(result).error : 'ok';
  };
  return { ...h, clock, call };
}

describe('a burst of tool calls', () => {
  it('over the short limit completes without a retry by the agent', async () => {
    const h = await setup();
    const burst = TOOL_CALLS_PER_WINDOW * 2 + 10;
    const answers = await Promise.all(Array.from({ length: burst }, () => h.call()));
    expect(new Set(answers)).toEqual(new Set(['ok']));
    expect(h.clock.at - T0).toBeGreaterThanOrEqual(2 * TOOL_CALL_WINDOW_MS);
    const refused = (await auditRows(h, 'gateway.tool.invoke')).filter((row) => row.outcome === 'denied');
    expect(refused).toEqual([]);
  }, 30_000);

  it('is refused at once when the wait would be too long, and audited once', async () => {
    const h = await setup({ rateLimits: { tool_call: [{ windowMs: DAY, limit: 1 }] } });
    expect(await h.call()).toBe('ok');
    for (let i = 0; i < 2; i += 1) {
      expect(await h.call()).toMatchObject({ code: 'rate_limited', retryAfter: (DAY - (T0 % DAY)) / 1000 });
    }
    expect(h.clock.at).toBe(T0);
    expect((await auditRows(h, 'gateway.tool.invoke')).filter((row) => row.outcome === 'denied')).toHaveLength(1);
  });

  it('waits no longer than its limit, then says when to come back', async () => {
    // A window that never has room again: another caller takes each new one first.
    const h = await setup({ rateLimits: { tool_call: [{ windowMs: TOOL_CALL_WINDOW_MS, limit: 1 }] } });
    const take = (start: number) =>
      h.db
        .prepare(
          `INSERT INTO rate_limit_counters (owner, bucket, window_ms, window_start, count, expires_at)
           VALUES ('user-1', 'tool_call', ?, ?, 1, ?)`,
        )
        .bind(TOOL_CALL_WINDOW_MS, start, start + TOOL_CALL_WINDOW_MS)
        .run();
    for (let i = 0; i < 4; i += 1) await take(T0 + i * TOOL_CALL_WINDOW_MS);
    expect(await h.call()).toMatchObject({ code: 'rate_limited' });
    expect(h.clock.at - T0).toBeLessThanOrEqual(CALL_WAIT_MS);
    expect((await auditRows(h, 'gateway.tool.invoke')).filter((row) => row.outcome === 'denied')).toHaveLength(1);
  });

  it('keeps at most a hundred calls of one owner waiting', async () => {
    const db = openNodeSqlite();
    await ensureSchema(db);
    const tool_call = [{ windowMs: TOOL_CALL_WINDOW_MS, limit: 1 }];
    const rateLimiter = createRateLimiter(db, { now: () => T0, rules: { ...DEFAULT_RATE_LIMITS, tool_call } });
    const caller = new AbortController();
    let asleep = 0;
    const ctx = {
      rateLimiter,
      sleep: () => {
        asleep += 1;
        return new Promise<void>(() => {});
      },
    };
    const calls = Array.from({ length: 300 }, () => consumeOrWait(ctx, 'user-1', caller.signal));
    const early: boolean[] = [];
    for (const call of calls) void call.then((decision) => early.push(decision.ok));
    while (early.length < 300 - MAX_WAITING_CALLS) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(asleep).toBe(MAX_WAITING_CALLS);
    expect(early.filter(Boolean)).toHaveLength(1);
    // The callers leave: nobody waits any longer, and nothing more is counted.
    caller.abort();
    expect((await Promise.all(calls)).filter((decision) => decision.ok)).toHaveLength(1);
  });

  it('never waits where the deployment turned that off', async () => {
    const h = await setup({ callWaitMs: 0, rateLimits: { tool_call: [{ windowMs: TOOL_CALL_WINDOW_MS, limit: 1 }] } });
    expect(await h.call()).toBe('ok');
    expect(await h.call()).toMatchObject({ code: 'rate_limited' });
    expect(h.clock.at).toBe(T0);
  });
});
