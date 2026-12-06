import { describe, expect, it } from 'vitest';
import { createGatewayHarness, payload } from './gateway-harness.js';

const ON = { OBSERVABILITY_ENABLED: 'true' };
const READ = 'observability:read';
const MANAGE = 'mcp:manage';
const AGENT = 'mcp:discover mcp:invoke';

type Harness = Awaited<ReturnType<typeof createGatewayHarness>>;

/** user-1 calls echo twice, user-2 once, each through its own connection. */
async function setup(env: Record<string, string> = ON) {
  const h = await createGatewayHarness(env, {}, { traceStore: { random: () => 1 } });
  for (const [sub, calls] of [
    ['user-1', 2],
    ['user-2', 1],
  ] as const) {
    expect((await h.addConnection(await h.token(MANAGE, sub, 'console'))).status).toBe(201);
    const agent = await h.mcp(await h.token(AGENT, sub));
    for (let i = 0; i < calls; i++) {
      const result = await agent.callTool({
        name: 'mcp_call_tool',
        arguments: { server: 'upstream', tool: 'echo', arguments: { text: 'hi' } },
      });
      expect(result.isError).toBeFalsy();
    }
  }
  return h;
}

const windowOf = () => {
  const until = new Date().toISOString();
  const since = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  return { since, until, qs: `since=${encodeURIComponent(since)}&until=${encodeURIComponent(until)}` };
};

const figure = (report: { figures: { measure: string; value: number | null }[] }, measure: string) =>
  report.figures.find((entry) => entry.measure === measure)?.value;

/** An answer without the moment it was computed, which differs between two calls. */
const stable = (answer: Record<string, unknown>) => {
  const { computedAt: _computedAt, ...rest } = answer;
  return rest;
};

async function rest(h: Harness, path: string, bearer: string) {
  const res = await h.api('GET', `/observability${path}`, bearer);
  expect(res.status, path).toBe(200);
  expect(res.headers.get('cache-control')).toBe('no-store');
  return res.json;
}

