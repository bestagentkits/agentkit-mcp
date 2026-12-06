import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { ServerContext } from '@modelcontextprotocol/server';
import { describe, expect, it } from 'vitest';
import { appContentSecurityPolicy, appDocument, appScript } from '../../src/apps/app-document.js';
import { APP_URI_PREFIX, APP_VIEWS } from '../../src/apps/app-views.js';
import {
  APP_MIME_TYPE,
  APPS_EXTENSION_ID,
  clientSupportsApps,
  readAppView,
  servedViews,
} from '../../src/apps/mcp-apps.js';
import type { Principal } from '../../src/auth/verifier.js';
import { createGatewayHarness, payload } from '../gateway/gateway-harness.js';
import { RESOURCE } from '../helpers.js';

const MANAGE = 'mcp:manage';
const ALL = 'mcp:discover mcp:invoke observability:read skills:read';
const ON = { MCP_APPS_ENABLED: 'true', OBSERVABILITY_ENABLED: 'true' };
const DECLARED = { [APPS_EXTENSION_ID]: { mimeTypes: [APP_MIME_TYPE] } };
const VIEW = (name: string) => `${APP_URI_PREFIX}${name}`;

type Harness = Awaited<ReturnType<typeof createGatewayHarness>>;

/** A client of one era, declaring the given extensions in its capabilities. */
async function connect(
  h: Harness,
  token: string,
  options: { era?: 'modern' | 'legacy'; extensions?: Record<string, Record<string, string[]>> } = {},
): Promise<Client> {
  const { era = 'modern', extensions = DECLARED } = options;
  const client = new Client(
    { name: `apps-${era}`, version: '1.0.0' },
    {
      capabilities: { extensions },
      ...(era === 'modern' ? { versionNegotiation: { mode: 'auto' as const } } : {}),
    },
  );
  const transport = new StreamableHTTPClientTransport(new URL(RESOURCE), {
    fetch: h.fetchApp as typeof fetch,
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  return client;
}

async function setup(env: Record<string, string> = ON) {
  const h = await createGatewayHarness(env);
  expect((await h.addConnection(await h.token(MANAGE, 'user-1', 'console'))).status).toBe(201);
  return h;
}

/** resourceUri of each listed tool that links a view. */
async function linkedViews(client: Client): Promise<Record<string, string>> {
  const { tools } = await client.listTools();
  const linked: Record<string, string> = {};
  for (const tool of tools) {
    const ui = (tool._meta as { ui?: { resourceUri?: string } } | undefined)?.ui;
    if (ui?.resourceUri) linked[tool.name] = ui.resourceUri;
  }
  return linked;
}

const auditCount = async (h: Harness) =>
  (await h.db.prepare('SELECT COUNT(*) AS n FROM audit_events').first<{ n: number }>())?.n;

const envelope = (value: unknown) => ({ mcpReq: { envelope: value } }) as unknown as ServerContext;
const principal = (scopes: string): Principal =>
  ({ subject: 'user-1', clientId: 'c', kind: 'user', scopes: scopes.split(' ') }) as Principal;

/** A minimal DOM node: enough for the view runtime, which only creates elements and sets text. */
class FakeNode {
  readonly nodeType = 1;
  children: FakeNode[] = [];
  text = '';
  className = '';
  type = '';
  colSpan = 1;
  listeners: Record<string, Array<() => void>> = {};
  style = { setProperty: (_key: string, _value: string) => undefined };
  constructor(readonly tag: string) {}
  get textContent(): string {
    return this.text + this.children.map((child) => child.textContent).join('');
  }
  set textContent(value: string) {
    this.text = value;
    this.children = [];
  }
  get firstChild(): FakeNode | null {
    return this.children[0] ?? null;
  }
  appendChild(child: FakeNode) {
    this.children.push(child);
    return child;
  }
  removeChild(child: FakeNode) {
    this.children = this.children.filter((node) => node !== child);
    return child;
  }
  addEventListener(type: string, listener: () => void) {
    this.listeners[type] = [...(this.listeners[type] ?? []), listener];
  }
  find(predicate: (node: FakeNode) => boolean): FakeNode[] {
    return [...(predicate(this) ? [this] : []), ...this.children.flatMap((child) => child.find(predicate))];
  }
}

interface Message {
  jsonrpc: string;
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string };
}

/** Run a view's script against a fake parent window; returns its root and what it posted. */
function runView(script: string) {
  const root = new FakeNode('main');
  const posted: Message[] = [];
  /** The target origin of each posted message, in order. */
  const targets: string[] = [];
  const parent = {
    postMessage: (message: Message, targetOrigin: string) => {
      posted.push(message);
      targets.push(targetOrigin);
    },
  };
  let onMessage: ((event: { source: unknown; data: unknown; origin: string }) => void) | undefined;
  const win = {
    parent,
    addEventListener: (_type: string, listener: typeof onMessage) => {
      onMessage = listener;
    },
  };
  const doc = {
    getElementById: () => root,
    createElement: (tag: string) => new FakeNode(tag),
    documentElement: { scrollWidth: 300, scrollHeight: 200, style: { setProperty: () => undefined } },
  };
  new Function('window', 'document', script)(win, doc);
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
  const deliver = async (data: unknown, source: unknown = parent, origin = 'https://host.example') => {
    onMessage?.({ source, data, origin });
    await flush();
  };
  return { root, posted, targets, deliver };
}

describe('MCP Apps negotiation', () => {
  it('needs the 2026 wire and the HTML view MIME type in the per-request capabilities', () => {
    const declared = (apps: unknown, version = '2026-07-28') =>
      envelope({
        'io.modelcontextprotocol/protocolVersion': version,
        'io.modelcontextprotocol/clientCapabilities': { extensions: { [APPS_EXTENSION_ID]: apps } },
      });
    expect(clientSupportsApps(declared({ mimeTypes: [APP_MIME_TYPE] }))).toBe(true);
    expect(clientSupportsApps(declared({ mimeTypes: ['text/html'] }))).toBe(false);
    expect(clientSupportsApps(declared({}))).toBe(false);
    expect(clientSupportsApps(declared({ mimeTypes: APP_MIME_TYPE }))).toBe(false);
    expect(clientSupportsApps(declared({ mimeTypes: [APP_MIME_TYPE] }, '2025-11-25'))).toBe(false);
    expect(clientSupportsApps(envelope(undefined))).toBe(false);
    expect(clientSupportsApps(undefined)).toBe(false);
  });

  it('serves a view only to a caller allowed it whose linked tool is registered', () => {
    const uris = (scopes: string | undefined, tools: string[]) =>
      servedViews(scopes === undefined ? undefined : principal(scopes), new Set(tools)).map((view) => view.uri);
    const every = APP_VIEWS.flatMap((view) => view.tools);
    expect(uris(undefined, every)).toEqual([]);
    expect(uris('mcp:discover', every)).toEqual([VIEW('capabilities'), VIEW('connections'), VIEW('tool-review')]);
    // observability:read alone without its tools registered (OBSERVABILITY_ENABLED off) serves nothing more.
    expect(uris('observability:read', ['server_info'])).toEqual([VIEW('capabilities')]);
    expect(uris('observability:read', every)).toEqual([VIEW('capabilities'), VIEW('operations')]);
  });
});

describe('MCP Apps view documents', () => {
  it('are small, self-contained and pinned by their own Content-Security-Policy', async () => {
    for (const view of APP_VIEWS) {
      const html = await appDocument(view);
      expect(html.startsWith('<!doctype html>'), view.uri).toBe(true);
      expect(new TextEncoder().encode(html).byteLength, view.uri).toBeLessThan(24 * 1024);
      const policy = await appContentSecurityPolicy(appScript(view));
      expect(html).toContain(`content="${policy.replace(/'/g, '&#39;')}"`);
      expect(policy).toContain("default-src 'none'");
      expect(policy).toContain("connect-src 'none'");
      expect(policy).not.toContain('unsafe');
      // The pinned digest is the digest of the script the document carries.
      const script = /<script>([\s\S]*)<\/script>/.exec(html)?.[1] ?? '';
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(script)));
      expect(policy).toContain(`'sha256-${btoa(String.fromCharCode(...digest))}'`);
      // Nothing is fetched, no markup is parsed at run time, nothing navigates.
      for (const banned of [
        'http://',
        'https://',
        ' src=',
        'href=',
        'innerHTML',
        'outerHTML',
        'insertAdjacentHTML',
        'document.write',
        'eval(',
        'new Function',
        'location',
        'localStorage',
        'fetch(',
        'XMLHttpRequest',
        'WebSocket',
      ]) {
        expect(html, `${view.uri} ${banned}`).not.toContain(banned);
      }
      // Drill-down calls only the view's own read-only tools.
      expect(script).toContain(`var APP_TOOLS = ${JSON.stringify(view.appTools)};`);
    }
  });

  it('declare no external domain or permission in their resource metadata', async () => {
    const [view] = APP_VIEWS;
    if (!view) throw new Error('no view');
    const read = await readAppView(view);
    expect(read.contents).toHaveLength(1);
    expect(read.contents[0]).toMatchObject({
      uri: view.uri,
      mimeType: APP_MIME_TYPE,
      _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] }, prefersBorder: true } },
    });
    expect(read.contents[0]?._meta?.ui).not.toHaveProperty('permissions');
    expect(read.contents[0]?._meta?.ui).not.toHaveProperty('domain');
  });
});

