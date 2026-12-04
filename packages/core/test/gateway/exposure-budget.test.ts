import { describe, expect, it } from 'vitest';
import { sqlAuditSink } from '../../src/audit/audit.js';
import { META_APPROVAL_ID } from '../../src/modules/gateway/direct-tools.js';
import { createGatewayModule } from '../../src/modules/gateway/index.js';
import { CALL_MAX_REDIRECTS } from '../../src/modules/gateway/upstream-ops.js';
import { createDohResolver } from '../../src/net/dns.js';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import { createTestApp, rpc } from '../helpers.js';
import { API_KEY, createFakeUpstream } from '../upstream/fake-upstream.js';
import {
  CREDENTIAL,
  countingDatabase,
  defaultTools,
  FREE_D1_QUERIES_PER_INVOCATION,
  FREE_EXTERNAL_SUBREQUESTS_PER_INVOCATION,
  KEYRING,
  payload,
} from './gateway-harness.js';

const AGENT = 'mcp:discover mcp:invoke';
const OBJECT = { type: 'object' as const, properties: { text: { type: 'string' } } };

/**
 * An app over a database that counts every D1 query, with every upstream fetch and DNS-over-HTTPS
 * lookup counted as the external subrequest it is on Workers. The upstream redirects each request
 * `redirects.count` times (same origin) before answering it.
 */
async function budgetHarness(toolCount = 3) {
  const raw = openNodeSqlite();
  const { db, counter } = countingDatabase(raw);
  const fetches = { upstream: 0, doh: 0 };
  const redirects = { count: 0 };
  const tools = [
    ...defaultTools(),
    ...Array.from({ length: Math.max(0, toolCount - 3) }, (_, i) => ({
      name: `extra_${String(i).padStart(3, '0')}`,
      inputSchema: OBJECT,
      annotations: { readOnlyHint: true },
    })),
  ];
  const upstream = createFakeUpstream({ requiredKey: API_KEY, tools: () => tools });
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    fetches.upstream += 1;
    const request = new Request(input, init);
    const url = new URL(request.url);
    const hop = Number(url.searchParams.get('hop') ?? '0');
    if (hop < redirects.count) {
      url.searchParams.set('hop', String(hop + 1));
      return new Response(null, { status: 307, headers: { location: url.href } });
    }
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
  const manager = await issuer.sign({ scope: 'mcp:manage', sub: 'user-1', client_id: 'console' });
  const agent = await issuer.sign({ scope: AGENT, sub: 'user-1', client_id: 'agent' });

  /** One invocation, with the D1 queries and external subrequests it made. */
  async function measure<T>(run: () => Promise<T>) {
    const before = { d1: counter.calls, fetches: fetches.upstream + fetches.doh };
    const result = await run();
    return { result, d1: counter.calls - before.d1, fetches: fetches.upstream + fetches.doh - before.fetches };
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

/** A harness with one connection in direct mode, its catalog loaded. */
async function directSetup(toolCount = 3) {
  const h = await budgetHarness(toolCount);
  const added = await h.api('POST', '/connections', {
    name: 'upstream',
    url: 'https://upstream.test/mcp',
    credential: CREDENTIAL,
  });
  expect(added.status).toBe(201);
  const connectionId = added.json.connection.id as string;
  expect((await h.api('POST', `/connections/${connectionId}/refresh`)).status).toBe(200);
  expect((await h.api('POST', '/profiles', { name: 'p', mode: 'direct', isDefault: true })).status).toBe(201);
  return { ...h, connectionId };
}

const withinFree = (measured: { d1: number; fetches: number }) => {
  expect(measured.d1).toBeLessThanOrEqual(FREE_D1_QUERIES_PER_INVOCATION);
  expect(measured.fetches).toBeLessThanOrEqual(FREE_EXTERNAL_SUBREQUESTS_PER_INVOCATION);
};

describe('exposure budget', () => {
  it('lists the largest direct exposure with a fixed handful of D1 queries and no fetch', async () => {
    const h = await directSetup(250);
    const listed = await h.measure(() => h.mcp('tools/list', {}));
    const names = (listed.result.result.tools as Array<{ name: string }>).map((tool) => tool.name);
    expect(names.filter((name) => name.includes('__'))).toHaveLength(200);
    // The profile, the catalog and the policies; nothing reaches an upstream.
    expect(listed).toMatchObject({ d1: 3, fetches: 0 });
    withinFree(listed);
  });

  it('lists the meta-tools alone with one exposure query in on_demand mode', async () => {
    const h = await directSetup();
    const direct = await h.measure(() => h.mcp('tools/list', {}));
    const profiles = await h.api('GET', '/profiles');
    const id = profiles.json.effective.id as string;
    expect((await h.api('PATCH', `/profiles/${id}`, { mode: 'on_demand' })).status).toBe(200);
    const onDemand = await h.measure(() => h.mcp('tools/list', {}));
    expect(onDemand.result.result.tools.every((tool: { name: string }) => !tool.name.includes('__'))).toBe(true);
    // on_demand reads the profile alone.
    expect(direct.d1).toBe(3);
    expect(onDemand).toMatchObject({ d1: 1, fetches: 0 });
    withinFree(onDemand);
  });

  it('calls a direct tool, consuming an approval, inside the Workers Free limits', async () => {
    const h = await directSetup();
    const plain = await h.measure(() => h.mcp('tools/call', { name: 'upstream__echo', arguments: { text: 'x' } }));
    expect(plain.result.result.content[0].text).toBe('x');
    // Four upstream requests (handshake, its notification, the stream GET, the call), each with an
    // A and an AAAA lookup.
    expect(plain.fetches).toBe(12);
    withinFree(plain);

    const pending = await h.mcp('tools/call', { name: 'upstream__fails', arguments: {} });
    const { approvalId } = payload(pending.result);
    expect((await h.api('POST', `/approvals/${approvalId}/decision`, { decision: 'approved' })).status).toBe(200);
    const approved = await h.measure(() =>
      h.mcp('tools/call', { name: 'upstream__fails', arguments: {}, _meta: { [META_APPROVAL_ID]: approvalId } }),
    );
    expect(approved.result.result.content[0].text).toBe('tool failed');
    withinFree(approved);
  });

  it(`follows ${CALL_MAX_REDIRECTS} redirects per upstream request inside the limits`, async () => {
    const h = await directSetup();
    h.redirects.count = CALL_MAX_REDIRECTS;
    const called = await h.measure(() => h.mcp('tools/call', { name: 'upstream__echo', arguments: { text: 'y' } }));
    expect(called.result.result.content[0].text).toBe('y');
    expect(called.fetches).toBe(4 * (CALL_MAX_REDIRECTS + 1) * 3);
    withinFree(called);
  });

  it('refuses a call whose upstream redirects more than allowed, recording nothing on the connection', async () => {
    const h = await directSetup();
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
});
