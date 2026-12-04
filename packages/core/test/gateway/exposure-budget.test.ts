import { describe, expect, it } from 'vitest';
import { sqlAuditSink } from '../../src/audit/audit.js';
import { META_APPROVAL_ID } from '../../src/modules/gateway/direct-tools.js';
import { createGatewayModule } from '../../src/modules/gateway/index.js';
import { MAX_DIRECT_TOOLS } from '../../src/modules/gateway/profile-store.js';
import { CALL_MAX_REDIRECTS, CALL_MAX_REQUESTS, requestBudget } from '../../src/modules/gateway/upstream-ops.js';
import { createDohResolver } from '../../src/net/dns.js';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import { ensureSchema, type SqlDatabase, type SqlStatement, type SqlValue } from '../../src/store/sql.js';
import { callTool } from '../../src/upstream/upstream-client.js';
import { createTestApp, rpc } from '../helpers.js';
import { API_KEY, API_KEY_HEADER, createFakeUpstream, UPSTREAM_URL } from '../upstream/fake-upstream.js';
import {
  CREDENTIAL,
  defaultTools,
  FREE_D1_QUERIES_PER_INVOCATION,
  FREE_EXTERNAL_SUBREQUESTS_PER_INVOCATION,
  KEYRING,
  payload,
} from './gateway-harness.js';

const AGENT = 'mcp:discover mcp:invoke';
const OWNER = 'user-1';
const CONNECTIONS = 50;
const TOOLS_PER_CONNECTION = 1000;

/** One D1 call: its SQL, bound values and how many rows it returned. */
interface Query {
  sql: string;
  values: SqlValue[];
  rows: number;
}

/**
 * A database that records every D1 call (`run`, `all`, `first`, `batch`, as Workers Free counts
 * them) with its bound values and returned rows, so a test can replay each query's plan.
 */
function recordingDatabase(inner: SqlDatabase) {
  const log: Query[] = [];
  type Recorded = SqlStatement & { inner: SqlStatement };
  const wrap = (sql: string, statement: SqlStatement, values: SqlValue[]): Recorded => ({
    inner: statement,
    bind: (...bound) => wrap(sql, statement.bind(...bound), bound),
    first: async <T>() => {
      const row = await statement.first<T>();
      log.push({ sql, values, rows: row ? 1 : 0 });
      return row;
    },
    all: async <T>() => {
      const result = await statement.all<T>();
      log.push({ sql, values, rows: result.results.length });
      return result;
    },
    run: async () => {
      const result = await statement.run();
      log.push({ sql, values, rows: 0 });
      return result;
    },
  });
  const db: SqlDatabase = {
    prepare: (sql) => wrap(sql, inner.prepare(sql), []),
    batch: (statements) => {
      log.push({ sql: 'batch', values: [], rows: 0 });
      return inner.batch(statements.map((statement) => (statement as Recorded).inner));
    },
  };
  return { db, log };
}

/**
 * An app over a recorded database, with every upstream fetch and DNS-over-HTTPS lookup counted as
 * the external subrequest it is on Workers. The upstream redirects each request `redirects.count`
 * times (same origin) before answering it, and its requests are recorded by JSON-RPC method.
 */
