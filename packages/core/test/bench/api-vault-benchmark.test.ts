import { cpus } from 'node:os';
import { describe, expect, it } from 'vitest';
import type { RateLimitBucket, RateLimitRule } from '../../src/modules/gateway/rate-limit.js';
import { createGatewayHarness, payload } from '../gateway/gateway-harness.js';
import { CANARY, createFakeRest, REST_BASE_URL } from '../upstream/fake-rest.js';

/**
 * API Vault baseline (ADR 0033): gateway overhead of a governed REST call and catalog search over a
 * large REST connection, in node:sqlite with an in-process REST upstream. Overhead is each call's
 * wall time minus the time the fake upstream spent answering it, so it is the gateway's own cost
 * (auth, policy, catalog lookup, request build, SSRF check, scrub, audit) without network time.
 * Opt-in, since timings depend on the machine: `API_VAULT_BENCH=1 vitest run <this file>`.
 */
const ENABLED = process.env.API_VAULT_BENCH === '1';
const CALLS = 500;
const WARMUP = 25;
const OPERATIONS = 1_000;
const SEARCHES = 200;
/**
 * Generous p95 budgets in milliseconds; they catch regressions by an order of magnitude only. The
 * tag search budget is the epic's search target (P95 under 200 ms over 1,000 endpoints).
 */
const BUDGET_MS = { overhead: 50, search: 150, tagSearch: 200 } as const;

const UNLIMITED: Partial<Record<RateLimitBucket, readonly RateLimitRule[]>> = {
  tool_call: [{ windowMs: 60_000, limit: 1_000_000 }],
  api_mutation: [{ windowMs: 60_000, limit: 1_000_000 }],
  catalog_refresh: [{ windowMs: 60_000, limit: 1_000_000 }],
};

function percentile(samples: number[], p: number): number {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] ?? 0;
}

const round = (ms: number) => Math.round(ms * 100) / 100;

