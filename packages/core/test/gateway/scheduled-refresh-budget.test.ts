import { describe, expect, it } from 'vitest';
import { sqlAuditSink } from '../../src/audit/audit.js';
import { markCatalogStale } from '../../src/catalog/index.js';
import { parseConfig } from '../../src/config.js';
import { contextLoader } from '../../src/modules/gateway/context.js';
import { createGatewayModule, type GatewayModuleOptions } from '../../src/modules/gateway/index.js';
import { SCHEDULED_REFRESH_DEFAULTS } from '../../src/modules/gateway/scheduled-refresh.js';
import { BUDGET_EXCEEDED } from '../../src/modules/gateway/upstream-ops.js';
import type { ModuleServices } from '../../src/modules/module.js';
import { createDohResolver } from '../../src/net/dns.js';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import { ensureSchema, type SqlDatabase, type SqlStatement } from '../../src/store/sql.js';
import { parseCredential } from '../../src/upstream/credential.js';
import { API_KEY, createFakeUpstream } from '../upstream/fake-upstream.js';
import { CREDENTIAL, defaultTools, KEYRING } from './gateway-harness.js';

/**
 * Workers Free allows 50 external subrequests per invocation: every fetch, including each
 * DNS-over-HTTPS lookup. D1 queries count separately, against D1's own limit of 50 queries per
 * invocation on Free (and the 1,000 internal-service subrequests); a `batch()` is one D1 query.
 */
const FREE_EXTERNAL_SUBREQUESTS_PER_INVOCATION = 50;
const FREE_D1_QUERIES_PER_INVOCATION = 50;
const NOW = Date.UTC(2026, 11, 3, 12);
const DAY = 24 * 60 * 60_000;

/** Counts every D1 call (`run`, `all`, `first`, `batch`) made through the wrapped database. */
function countingDatabase(inner: SqlDatabase) {
  const counter = { calls: 0, statements: [] as string[] };
  const wrap = (statement: SqlStatement): SqlStatement & { inner: SqlStatement } => ({
    inner: statement,
    bind: (...values) => wrap(statement.bind(...values)),
    first: () => {
      counter.calls += 1;
      return statement.first();
    },
    all: () => {
      counter.calls += 1;
      return statement.all();
    },
    run: () => {
      counter.calls += 1;
      return statement.run();
    },
  });
  const db: SqlDatabase = {
    prepare: (sql) => {
      counter.statements.push(sql.replace(/\s+/g, ' ').trim());
      return wrap(inner.prepare(sql));
    },
    batch: (statements) => {
      counter.calls += 1;
      return inner.batch(statements.map((statement) => (statement as ReturnType<typeof wrap>).inner));
    },
  };
  return { db, counter };
}

/** A DNS-over-HTTPS answer with one public address per record type. */
function dohAnswer(url: URL): Response {
  const type = url.searchParams.get('type');
  const data = type === 'AAAA' ? '2606:2800:220:1:248:1893:25c8:1946' : '93.184.216.34';
  return Response.json({ Status: 0, Answer: [{ type: type === 'AAAA' ? 28 : 1, data }] });
}

type Upstream = 'healthy' | 'paginating' | 'redirecting';

/**
 * One cron run in the worst queue state: more due connections than the limit, alternating between
 * owner-0 (served by `owner0`) and owner-1 (healthy), audit, payload and counter backlogs larger
 * than one run purges, and an orphaned bookkeeping row. Counts every D1 call, upstream fetch and
 * DNS-over-HTTPS lookup.
 */
async function worstCaseRun(owner0: Upstream) {
  const raw = openNodeSqlite();
  await ensureSchema(raw);
  const fetches = { upstream: 0, doh: 0 };
  const upstreams = new Map<string, ReturnType<typeof createFakeUpstream>>();
  const redirecting = new Set<string>();
  const resolver = createDohResolver({
    fetch: async (input) => {
      fetches.doh += 1;
      return dohAnswer(new URL(String(input)));
    },
  });
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    fetches.upstream += 1;
    const request = new Request(input, init);
    const url = new URL(request.url);
    // An ordinary same-origin trailing-slash redirect.
    if (redirecting.has(url.hostname) && url.pathname === '/mcp') {
      return new Response(null, { status: 307, headers: { location: `${url.origin}/mcp/` } });
    }
    const upstream = upstreams.get(url.hostname);
    if (!upstream) throw new TypeError('unknown host');
    return upstream.fetch(request);
  };
  const options: GatewayModuleOptions = { fetch, resolver, now: () => NOW };
  const config = parseConfig(
    {
      MCP_RESOURCE_URL: 'https://gw.test/mcp',
      OAUTH_ISSUER: 'https://as.test',
      MODULES: 'gateway',
      DATA_ENCRYPTION_KEYS: KEYRING,
    },
    { version: '0.0.0-test' },
  );
  const authenticate = async () => new Response(null, { status: 401 });

  const setup = await contextLoader(options)({ config, db: raw, audit: sqlAuditSink(raw), authenticate });
  const ids = new Map<string, string>();
  for (let i = 0; i < 9; i++) {
    const owner = `owner-${i % 2}`;
    const kind = owner === 'owner-0' ? owner0 : 'healthy';
    const host = `u${i}.example`;
    upstreams.set(
      host,
      kind === 'paginating'
        ? createFakeUpstream({ requiredKey: API_KEY, toolCount: 9, pageSize: 2 })
        : createFakeUpstream({ requiredKey: API_KEY, tools: () => defaultTools() }),
    );
    if (kind === 'redirecting') redirecting.add(host);
    const added = await setup.connections.add(owner, {
      name: `u${i}`,
      url: `https://${host}/mcp`,
      credential: parseCredential(CREDENTIAL),
    });
    ids.set(added.id, owner);
  }
  await markCatalogStale(raw, 'owner-gone', 'removed-connection', NOW - DAY);
  const insert = raw.prepare("INSERT INTO audit_events (id, at, action, outcome) VALUES (?, ?, 'test', 'success')");
  const payload = raw.prepare("INSERT INTO audit_payloads (event_id, at, payload) VALUES (?, ?, '{}')");
  await raw.batch(
    Array.from({ length: 1_500 }, (_, i) => [
      insert.bind(`old-${i}`, NOW - 400 * DAY),
      payload.bind(`old-${i}`, NOW - 400 * DAY),
    ]).flat(),
  );
  // Expired rate limit counters past one delete batch.
  const expiredCounter = raw.prepare(
    "INSERT INTO rate_limit_counters (owner, bucket, window_ms, window_start, count, expires_at) VALUES ('o', 'tool_call', 60000, ?, 1, ?)",
  );
  await raw.batch(Array.from({ length: 600 }, (_, i) => expiredCounter.bind(i, NOW - DAY)));

  // A fresh services object, as each cron invocation builds, so schema checks are counted too.
  const { db, counter } = countingDatabase(raw);
  const services: ModuleServices = { config, db, audit: sqlAuditSink(db), authenticate };
  const result = await createGatewayModule(options).runScheduled(services, { now: NOW });
  return { raw, setup, ids, result, counter, fetches };
}

