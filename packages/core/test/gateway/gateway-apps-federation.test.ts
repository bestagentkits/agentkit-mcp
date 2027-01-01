import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { type ReadResourceResult, ResourceNotFoundError } from '@modelcontextprotocol/server';
import { describe, expect, it } from 'vitest';
import { APP_URI_PREFIX } from '../../src/apps/app-views.js';
import { APPS_FEDERATION_EXTENSION_ID, isolateViews, META_VIEW } from '../../src/apps/apps-federation.js';
import { APP_MIME_TYPE, APPS_EXTENSION_ID } from '../../src/apps/mcp-apps.js';
import { toolFingerprint } from '../../src/catalog/fingerprint.js';
import { MAX_VIEW_META_BYTES } from '../../src/catalog/upstream-view.js';
import { GATEWAY_ERROR_CODE } from '../../src/modules/gateway/content-errors.js';
import { META_APPROVAL_ID, META_SERVER } from '../../src/modules/gateway/direct-tools.js';
import { MAX_VIEW_DOCUMENT_BYTES, UPSTREAM_VIEW_URI_PREFIX } from '../../src/modules/gateway/upstream-views.js';
import { RESOURCE } from '../helpers.js';
import { API_KEY, createFakeUpstream } from '../upstream/fake-upstream.js';
import { auditRows, CREDENTIAL, createGatewayHarness, type Payload, payload, type ToolDef } from './gateway-harness.js';

/**
 * Upstream MCP Apps federation (ADR 0026, Option C) behind MCP_APPS_FEDERATION_ENABLED: views of
 * model-visible upstream tools reach only a qualified host (an allowlisted OAuth client declaring
 * both extensions) as opaque per-owner, per-connection handles, read under every check repeated at
 * read time; a call a view marks stays on the view's connection; app-only tools stay hidden and
 * refused; nothing changes with the flag off.
 */

const MANAGE = 'mcp:manage';
const AGENT = 'mcp:discover mcp:invoke';
const HOST = 'ade-host';
const ON = { MCP_APPS_ENABLED: 'true', MCP_APPS_FEDERATION_ENABLED: 'true', MCP_APPS_FEDERATION_CLIENTS: HOST };
const VIEW = 'ui://charts/main';
const OBJECT = { type: 'object' as const, properties: { text: { type: 'string' } } };
const DECLARED = {
  [APPS_EXTENSION_ID]: { mimeTypes: [APP_MIME_TYPE] },
  [APPS_FEDERATION_EXTENSION_ID]: {},
};
const B_URL = 'https://upstream-b.test/mcp';

/** Both upstreams list the same names and the same view URI; only their documents differ. */
const upstreamTools = (): ToolDef[] => [
  {
    name: 'echo',
    description: 'Echo text back',
    inputSchema: OBJECT,
    annotations: { readOnlyHint: true },
    _meta: { ui: { resourceUri: VIEW, visibility: ['model', 'app'], permissions: { camera: {} } } },
  },
  { name: 'fails', description: 'A tool with unknown risk', inputSchema: OBJECT, _meta: { 'ui/resourceUri': VIEW } },
  { name: 'plain', description: 'No view', inputSchema: OBJECT, annotations: { readOnlyHint: true } },
  {
    name: 'model_only',
    description: 'Model-only, links no view',
    inputSchema: OBJECT,
    annotations: { readOnlyHint: true },
    _meta: { ui: { visibility: ['model'] } },
  },
  {
    name: 'chart_refresh',
    description: 'App-only refresh',
    inputSchema: OBJECT,
    _meta: { ui: { resourceUri: VIEW, visibility: ['app'] } },
  },
];

const html = (marker: string) => `<!doctype html><html><body><p>VIEW-DOCUMENT-${marker}</p></body></html>`;
const viewResult = (text: string, meta: Record<string, unknown> = {}): ReadResourceResult => ({
  contents: [
    {
      uri: VIEW,
      mimeType: APP_MIME_TYPE,
      text,
      _meta: {
        ui: {
          csp: { connectDomains: ['https://api.example.com'], resourceDomains: ['https://*.cdn.example'] },
          permissions: { camera: {} },
          domain: 'evil.example',
          prefersBorder: true,
        },
        ...meta,
      },
    },
  ],
});

type Harness = Awaited<ReturnType<typeof createGatewayHarness>>;