async function budgetHarness() {
  const raw = openNodeSqlite();
  await ensureSchema(raw);
  const { db, log } = recordingDatabase(raw);
  const fetches = { upstream: 0, doh: 0 };
  const redirects = { count: 0 };
  const methods: string[] = [];
  const upstream = createFakeUpstream({ requiredKey: API_KEY, tools: defaultTools });
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    fetches.upstream += 1;
    const request = new Request(input, init);
    const url = new URL(request.url);
    const hop = Number(url.searchParams.get('hop') ?? '0');
    if (hop < redirects.count) {
      url.searchParams.set('hop', String(hop + 1));
      return new Response(null, { status: 307, headers: { location: url.href } });
    }
    const body = request.method === 'POST' ? await request.clone().text() : '';
    methods.push(request.method === 'POST' ? (JSON.parse(body) as { method: string }).method : request.method);
    return upstream.fetch(request);
  };
  const resolver = createDohResolver({
    fetch: async (input) => {
      fetches.doh += 1;
      const type = new URL(String(input)).searchParams.get('type');
      const data = type === 'AAAA' ? '2606:2800:220:1:248:1893:25c8:1946' : '93.184.216.34';
      return Response.json({ Status: 0, Answer: [{ type: type === 'AAAA' ? 28 : 1, data }] });
    },
  });
  const module = createGatewayModule({ fetch, resolver });
  const { issuer, fetchApp } = await createTestApp(
    { MODULES: 'gateway', DATA_ENCRYPTION_KEYS: KEYRING },
    { db, modules: [module], audit: sqlAuditSink(db) },
  );
  const manager = await issuer.sign({ scope: 'mcp:manage', sub: OWNER, client_id: 'console' });
  const agent = await issuer.sign({ scope: AGENT, sub: OWNER, client_id: 'agent' });

  /** One invocation, with its D1 queries and external subrequests. */
  async function measure<T>(run: () => Promise<T>) {
    const before = { queries: log.length, fetches: fetches.upstream + fetches.doh, methods: methods.length };
    const result = await run();
    const queries = log.slice(before.queries);
    return {
      result,
      queries,
      d1: queries.length,
      rows: queries.reduce((sum, query) => sum + query.rows, 0),
      fetches: fetches.upstream + fetches.doh - before.fetches,
      methods: methods.slice(before.methods),
    };
  }

  async function api(method: string, path: string, body?: unknown) {
    const res = await fetchApp(`https://gw.test/api/v1${path}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${manager}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null };
  }

  /** One raw JSON-RPC request to the MCP endpoint (a stateless request is one invocation). */
  async function mcp(method: string, params: Record<string, unknown>) {
    const request = rpc(method, params);
    const res = await fetchApp('https://gw.test/mcp', {
      ...request,
      headers: { ...request.headers, authorization: `Bearer ${agent}` },
    });
    const body = await res.text();
    const json = res.headers.get('content-type')?.includes('text/event-stream')
      ? body
          .split('\n')
          .filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5))
          .at(-1)
      : body;
    return JSON.parse(json ?? '{}');
  }

  return { raw, redirects, measure, api, mcp };
}

/**
 * The largest catalog an owner can have: the real `upstream` connection plus 49 more, each with
 * 1,000 synthetic active tools (a tenth of them used, read-risk), so 50,000 catalog rows.
 */
async function largeSetup() {
  const h = await budgetHarness();
  const added = await h.api('POST', '/connections', { name: 'upstream', url: UPSTREAM_URL, credential: CREDENTIAL });
  expect(added.status).toBe(201);
  const connectionId = added.json.connection.id as string;
  expect((await h.api('POST', `/connections/${connectionId}/refresh`)).status).toBe(200);
  const ids = [connectionId];
  for (let i = 1; i < CONNECTIONS; i += 1) {
    const id = `conn-${String(i).padStart(2, '0')}`;
    ids.push(id);
    await h.raw
      .prepare(
        `INSERT INTO upstream_connections (id, owner, name, url, auth_type, status, enabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'none', 'connected', 1, 1, 1)`,
      )
      .bind(id, OWNER, `server-${i}`, `https://s${i}.example/mcp`)
      .run();
  }
  for (const id of ids) {
    await h.raw
      .prepare(
        `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
         INSERT INTO catalog_tools (connection_id, owner, name, revision, input_schema, fingerprint, approved_fingerprint,
           risk, state, enabled, pinned, discovered_at, use_count, last_used_at)
         SELECT ?, ?, printf('t%04d', i), 1, '{"type":"object"}', 'f', 'f', 'read', 'active', 1, 0, 1,
           CASE WHEN i % 10 = 0 THEN i ELSE 0 END, i
         FROM n`,
      )
      .bind(TOOLS_PER_CONNECTION - 1, id, OWNER)
      .run();
  }
  const total = await h.raw.prepare('SELECT COUNT(*) AS n FROM catalog_tools').first<{ n: number }>();
  expect(total?.n).toBe(CONNECTIONS * TOOLS_PER_CONNECTION + defaultTools().length);
  return { ...h, connectionId };
}

/** Replays a recorded query's plan: every catalog read must be an index search, never a scan or sort. */
function expectIndexedCatalogReads(raw: SqlDatabase, queries: readonly Query[]) {
  return Promise.all(
    queries
      .filter((query) => query.sql.includes('catalog_tools') && /^\s*SELECT|^\s*WITH/i.test(query.sql))
      .map(async (query) => {
        const { results } = await raw
          .prepare(`EXPLAIN QUERY PLAN ${query.sql}`)
          .bind(...query.values)
          .all<{ detail: string }>();
        const plan = results.map((row) => row.detail).join('\n');
        expect(plan, query.sql).not.toMatch(/SCAN (t|catalog_tools)\b/);
        expect(plan, query.sql).not.toContain('TEMP B-TREE');
      }),
  );
}

const withinFree = (measured: { d1: number; fetches: number }) => {
  expect(measured.d1).toBeLessThanOrEqual(FREE_D1_QUERIES_PER_INVOCATION);
  expect(measured.fetches).toBeLessThanOrEqual(FREE_EXTERNAL_SUBREQUESTS_PER_INVOCATION);
};

