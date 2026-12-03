import { describe, expect, it } from 'vitest';
import { sqlAuditSink } from '../../src/audit/audit.js';
import { markCatalogStale } from '../../src/catalog/index.js';
import { parseConfig } from '../../src/config.js';
import { contextLoader } from '../../src/modules/gateway/context.js';
import { createGatewayModule, type GatewayModuleOptions } from '../../src/modules/gateway/index.js';
import { SCHEDULED_REFRESH_DEFAULTS } from '../../src/modules/gateway/scheduled-refresh.js';
import type { ModuleServices } from '../../src/modules/module.js';
import { createDohResolver } from '../../src/net/dns.js';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import { ensureSchema, type SqlDatabase, type SqlStatement } from '../../src/store/sql.js';
import { parseCredential } from '../../src/upstream/credential.js';
import { API_KEY, createFakeUpstream } from '../upstream/fake-upstream.js';
import { CREDENTIAL, defaultTools, KEYRING } from './gateway-harness.js';

/**
 * Workers Free allows 50 subrequests per invocation, and D1 calls count as subrequests alongside
 * every fetch (including each DNS-over-HTTPS lookup). A `batch()` is one D1 call.
 */
const FREE_SUBREQUESTS_PER_INVOCATION = 50;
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

describe('scheduled maintenance budget', () => {
  it('keeps the default run within the Workers Free per-invocation subrequest budget', async () => {
    const raw = openNodeSqlite();
    await ensureSchema(raw);
    const fetches = { upstream: 0, doh: 0 };
    const upstreams = new Map<string, ReturnType<typeof createFakeUpstream>>();
    const resolver = createDohResolver({
      fetch: async (input) => {
        fetches.doh += 1;
        return dohAnswer(new URL(String(input)));
      },
    });
    const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      fetches.upstream += 1;
      const request = new Request(input, init);
      const upstream = upstreams.get(new URL(request.url).hostname);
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

    // Worst case for one run: more due connections than the limit across several owners, audit,
    // payload and counter backlogs larger than one run purges, and an orphaned bookkeeping row.
    const setup = await contextLoader(options)({ config, db: raw, audit: sqlAuditSink(raw), authenticate });
    for (let i = 0; i < 9; i++) {
      const host = `u${i}.example`;
      upstreams.set(host, createFakeUpstream({ requiredKey: API_KEY, tools: () => defaultTools() }));
      await setup.connections.add(`owner-${i % 3}`, {
        name: `u${i}`,
        url: `https://${host}/mcp`,
        credential: parseCredential(CREDENTIAL),
      });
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
    const subrequests = counter.calls + fetches.upstream + fetches.doh;
    expect({ d1: counter.calls, upstream: fetches.upstream, doh: fetches.doh }).toEqual({
      d1: 10 + 7 * SCHEDULED_REFRESH_DEFAULTS.limit,
      upstream: 4 * SCHEDULED_REFRESH_DEFAULTS.limit,
      doh: 8 * SCHEDULED_REFRESH_DEFAULTS.limit,
    });
    expect(subrequests).toBeLessThanOrEqual(FREE_SUBREQUESTS_PER_INVOCATION);
    // The audit purge runs before any refresh work, so retention never waits on the refresh budget.
    const purgeAt = counter.statements.findIndex((sql) => sql.startsWith('DELETE FROM audit_events'));
    const claimAt = counter.statements.findIndex((sql) => sql.startsWith('INSERT INTO catalog_refresh_state'));
    expect(purgeAt).toBeGreaterThanOrEqual(0);
    expect(purgeAt).toBeLessThan(claimAt);
  });
});