describe('MCP Apps view runtime', () => {
  const start = async () => {
    const view = APP_VIEWS[0];
    if (!view) throw new Error('no view');
    return runView(appScript(view));
  };

  it('answers ping with an empty result and any other request with method not found', async () => {
    const { posted, deliver } = await start();
    await deliver({ jsonrpc: '2.0', id: 'p1', method: 'ping' });
    expect(posted.at(-1)).toEqual({ jsonrpc: '2.0', id: 'p1', result: {} });
    await deliver({ jsonrpc: '2.0', id: 7, method: 'ui/resource-teardown', params: {} });
    expect(posted.at(-1)).toEqual({ jsonrpc: '2.0', id: 7, result: {} });
    await deliver({ jsonrpc: '2.0', id: 8, method: 'ui/unknown-request', params: {} });
    expect(posted.at(-1)).toEqual({ jsonrpc: '2.0', id: 8, error: { code: -32601, message: 'Method not found' } });
    // An unknown notification and a response to nothing pending get no answer.
    const count = posted.length;
    await deliver({ jsonrpc: '2.0', method: 'ui/notifications/unknown', params: {} });
    await deliver({ jsonrpc: '2.0', id: 999, result: {} });
    expect(posted).toHaveLength(count);
  });

  it('shows a cancelled tool call instead of waiting for its result', async () => {
    const { root, posted, deliver } = await start();
    expect(root.textContent).toContain('Waiting for the tool result');
    await deliver({ jsonrpc: '2.0', id: posted[0]?.id, result: {} });
    await deliver({ jsonrpc: '2.0', method: 'ui/notifications/tool-cancelled', params: { reason: 'user' } });
    expect(root.textContent).toBe('The tool call was cancelled.');
  });

  it('posts to the parent origin once the parent named one, and to any origin before or when opaque', async () => {
    const opaque = await start();
    await opaque.deliver({ jsonrpc: '2.0', id: 'p', method: 'ping' }, undefined, 'null');
    expect(opaque.targets).toEqual(['*', '*']);

    const { posted, targets, deliver } = await start();
    expect(targets).toEqual(['*']);
    // A message from another window names no origin for the view.
    await deliver({ jsonrpc: '2.0', id: 'x', method: 'ping' }, {}, 'https://evil.example');
    expect(targets).toEqual(['*']);
    await deliver({ jsonrpc: '2.0', id: posted[0]?.id, result: {} }, undefined, 'https://host.example');
    expect(posted.at(-1)?.method).toBe('ui/notifications/initialized');
    expect(targets.at(-1)).toBe('https://host.example');
    // A later message cannot move the target elsewhere.
    await deliver({ jsonrpc: '2.0', id: 'p2', method: 'ping' }, undefined, 'https://other.example');
    expect(targets.at(-1)).toBe('https://host.example');
  });
});