describe.skipIf(!ENABLED)('API Vault benchmark', () => {
  it('measures REST call overhead and catalog search with 1,000 operations', { timeout: 600_000 }, async () => {
    const rest = createFakeRest();
    let upstreamMs = 0;
    const timed = async (request: Request) => {
      const started = performance.now();
      const answer = await rest.handle(request);
      upstreamMs += performance.now() - started;
      return answer;
    };
    const h = await createGatewayHarness(
      { API_VAULT_ENABLED: 'true' },
      { rateLimits: UNLIMITED },
      { intercept: timed },
    );
    const manager = await h.token('mcp:manage', 'user-1', 'console');
    const agent = await h.mcp(await h.token('mcp:discover mcp:invoke', 'user-1', 'agent-1'));
    const created = await h.api('POST', '/connections', manager, {
      kind: 'rest',
      name: 'billing',
      environment: { baseUrl: REST_BASE_URL },
      credential: { type: 'bearer', token: CANARY },
      operations: [
        {
          name: 'get_user',
          method: 'GET',
          path: '/users/{id}',
          parameters: [{ name: 'id', in: 'path', schema: { type: 'string' } }],
          risk: 'read',
        },
      ],
    });
    expect(created.status).toBe(201);
    const id = created.json.connection.id as string;

    // Gateway overhead of a governed read: total wall time minus the upstream's own time.
    const call = () =>
      agent.callTool({
        name: 'mcp_call_tool',
        arguments: { server: 'billing', tool: 'get_user', arguments: { id: '42' } },
      });
    for (let i = 0; i < WARMUP; i++) await call();
    const overhead: number[] = [];
    const totals: number[] = [];
    for (let i = 0; i < CALLS; i++) {
      upstreamMs = 0;
      const started = performance.now();
      const result = (await call()) as { isError?: boolean };
      const total = performance.now() - started;
      expect(result.isError).toBeFalsy();
      totals.push(total);
      overhead.push(total - upstreamMs);
    }
    expect(rest.count()).toBe(CALLS + WARMUP);

    // Grow the connection to 1,000 operations, 50 per request, then search its catalog.
    for (let start = 1; start < OPERATIONS; start += 50) {
      const batch = [];
      for (let i = start; i < Math.min(OPERATIONS, start + 50); i++) {
        batch.push({
          name: `op_${String(i).padStart(4, '0')}`,
          description: `Operation ${i} on the ${['invoices', 'customers', 'orders', 'refunds', 'plans'][i % 5]} resource`,
          tags: [['billing', 'crm', 'shop'][i % 3] as string],
          method: i % 4 === 0 ? 'POST' : 'GET',
          path: `/r${i}/{id}`,
          parameters: [{ name: 'id', in: 'path', schema: { type: 'string' } }],
          risk: i % 4 === 0 ? 'write' : 'read',
        });
      }
      const added = await h.api('POST', `/connections/${id}/operations`, manager, { operations: batch });
      expect(added.status).toBe(201);
    }
    const catalog = await h.db
      .prepare('SELECT COUNT(*) AS n FROM catalog_tools WHERE connection_id = ?')
      .bind(id)
      .first<{ n: number }>();
    expect(catalog?.n).toBe(OPERATIONS);
    const queries = ['invoices', 'customers resource', 'refunds', 'operation 512', 'orders shop', 'plans crm'];
    const search: number[] = [];
    for (let i = 0; i < SEARCHES; i++) {
      const started = performance.now();
      const found = payload(
        await agent.callTool({ name: 'mcp_search_tools', arguments: { query: queries[i % queries.length] } }),
      );
      search.push(performance.now() - started);
      expect(found.results.length).toBeGreaterThan(0);
    }

    // Search narrowed by tag (ADR 0034): the tag filter runs before ranking, over the same 1,000.
    const tagged: [string, string[]][] = [
      ['invoices', ['billing']],
      ['customers resource', ['crm']],
      ['orders', ['shop']],
      ['operation', ['billing']],
    ];
    const tagSearch: number[] = [];
    for (let i = 0; i < SEARCHES; i++) {
      const [query, tags] = tagged[i % tagged.length] as [string, string[]];
      const started = performance.now();
      const found = payload(await agent.callTool({ name: 'mcp_search_tools', arguments: { query, tags } }));
      tagSearch.push(performance.now() - started);
      expect(found.results.length).toBeGreaterThan(0);
    }

    // A governed read with a projection: the gateway's cost of filtering the answer included.
    const projected: number[] = [];
    for (let i = 0; i < CALLS / 5; i++) {
      upstreamMs = 0;
      const started = performance.now();
      const result = payload(
        await agent.callTool({
          name: 'mcp_call_tool',
          arguments: {
            server: 'billing',
            tool: 'get_user',
            arguments: { id: '42' },
            projection: { syntax: 'jmespath', expression: '{id: id, name: name}' },
          },
        }),
      );
      projected.push(performance.now() - started - upstreamMs);
      expect(result.body).toEqual({ id: '42', name: 'Ada' });
    }

    const report = {
      machine: `${cpus()[0]?.model ?? 'unknown'} x${cpus().length}, node ${process.version}`,
      restCall: {
        calls: CALLS,
        overheadP50Ms: round(percentile(overhead, 50)),
        overheadP95Ms: round(percentile(overhead, 95)),
        totalP50Ms: round(percentile(totals, 50)),
        totalP95Ms: round(percentile(totals, 95)),
      },
      projectedCall: {
        calls: CALLS / 5,
        overheadP50Ms: round(percentile(projected, 50)),
        overheadP95Ms: round(percentile(projected, 95)),
      },
      tagSearch: {
        operations: OPERATIONS,
        searches: SEARCHES,
        p50Ms: round(percentile(tagSearch, 50)),
        p95Ms: round(percentile(tagSearch, 95)),
      },
      catalogSearch: {
        operations: OPERATIONS,
        searches: SEARCHES,
        p50Ms: round(percentile(search, 50)),
        p95Ms: round(percentile(search, 95)),
      },
    };
    console.log(`API Vault benchmark ${JSON.stringify(report, null, 2)}`);
    expect(report.restCall.overheadP95Ms).toBeLessThan(BUDGET_MS.overhead);
    expect(report.catalogSearch.p95Ms).toBeLessThan(BUDGET_MS.search);
    expect(report.tagSearch.p95Ms).toBeLessThan(BUDGET_MS.tagSearch);
    expect(report.projectedCall.overheadP95Ms).toBeLessThan(BUDGET_MS.overhead);
  });
});