const directNames = (listed: { result: { tools: Array<{ name: string }> } }) =>
  listed.result.tools.map((tool) => tool.name).filter((name) => name.includes('__'));

describe('exposure budget over 50 connections x 1,000 tools', () => {
  it('lists a direct exposure in 4 bounded queries that read about as many rows as they list', async () => {
    const h = await largeSetup();
    expect((await h.api('POST', '/profiles', { name: 'p', mode: 'direct', isDefault: true })).status).toBe(201);
    const listed = await h.measure(() => h.mcp('tools/list', {}));
    expect(directNames(listed.result)).toHaveLength(MAX_DIRECT_TOOLS);
    // The profile, the enabled connections, the policies and one catalog query; no upstream fetch.
    expect(listed).toMatchObject({ d1: 4, fetches: 0 });
    // 1 profile + 50 connections + 200 catalog rows, out of 50,003.
    expect(listed.rows).toBe(1 + CONNECTIONS + MAX_DIRECT_TOOLS);
    await expectIndexedCatalogReads(h.raw, listed.queries);
    withinFree(listed);
  });

  it('lists a hybrid exposure reading only the pins and the top used rows', async () => {
    const h = await largeSetup();
    const pinned = [`conn-01/t0001`, `conn-02/t0002`];
    expect((await h.api('POST', '/profiles', { name: 'p', hybridLimit: 20, pinned, isDefault: true })).status).toBe(
      201,
    );
    const listed = await h.measure(() => h.mcp('tools/list', {}));
    const names = directNames(listed.result);
    expect(names).toHaveLength(20);
    expect(names.slice(0, 2)).toEqual(['server-1__t0001', 'server-2__t0002']);
    // The profile, the connections, the policies, the pins by primary key and the used rows by index.
    expect(listed).toMatchObject({ d1: 5, fetches: 0 });
    // The used rows over-fetch by the pin count, in case a pinned tool is also among the most used.
    expect(listed.rows).toBe(1 + CONNECTIONS + pinned.length + (20 + pinned.length));
    await expectIndexedCatalogReads(h.raw, listed.queries);
  });

  it('lists a hybrid exposure over trusted and untrusted connections with one bounded query each', async () => {
    const h = await largeSetup();
    // Half the connections declare every tool read-only and are trusted; one untrusted one does too.
    await h.raw
      .prepare("UPDATE upstream_connections SET trust_annotations = 1 WHERE id BETWEEN 'conn-01' AND 'conn-24'")
      .run();
    await h.raw
      .prepare(
        `UPDATE catalog_tools SET annotations = '{"readOnlyHint":true}' WHERE connection_id BETWEEN 'conn-01' AND 'conn-25'`,
      )
      .run();
    // The real connection's random id would make the tie order below vary, so it has no usage here;
    // one untrusted verified read is the most used of all.
    await h.raw.prepare('UPDATE catalog_tools SET use_count = 0 WHERE connection_id = ?').bind(h.connectionId).run();
    await h.raw
      .prepare("UPDATE catalog_tools SET use_count = 2000 WHERE connection_id = 'conn-30' AND name = 't0990'")
      .run();
    expect((await h.api('POST', '/profiles', { name: 'p', hybridLimit: 20, isDefault: true })).status).toBe(201);
    const listed = await h.measure(() => h.mcp('tools/list', {}));
    // The untrusted verified read leads; the rest tie on use and fall to the connection id, so the
    // trusted connections' hinted reads follow.
    expect(directNames(listed.result)).toEqual([
      'server-30__t0990',
      ...Array.from({ length: 19 }, (_, i) => `server-${i + 1}__t0990`),
    ]);
    // The profile, the connections, the policies and one used-rows query per trust level.
    expect(listed).toMatchObject({ d1: 5, fetches: 0 });
    // Neither trust level covers every connection, so each reads at most 20 rows per connection in
    // it, in index order: 24 trusted connections, and 24 untrusted ones with verified reads (the
    // hinted reads of conn-25 stay outside the verified index), out of 50,003 rows.
    expect(listed.rows).toBe(1 + CONNECTIONS + 24 * 20 + 24 * 20);
    await expectIndexedCatalogReads(h.raw, listed.queries);
    const used = listed.queries.filter((query) => query.sql.includes('use_count > 0'));
    const indexes = await Promise.all(
      used.map(async (query) => {
        const { results } = await h.raw
          .prepare(`EXPLAIN QUERY PLAN ${query.sql}`)
          .bind(...query.values)
          .all<{ detail: string }>();
        return results
          .map((row) => row.detail)
          .join('\n')
          .match(/INDEX (catalog_tools_used_\w+)/)?.[1];
      }),
    );
    // The untrusted query skips hinted rows inside its partial index instead of filtering them.
    expect(indexes.sort()).toEqual([
      'catalog_tools_used_read_by_connection',
      'catalog_tools_used_verified_by_connection',
    ]);
  });

  it('reads only the rows of a narrow profile, whatever the rest of the catalog holds', async () => {
    const h = await largeSetup();
    // Two connections of fifty: the used reads of the other 48 are never read.
    expect(
      (
        await h.api('POST', '/profiles', {
          name: 'p',
          hybridLimit: 20,
          connections: ['conn-48', 'conn-49'],
          isDefault: true,
        })
      ).status,
    ).toBe(201);
    const narrow = await h.measure(() => h.mcp('tools/list', {}));
    expect(directNames(narrow.result)).toHaveLength(20);
    expect(narrow).toMatchObject({ d1: 4, fetches: 0 });
    expect(narrow.rows).toBe(1 + CONNECTIONS + 2 * 20);
    await expectIndexedCatalogReads(h.raw, narrow.queries);

    // An explicit tool list reads only those tools, by primary key.
    const tools = ['conn-07/t0990', 'conn-07/t0980', 'conn-08/t0001'];
    const listed = await h.api('GET', '/profiles');
    const id = listed.json.items[0].id as string;
    expect((await h.api('PATCH', `/profiles/${id}`, { connections: null, tools })).status).toBe(200);
    const byTool = await h.measure(() => h.mcp('tools/list', {}));
    // t0001 was never used, so it does not fill the hybrid listing.
    expect(directNames(byTool.result)).toEqual(['server-7__t0990', 'server-7__t0980']);
    expect(byTool).toMatchObject({ d1: 4, fetches: 0 });
    expect(byTool.rows).toBe(1 + CONNECTIONS + 2);
    await expectIndexedCatalogReads(h.raw, byTool.queries);

    // A direct profile over one connection reads at most its listing bound.
    expect(
      (await h.api('PATCH', `/profiles/${id}`, { mode: 'direct', tools: null, connections: ['conn-49'] })).status,
    ).toBe(200);
    const direct = await h.measure(() => h.mcp('tools/list', {}));
    expect(directNames(direct.result)).toHaveLength(MAX_DIRECT_TOOLS);
    expect(direct).toMatchObject({ d1: 4, fetches: 0 });
    expect(direct.rows).toBe(1 + CONNECTIONS + MAX_DIRECT_TOOLS);
    await expectIndexedCatalogReads(h.raw, direct.queries);
  });

  it('lists the meta-tools alone with one exposure query in on_demand mode', async () => {
    const h = await largeSetup();
    expect((await h.api('POST', '/profiles', { name: 'p', mode: 'on_demand', isDefault: true })).status).toBe(201);
    const listed = await h.measure(() => h.mcp('tools/list', {}));
    expect(directNames(listed.result)).toEqual([]);
    expect(listed).toMatchObject({ d1: 1, rows: 1, fetches: 0 });
  });

  it('calls a direct tool, plain or hashed, with point lookups and inside the Workers Free limits', async () => {
    const h = await largeSetup();
    expect((await h.api('POST', '/profiles', { name: 'p', mode: 'direct', isDefault: true })).status).toBe(201);
    const plain = await h.measure(() => h.mcp('tools/call', { name: 'upstream__echo', arguments: { text: 'x' } }));
    expect(plain.result.result.content[0].text).toBe('x');
    // Four upstream requests (handshake, its notification, the stream GET, the call), each with an
    // A and an AAAA lookup.
    expect(plain.methods).toEqual(['initialize', 'notifications/initialized', 'GET', 'tools/call']);
    expect(plain.fetches).toBe(CALL_MAX_REQUESTS * 3);
    await expectIndexedCatalogReads(h.raw, plain.queries);
    expect(plain.rows).toBeLessThan(40);
    withinFree(plain);

    // The rate limit runs before any catalog read.
    const firstCatalog = plain.queries.findIndex((query) => query.sql.includes('catalog_tools'));
    const firstLimit = plain.queries.findIndex((query) => query.sql.includes('rate_limit_counters'));
    expect(firstLimit).toBeGreaterThanOrEqual(0);
    expect(firstLimit).toBeLessThan(firstCatalog);

    const pending = await h.mcp('tools/call', { name: 'upstream__fails', arguments: {} });
    const { approvalId } = payload(pending.result);
    expect((await h.api('POST', `/approvals/${approvalId}/decision`, { decision: 'approved' })).status).toBe(200);
    const approved = await h.measure(() =>
      h.mcp('tools/call', { name: 'upstream__fails', arguments: {}, _meta: { [META_APPROVAL_ID]: approvalId } }),
    );
    expect(approved.result.result.content[0].text).toBe('tool failed');
    await expectIndexedCatalogReads(h.raw, approved.queries);
    withinFree(approved);

    const unknown = await h.measure(() => h.mcp('tools/call', { name: 'server-7__nope_1234abcd', arguments: {} }));
    expect(JSON.parse(unknown.result.result.content[0].text).error.code).toBe('tool_not_found');
    await expectIndexedCatalogReads(h.raw, unknown.queries);
    expect(unknown.rows).toBeLessThan(10);
  });

  it('records the requests a call sent in its audit detail', async () => {
    const h = await largeSetup();
    expect((await h.api('POST', '/profiles', { name: 'p', mode: 'direct', isDefault: true })).status).toBe(201);
    await h.mcp('tools/call', { name: 'upstream__echo', arguments: { text: 'x' } });
    const row = await h.raw
      .prepare("SELECT detail FROM audit_events WHERE action = 'gateway.tool.invoke' ORDER BY at DESC, rowid DESC")
      .first<{ detail: string }>();
    expect(JSON.parse(row?.detail ?? '{}').upstreamRequests).toBe(CALL_MAX_REQUESTS);
  });
});

