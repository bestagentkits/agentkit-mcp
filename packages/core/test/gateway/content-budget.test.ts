import { describe, expect, it } from 'vitest';
import { sqlAuditSink } from '../../src/audit/audit.js';
import { MAX_CATALOG_ITEMS_PER_LIST } from '../../src/catalog/catalog-items.js';
import { CONTENT_PAGE_SIZE } from '../../src/modules/gateway/content-source.js';
import { createGatewayModule } from '../../src/modules/gateway/index.js';
import { wrapResourceUri } from '../../src/modules/gateway/resource-uris.js';
import { CALL_MAX_REDIRECTS, CALL_MAX_REQUESTS } from '../../src/modules/gateway/upstream-ops.js';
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
} from './gateway-harness.js';

const README = wrapResourceUri('alpha', 'file:///notes/readme.md');

/**
 * An app over a database that counts every D1 query, with every upstream fetch and DNS-over-HTTPS
 * lookup counted as the external subrequest it is on Workers. Every connection serves the same
 * synthetic content plus `extraResources` more resources; each upstream request is redirected
 * `redirects.count` times before it is answered.
 */
async function budgetHarness(connections: readonly string[], extraResources = 0) {
  const raw = openNodeSqlite();
  const { db, counter } = countingDatabase(raw);
  const fetches = { upstream: 0, doh: 0 };
  const redirects = { count: 0 };
  const resources = () => [
    { uri: 'file:///notes/readme.md', name: 'readme' },
    ...Array.from({ length: extraResources }, (_, i) => ({
      uri: `file:///r/${String(i).padStart(3, '0')}`,
      name: `r${i}`,
    })),
  ];
  const upstream = createFakeUpstream({ requiredKey: API_KEY, tools: defaultTools, content: { resources } });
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
  const { issuer, fetchApp } = await createTestApp(
    { MODULES: 'gateway', DATA_ENCRYPTION_KEYS: KEYRING },
    { db, modules: [createGatewayModule({ fetch, resolver })], audit: sqlAuditSink(db) },
  );
  const manager = await issuer.sign({ scope: 'mcp:manage', sub: 'user-1', client_id: 'console' });
  const agent = await issuer.sign({ scope: 'mcp:discover mcp:invoke', sub: 'user-1', client_id: 'agent' });

  async function api(method: string, path: string, body?: unknown) {
    const res = await fetchApp(`https://gw.test/api/v1${path}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${manager}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null };
  }
  const ids: string[] = [];
  for (const name of connections) {
    const added = await api('POST', '/connections', { name, url: `https://${name}.test/mcp`, credential: CREDENTIAL });
    expect(added.status).toBe(201);
    ids.push(added.json.connection.id);
    const id = added.json.connection.id as string;
    expect((await api('PATCH', `/connections/${id}`, { autoApproveContent: true })).status).toBe(200);
    expect((await api('POST', `/connections/${id}/refresh`)).status).toBe(200);
  }

  /** One stateless MCP request (one invocation), with the D1 queries and external subrequests it made. */
  async function measure(method: string, params: Record<string, unknown>) {
    const before = { d1: counter.calls, fetches: fetches.upstream + fetches.doh };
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
    const reply = JSON.parse(json ?? '{}');
    const measured = { d1: counter.calls - before.d1, fetches: fetches.upstream + fetches.doh - before.fetches };
    expect(measured.d1).toBeLessThanOrEqual(FREE_D1_QUERIES_PER_INVOCATION);
    expect(measured.fetches).toBeLessThanOrEqual(FREE_EXTERNAL_SUBREQUESTS_PER_INVOCATION);
    return { reply, ...measured };
  }

  return { db, ids, redirects, measure };
}

describe('content budget', () => {
  it('lists resources, templates and prompts with a fixed handful of D1 queries and no fetch', async () => {
    const h = await budgetHarness(['alpha', 'beta', 'gamma'], MAX_CATALOG_ITEMS_PER_LIST - 1);
    // Pages run through the static skills resources first, then the gateway's. A gateway page reads
    // the profile, the connections and the policies, then one catalog query.
    const seen: string[] = [];
    const costs: number[] = [];
    let cursor: string | undefined;
    do {
      const page = await h.measure('resources/list', cursor === undefined ? {} : { cursor });
      expect(page.fetches).toBe(0);
      costs.push(page.d1);
      const resources = page.reply.result.resources as Array<{ uri: string }>;
      expect(resources.length).toBeLessThanOrEqual(CONTENT_PAGE_SIZE);
      seen.push(...resources.map((resource) => resource.uri));
      cursor = page.reply.result.nextCursor;
    } while (cursor);
    expect(costs.filter((d1) => d1 > 0).length).toBeGreaterThanOrEqual(2);
    expect(costs.every((d1) => d1 === 0 || d1 === 4)).toBe(true);
    // The effective profile (the policy summary needs mcp:manage), one diagnostics view per
    // connection, and every catalogued resource.
    expect(seen.filter((uri) => uri.startsWith('agentkit-mcp://'))).toHaveLength(
      1 + 3 + 3 * MAX_CATALOG_ITEMS_PER_LIST,
    );
    expect(new Set(seen).size).toBe(seen.length);

    for (const method of ['resources/templates/list', 'prompts/list']) {
      const costs: number[] = [];
      let cursor: string | undefined;
      do {
        const page = await h.measure(method, cursor === undefined ? {} : { cursor });
        expect(page.fetches).toBe(0);
        costs.push(page.d1);
        cursor = page.reply.result.nextCursor;
      } while (cursor);
      expect(Math.max(...costs)).toBe(4);
    }
  });

  it('reads first-party resources and gets first-party prompts with at most 2 queries and no fetch', async () => {
    const h = await budgetHarness(['alpha']);
    for (const uri of [
      'agentkit-mcp://gateway/profiles/effective',
      `agentkit-mcp://gateway/connections/${h.ids[0]}/diagnostics`,
    ]) {
      const read = await h.measure('resources/read', { uri });
      expect(read.reply.result.contents).toHaveLength(1);
      expect(read.d1).toBeLessThanOrEqual(2);
      expect(read.fetches).toBe(0);
    }
    const prompt = await h.measure('prompts/get', { name: 'gateway_review_approvals' });
    expect(prompt).toMatchObject({ d1: 0, fetches: 0 });
    const completed = await h.measure('completion/complete', {
      ref: { type: 'ref/prompt', name: 'gateway_diagnose_tool_call' },
      argument: { name: 'server', value: '' },
    });
    expect(completed.reply.result.completion.values).toEqual(['alpha']);
    expect(completed).toMatchObject({ d1: 1, fetches: 0 });
  });

  it('reads, gets and completes federated items inside the Workers Free limits', async () => {
    const h = await budgetHarness(['alpha']);
    const read = await h.measure('resources/read', { uri: README });
    expect(read.reply.result.contents[0].text).toBe('text of file:///notes/readme.md');
    // Four upstream requests (handshake, its notification, the stream GET, the read), each with an
    // A and an AAAA lookup.
    expect(read.fetches).toBe(CALL_MAX_REQUESTS * 3);

    const prompt = await h.measure('prompts/get', { name: 'alpha__summarize', arguments: { text: 'x' } });
    expect(prompt.reply.result.messages).toHaveLength(2);
    expect(prompt.fetches).toBe(CALL_MAX_REQUESTS * 3);

    const completed = await h.measure('completion/complete', {
      ref: { type: 'ref/prompt', name: 'alpha__summarize' },
      argument: { name: 'style', value: 's' },
    });
    expect(completed.reply.result.completion.values).toHaveLength(3);
    expect(completed.fetches).toBe(CALL_MAX_REQUESTS * 3);
    // Lookups, the rate limit counter, the owner's stop, the credential and the audit event: 9 queries each.
    expect([read.d1, prompt.d1, completed.d1]).toEqual([9, 9, 9]);
  });

  it('contacts no server for content while the owner stopped every agent', async () => {
    const h = await budgetHarness(['alpha']);
    await h.db.prepare("INSERT INTO owner_stops (owner, stopped_at) VALUES ('user-1', 1)").run();
    const read = await h.measure('resources/read', { uri: README });
    expect(read.reply.error.data.error).toBe('stopped_by_owner');
    expect(read.fetches).toBe(0);
  });

  it(`follows ${CALL_MAX_REDIRECTS} redirects per upstream request inside the limits`, async () => {
    const h = await budgetHarness(['alpha']);
    h.redirects.count = CALL_MAX_REDIRECTS;
    const read = await h.measure('resources/read', { uri: README });
    expect(read.reply.result.contents[0].text).toBe('text of file:///notes/readme.md');
    expect(read.fetches).toBe(CALL_MAX_REQUESTS * (CALL_MAX_REDIRECTS + 1) * 3);

    h.redirects.count = CALL_MAX_REDIRECTS + 1;
    const refused = await h.measure('resources/read', { uri: README });
    expect(refused.reply.error.data.error).toBe('budget_exceeded');
  });
});