describe('usage analytics surface', () => {
  it('answers REST and the tools with the same owner-bound usage', async () => {
    const h = await setup();
    const bearer = await h.token(READ, 'user-1');
    const client = await h.mcp(bearer);
    const tool = async (name: string, args: Record<string, unknown>) =>
      payload(await client.callTool({ name, arguments: args }));
    const { since, until, qs } = windowOf();

    const report = await rest(h, `/usage?${qs}&compare=previous`, bearer);
    expect(report.schema).toBe('usage/v1');
    expect(figure(report, 'tools.invoke.attempted')).toBe(2);
    expect(figure(report, 'tools.invoke.succeeded')).toBe(2);
    expect(figure(report, 'cost.attributed')).toBeNull();
    expect(report.tools.items).toHaveLength(1);
    expect(
      report.comparison.changes.find((c: { measure: string }) => c.measure === 'tools.invoke.attempted'),
    ).toMatchObject({
      current: 2,
      previous: 0,
    });
    expect(stable(await tool('observability_get_usage', { since, until, compare: 'previous' }))).toEqual(
      stable(report),
    );

    const page = await rest(h, `/usage/tools?${qs}`, bearer);
    expect(page.items).toEqual(report.tools.items);
    expect(await tool('observability_list_usage_tools', { since, until })).toEqual(page);

    const csv = await rest(h, `/usage/export?${qs}&format=csv`, bearer);
    expect(csv).toMatchObject({ format: 'csv', mediaType: 'text/csv' });
    expect(csv.content.split('\r\n')[0]).toBe(
      'section,measure,key,value,unit,availability,provenance,freshness,coverage',
    );
    const viaTool = await tool('observability_export_usage', { since, until, format: 'csv' });
    // Only computedAt can differ between the two exports.
    expect(viaTool.content.replace(/computedAt,[^,]*/, '')).toEqual(csv.content.replace(/computedAt,[^,]*/, ''));

    const dictionary = await rest(h, '/usage/dictionary', bearer);
    expect(await tool('observability_get_usage_dictionary', {})).toEqual(dictionary);
    for (const entry of report.figures as { measure: string }[]) {
      expect(dictionary.measures.some((m: { id: string }) => m.id === entry.measure)).toBe(true);
    }

    const controls = await rest(h, '/telemetry/controls', bearer);
    expect(controls.productAnalytics).toMatchObject({ enabled: false, receiver: null, outboundCalls: false });
    expect(controls.localDiagnostics.enabled).toBe(true);
    const controlsTool = await tool('observability_get_telemetry_controls', {});
    expect(controlsTool.productAnalytics).toEqual(controls.productAnalytics);

    // user-2 sees only its own call, never user-1's.
    const other = await rest(h, `/usage?${qs}`, await h.token(READ, 'user-2'));
    expect(figure(other, 'tools.invoke.attempted')).toBe(1);
    expect(other.tools.items[0].connectionId).not.toBe(report.tools.items[0].connectionId);
  });

  it('refuses a foreign cursor, unknown parameters and long windows', async () => {
    const h = await setup();
    const bearer = await h.token(READ, 'user-1');
    const { qs } = windowOf();
    const page = await rest(h, `/usage/tools?${qs}&limit=1`, bearer);
    expect(page.nextCursor).toBeNull();
    const unknown = await h.api('GET', `/observability/usage?${qs}&userId=user-2`, bearer);
    expect(unknown.status).toBe(400);
    expect(unknown.json.error).toBe('invalid_request');
    const long = await h.api(
      'GET',
      `/observability/usage?since=${encodeURIComponent(new Date(Date.now() - 40 * 86_400_000).toISOString())}`,
      bearer,
    );
    expect(long.status).toBe(400);
    const forged = await h.api('GET', `/observability/usage/tools?cursor=${'A'.repeat(40)}`, bearer);
    expect(forged.status).toBe(400);
    expect(forged.json.error).toBe('invalid_cursor');
    const format = await h.api('GET', `/observability/usage/export?${qs}&format=xlsx`, bearer);
    expect(format.status).toBe(400);
  });

  it('charges a usage report and export by the weeks they read, on REST and the tools alike', async () => {
    const h = await createGatewayHarness(ON, {
      rateLimits: { observability_query: [{ windowMs: 60_000, limit: 10 }] },
    });
    const counted = async (sub: string) =>
      (
        await h.db
          .prepare(
            "SELECT COALESCE(SUM(count), 0) AS n FROM rate_limit_counters WHERE owner = ? AND bucket = 'observability_query'",
          )
          .bind(sub)
          .first<{ n: number }>()
      )?.n;
    const month = encodeURIComponent(new Date(Date.now() - 31 * 86_400_000 + 60_000).toISOString());
    // 31 days: five started weeks at three units each, more than the whole minute allows.
    const bearer = await h.token(READ, 'user-1');
    expect((await h.api('GET', '/observability/usage/dictionary', bearer)).status).toBe(200);
    expect(await counted('user-1')).toBe(1);
    const week = await h.api('GET', '/observability/usage', bearer);
    expect(week.status).toBe(200);
    expect(await counted('user-1')).toBe(4);
    const refused = await h.api('GET', `/observability/usage/export?since=${month}&format=json`, bearer);
    expect(refused.status).toBe(429);
    expect(refused.json.error).toBe('rate_limited');
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);

    // The tool charges the same way.
    const agent = await h.mcp(await h.token(READ, 'user-2'));
    const report = await agent.callTool({ name: 'observability_get_usage', arguments: {} });
    expect(report.isError).toBeFalsy();
    expect(await counted('user-2')).toBe(3);
    const limited = await agent.callTool({
      name: 'observability_export_usage',
      arguments: { since: new Date(Date.now() - 8 * 86_400_000).toISOString(), format: 'csv', compare: 'previous' },
    });
    expect(limited.isError).toBe(true);
    expect(payload(limited).error.code).toBe('rate_limited');
  });

  it('needs observability:read and the flag', async () => {
    const h = await setup();
    const refused = await h.api('GET', '/observability/usage', await h.token(`${MANAGE} ${AGENT}`));
    expect(refused.status).toBe(403);
    expect(refused.json.error).toBe('insufficient_scope');
    expect((await h.api('GET', '/observability/usage')).status).toBe(401);

    const off = await createGatewayHarness({});
    for (const path of [
      '/usage',
      '/usage/tools',
      '/usage/export?format=csv',
      '/usage/dictionary',
      '/telemetry/controls',
    ]) {
      const res = await off.api('GET', `/observability${path}`, await off.token(READ));
      expect(res.status, path).toBe(404);
      expect(res.json.error).toBe('observability_disabled');
    }
  });
});