/** A client of the 2026-07-28 era declaring `extensions` per request. */
async function connect(h: Harness, token: string, extensions: Record<string, unknown> = DECLARED): Promise<Client> {
  const client = new Client({ name: 'apps-federation', version: '1.0.0' }, {
    capabilities: { extensions },
    versionNegotiation: { mode: 'auto' as const },
  } as never);
  const transport = new StreamableHTTPClientTransport(new URL(RESOURCE), {
    fetch: h.fetchApp as typeof fetch,
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  return client;
}

/**
 * Opt a connection into view federation as its owner and approve the tools whose fingerprint now
 * waits for approval only because of their view link (the one-time re-approval).
 */
async function optIn(h: Harness, manager: string, connectionId: string): Promise<Payload> {
  const patched = await h.api('PATCH', `/connections/${connectionId}`, manager, { appsFederation: true });
  expect(patched.status).toBe(200);
  const listed = await h.api('GET', `/connections/${connectionId}/tools`, manager);
  for (const tool of listed.json.items as Payload[]) {
    if (!tool.viewLinkChanged) continue;
    const approved = await h.api('PATCH', `/connections/${connectionId}/tools/${tool.name}`, manager, {
      approve: true,
      fingerprint: tool.fingerprint,
    });
    expect(approved.status).toBe(200);
  }
  return patched.json;
}

async function setup(env: Record<string, string> = ON, { optedIn = true }: { optedIn?: boolean } = {}) {
  // Upstream A answers with the document `views.a`, upstream B with `views.b`.
  const views: { a: () => ReadResourceResult; b: () => ReadResourceResult } = {
    a: () => viewResult(html('A')),
    b: () => viewResult(html('B')),
  };
  const readsB: string[] = [];
  const upstreamB = createFakeUpstream({
    requiredKey: API_KEY,
    tools: () => upstreamTools(),
    content: {
      calls: [],
      read: (uri) => {
        readsB.push(uri);
        return uri === VIEW ? views.b() : undefined;
      },
    },
  });
  const readsA: string[] = [];
  const h = await createGatewayHarness(
    env,
    {},
    {
      content: {
        calls: [],
        read: (uri) => {
          readsA.push(uri);
          return uri === VIEW ? views.a() : undefined;
        },
      },
      intercept: (request) => (new URL(request.url).host === 'upstream-b.test' ? upstreamB.fetch(request) : undefined),
    },
  );
  h.tools.current = upstreamTools();
  const manager = await h.token(MANAGE, 'user-1', 'console');
  const a = await h.addConnection(manager, 'alpha');
  const b = await h.api('POST', '/connections', manager, { name: 'beta', url: B_URL, credential: CREDENTIAL });
  expect([a.status, b.status]).toEqual([201, 201]);
  expect((await h.api('POST', '/profiles', manager, { name: 'p', isDefault: true, mode: 'direct' })).status).toBe(201);
  if (optedIn) {
    await optIn(h, manager, a.json.connection.id as string);
    await optIn(h, manager, b.json.connection.id as string);
  }
  const host = await connect(h, await h.token(AGENT, 'user-1', HOST));
  return {
    ...h,
    views,
    readsA,
    readsB,
    manager,
    host,
    alphaId: a.json.connection.id as string,
    betaId: b.json.connection.id as string,
  };
}

/** `_meta.ui.resourceUri` of every listed tool that links an upstream view (not a gateway-owned one). */
async function links(client: Client): Promise<Record<string, string>> {
  const linked: Record<string, string> = {};
  for (const tool of (await client.listTools()).tools) {
    const ui = (tool._meta as { ui?: { resourceUri?: string } } | undefined)?.ui;
    if (ui?.resourceUri?.startsWith(UPSTREAM_VIEW_URI_PREFIX)) linked[tool.name] = ui.resourceUri;
  }
  return linked;
}

/** One catalog tool as the management API shows it. */
async function toolDetail(h: Harness, manager: string, connectionId: string, name: string): Promise<Payload> {
  const listed = await h.api('GET', `/connections/${connectionId}/tools`, manager);
  return (listed.json.items as Payload[]).find((item) => item.name === name) as Payload;
}

/** The JSON-RPC error a read throws: its code and the gateway's `data.error`. */
async function readError(client: Client, uri: string): Promise<{ code: number; error?: string }> {
  try {
    await client.readResource({ uri });
  } catch (error) {
    const { code, data } = error as { code: number; data?: { error?: string } };
    return { code, ...(data?.error ? { error: data.error } : {}) };
  }
  throw new Error('the read succeeded');
}

/** The protocol's resource-not-found code, as the SDK answers it. */
const NOT_FOUND = new ResourceNotFoundError('x').code;

describe('upstream MCP Apps federation', () => {
  it('links distinct handles for colliding names and view URIs, and serves each connection its own view', async () => {
    const h = await setup();
    const linked = await links(h.host);
    expect(Object.keys(linked).sort()).toEqual(['alpha__echo', 'alpha__fails', 'beta__echo', 'beta__fails']);
    const handles = Object.values(linked);
    expect(new Set(handles).size).toBe(4);
    for (const [alias, handle] of Object.entries(linked)) {
      expect(handle.startsWith(`${UPSTREAM_VIEW_URI_PREFIX}${alias.split('__')[0]}/`)).toBe(true);
      // Opaque: no upstream URI, no owner, no connection id.
      expect(handle).not.toContain('charts');
      expect(handle).not.toContain('user-1');
    }
    const listed = (await h.host.listTools()).tools.find((tool) => tool.name === 'alpha__echo');
    expect((listed?._meta as Payload | undefined)?.ui).toEqual({
      resourceUri: linked.alpha__echo,
      visibility: ['app', 'model'],
    });

    const a = await h.host.readResource({ uri: linked.alpha__echo as string });
    expect(a.contents).toEqual([
      {
        uri: linked.alpha__echo,
        mimeType: APP_MIME_TYPE,
        text: html('A'),
        _meta: {
          ui: {
            csp: { connectDomains: ['https://api.example.com'], resourceDomains: ['https://*.cdn.example'] },
            prefersBorder: true,
          },
          [META_SERVER]: 'alpha',
          'best.agentkit/fingerprint': expect.stringMatching(/^sha256:/),
        },
      },
    ]);
    const b = await h.host.readResource({ uri: linked.beta__fails as string });
    expect((b.contents[0] as { text: string }).text).toBe(html('B'));
    expect(h.readsA).toEqual([VIEW]);
    expect(h.readsB).toEqual([VIEW]);
    const reads = await auditRows(h, 'gateway.resource.read');
    expect(reads.map((row) => [row.outcome, row.target, row.detail.kind])).toEqual([
      ['success', h.alphaId, 'app_view'],
      ['success', h.betaId, 'app_view'],
    ]);
    // The audit names the handle's digest, never the upstream URI or the document.
    expect(JSON.stringify(reads)).not.toContain('charts');
    expect(JSON.stringify(reads)).not.toContain('VIEW-DOCUMENT');
  });

  it('keeps app-only tools hidden and refused, and leaves tools without a view unlinked', async () => {
    const h = await setup();
    const names = (await h.host.listTools()).tools.map((tool) => tool.name);
    expect(names).toContain('alpha__plain');
    expect(names.some((name) => name.includes('chart_refresh'))).toBe(false);
    expect(payload(await h.host.callTool({ name: 'alpha__chart_refresh', arguments: { text: 'x' } })).error.code).toBe(
      'tool_not_found',
    );
    const meta = payload(
      await h.host.callTool({
        name: 'mcp_call_tool',
        arguments: { server: 'alpha', tool: 'chart_refresh', arguments: { text: 'x' } },
      }),
    );
    expect(meta.error.code).toBe('tool_not_found');
  });

  it('never lets another owner read or use a handle, and gives each owner its own', async () => {
    const h = await setup();
    const linked = await links(h.host);
    const otherManager = await h.token(MANAGE, 'user-2', 'console');
    const otherAlpha = await h.addConnection(otherManager, 'alpha');
    expect(otherAlpha.status).toBe(201);
    expect(
      (await h.api('POST', '/profiles', otherManager, { name: 'p', isDefault: true, mode: 'direct' })).status,
    ).toBe(201);
    await optIn(h, otherManager, otherAlpha.json.connection.id as string);
    const other = await connect(h, await h.token(AGENT, 'user-2', HOST));
    const own = await links(other);
    expect(own.alpha__echo).toBeDefined();
    expect(own.alpha__echo).not.toBe(linked.alpha__echo);
    expect(await readError(other, linked.alpha__echo as string)).toMatchObject({ code: NOT_FOUND });
    const refused = payload(
      await other.callTool({
        name: 'alpha__echo',
        arguments: { text: 'x' },
        _meta: { [META_VIEW]: linked.alpha__echo },
      }),
    );
    expect(refused.error.code).toBe('view_scope_violation');
    expect(h.readsA).toEqual([]);
  });

  it('answers not found to guessed, malformed and wrong-connection handles, auditing the probe', async () => {
    const h = await setup();
    const handle = (await links(h.host)).alpha__echo as string;
    const digest = handle.slice(handle.lastIndexOf('.') + 1);
    const guesses = [
      `${handle.slice(0, handle.lastIndexOf('.') + 1)}${'A'.repeat(digest.length)}`,
      handle.replace(`${UPSTREAM_VIEW_URI_PREFIX}alpha/`, `${UPSTREAM_VIEW_URI_PREFIX}beta/`),
      `${UPSTREAM_VIEW_URI_PREFIX}alpha/${encodeURIComponent(VIEW)}`,
      `${UPSTREAM_VIEW_URI_PREFIX}al%70ha/${handle.slice(handle.lastIndexOf('/') + 1)}`,
      `${handle}/../x`,
      VIEW,
    ];
    for (const uri of guesses) expect(await readError(h.host, uri), uri).toMatchObject({ code: NOT_FOUND });
    expect(h.readsA).toEqual([]);
    expect(h.readsB).toEqual([]);
    const probes = await auditRows(h, 'gateway.resource.read');
    expect(probes.every((row) => row.outcome === 'denied' && row.target === 'upstream_view')).toBe(true);
    expect(probes.length).toBe(5);
  });

  it('refuses stale, expired and revoked handles', async () => {
    const h = await setup();
    const before = await links(h.host);
    // Stale: the tool's definition changed, so its fingerprint and handle did too.
    h.tools.current = upstreamTools().map((tool) =>
      tool.name === 'echo' ? { ...tool, description: 'Echo text back, louder' } : tool,
    );
    expect((await h.api('POST', `/connections/${h.alphaId}/refresh`, h.manager)).status).toBe(200);
    const tool = await toolDetail(h, h.manager, h.alphaId, 'echo');
    const approved = await h.api('PATCH', `/connections/${h.alphaId}/tools/echo`, h.manager, {
      approve: true,
      fingerprint: tool.fingerprint,
    });
    expect(approved.status).toBe(200);
    const after = await links(h.host);
    expect(after.alpha__echo).toBeDefined();
    expect(after.alpha__echo).not.toBe(before.alpha__echo);
    expect(await readError(h.host, before.alpha__echo as string)).toMatchObject({ code: NOT_FOUND });
    expect((await h.host.readResource({ uri: after.alpha__echo as string })).contents).toHaveLength(1);

    // Expired: the upstream no longer lists the tool, so its catalog row is stale.
    h.tools.current = upstreamTools().filter((entry) => entry.name !== 'fails');
    expect((await h.api('POST', `/connections/${h.alphaId}/refresh`, h.manager)).status).toBe(200);
    expect(await readError(h.host, after.alpha__fails as string)).toMatchObject({ code: NOT_FOUND });

    // Revoked: the tool disabled, then the whole connection.
    await h.api('PATCH', `/connections/${h.betaId}/tools/echo`, h.manager, { enabled: false });
    expect(await readError(h.host, after.beta__echo as string)).toMatchObject({ code: NOT_FOUND });
    await h.api('PATCH', `/connections/${h.alphaId}`, h.manager, { enabled: false });
    expect(await readError(h.host, after.alpha__echo as string)).toMatchObject({ code: NOT_FOUND });
    expect((await h.api('DELETE', `/connections/${h.betaId}`, h.manager)).status).toBe(204);
    expect(await readError(h.host, after.beta__fails as string)).toMatchObject({ code: NOT_FOUND });
  });

  it('refuses malformed and oversized view documents and metadata with typed errors, never truncating', async () => {
    const h = await setup();
    const handle = (await links(h.host)).alpha__echo as string;
    const cases: Array<[string, () => ReadResourceResult]> = [
      ['invalid_view_mime_type', () => ({ contents: [{ uri: VIEW, mimeType: 'text/html', text: html('A') }] })],
      ['view_too_large', () => viewResult('x'.repeat(MAX_VIEW_DOCUMENT_BYTES + 1))],
      [
        'view_metadata_too_large',
        () => viewResult(html('A'), { ui: { csp: {}, pad: 'x'.repeat(MAX_VIEW_META_BYTES) } }),
      ],
      ['invalid_view_metadata', () => viewResult(html('A'), { ui: { csp: { connectDomains: ['*'] } } })],
      [
        'invalid_view_metadata',
        () => viewResult(html('A'), { ui: { csp: { frameDomains: ['javascript:alert(1)'] } } }),
      ],
      ['invalid_view_metadata', () => viewResult(html('A'), { ui: 'not an object' })],
      [
        'invalid_view',
        () => ({ contents: [...viewResult(html('A')).contents, ...viewResult(html('again')).contents] }),
      ],
      ['invalid_view', () => ({ contents: [{ uri: 'ui://charts/other', mimeType: APP_MIME_TYPE, text: html('A') }] })],
      // A view that embeds the connection's credential is refused rather than rewritten.
      ['view_contains_credential', () => viewResult(`<p>${API_KEY}</p>`)],
    ];
    for (const [code, answer] of cases) {
      h.views.a = answer;
      expect(await readError(h.host, handle), code).toEqual({ code: GATEWAY_ERROR_CODE, error: code });
    }
    const errors = (await auditRows(h, 'gateway.resource.read')).map((row) => [row.outcome, row.detail.code]);
    expect(errors).toEqual(cases.map(([code]) => ['error', code]));
    // A document exactly at the bound is served unchanged.
    const exact = 'y'.repeat(MAX_VIEW_DOCUMENT_BYTES);
    h.views.a = () => viewResult(exact);
    expect((await h.host.readResource({ uri: handle })).contents[0]).toMatchObject({ text: exact });
  });

  it('catalogues no view for oversized or malformed tool metadata, keeping the tool', async () => {
    const h = await setup();
    h.tools.current = [
      { name: 'big', inputSchema: OBJECT, _meta: { ui: { resourceUri: VIEW, pad: 'x'.repeat(MAX_VIEW_META_BYTES) } } },
      { name: 'web', inputSchema: OBJECT, _meta: { ui: { resourceUri: 'https://evil.example/view' } } },
      { name: 'spaced', inputSchema: OBJECT, _meta: { ui: { resourceUri: 'ui://charts/a b' } } },
      { name: 'odd', inputSchema: OBJECT, _meta: { ui: { resourceUri: VIEW, visibility: ['model', 'admin'] } } },
      { name: 'good', inputSchema: OBJECT, annotations: { readOnlyHint: true }, _meta: { ui: { resourceUri: VIEW } } },
    ];
    expect((await h.api('POST', `/connections/${h.alphaId}/refresh`, h.manager)).status).toBe(200);
    const { results } = await h.db
      .prepare('SELECT name, ui_view FROM catalog_tools WHERE connection_id = ? ORDER BY name')
      .bind(h.alphaId)
      .all<{ name: string; ui_view: string | null }>();
    const rows = Object.fromEntries(results.map((row) => [row.name, row.ui_view]));
    expect(rows).toMatchObject({
      big: null,
      web: null,
      spaced: null,
      odd: null,
      good: JSON.stringify({ resourceUri: VIEW }),
    });
    expect((await toolDetail(h, h.manager, h.alphaId, 'good')).view).toEqual({ resourceUri: VIEW });
    expect((await toolDetail(h, h.manager, h.alphaId, 'web')).view).toBeNull();
  });

  it('keeps a call a view marked on the view connection, and never lets it reach a gateway tool', async () => {
    const h = await setup();
    const linked = await links(h.host);
    const own = await h.host.callTool({
      name: 'alpha__echo',
      arguments: { text: 'hello' },
      _meta: { [META_VIEW]: linked.alpha__echo },
    });
    expect(own.content).toEqual([{ type: 'text', text: 'hello' }]);
    // The allowed call is identifiable as the view's: its invoke audit names the handle's digest.
    const digest = (linked.alpha__echo as string).slice((linked.alpha__echo as string).lastIndexOf('/') + 1);
    const allowed = (await auditRows(h, 'gateway.tool.invoke')).filter((row) => row.outcome === 'success');
    expect(allowed.map((row) => [row.detail.alias, row.detail.view])).toEqual([['alpha__echo', digest]]);
    expect(JSON.stringify(allowed)).not.toContain('charts');
    const sent = h.upstream.requests.length;
    const cross = payload(
      await h.host.callTool({
        name: 'beta__echo',
        arguments: { text: 'hello' },
        _meta: { [META_VIEW]: linked.alpha__echo },
      }),
    );
    expect(cross.error.code).toBe('view_scope_violation');
    for (const marker of ['not a handle', 42, linked.alpha__echo?.replace('alpha/', 'beta/')]) {
      const refused = payload(
        await h.host.callTool({ name: 'alpha__echo', arguments: { text: 'x' }, _meta: { [META_VIEW]: marker } }),
      );
      expect(refused.error.code).toBe('view_scope_violation');
    }
    const meta = payload(
      await h.host.callTool({
        name: 'mcp_call_tool',
        arguments: { server: 'alpha', tool: 'echo', arguments: { text: 'x' } },
        _meta: { [META_VIEW]: linked.alpha__echo },
      }),
    );
    expect(meta.error.code).toBe('view_scope_violation');
    expect(h.upstream.requests.length).toBe(sent);
    const denied = (await auditRows(h, 'gateway.tool.invoke')).filter((row) => row.outcome === 'denied');
    expect(denied.map((row) => row.detail.reason)).toEqual([
      'view_other_connection',
      'view_handle_invalid',
      'view_handle_invalid',
      'view_handle_invalid',
    ]);
    // An unmarked call is an ordinary call, audited without a view.
    expect((await h.host.callTool({ name: 'beta__echo', arguments: { text: 'hi' } })).content).toEqual([
      { type: 'text', text: 'hi' },
    ]);
    const unmarked = (await auditRows(h, 'gateway.tool.invoke')).filter((row) => row.outcome === 'success').at(-1);
    expect(unmarked?.detail.alias).toBe('beta__echo');
    expect(unmarked?.detail.view).toBeUndefined();
  });

  it('relays a model-only visibility without a view, and refuses a view call to that tool', async () => {
    const h = await setup();
    const listed = (await h.host.listTools()).tools.find((tool) => tool.name === 'alpha__model_only');
    expect((listed?._meta as Payload | undefined)?.ui).toEqual({ visibility: ['model'] });
    expect((await toolDetail(h, h.manager, h.alphaId, 'model_only')).view).toEqual({ visibility: ['model'] });
    const handle = (await links(h.host)).alpha__echo as string;
    const sent = h.upstream.requests.length;
    const refused = payload(
      await h.host.callTool({ name: 'alpha__model_only', arguments: { text: 'x' }, _meta: { [META_VIEW]: handle } }),
    );
    expect(refused.error.code).toBe('view_scope_violation');
    expect(h.upstream.requests.length).toBe(sent);
    const denied = (await auditRows(h, 'gateway.tool.invoke')).filter((row) => row.outcome === 'denied');
    expect(denied.map((row) => [row.detail.reason, row.detail.view])).toEqual([
      ['view_tool_not_app_visible', handle.slice(handle.lastIndexOf('/') + 1)],
    ]);
    // The model, or a person, still calls it directly: the unmarked call reaches the upstream.
    await h.host.callTool({ name: 'alpha__model_only', arguments: { text: 'ok' } });
    expect(h.upstream.requests.length).toBeGreaterThan(sent);
    // A model-only tool that links no view has no handle to read.
    expect(Object.keys(await links(h.host))).not.toContain('alpha__model_only');
  });

  it('never lets a view satisfy an approval, and refuses a replayed approval', async () => {
    const h = await setup();
    const handle = (await links(h.host)).alpha__fails as string;
    const marked = (extra: Record<string, unknown> = {}) =>
      h.host.callTool({ name: 'alpha__fails', arguments: { text: 'go' }, _meta: { [META_VIEW]: handle, ...extra } });
    const held = payload(await marked());
    expect(held.status).toBe('approval_required');
    // Repeating the call from the view decides nothing, and leaves the approval to a person.
    expect(payload(await marked({ [META_APPROVAL_ID]: held.approvalId })).error.code).toBe('approval_invalid');
    const decided = await h.api('POST', `/approvals/${held.approvalId}/decision`, h.manager, { decision: 'approved' });
    expect(decided.status).toBe(200);
    const ran = await marked({ [META_APPROVAL_ID]: held.approvalId });
    expect(ran.content).toEqual([{ type: 'text', text: 'tool failed' }]);
    expect(payload(await marked({ [META_APPROVAL_ID]: held.approvalId })).error.code).toBe('approval_invalid');
  });

  it('never gives the notice of the automatic preset to a view', async () => {
    const h = await setup({ ...ON, PERMISSION_PRESET: 'automatic' });
    await h.db.prepare("INSERT INTO permission_choices (owner, mode, updated_at) VALUES ('user-1', 'notice', 0)").run();
    const handle = (await links(h.host)).alpha__fails as string;
    const call = async (meta?: Record<string, unknown>) =>
      payload(
        await h.host.callTool({ name: 'alpha__fails', arguments: { text: 'go' }, ...(meta ? { _meta: meta } : {}) }),
      );
    const held = await call({ [META_VIEW]: handle });
    expect(held.status).toBe('approval_required');
    expect(held).not.toHaveProperty('notice');
    expect((await h.api('GET', '/permissions', h.manager)).json.upcoming.at).toBeNull();
    expect((await call()).notice).toMatch(/without asking/);
  });

  it('keeps view documents, upstream view URIs and credentials out of model-facing answers', async () => {
    const h = await setup();
    const linked = await links(h.host);
    await h.host.readResource({ uri: linked.alpha__echo as string });
    const model = await h.mcp(await h.token(AGENT, 'user-1', HOST));
    const answers = [
      await h.host.listTools(),
      await model.listTools(),
      await h.host.callTool({ name: 'mcp_list_tools', arguments: { server: 'alpha' } }),
      await h.host.callTool({ name: 'mcp_get_tool', arguments: { server: 'alpha', tool: 'echo' } }),
      await h.host.callTool({ name: 'mcp_search_tools', arguments: { query: 'echo' } }),
      await h.host.callTool({ name: 'alpha__echo', arguments: { text: 'canary' } }),
      await h.host.listResources(),
      await h.host.listResourceTemplates(),
    ];
    const text = JSON.stringify(answers);
    expect(text).not.toContain('VIEW-DOCUMENT');
    expect(text).not.toContain('<html');
    expect(text).not.toContain(API_KEY);
    expect(text).not.toContain(VIEW);
    expect(JSON.stringify(await h.db.prepare('SELECT * FROM audit_events').all())).not.toContain('VIEW-DOCUMENT');
  });

  it('serves nothing to a host that is not allowlisted or does not declare both extensions', async () => {
    const h = await setup();
    const handle = (await links(h.host)).alpha__echo as string;
    const clients = [
      await connect(h, await h.token(AGENT, 'user-1', 'other-host')),
      await connect(h, await h.token(AGENT, 'user-1', HOST), { [APPS_EXTENSION_ID]: { mimeTypes: [APP_MIME_TYPE] } }),
      await connect(h, await h.token(AGENT, 'user-1', HOST), {
        ...DECLARED,
        [APPS_FEDERATION_EXTENSION_ID]: { revision: '1999-01-01' },
      }),
      await connect(h, await h.token('mcp:discover', 'user-1', HOST)),
      await h.mcp(await h.token(AGENT, 'user-1', HOST)),
    ];
    for (const client of clients) {
      expect(await links(client)).toEqual({});
      expect(await readError(client, handle)).toMatchObject({ code: NOT_FOUND });
    }
    expect(h.readsA).toEqual([]);
    expect(h.host.getServerCapabilities()?.extensions?.[APPS_FEDERATION_EXTENSION_ID]).toMatchObject({
      viewMetaKey: META_VIEW,
    });
    expect(clients[0]?.getServerCapabilities()?.extensions?.[APPS_FEDERATION_EXTENSION_ID]).toBeUndefined();
  });

  // The qualified host stays listed; `*` adds every other MCP Apps host.
  const ANY = { ...ON, MCP_APPS_FEDERATION_CLIENTS: `${HOST},*` };
  const STANDARD = { [APPS_EXTENSION_ID]: { mimeTypes: [APP_MIME_TYPE] } };

  /** `_meta.ui.visibility` of every listed tool, by name. */
  async function visibilities(client: Client): Promise<Record<string, unknown>> {
    const tools = (await client.listTools()).tools;
    return Object.fromEntries(
      tools.map((tool) => [tool.name, (tool._meta as { ui?: { visibility?: unknown } } | undefined)?.ui?.visibility]),
    );
  }

  it('serves a generic MCP Apps host when any host is allowed, keeping each view to its own server', async () => {
    const h = await setup(ANY);
    const chat = await connect(h, await h.token(AGENT, 'user-1', 'chatgpt'), STANDARD);
    const linked = await links(chat);
    expect(Object.keys(linked).sort()).toEqual(['alpha__echo', 'alpha__fails', 'beta__echo', 'beta__fails']);
    const read = await chat.readResource({ uri: linked.alpha__echo as string });
    expect((read.contents[0] as { text: string }).text).toBe(html('A'));
    const seen = await visibilities(chat);
    // Gateway tools, which run other tools and change settings, are the model's alone.
    for (const name of ['mcp_call_tool', 'mcp_list_tools', 'server_info', 'memory']) {
      if (name in seen) expect(seen[name], name).toEqual(['model']);
    }
    expect(seen.mcp_call_tool).toEqual(['model']);
    expect(seen.alpha__echo).toEqual(['app', 'model']);
    expect(seen.alpha__plain).toBeUndefined();
    // It declared no vendor extension, so none is advertised to it.
    expect(chat.getServerCapabilities()?.extensions?.[APPS_FEDERATION_EXTENSION_ID]).toBeUndefined();
  });

  it('marks the tools of a server without views model-only for a generic host, and no qualified listing', async () => {
    const h = await setup(ANY, { optedIn: false });
    await optIn(h, h.manager, h.alphaId);
    const chat = await connect(h, await h.token(AGENT, 'user-1', 'claude'), STANDARD);
    expect(Object.keys(await links(chat)).sort()).toEqual(['alpha__echo', 'alpha__fails']);
    const seen = await visibilities(chat);
    expect(seen.beta__echo).toEqual(['model']);
    expect(seen.beta__plain).toEqual(['model']);
    expect(seen.alpha__plain).toBeUndefined();
    // The qualified host scopes calls itself, so its listing stays as it was.
    expect((await visibilities(h.host)).beta__plain).toBeUndefined();
    // A host without MCP Apps sees no view and no marking.
    const plain = await connect(h, await h.token(AGENT, 'user-1', 'claude'), {});
    expect(await links(plain)).toEqual({});
    expect((await visibilities(plain)).mcp_call_tool).toBeUndefined();
  });

  it('keeps a tool listed for apps only out of the model’s listing, and a qualified client as one', () => {
    const ui = (visibility?: string[], server?: string, resourceUri?: string) => ({
      name: `${server ?? 'gateway'}-${visibility?.join('-') ?? 'default'}`,
      _meta: {
        ...(server ? { [META_SERVER]: server } : {}),
        ui: { ...(visibility ? { visibility } : {}), ...(resourceUri ? { resourceUri } : {}) },
      },
    });
    const viewed = ui(undefined, 'alpha', `${UPSTREAM_VIEW_URI_PREFIX}alpha/x`);
    const listed = isolateViews([viewed, ui(['app']), ui()], UPSTREAM_VIEW_URI_PREFIX, META_SERVER);
    expect(listed.map((tool) => [tool.name, tool._meta.ui.visibility])).toEqual([
      ['alpha-default', undefined],
      ['gateway-default', ['model']],
    ]);
  });

  it('serves nothing to a qualified client that declares another revision, even where any host is allowed', async () => {
    const h = await setup(ANY);
    const other = await connect(h, await h.token(AGENT, 'user-1', HOST), {
      ...DECLARED,
      [APPS_FEDERATION_EXTENSION_ID]: { revision: '1999-01-01' },
    });
    expect(await links(other)).toEqual({});
  });

  it('marks nothing while no connection is opted in', async () => {
    const h = await setup(ANY, { optedIn: false });
    const chat = await connect(h, await h.token(AGENT, 'user-1', 'chatgpt'), STANDARD);
    expect(await links(chat)).toEqual({});
    expect(Object.values(await visibilities(chat)).every((value) => value === undefined)).toBe(true);
  });

  it('lists a view tool in hybrid mode for a host that renders views, before it was ever used', async () => {
    const h = await setup(ANY);
    await h.db.prepare("UPDATE exposure_profiles SET mode = 'hybrid'").run();
    const chat = await connect(h, await h.token(AGENT, 'user-1', 'chatgpt'), STANDARD);
    expect(Object.keys(await links(chat)).sort()).toEqual(['alpha__echo', 'alpha__fails', 'beta__echo', 'beta__fails']);
    const plain = await connect(h, await h.token(AGENT, 'user-1', 'chatgpt'), {});
    const names = (await plain.listTools()).tools.map((tool) => tool.name);
    expect(names.filter((name) => name.includes('__'))).toEqual([]);
  });

  it('changes nothing with the flag off: no view catalogued, linked, served or enforced, fingerprints unchanged', async () => {
    const h = await setup({ MCP_APPS_ENABLED: 'true' });
    const { results } = await h.db
      .prepare('SELECT name, ui_view, fingerprint FROM catalog_tools WHERE connection_id = ? ORDER BY name')
      .bind(h.alphaId)
      .all<{ name: string; ui_view: string | null; fingerprint: string }>();
    expect(results.every((row) => row.ui_view === null)).toBe(true);
    for (const tool of upstreamTools().filter((entry) => entry.name !== 'chart_refresh')) {
      const row = results.find((entry) => entry.name === tool.name);
      expect(row?.fingerprint).toBe(await toolFingerprint(tool));
    }
    expect(await links(h.host)).toEqual({});
    expect(h.host.getServerCapabilities()?.extensions?.[APPS_FEDERATION_EXTENSION_ID]).toBeUndefined();
    expect(await readError(h.host, `${UPSTREAM_VIEW_URI_PREFIX}alpha/00000000.${'A'.repeat(32)}`)).toMatchObject({
      code: NOT_FOUND,
    });
    // The marker means nothing without federation.
    const call = await h.host.callTool({ name: 'alpha__echo', arguments: { text: 'x' }, _meta: { [META_VIEW]: 'x' } });
    expect(call.content).toEqual([{ type: 'text', text: 'x' }]);
  });

  it('changes the fingerprint only of tools that link a view when the flag first discovers them', async () => {
    const h = await setup();
    const { results } = await h.db
      .prepare('SELECT name, fingerprint FROM catalog_tools WHERE connection_id = ? ORDER BY name')
      .bind(h.alphaId)
      .all<{ name: string; fingerprint: string }>();
    const fingerprints = Object.fromEntries(results.map((row) => [row.name, row.fingerprint]));
    const [echo, fails, plain, modelOnly] = upstreamTools();
    expect(fingerprints.plain).toBe(await toolFingerprint(plain as ToolDef));
    // A model-only tool joins the set: the host needs its visibility to refuse a view's call to it.
    expect(fingerprints.model_only).not.toBe(await toolFingerprint(modelOnly as ToolDef));
    expect(fingerprints.echo).not.toBe(await toolFingerprint(echo as ToolDef));
    expect(fingerprints.fails).not.toBe(await toolFingerprint(fails as ToolDef));
  });
});

describe('upstream MCP Apps federation: the owner opt-in per connection', () => {
  it('captures no view link and changes no fingerprint for a connection its owner did not opt in', async () => {
    const h = await setup(ON, { optedIn: false });
    const { results } = await h.db
      .prepare('SELECT name, ui_view, fingerprint, state FROM catalog_tools WHERE connection_id = ? ORDER BY name')
      .bind(h.alphaId)
      .all<{ name: string; ui_view: string | null; fingerprint: string; state: string }>();
    expect(results.every((row) => row.ui_view === null && row.state === 'active')).toBe(true);
    for (const tool of upstreamTools().filter((entry) => entry.name !== 'chart_refresh')) {
      expect(results.find((row) => row.name === tool.name)?.fingerprint).toBe(await toolFingerprint(tool));
    }
    expect(await links(h.host)).toEqual({});
    const connection = await h.api('GET', `/connections/${h.alphaId}`, h.manager);
    expect(connection.json.connection.appsFederation).toBe(false);
  });

  it('opting in refreshes, holds only view-linked and model-only tools, and says why', async () => {
    const h = await setup(ON, { optedIn: false });
    const patched = await h.api('PATCH', `/connections/${h.alphaId}`, h.manager, { appsFederation: true });
    expect(patched.status).toBe(200);
    expect(patched.json.connection.appsFederation).toBe(true);
    expect(patched.json.catalog).toMatchObject({ changed: 3, quarantined: 3 });
    const tools = (await h.api('GET', `/connections/${h.alphaId}/tools`, h.manager)).json.items as Payload[];
    const held = tools.filter((tool) => tool.state === 'quarantined').map((tool) => [tool.name, tool.viewLinkChanged]);
    expect(held.sort()).toEqual([
      ['echo', true],
      ['fails', true],
      ['model_only', true],
    ]);
    expect(tools.find((tool) => tool.name === 'plain')).toMatchObject({ state: 'active', viewLinkChanged: false });
    // Beta was not opted in: unchanged.
    const beta = (await h.api('GET', `/connections/${h.betaId}/tools`, h.manager)).json.items as Payload[];
    expect(beta.every((tool) => tool.state === 'active' && tool.view === null)).toBe(true);
    const audit = (await auditRows(h, 'gateway.connection.update')).at(-1);
    expect(audit?.detail).toMatchObject({ appsFederation: true });
  });

  it('opting out stops no tool of an account in automatic mode', async () => {
    const h = await setup({ ...ON, PERMISSION_PRESET: 'automatic' });
    const linked = await links(h.host);
    const patched = await h.api('PATCH', `/connections/${h.alphaId}`, h.manager, { appsFederation: false });
    expect(patched.json.catalog).toMatchObject({ changed: 3, kept: 3, quarantined: 0 });
    expect(Object.keys(await links(h.host)).some((alias) => alias.startsWith('alpha__'))).toBe(false);
    expect(await readError(h.host, linked.alpha__echo as string)).toMatchObject({ code: NOT_FOUND });
    const tool = async () =>
      ((await h.api('GET', `/connections/${h.alphaId}/tools`, h.manager)).json.items as Payload[]).find(
        (item) => item.name === 'echo',
      ) as Payload;
    // The definition without the link waits; switching to it leaves nothing behind.
    const { pendingUpdate, description } = await tool();
    expect(pendingUpdate).toMatchObject({ description });
    await h.api('PATCH', `/connections/${h.alphaId}/tools/echo`, h.manager, {
      approve: true,
      fingerprint: pendingUpdate.fingerprint,
    });
    expect(await tool()).toMatchObject({ state: 'active', view: null, viewLinkChanged: false, pendingUpdate: null });
  });

  it('opting out withdraws every link and handle at once, and the refresh holds the tools again', async () => {
    const h = await setup();
    const linked = await links(h.host);
    const patched = await h.api('PATCH', `/connections/${h.alphaId}`, h.manager, { appsFederation: false });
    expect(patched.status).toBe(200);
    expect(patched.json.catalog).toMatchObject({ changed: 3, quarantined: 3 });
    const after = await links(h.host);
    expect(Object.keys(after).some((alias) => alias.startsWith('alpha__'))).toBe(false);
    expect(after.beta__echo).toBe(linked.beta__echo);
    expect(await readError(h.host, linked.alpha__echo as string)).toMatchObject({ code: NOT_FOUND });
    const { results } = await h.db
      .prepare('SELECT ui_view FROM catalog_tools WHERE connection_id = ?')
      .bind(h.alphaId)
      .all<{ ui_view: string | null }>();
    expect(results.every((row) => row.ui_view === null)).toBe(true);
    expect(h.readsA).toEqual([]);
  });

  it('lists no view metadata for a connection opted out after its links were catalogued', async () => {
    const h = await setup();
    expect(Object.keys(await links(h.host)).some((alias) => alias.startsWith('alpha__'))).toBe(true);
    // The opt-out as a refresh that loaded the connection earlier leaves it: links still catalogued.
    await h.db.prepare('UPDATE upstream_connections SET apps_federation = 0 WHERE id = ?').bind(h.alphaId).run();
    const listed = (await h.host.listTools()).tools;
    const alpha = listed.filter((tool) => tool.name.startsWith('alpha__'));
    expect(alpha.length).toBeGreaterThan(0);
    expect(alpha.every((tool) => (tool._meta as { ui?: unknown } | undefined)?.ui === undefined)).toBe(true);
    const beta = listed.find((tool) => tool.name === 'beta__model_only');
    expect((beta?._meta as { ui?: unknown } | undefined)?.ui).toEqual({ visibility: ['model'] });
  });

  it('writes no view link back when the opt-out commits while a refresh is running', async () => {
    const h = await setup();
    // The refresh loads the connection (opted in) first; the owner opts out before it writes.
    Object.defineProperty(h.tools, 'current', {
      configurable: true,
      get: () => {
        void h.db.prepare('UPDATE upstream_connections SET apps_federation = 0 WHERE id = ?').bind(h.alphaId).run();
        void h.db
          .prepare('UPDATE catalog_tools SET ui_view = NULL, ui_base_fingerprint = NULL WHERE connection_id = ?')
          .bind(h.alphaId)
          .run();
        return upstreamTools();
      },
    });
    expect((await h.api('POST', `/connections/${h.alphaId}/refresh`, h.manager)).status).toBe(200);
    const { results } = await h.db
      .prepare('SELECT ui_view, ui_base_fingerprint FROM catalog_tools WHERE connection_id = ?')
      .bind(h.alphaId)
      .all<{ ui_view: string | null; ui_base_fingerprint: string | null }>();
    expect(results.length).toBeGreaterThan(0);
    expect(results.every((row) => row.ui_view === null && row.ui_base_fingerprint === null)).toBe(true);
    expect(Object.keys(await links(h.host)).some((alias) => alias.startsWith('alpha__'))).toBe(false);
    // Beta, still opted in, keeps its links through its own refresh.
    expect((await h.api('POST', `/connections/${h.betaId}/refresh`, h.manager)).status).toBe(200);
    expect(Object.keys(await links(h.host)).some((alias) => alias.startsWith('beta__'))).toBe(true);
  });

  it('revokes handles on opt-out even when the refresh cannot reach the upstream', async () => {
    const h = await setup();
    const linked = await links(h.host);
    await h.db.prepare('UPDATE upstream_connections SET apps_federation = 0 WHERE id = ?').bind(h.alphaId).run();
    // The setting is rechecked on every read and marked call, before any catalogued link.
    expect(await readError(h.host, linked.alpha__echo as string)).toMatchObject({ code: NOT_FOUND });
    const refused = payload(
      await h.host.callTool({
        name: 'alpha__echo',
        arguments: { text: 'x' },
        _meta: { [META_VIEW]: linked.alpha__echo },
      }),
    );
    expect(refused.error.code).toBe('view_scope_violation');
  });

  it('stores the opt-in but captures nothing while the instance flag is off', async () => {
    const off = await setup({ MCP_APPS_ENABLED: 'true' }, { optedIn: false });
    const stored = await off.api('PATCH', `/connections/${off.alphaId}`, off.manager, { appsFederation: true });
    expect(stored.status).toBe(200);
    expect(stored.json.catalog).toBeUndefined();
    expect(stored.json.connection.appsFederation).toBe(true);
    expect((await off.api('POST', `/connections/${off.alphaId}/refresh`, off.manager)).status).toBe(200);
    const { results } = await off.db
      .prepare('SELECT ui_view FROM catalog_tools WHERE connection_id = ?')
      .bind(off.alphaId)
      .all<{ ui_view: string | null }>();
    expect(results.every((row) => row.ui_view === null)).toBe(true);
  });

  it('holds no tool and reports nothing while the flag is on and no host is qualified', async () => {
    const none = await setup({ MCP_APPS_ENABLED: 'true', MCP_APPS_FEDERATION_ENABLED: 'true' }, { optedIn: false });
    const stored = await none.api('PATCH', `/connections/${none.alphaId}`, none.manager, { appsFederation: true });
    expect(stored.status).toBe(200);
    expect(stored.json.catalog).toBeUndefined();
    const refreshed = await none.api('POST', `/connections/${none.alphaId}/refresh`, none.manager);
    expect(refreshed.status).toBe(200);
    const { results } = await none.db
      .prepare('SELECT state, ui_view FROM catalog_tools WHERE connection_id = ?')
      .bind(none.alphaId)
      .all<{ state: string; ui_view: string | null }>();
    expect(results.every((row) => row.ui_view === null && row.state === 'active')).toBe(true);
    const capabilities = (await none.api('GET', '/capabilities', none.manager)).json.extensions as Payload[];
    expect(capabilities.find((entry) => entry.id === APPS_FEDERATION_EXTENSION_ID)?.enabled).toBe(false);
  });
});

describe('upstream MCP Apps federation: revocation and coexistence', () => {
  it('refuses a handle once the profile drops its connection or a policy denies its tool', async () => {
    const h = await setup();
    const linked = await links(h.host);
    const profiles = await h.api('GET', '/profiles', h.manager);
    const profile = (profiles.json.items as Payload[])[0] as Payload;
    const narrowed = await h.api('PATCH', `/profiles/${profile.id}`, h.manager, { connections: [h.betaId] });
    expect(narrowed.status).toBe(200);
    expect(await readError(h.host, linked.alpha__echo as string)).toMatchObject({ code: NOT_FOUND });
    const marked = payload(
      await h.host.callTool({
        name: 'beta__echo',
        arguments: { text: 'x' },
        _meta: { [META_VIEW]: linked.alpha__echo },
      }),
    );
    expect(marked.error.code).toBe('view_scope_violation');
    expect((await h.host.readResource({ uri: linked.beta__echo as string })).contents).toHaveLength(1);

    const denied = await h.api('POST', '/policies', h.manager, {
      level: 'tool',
      target: `${h.betaId}/echo`,
      action: 'discover',
      effect: 'deny',
    });
    expect(denied.status).toBe(201);
    expect(await readError(h.host, linked.beta__echo as string)).toMatchObject({ code: NOT_FOUND });
    expect(h.readsA).toEqual([]);
    expect(h.readsB).toEqual([VIEW]);
  });

  it('refuses the handle of a quarantined tool until its definition is approved again', async () => {
    const h = await setup();
    const handle = (await links(h.host)).alpha__echo as string;
    const held = await h.api('PATCH', `/connections/${h.alphaId}/tools/echo`, h.manager, { quarantine: true });
    expect(held.status).toBe(200);
    expect(await readError(h.host, handle)).toMatchObject({ code: NOT_FOUND });
    const refused = payload(
      await h.host.callTool({ name: 'alpha__fails', arguments: { text: 'x' }, _meta: { [META_VIEW]: handle } }),
    );
    expect(refused.error.code).toBe('view_scope_violation');
    const tool = await toolDetail(h, h.manager, h.alphaId, 'echo');
    const approved = await h.api('PATCH', `/connections/${h.alphaId}/tools/echo`, h.manager, {
      approve: true,
      fingerprint: tool.fingerprint,
    });
    expect(approved.status).toBe(200);
    // Same definition, same fingerprint: the same handle resolves again.
    expect((await h.host.readResource({ uri: handle })).contents).toHaveLength(1);
  });

  it('serves no upstream view to a 2025-11-25 client, even one declaring both extensions', async () => {
    const h = await setup();
    const handle = (await links(h.host)).alpha__echo as string;
    const legacy = new Client({ name: 'apps-federation-legacy', version: '1.0.0' }, {
      capabilities: { extensions: DECLARED },
    } as never);
    await legacy.connect(
      new StreamableHTTPClientTransport(new URL(RESOURCE), {
        fetch: h.fetchApp as typeof fetch,
        requestInit: { headers: { Authorization: `Bearer ${await h.token(AGENT, 'user-1', HOST)}` } },
      }),
    );
    expect(legacy.getServerVersion()).toBeDefined();
    expect(await links(legacy)).toEqual({});
    expect(await readError(legacy, handle)).toMatchObject({ code: NOT_FOUND });
    expect(legacy.getServerCapabilities()?.extensions?.[APPS_FEDERATION_EXTENSION_ID]).toBeUndefined();
    expect(h.readsA).toEqual([]);
  });

  it('keeps serving gateway-owned views beside federated ones with the flag on', async () => {
    const h = await setup();
    // The connections view links no tool (ADR 0024); its document stays readable beside the handles.
    const read = await h.host.readResource({ uri: `${APP_URI_PREFIX}connections` });
    expect(read.contents).toEqual([
      expect.objectContaining({ uri: `${APP_URI_PREFIX}connections`, mimeType: APP_MIME_TYPE }),
    ]);
    expect(Object.keys(await links(h.host)).length).toBeGreaterThan(0);
  });
});