describe('MCP Apps through the gateway', () => {
  it('links and serves the views to a declaring 2026 client without changing tools or results', async () => {
    const h = await setup();
    const token = await h.token(ALL, 'user-1');
    const apps = await connect(h, token);
    const plain = await connect(h, token, { extensions: {} });

    expect(Object.keys(apps.getServerCapabilities()?.extensions ?? {})).toContain(APPS_EXTENSION_ID);
    const linked = await linkedViews(apps);
    // Exactly these tools link a view; mcp_call_tool and upstream tools never do.
    expect(linked).toEqual({
      server_info: VIEW('capabilities'),
      skills_list_available: VIEW('capabilities'),
      skills_search: VIEW('capabilities'),
      mcp_list_servers: VIEW('connections'),
      mcp_diagnose: VIEW('connections'),
      mcp_list_tools: VIEW('tool-review'),
      mcp_search_tools: VIEW('tool-review'),
      mcp_get_tool: VIEW('tool-review'),
      observability_get_overview: VIEW('operations'),
      observability_list_errors: VIEW('operations'),
      observability_get_log: VIEW('operations'),
    });
    // No tool is added and nothing else in the list changes.
    const withApps = (await apps.listTools()).tools;
    const without = (await plain.listTools()).tools;
    expect(withApps.map((tool) => tool.name)).toEqual(without.map((tool) => tool.name));
    expect(await linkedViews(plain)).toEqual({});
    const strip = ({ _meta, ...tool }: (typeof withApps)[number]) => {
      const { ui: _ui, ...rest } = (_meta ?? {}) as Record<string, unknown>;
      return { ...tool, _meta: rest };
    };
    expect(withApps.map(strip)).toEqual(without.map((tool) => ({ ...tool, _meta: tool._meta ?? {} })));

    // Every linked view reads as a self-contained HTML document; none is listed.
    for (const uri of new Set(Object.values(linked))) {
      const read = await apps.readResource({ uri });
      const [content] = read.contents;
      expect(content, uri).toMatchObject({ uri, mimeType: APP_MIME_TYPE });
      expect((content as { text?: string }).text?.startsWith('<!doctype html>')).toBe(true);
    }
    const listed = (await apps.listResources()).resources.map((resource) => resource.uri);
    expect(listed.some((uri) => uri.startsWith('ui://'))).toBe(false);

    // Tool results are the same for both clients, for a tool of every view: a host without MCP Apps
    // keeps working.
    // A fixed window, so both answers name the same one.
    const window = { since: new Date(Date.now() - 3_600_000).toISOString(), until: new Date().toISOString() };
    const sampled: [string, string, Record<string, unknown>][] = [
      ['capabilities', 'skills_list_available', {}],
      ['connections', 'mcp_list_servers', {}],
      ['tool-review', 'mcp_get_tool', { server: 'upstream', tool: 'echo' }],
      ['operations', 'observability_list_errors', window],
    ];
    expect(new Set(sampled.map(([view]) => VIEW(view)))).toEqual(new Set(Object.values(linked)));
    for (const [view, name, args] of sampled) {
      const viaApps = await apps.callTool({ name, arguments: args });
      const viaPlain = await plain.callTool({ name, arguments: args });
      expect(viaApps.isError, `${view} ${name}`).toBeFalsy();
      expect(viaApps, `${view} ${name}`).toEqual(viaPlain);
    }
    const servers = await apps.callTool({ name: 'mcp_list_servers', arguments: {} });
    expect(payload(servers).servers).toEqual([expect.objectContaining({ name: 'upstream' })]);

    // A client that did not declare the extension cannot read a view.
    await expect(plain.readResource({ uri: VIEW('connections') })).rejects.toThrow();
    await expect(apps.readResource({ uri: VIEW('unknown') })).rejects.toThrow();
    await Promise.all([apps.close(), plain.close()]);
  });

  it('checks scope on every view read and links only views of registered tools', async () => {
    const h = await setup();
    const discover = await connect(h, await h.token('mcp:discover', 'user-1'));
    const linked = await linkedViews(discover);
    expect(Object.values(linked)).not.toContain(VIEW('operations'));
    expect(linked.mcp_list_servers).toBe(VIEW('connections'));
    await expect(discover.readResource({ uri: VIEW('operations') })).rejects.toThrow();
    expect((await discover.readResource({ uri: VIEW('connections') })).contents).toHaveLength(1);

    const reader = await connect(h, await h.token('observability:read', 'user-1'));
    expect(Object.values(await linkedViews(reader))).not.toContain(VIEW('connections'));
    await expect(reader.readResource({ uri: VIEW('connections') })).rejects.toThrow();
    await expect(reader.readResource({ uri: VIEW('tool-review') })).rejects.toThrow();
    expect((await reader.readResource({ uri: VIEW('operations') })).contents).toHaveLength(1);
    await Promise.all([discover.close(), reader.close()]);
  });

  it('serves nothing with the flag off or to a 2025-11-25 client', async () => {
    const off = await setup({ OBSERVABILITY_ENABLED: 'true' });
    const offClient = await connect(off, await off.token(ALL, 'user-1'));
    expect(Object.keys(offClient.getServerCapabilities()?.extensions ?? {})).not.toContain(APPS_EXTENSION_ID);
    expect(await linkedViews(offClient)).toEqual({});
    await expect(offClient.readResource({ uri: VIEW('capabilities') })).rejects.toThrow();

    const on = await setup();
    const legacy = await connect(on, await on.token(ALL, 'user-1'), { era: 'legacy' });
    expect(legacy.getNegotiatedProtocolVersion()).toBe('2025-11-25');
    expect(Object.keys(legacy.getServerCapabilities()?.extensions ?? {})).not.toContain(APPS_EXTENSION_ID);
    expect(await linkedViews(legacy)).toEqual({});
    await expect(legacy.readResource({ uri: VIEW('capabilities') })).rejects.toThrow();
    await Promise.all([offClient.close(), legacy.close()]);
  });

  it('render real tool results as text and drill down only through the host on a click', async () => {
    const h = await setup();
    const apps = await connect(h, await h.token(ALL, 'user-1'));
    const results: Record<string, { view: string; tool: string; args: Record<string, unknown>; shows: string }> = {
      capabilities: { view: 'capabilities', tool: 'server_info', args: {}, shows: 'agentkit-mcp' },
      connections: { view: 'connections', tool: 'mcp_list_servers', args: {}, shows: 'upstream' },
      review: { view: 'tool-review', tool: 'mcp_get_tool', args: { server: 'upstream', tool: 'echo' }, shows: 'echo' },
      operations: { view: 'operations', tool: 'observability_get_overview', args: {}, shows: 'Operational status' },
    };
    for (const { view: name, tool, args, shows } of Object.values(results)) {
      const view = APP_VIEWS.find((entry) => entry.uri === VIEW(name));
      if (!view) throw new Error(name);
      const { root, posted, deliver } = runView(appScript(view));
      const init = posted[0];
      expect(init).toMatchObject({ method: 'ui/initialize', params: { protocolVersion: '2026-01-26' } });
      // A message from anything but the parent window is ignored.
      await deliver({ jsonrpc: '2.0', id: init?.id, result: {} }, {});
      expect(posted.map((m) => m.method)).toEqual(['ui/initialize']);
      await deliver({ jsonrpc: '2.0', id: init?.id, result: { hostContext: {} } });
      expect(posted.map((m) => m.method)).toEqual(['ui/initialize', 'ui/notifications/initialized']);
      const result = await apps.callTool({ name: tool, arguments: args });
      expect(result.isError, tool).toBeFalsy();
      await deliver({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: result });
      expect(root.textContent, name).toContain(shows);
      // Rendering called no tool; a drill-down button calls only one of the view's own tools.
      expect(posted.some((m) => m.method === 'tools/call')).toBe(false);
      const buttons = root.find((node) => node.tag === 'button');
      expect(buttons.length, name).toBeGreaterThan(0);
      for (const listener of buttons[0]?.listeners.click ?? []) listener();
      const call = posted.find((m) => m.method === 'tools/call');
      expect(view.appTools).toContain(call?.params?.name);
      // The host relays the drill-down result, which the view renders in place.
      const drill = await apps.callTool({
        name: String(call?.params?.name),
        arguments: (call?.params?.arguments ?? {}) as Record<string, unknown>,
      });
      await deliver({ jsonrpc: '2.0', id: call?.id, result: drill });
      expect(root.textContent.length).toBeGreaterThan(0);
      expect(root.textContent).not.toContain('cannot show');
    }
    // An error result shows its code, not a stack or raw body.
    const view = APP_VIEWS[1];
    if (!view) throw new Error('no view');
    const { root, posted, deliver } = runView(appScript(view));
    await deliver({ jsonrpc: '2.0', id: posted[0]?.id, result: {} });
    const refused = await apps.callTool({ name: 'mcp_diagnose', arguments: { server: 'missing' } });
    await deliver({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: refused });
    expect(root.textContent).toContain('server_not_found');
    await apps.close();
  });

  it('writes nothing when a host lists, renders or refreshes a view', async () => {
    const h = await setup();
    const apps = await connect(h, await h.token(ALL, 'user-1'));
    const before = await auditCount(h);
    for (let i = 0; i < 2; i++) {
      await linkedViews(apps);
      for (const view of APP_VIEWS) await apps.readResource({ uri: view.uri });
    }
    expect(await auditCount(h)).toBe(before);
    await apps.close();
  });
});