describe('call request allowance', () => {
  async function smallSetup() {
    const h = await budgetHarness();
    const added = await h.api('POST', '/connections', { name: 'upstream', url: UPSTREAM_URL, credential: CREDENTIAL });
    const connectionId = added.json.connection.id as string;
    expect((await h.api('POST', `/connections/${connectionId}/refresh`)).status).toBe(200);
    expect((await h.api('POST', '/profiles', { name: 'p', mode: 'direct', isDefault: true })).status).toBe(201);
    return { ...h, connectionId };
  }

  it(`follows ${CALL_MAX_REDIRECTS} redirects per upstream request inside the limits`, async () => {
    const h = await smallSetup();
    h.redirects.count = CALL_MAX_REDIRECTS;
    const called = await h.measure(() => h.mcp('tools/call', { name: 'upstream__echo', arguments: { text: 'y' } }));
    expect(called.result.result.content[0].text).toBe('y');
    expect(called.fetches).toBe(CALL_MAX_REQUESTS * (CALL_MAX_REDIRECTS + 1) * 3);
    withinFree(called);
  });

  it('refuses a call whose upstream redirects more than allowed, recording nothing on the connection', async () => {
    const h = await smallSetup();
    const before = (await h.api('GET', `/connections/${h.connectionId}`)).json.connection;
    h.redirects.count = CALL_MAX_REDIRECTS + 1;
    const called = await h.measure(() => h.mcp('tools/call', { name: 'upstream__echo', arguments: { text: 'z' } }));
    expect(called.result.result.isError).toBe(true);
    expect(JSON.parse(called.result.result.content[0].text).error.code).toBe('budget_exceeded');
    withinFree(called);
    const after = (await h.api('GET', `/connections/${h.connectionId}`)).json.connection;
    expect(after.status).toBe(before.status);
    expect([after.lastErrorCode, after.lastError]).toEqual([before.lastErrorCode, before.lastError]);
  });

  it('fails closed when a call needs one request more than its allowance, never sending it', async () => {
    // A client that sends one more request than today's (for example a version probe) is modelled by
    // an allowance one short: the tools/call request is refused and counted as the budget's failure.
    const upstream = createFakeUpstream({ requiredKey: API_KEY, tools: defaultTools });
    const sent: string[] = [];
    const budget = requestBudget(CALL_MAX_REQUESTS - 1, { maxRedirects: CALL_MAX_REDIRECTS });
    const fetch = budget.wrap(async (input, init) => {
      const request = new Request(input, init);
      sent.push(request.method === 'POST' ? JSON.parse(await request.clone().text()).method : request.method);
      return upstream.fetch(request);
    });
    const outcome = await callTool(
      { url: UPSTREAM_URL, credential: { type: 'api_key', headers: { [API_KEY_HEADER]: API_KEY } }, fetch },
      { name: 'echo', arguments: { text: 'never' } },
      {},
    ).then(
      () => 'answered',
      (error: unknown) => (budget.caused(error) ? 'budget_exceeded' : 'other'),
    );
    expect(outcome).toBe('budget_exceeded');
    expect(sent).not.toContain('tools/call');
    expect(budget.used()).toBe(CALL_MAX_REQUESTS - 1);
  });
});
