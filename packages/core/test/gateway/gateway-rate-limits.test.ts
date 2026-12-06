import { describe, expect, it } from 'vitest';
import type { GatewayModuleOptions } from '../../src/modules/gateway/index.js';
import { API_KEY } from '../upstream/fake-upstream.js';
import { auditRows, createGatewayHarness, payload } from './gateway-harness.js';

const MANAGE = 'mcp:manage';
const AGENT = 'mcp:discover mcp:invoke';
const MINUTE = 60_000;
const T0 = Date.UTC(2026, 11, 3, 9);

/** The `error` object of a tool error result, or undefined for a successful result. */
function errorOf(result: unknown) {
  return (result as { isError?: boolean }).isError ? payload(result).error : undefined;
}

async function setup(options: GatewayModuleOptions) {
  const h = await createGatewayHarness({}, options);
  const manager = await h.token(MANAGE, 'user-1', 'console');
  return { ...h, manager };
}

describe('gateway: mcp_call_tool rate limit', () => {
  it('refuses calls over the limit with a typed rate_limited error carrying retryAfter, and audits it', async () => {
    let now = T0 + 20_000;
    const h = await setup({ now: () => now, rateLimits: { tool_call: [{ windowMs: MINUTE, limit: 2 }] } });
    expect((await h.addConnection(h.manager)).status).toBe(201);
    const agent = await h.mcp(await h.token(AGENT, 'user-1', 'agent'));
    const call = async () =>
      errorOf(
        await agent.callTool({
          name: 'mcp_call_tool',
          arguments: { server: 'upstream', tool: 'echo', arguments: { text: 'hi' } },
        }),
      );

    expect(await call()).toBeUndefined();
    expect(await call()).toBeUndefined();
    const refused = await call();
    expect(refused).toMatchObject({ code: 'rate_limited', retryAfter: 40 });
    expect(refused?.message).toContain('2 tool calls per minute');
    // A flood of refusals in the same window is audited once.
    for (let i = 0; i < 3; i++) expect((await call())?.code).toBe('rate_limited');

    // Another owner keeps its own budget: its call reaches the connection lookup.
    const other = await h.mcp(await h.token(AGENT, 'user-2', 'agent'));
    const otherResult = await other.callTool({
      name: 'mcp_call_tool',
      arguments: { server: 'upstream', tool: 'echo', arguments: { text: 'hi' } },
    });
    expect(errorOf(otherResult)?.code).toBe('server_not_found');

    const denied = (await auditRows(h, 'gateway.tool.invoke')).filter((row) => row.detail.reason === 'rate_limited');
    expect(denied).toEqual([
      {
        outcome: 'denied',
        target: null,
        detail: {
          reason: 'rate_limited',
          bucket: 'tool_call',
          limit: 2,
          windowMs: MINUTE,
          retryAfter: 40,
          // Refused calls still carry an invocation id, so the refusal can be looked up.
          invocationId: expect.any(String),
        },
      },
    ]);

    now = T0 + MINUTE;
    expect(await call()).toBeUndefined();
  });
});

describe('gateway: management API rate limit', () => {
  it('answers 429 with Retry-After once the owner exhausts the mutation budget; reads stay open', async () => {
    const h = await setup({ now: () => T0 + 30_500, rateLimits: { api_mutation: [{ windowMs: MINUTE, limit: 2 }] } });
    const rule = { action: 'invoke', effect: 'approve' };
    expect((await h.api('POST', '/policies', h.manager, rule)).status).toBe(201);
    // A change refused by separation of duties does not use the budget.
    const both = await h.token(`${MANAGE} mcp:invoke`, 'user-1', 'agent');
    expect((await h.api('POST', '/policies', both, rule)).status).toBe(403);
    expect((await h.api('POST', '/policies', h.manager, rule)).status).toBe(201);

    const limited = await h.api('POST', '/policies', h.manager, rule);
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBe('30');
    expect(limited.json).toMatchObject({ error: 'rate_limited', retryAfter: 30 });
    expect(limited.json.message).toContain('2 management changes per minute');
    expect((await h.api('POST', '/policies', h.manager, rule)).status).toBe(429);

    expect((await h.api('GET', '/policies', h.manager)).json.items).toHaveLength(2);
    const other = await h.token(MANAGE, 'user-2', 'console');
    expect((await h.api('POST', '/policies', other, rule)).status).toBe(201);

    const limitedRows = (await auditRows(h, 'gateway.api.post')).filter((r) => r.detail.reason === 'rate_limited');
    expect(limitedRows).toHaveLength(1);
    expect(limitedRows[0]).toMatchObject({
      outcome: 'denied',
      target: '/api/v1/policies',
      detail: { bucket: 'api_mutation' },
    });
  });
});

describe('gateway: audit payload recording', () => {
  const SECRET = 'sk-live-do-not-store';
  const args = {
    text: 'hello',
    apiKey: SECRET,
    nested: { password: SECRET, items: [{ token: SECRET, n: 1 }] },
    echoed: `the upstream key is ${API_KEY}`,
  };

  async function callWith(options: GatewayModuleOptions) {
    const h = await setup(options);
    expect((await h.addConnection(h.manager)).status).toBe(201);
    const agent = await h.mcp(await h.token(AGENT, 'user-1', 'agent'));
    await agent.callTool({ name: 'mcp_call_tool', arguments: { server: 'upstream', tool: 'echo', arguments: args } });
    const { results } = await h.db
      .prepare(
        "SELECT p.payload FROM audit_payloads p JOIN audit_events e ON e.id = p.event_id WHERE e.action = 'gateway.tool.invoke'",
      )
      .all<{ payload: string }>();
    return results;
  }

  it('records no payload by default', async () => {
    expect(await callWith({})).toEqual([]);
  });

  it('records redacted call arguments only when the deployment opts in', async () => {
    const rows = await callWith({ recordAuditPayloads: true });
    expect(rows).toHaveLength(1);
    const stored = rows[0]?.payload ?? '';
    expect(stored).not.toContain(SECRET);
    // The connection's own stored credential is stripped even under an innocuous key.
    expect(stored).not.toContain(API_KEY);
    expect(JSON.parse(stored)).toEqual({
      arguments: {
        text: 'hello',
        apiKey: '[redacted]',
        nested: { password: '[redacted]', items: [{ token: '[redacted]', n: 1 }] },
        echoed: 'the upstream key is [redacted]',
      },
    });
  });
});

describe('gateway: module options', () => {
  it('refuses invalid limits and retention when the module is created', async () => {
    await expect(createGatewayHarness({}, { auditRetentionDays: 0 })).rejects.toThrow(/auditRetentionDays/);
    await expect(
      createGatewayHarness({}, { rateLimits: { tool_call: [{ windowMs: MINUTE, limit: -1 }] } }),
    ).rejects.toThrow(/positive integer/);
  });
});