function expectWithinFreeLimits(counter: { calls: number }, fetches: { upstream: number; doh: number }) {
  expect(counter.calls).toBeLessThanOrEqual(FREE_D1_QUERIES_PER_INVOCATION);
  expect(fetches.upstream + fetches.doh).toBeLessThanOrEqual(FREE_EXTERNAL_SUBREQUESTS_PER_INVOCATION);
}

/** The refresh audit events of the run, with the owner of each connection. */
async function refreshEvents(raw: SqlDatabase, ids: Map<string, string>) {
  const { results } = await raw
    .prepare("SELECT target, outcome, detail FROM audit_events WHERE action = 'gateway.connection.refresh'")
    .all<{ target: string; outcome: string; detail: string }>();
  return results.map((row) => ({
    owner: ids.get(row.target),
    outcome: row.outcome,
    code: (JSON.parse(row.detail) as { code?: string }).code,
  }));
}

describe('scheduled maintenance budget', () => {
  it('keeps the default run within the Workers Free per-invocation D1 query and subrequest limits', async () => {
    const { result, counter, fetches } = await worstCaseRun('healthy');

    expect(result.failed).toEqual([]);
    expect(result.refresh).toMatchObject({
      selected: SCHEDULED_REFRESH_DEFAULTS.limit,
      refreshed: SCHEDULED_REFRESH_DEFAULTS.limit,
      orphansDeleted: 1,
    });
    expect(result.purge).toMatchObject({
      deleted: 1_000,
      payloadsDeleted: 1_000,
      rateLimitCountersDeleted: 500,
      complete: false,
    });
    expect({ d1: counter.calls, upstream: fetches.upstream, doh: fetches.doh }).toEqual({
      d1: 10 + 7 * SCHEDULED_REFRESH_DEFAULTS.limit,
      upstream: SCHEDULED_REFRESH_DEFAULTS.maxRequests * SCHEDULED_REFRESH_DEFAULTS.limit,
      doh: 2 * SCHEDULED_REFRESH_DEFAULTS.maxRequests * SCHEDULED_REFRESH_DEFAULTS.limit,
    });
    expectWithinFreeLimits(counter, fetches);
    // The audit purge runs before any refresh work, so retention never waits on the refresh budget.
    const purgeAt = counter.statements.findIndex((sql) => sql.startsWith('DELETE FROM audit_events'));
    const claimAt = counter.statements.findIndex((sql) => sql.startsWith('INSERT INTO catalog_refresh_state'));
    expect(purgeAt).toBeGreaterThanOrEqual(0);
    expect(purgeAt).toBeLessThan(claimAt);
  });

  for (const kind of ['paginating', 'redirecting'] as const) {
    it(`stays within the budget with a ${kind} upstream and charges it to its own owner`, async () => {
      const { raw, setup, ids, result, counter, fetches } = await worstCaseRun(kind);

      expectWithinFreeLimits(counter, fetches);
      expect(result.refresh).toMatchObject({ selected: 2, refreshed: 1, failed: 1 });
      expect(await refreshEvents(raw, ids)).toEqual(
        expect.arrayContaining([
          { owner: 'owner-0', outcome: 'error', code: 'budget_exceeded' },
          { owner: 'owner-1', outcome: 'success', code: undefined },
        ]),
      );
      // The other owner's healthy connection is refreshed, and nobody's status says "error":
      // the budget, not the upstream, stopped the refresh. The over-budget connection shows why.
      const shown: { owner: string; lastError: string }[] = [];
      for (const [id, owner] of ids) {
        const connection = await setup.connections.get(owner, id);
        expect(connection?.status).not.toBe('error');
        if (connection?.lastError) shown.push({ owner, lastError: connection.lastError });
      }
      expect(shown).toEqual([{ owner: 'owner-0', lastError: BUDGET_EXCEEDED.message }]);
      // The over-budget connection backs off like any failure.
      const { results } = await raw
        .prepare('SELECT owner, failures FROM catalog_refresh_state WHERE failures > 0')
        .all<{ owner: string; failures: number }>();
      expect(results).toEqual([{ owner: 'owner-0', failures: 1 }]);
    });
  }
});
