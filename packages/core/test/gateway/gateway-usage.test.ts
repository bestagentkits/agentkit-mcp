import { afterEach, describe, expect, it, vi } from 'vitest';
import { UPSTREAM_URL } from '../upstream/fake-upstream.js';
import { countRows, createGatewayHarness, payload, stoppedClock } from './gateway-harness.js';

const ON = { OBSERVABILITY_ENABLED: 'true' };
const READ = 'observability:read';
const MANAGE = 'mcp:manage';
const AGENT = 'mcp:discover mcp:invoke';

type Harness = Awaited<ReturnType<typeof createGatewayHarness>>;

/**
 * user-1 calls echo twice, user-2 once, each through its own connection. `settled()` waits for the
 * work a request left running after its answer: a trace is stored after the response is sent.
 */
async function setup(env: Record<string, string> = ON) {
  const background: Promise<unknown>[] = [];
  const settled = async () => {
    while (background.length > 0) await Promise.allSettled(background.splice(0));
  };
  const h = await createGatewayHarness(
    env,
    {},
    { traceStore: { random: () => 1 }, trackWork: (work) => background.push(work) },
  );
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
  return { h, settled };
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
    const { h, settled } = await setup();
    const bearer = await h.token(READ, 'user-1');
    const client = await h.mcp(bearer);
    const tool = async (name: string, args: Record<string, unknown>) =>
      payload(await client.callTool({ name, arguments: args }));
    // Each client asks for the listen stream in the background while it connects. The gateway refuses it
    // and stores that trace after the answer, so wait for both: the two reports count the same traces.
    await vi.waitFor(async () =>
      expect(
        await countRows(h, "SELECT COUNT(*) AS n FROM trace_summaries WHERE owner = 'user-1' AND name = 'GET /mcp'"),
      ).toBe(2),
    );
    // A trace is stored after the response is sent, so the previous request's summary can still be on
    // its way. Let every pending write finish before a pair of reads, or the second read counts a
    // trace the first did not.
    await settled();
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

    await settled();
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
    await settled();
    const other = await rest(h, `/usage?${qs}`, await h.token(READ, 'user-2'));
    expect(figure(other, 'tools.invoke.attempted')).toBe(1);
    expect(other.tools.items[0].connectionId).not.toBe(report.tools.items[0].connectionId);
  });

  it('refuses a foreign cursor, unknown parameters and long windows', async () => {
    const { h } = await setup();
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
      now: stoppedClock(),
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
    const { h } = await setup();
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

describe('telemetry controls and cost attribution', () => {
  afterEach(() => vi.restoreAllMocks());

  const RATE_CARD = JSON.stringify({
    currency: 'USD',
    version: 'infra-2026-12',
    rates: { 'tools.invoke.executed': 0.01, 'overhead.audit_records': 0.001 },
  });

  it('sends no product analytics, opted in or not, and applies each control setting', async () => {
    const globalFetch = vi.spyOn(globalThis, 'fetch');
    for (const optedIn of [false, true]) {
      const outbound: string[] = [];
      const otlp: string[] = [];
      const env: Record<string, string> = optedIn
        ? {
            ...ON,
            PRODUCT_ANALYTICS_OPT_IN: 'true',
            AUDIT_RETENTION_DAYS: '30',
            DIAGNOSTIC_RETENTION_DAYS: '3',
            LOCAL_TRACE_RETENTION_DAYS: '2',
            LOCAL_TRACE_MAX_PER_OWNER: '3',
            USAGE_RATE_CARD: RATE_CARD,
          }
        : ON;
      const h = await createGatewayHarness(
        env,
        {},
        {
          // Every request is stored, so the per-owner trace quota decides what stays.
          traceStore: { random: () => 0 },
          intercept: (request) => {
            outbound.push(new URL(request.url).host);
            return undefined;
          },
          otlpFetch: async (input) => {
            otlp.push(String(input));
            return new Response(null, { status: 204 });
          },
        },
      );
      expect((await h.addConnection(await h.token(MANAGE))).status).toBe(201);
      const agent = await h.mcp(await h.token(AGENT));
      for (let i = 0; i < 5; i++) {
        await agent.callTool({ name: 'mcp_call_tool', arguments: { server: 'upstream', tool: 'echo', arguments: {} } });
      }
      const bearer = await h.token(READ);
      const controls = await rest(h, '/telemetry/controls', bearer);
      const { qs } = windowOf();
      const report = await rest(h, `/usage?${qs}`, bearer);

      // Nothing left the gateway but the calls to the configured upstream: no analytics, no collector.
      expect(new Set(outbound)).toEqual(new Set([new URL(UPSTREAM_URL).host]));
      expect(otlp).toEqual([]);
      expect(controls.productAnalytics).toMatchObject({
        enabled: false,
        optedIn,
        receiver: null,
        outboundCalls: false,
        reason: optedIn ? 'no_receiver' : 'not_opted_in',
      });
      expect(JSON.stringify(controls.productAnalytics.preview)).not.toMatch(/user-1|client-1|upstream|gw\.test/);

      const settings = Object.fromEntries(
        (controls.localDiagnostics.settings as { name: string; value: number }[]).map((entry) => [
          entry.name,
          entry.value,
        ]),
      );
      expect(settings).toEqual(
        optedIn
          ? {
              AUDIT_RETENTION_DAYS: 30,
              DIAGNOSTIC_RETENTION_DAYS: 3,
              LOCAL_TRACE_RETENTION_DAYS: 2,
              LOCAL_TRACE_MAX_PER_OWNER: 3,
            }
          : {
              AUDIT_RETENTION_DAYS: 90,
              DIAGNOSTIC_RETENTION_DAYS: 7,
              LOCAL_TRACE_RETENTION_DAYS: 7,
              LOCAL_TRACE_MAX_PER_OWNER: 250,
            },
      );
      expect(controls.localDiagnostics.localTraces).toMatchObject(
        optedIn ? { maxTracesPerOwner: 3, retentionDays: 2 } : { maxTracesPerOwner: 250, retentionDays: 7 },
      );
      expect(report.retentionDays).toBe(optedIn ? 30 : 90);
      // The trace writes enforce the configured per-owner quota.
      const stored = () => countRows(h, 'SELECT COUNT(*) AS n FROM trace_summaries WHERE owner = ?', 'user-1');
      // A trace is stored after its answer, so the last ones may still be on their way.
      if (!optedIn) await vi.waitFor(async () => expect(await stored()).toBeGreaterThan(3));
      else {
        const reads = `SELECT COUNT(*) AS n FROM trace_summaries WHERE owner = ? AND name IN
          ('GET /api/v1/observability/telemetry/controls', 'GET /api/v1/observability/usage')`;
        await vi.waitFor(async () => expect(await countRows(h, reads, 'user-1')).toBe(2));
        expect(await stored()).toBe(3);
      }

      if (optedIn) {
        expect(controls.costAttribution.rateCard).toMatchObject({ currency: 'USD', version: 'infra-2026-12' });
        expect(report.cost).toMatchObject({ status: 'estimate', currency: 'USD', rateVersion: 'infra-2026-12' });
        const executed = figure(report, 'tools.invoke.executed') ?? 0;
        const records = figure(report, 'overhead.audit_records') ?? 0;
        expect(executed).toBe(5);
        expect(report.cost.amount).toBeCloseTo(executed * 0.01 + records * 0.001, 9);
      } else {
        expect(controls.costAttribution.rateCard).toBeNull();
        expect(report.cost.status).toBe('unknown');
      }
    }
    expect(globalFetch).not.toHaveBeenCalled();
  });
});
