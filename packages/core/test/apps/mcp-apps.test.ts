import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { ServerContext } from '@modelcontextprotocol/server';
import { describe, expect, it } from 'vitest';
import { APP_STYLE, appContentSecurityPolicy, appDocument, appScript } from '../../src/apps/app-document.js';
import { APP_URI_PREFIX, APP_VIEWS } from '../../src/apps/app-views.js';
import { DESIGN_TOKENS_CSS, DESIGN_TOKENS_VERSION } from '../../src/apps/design-tokens.js';
import {
  APP_MIME_TYPE,
  APPS_EXTENSION_ID,
  clientSupportsApps,
  readAppView,
  servedViews,
} from '../../src/apps/mcp-apps.js';
import type { Principal } from '../../src/auth/verifier.js';
import { swarmRunUrl } from '../../src/modules/swarm/tools.js';
import { r2Fixture } from '../artifacts/artifact-fixtures.js';
import { createGatewayHarness, payload } from '../gateway/gateway-harness.js';
import { RESOURCE } from '../helpers.js';
import { SWARM_ON } from '../swarm/swarm-harness.js';
import { createSurface } from '../swarm/swarm-surface-harness.js';

const MANAGE = 'mcp:manage';
const ALL = 'mcp:discover mcp:invoke observability:read skills:read';
const ON = { MCP_APPS_ENABLED: 'true', OBSERVABILITY_ENABLED: 'true' };
const DECLARED = { [APPS_EXTENSION_ID]: { mimeTypes: [APP_MIME_TYPE] } };
const VIEW = (name: string) => `${APP_URI_PREFIX}${name}`;
/** Views no tool links, and the tools a model calls as steps that therefore link none. */
const UNLINKED = ['capabilities', 'connections', 'tool-review'];
const STEP_TOOLS = [
  'server_info',
  'skills_list_available',
  'skills_search',
  'mcp_list_servers',
  'mcp_diagnose',
  'mcp_list_tools',
  'mcp_search_tools',
  'mcp_get_tool',
];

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
  id = '';
  hidden = false;
  focused = 0;
  focus() {
    this.focused++;
  }
  tabIndex: number | undefined;
  attributes: Record<string, string> = {};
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
  setAttribute(name: string, value: string) {
    this.attributes[name] = value;
  }
  removeAttribute(name: string) {
    delete this.attributes[name];
    if (name === 'tabindex') this.tabIndex = undefined;
  }
  /** A stand-in layout: 40 px a row, and the details show at most 400 px of them. */
  get scrollHeight(): number {
    return this.find((node) => node.tag === 'tr').length * 40;
  }
  get clientHeight(): number {
    return this.id === 'ak-details' ? Math.min(this.scrollHeight, 400) : this.scrollHeight;
  }
  get scrollWidth(): number {
    return 300;
  }
  get clientWidth(): number {
    return 300;
  }
  /** The height of what is shown: 20 px a node, closed details left out. */
  get height(): number {
    return this.hidden ? 0 : 20 + this.children.reduce((sum, child) => sum + child.height, 0);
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
  /** Stands in for the browser's observer: `rewrap` is a new width changing the content's height. */
  let observed: (() => void) | undefined;
  let extra = 0;
  const rewrap = (by: number) => {
    extra = by;
    observed?.();
  };
  const win = {
    innerWidth: 390,
    ResizeObserver: class {
      constructor(callback: () => void) {
        observed = callback;
      }
      observe() {}
    },
    parent,
    addEventListener: (_type: string, listener: typeof onMessage) => {
      onMessage = listener;
    },
  };
  const doc = {
    body: { getBoundingClientRect: () => ({ height: root.height + extra }) },
    getElementById: () => root,
    createElement: (tag: string) => new FakeNode(tag),
    documentElement: {
      scrollWidth: 300,
      scrollHeight: 200,
      style: { setProperty: () => undefined },
      attributes: {} as Record<string, string>,
      setAttribute(name: string, value: string) {
        this.attributes[name] = value;
      },
    },
  };
  new Function('window', 'document', script)(win, doc);
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
  const deliver = async (data: unknown, source: unknown = parent, origin = 'https://host.example') => {
    onMessage?.({ source, data, origin });
    await flush();
  };
  return { root, posted, targets, deliver, doc, rewrap };
}

const click = (node: FakeNode | undefined) => {
  for (const listener of node?.listeners.click ?? []) listener();
};
/** The button that opens and closes the details of the result shown. */
const toggleOf = (root: FakeNode) => root.find((node) => node.className === 'toggle')[0];
/** Opens the details of the result shown, unless they are open. */
const openDetails = (root: FakeNode) => {
  const toggle = toggleOf(root);
  if (toggle?.attributes['aria-expanded'] === 'false') click(toggle);
};
const drillButtons = (root: FakeNode) =>
  root.find((node) => node.tag === 'button' && node.className !== 'primary' && node.className !== 'toggle');
const sizes = (posted: Message[]) =>
  posted.filter((m) => m.method === 'ui/notifications/size-changed').map((m) => Number(m.params?.height));

/** Run a view of `name` and finish its `ui/initialize` handshake. */
async function startView(name: string, hostContext: Record<string, unknown> = {}) {
  const view = APP_VIEWS.find((entry) => entry.uri === VIEW(name));
  if (!view) throw new Error(name);
  const run = runView(appScript(view));
  await run.deliver({ jsonrpc: '2.0', id: run.posted[0]?.id, result: { hostContext } });
  return { ...run, view };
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
    expect(uris('mcp:discover', every)).toEqual([
      VIEW('capabilities'),
      VIEW('connections'),
      VIEW('tool-review'),
      VIEW('artifacts'),
    ]);
    // observability:read alone without its tools registered (OBSERVABILITY_ENABLED off) serves nothing more.
    expect(uris('observability:read', ['server_info'])).toEqual([VIEW('capabilities')]);
    expect(uris('observability:read', every)).toEqual([
      VIEW('capabilities'),
      VIEW('operations'),
      VIEW('approvals'),
      VIEW('attention'),
      VIEW('usage'),
    ]);
    // Artifacts need their tools, which ARTIFACTS_ENABLED registers.
    expect(uris('mcp:discover', ['mcp_list_servers'])).toEqual([VIEW('connections')]);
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

  it('render from the design tokens the web console uses, kept in sync with its token file', async () => {
    // The generated module matches packages/console/src/styles/tokens.css byte for byte after minifying.
    const script = fileURLToPath(new URL('../../../../scripts/sync-app-tokens.mjs', import.meta.url));
    expect(() => execFileSync(process.execPath, [script, '--check'], { stdio: 'pipe' })).not.toThrow();
    // A CRLF checkout of the token file yields the same module and version.
    const { tokensModule } = (await import(script)) as { tokensModule: (css: string) => string };
    const css = ':root {\n  --ak-x: 1px;\n}\n';
    expect(tokensModule(css.replace(/\n/g, '\r\n'))).toBe(tokensModule(css));
    expect(APP_STYLE.startsWith(DESIGN_TOKENS_CSS)).toBe(true);
    // Every AgentKit token a view rule reads is defined by the shared token file.
    const defined = new Set(DESIGN_TOKENS_CSS.match(/--ak-[a-z0-9-]+(?=:)/g));
    const read = new Set([...APP_STYLE.matchAll(/var\((--ak-[a-z0-9-]+)\)/g)].map((m) => m[1] ?? ''));
    expect(read.size).toBeGreaterThan(10);
    expect([...read].filter((name) => !defined.has(name))).toEqual([]);
    for (const view of APP_VIEWS) {
      expect(await appDocument(view)).toContain(`<meta name="ak-design-tokens" content="${DESIGN_TOKENS_VERSION}">`);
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
    expect(sizes(posted)).toHaveLength(1);
    await deliver({ jsonrpc: '2.0', method: 'ui/notifications/tool-cancelled', params: { reason: 'user' } });
    expect(root.textContent).toBe('The tool call was cancelled.');
    // One line, as tall as the line before it, so there is no new size to send.
    expect(sizes(posted)).toHaveLength(1);
    // An error stays one short line and is measured too.
    await deliver({
      jsonrpc: '2.0',
      method: 'ui/notifications/tool-result',
      params: { isError: true, content: [{ type: 'text', text: '{"error":{"code":"nope","message":"No"}}' }] },
    });
    expect(root.textContent).toBe('nope: No');
    expect(sizes(posted)).toHaveLength(1);
  });

  it('reports a height a new width changed, only when it differs, and not while holding the frame', async () => {
    const { posted, deliver, rewrap } = await start();
    rewrap(5);
    // Nothing is sent before the host answered ui/initialize.
    expect(sizes(posted)).toEqual([]);
    await deliver({ jsonrpc: '2.0', id: posted[0]?.id, result: {} });
    const [first = 0] = sizes(posted);
    rewrap(30);
    expect(sizes(posted)).toEqual([first, first + 25]);
    rewrap(30);
    expect(sizes(posted)).toHaveLength(2);
    rewrap(30.4);
    expect(sizes(posted)).toEqual([first, first + 25, first + 26]);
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
    expect(posted.at(-2)?.method).toBe('ui/notifications/initialized');
    expect(targets.at(-1)).toBe('https://host.example');
    // A later message cannot move the target elsewhere.
    await deliver({ jsonrpc: '2.0', id: 'p2', method: 'ping' }, undefined, 'https://other.example');
    expect(targets.at(-1)).toBe('https://host.example');
  });
});

describe('MCP Apps views on a phone', () => {
  const figure = (measure: string, value: number | null, unit: string, complete = true) => ({
    measure,
    value,
    unit,
    coverage: { complete, reasons: complete ? [] : ['retention'] },
  });
  const report = {
    window: { since: '2026-12-31T08:00:00.000Z', until: '2027-01-01T08:00:00.000Z' },
    figures: [
      figure('requests.total', null, 'count', false),
      figure('tools.invoke.attempted', 12, 'count'),
      figure('tools.invoke.succeeded', 9, 'count'),
      figure('tools.invoke.success_rate', 0.75, 'ratio'),
      figure('tools.invoke.denied', 0, 'count'),
      figure('tools.invoke.upstream_ms.p50', 820, 'ms', false),
    ],
    tools: {
      distinctTools: 2,
      items: [
        { connectionId: 'conn-9f2', connectionName: 'github', tool: 'search', attempted: 8, succeeded: 8 },
        { connectionId: 'conn-7aa', tool: 'echo', attempted: 4, succeeded: 1 },
      ].map((row) => ({ toolError: 0, failed: 0, denied: 0, approvalRequired: 0, ...row })),
    },
  };
  const show = async (context: Record<string, unknown>) => {
    const run = await startView('usage', context);
    await run.deliver({
      jsonrpc: '2.0',
      method: 'ui/notifications/tool-result',
      params: { content: [], structuredContent: report },
    });
    openDetails(run.root);
    return run.root;
  };

  it('names the figures and connections a person reads, and no measure or connection id', async () => {
    const text = (await show({ locale: 'en-GB', timeZone: 'Asia/Ho_Chi_Minh' })).textContent;
    expect(text).toContain('31 Dec 2026, 15:00 to 1 Jan 2027, 15:00');
    expect(text).toContain('Tool calls12');
    expect(text).toContain('Success rate75%');
    expect(text).toContain('Typical response time820 ms (partial)');
    expect(text).toContain('github');
    expect(text).toContain('shared or removed connection');
    for (const hidden of ['tools.invoke', 'requests.total', 'Denied0', 'conn-9f2', 'conn-7aa']) {
      expect(text).not.toContain(hidden);
    }
  });

  it('labels each cell of a wide table so it can stack, and keeps the table roles', async () => {
    const root = await show({ locale: 'not a locale!', timeZone: 'Nowhere/Here' });
    // A host context the runtime refuses still leaves a readable time.
    const zoneOnly = await show({ locale: 'not a locale!', timeZone: 'Asia/Ho_Chi_Minh' });
    expect(zoneOnly.textContent).toContain('3:00 PM');
    // Hidden header rows and blank cells are clipped, not removed, and stay inside the scroll box.
    expect(APP_STYLE).toContain('overflow:auto;position:relative}');
    expect(APP_STYLE).not.toContain('td.blank{display:none');
    expect(root.textContent).not.toContain('T08:00:00');
    const [wide] = root.find((node) => node.tag === 'table' && node.className === 'w');
    expect(wide?.attributes.role).toBe('table');
    const cells = wide?.find((node) => node.tag === 'td') ?? [];
    expect(cells[0]?.attributes).toMatchObject({ role: 'cell', 'data-label': 'Connection' });
    expect(APP_STYLE).toContain('content:attr(data-label)');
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
    // Exactly these tools link a view; mcp_call_tool and upstream tools never do, and neither do the
    // tools a model calls as steps.
    expect(linked).toEqual({
      observability_get_overview: VIEW('operations'),
      observability_list_errors: VIEW('operations'),
      observability_get_log: VIEW('operations'),
      observability_list_approvals: VIEW('approvals'),
      observability_get_approval: VIEW('approvals'),
      observability_get_health_snapshot: VIEW('attention'),
      observability_list_incidents: VIEW('attention'),
      observability_get_incident: VIEW('attention'),
      observability_get_usage: VIEW('usage'),
      observability_list_usage_tools: VIEW('usage'),
    });
    const listedNames = (await apps.listTools()).tools.map((tool) => tool.name);
    for (const step of STEP_TOOLS) {
      expect(linked, step).not.toHaveProperty(step);
    }
    // Beside the core, the model sees the one tool that opens each view; the view's other tools are
    // listed for the app alone, so its buttons work (ADR 0091). Nothing else in the list changes.
    const listedWithApps = (await apps.listTools()).tools;
    const appOnly = listedWithApps.filter((tool) => {
      const ui = (tool._meta as { ui?: { visibility?: string[] } } | undefined)?.ui;
      return ui?.visibility?.join() === 'app';
    });
    expect(appOnly.map((tool) => tool.name).sort()).toEqual([
      'observability_get_approval',
      'observability_get_incident',
      'observability_get_log',
      'observability_list_errors',
      'observability_list_incidents',
      'observability_list_usage_tools',
    ]);
    const openers = [
      'observability_get_overview',
      'observability_list_approvals',
      'observability_get_health_snapshot',
      'observability_get_usage',
    ];
    for (const opener of openers) expect(listedNames).toContain(opener);
    const withApps = listedWithApps.filter((tool) => !appOnly.includes(tool) && !openers.includes(tool.name));
    const without = (await plain.listTools()).tools;
    expect(withApps.map((tool) => tool.name)).toEqual(without.map((tool) => tool.name));
    expect(await linkedViews(plain)).toEqual({});
    const strip = ({ _meta, ...tool }: (typeof withApps)[number]) => {
      const { ui: _ui, ...rest } = (_meta ?? {}) as Record<string, unknown>;
      return { ...tool, _meta: rest };
    };
    expect(withApps.map(strip)).toEqual(without.map((tool) => ({ ...tool, _meta: tool._meta ?? {} })));

    // Every linked view, and each a host's cached tool list may still name, reads as a self-contained
    // HTML document; none is listed.
    for (const uri of [...new Set(Object.values(linked)), ...UNLINKED.map(VIEW)]) {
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
      ['approvals', 'observability_list_approvals', { status: 'all' }],
      ['attention', 'observability_get_incident', { id: 'missing' }],
      ['usage', 'observability_list_usage_tools', window],
    ];
    expect(new Set(sampled.map(([view]) => VIEW(view)))).toEqual(
      new Set([...Object.values(linked), ...UNLINKED.map(VIEW)]),
    );
    for (const [view, name, args] of sampled) {
      const viaApps = await apps.callTool({ name, arguments: args });
      const viaPlain = await plain.callTool({ name, arguments: args });
      expect(Boolean(viaApps.isError), `${view} ${name}`).toBe(name === 'observability_get_incident');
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
    expect(linked).not.toHaveProperty('mcp_list_servers');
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
    const held = await apps.callTool({
      name: 'mcp_call_tool',
      arguments: { server: 'upstream', tool: 'fails', arguments: { text: 'x' } },
    });
    expect(payload(held).status).toBe('approval_required');
    type Sample = { view: string; tool: string; args: Record<string, unknown>; line: RegExp; shows: string };
    const results: Sample[] = [
      {
        view: 'capabilities',
        tool: 'server_info',
        args: { full: true },
        line: /^agentkit-mcp v\S+: \d+ modules? on, \d+ tools$/,
        shows: 'Extensions',
      },
      {
        view: 'connections',
        tool: 'mcp_list_servers',
        args: {},
        line: /^Connected MCP servers: 1/,
        shows: 'upstream',
      },
      {
        view: 'tool-review',
        tool: 'mcp_get_tool',
        args: { server: 'upstream', tool: 'echo' },
        line: /^upstream \/ echo: risk /,
        shows: 'Input schema',
      },
      {
        view: 'operations',
        tool: 'observability_get_overview',
        args: {},
        line: /^Operational status: \d+ recorded actions?, \d+ errors?(, \d+ denied)?, 1 pending approval/,
        shows: 'Approval required',
      },
      {
        view: 'approvals',
        tool: 'observability_list_approvals',
        args: {},
        line: /^upstream \/ fails$/,
        shows: 'All approvals',
      },
      {
        view: 'attention',
        tool: 'observability_get_health_snapshot',
        args: {},
        line: /^Health: your functions are \w+, \d+ open incidents?$/,
        shows: 'This gateway',
      },
      {
        view: 'usage',
        tool: 'observability_get_usage',
        args: {},
        line: /^Usage: \d+ calls? in \d+ days?/,
        shows: 'Top tools',
      },
    ];
    for (const { view: name, tool, args, line, shows } of results) {
      const view = APP_VIEWS.find((entry) => entry.uri === VIEW(name));
      if (!view) throw new Error(name);
      const { root, posted, deliver } = runView(appScript(view));
      const init = posted[0];
      expect(init).toMatchObject({ method: 'ui/initialize', params: { protocolVersion: '2026-01-26' } });
      // A message from anything but the parent window is ignored.
      await deliver({ jsonrpc: '2.0', id: init?.id, result: {} }, {});
      expect(posted.map((m) => m.method)).toEqual(['ui/initialize']);
      await deliver({ jsonrpc: '2.0', id: init?.id, result: { hostContext: {} } });
      expect(posted.map((m) => m.method)).toEqual([
        'ui/initialize',
        'ui/notifications/initialized',
        'ui/notifications/size-changed',
      ]);
      const result = await apps.callTool({ name: tool, arguments: args });
      expect(result.isError, tool).toBeFalsy();
      await deliver({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: result });

      // Compact: one line and the button, the details neither built nor shown. Only a pending
      // approval adds its note and card.
      const [heading] = root.children;
      expect(heading?.tag, name).toBe('h1');
      expect(heading?.textContent, name).toMatch(line);
      const toggle = toggleOf(root);
      const details = root.children.at(-1);
      expect(root.children.length, name).toBe(name === 'approvals' ? 6 : 3);
      expect(toggle?.textContent).toBe('Show details');
      expect(toggle?.attributes).toEqual({
        'aria-controls': details?.id,
        'aria-expanded': 'false',
        'aria-live': 'off',
      });
      expect(details?.hidden, name).toBe(true);
      expect(details?.children, name).toEqual([]);
      const closed = sizes(posted).at(-1) ?? 0;

      click(toggle);
      expect(toggle?.textContent).toBe('Hide details');
      expect(toggle?.attributes['aria-expanded']).toBe('true');
      expect(details?.hidden, name).toBe(false);
      expect(details?.textContent, name).toContain(shows);
      expect(sizes(posted).at(-1), name).toBeGreaterThan(closed);
      // The cost is labelled an estimate, never a bare number.
      if (name === 'usage') expect(root.textContent).toContain('Cost estimate');
      if (name === 'usage') expect(root.textContent).toContain('not a bill');
      // Closing shrinks the frame again, and reopening builds nothing twice.
      const built = details?.textContent;
      click(toggle);
      expect(toggle?.attributes['aria-expanded']).toBe('false');
      expect(details?.hidden, name).toBe(true);
      expect(sizes(posted).at(-1), name).toBe(closed);
      click(toggle);
      expect(details?.textContent).toBe(built);

      // Rendering called no tool; a drill-down button calls only one of the view's own tools.
      expect(posted.some((m) => m.method === 'tools/call')).toBe(false);
      // Drill-down buttons only; a primary button hands off to a page instead (tested below).
      const buttons = drillButtons(root);
      expect(buttons.length, name).toBeGreaterThan(0);
      click(buttons[0]);
      const call = posted.find((m) => m.method === 'tools/call');
      expect(view.appTools).toContain(call?.params?.name);
      // The host relays the drill-down result, which the view renders in place, left open.
      const drill = await apps.callTool({
        name: String(call?.params?.name),
        arguments: (call?.params?.arguments ?? {}) as Record<string, unknown>,
      });
      await deliver({ jsonrpc: '2.0', id: call?.id, result: drill });
      expect(toggleOf(root)?.attributes['aria-expanded'], name).toBe('true');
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

  it('hand an approval to the trusted approval page and never decide it', async () => {
    const h = await setup();
    const apps = await connect(h, await h.token(ALL, 'user-1'));
    const held = payload(
      await apps.callTool({
        name: 'mcp_call_tool',
        arguments: { server: 'upstream', tool: 'fails', arguments: { text: 'x' } },
      }),
    );
    const { root, posted, deliver, view, doc } = await startView('approvals', { theme: 'dark' });
    // The host theme selects the matching token set.
    expect(doc.documentElement.attributes['data-theme']).toBe('dark');
    // Nothing the view may call decides: only the two read-only card tools.
    expect(view.appTools).toEqual(['observability_list_approvals', 'observability_get_approval']);
    expect(appScript(view)).not.toContain('decision');
    const cards = await apps.callTool({ name: 'observability_list_approvals', arguments: {} });
    await deliver({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: cards });
    // A pending approval asks the person to act: what they choose by and the hand-off show without a
    // click, and every other field waits in the details.
    expect(toggleOf(root)?.attributes['aria-expanded']).toBe('false');
    expect(root.children.at(-1)?.hidden).toBe(true);
    const compact = root.textContent;
    expect(root.children[0]?.textContent).toBe('upstream / fails');
    expect(compact).toMatch(/pendingRisk \w+ - Expires in \d+ (min|h)/);
    expect(compact).toContain('This view cannot approve or deny.');
    expect(compact).toContain('Review and decide on the approval page');
    // Unchanged since the request, so nothing says so.
    expect(compact).not.toContain('changed since');
    for (const hidden of ['Arguments digest', 'Requested by client', String(held.approvalId)]) {
      expect(compact).not.toContain(hidden);
    }
    openDetails(root);
    const text = root.textContent;
    for (const shown of ['Arguments digest', 'Tool fingerprint', 'Current revision', 'Declared hints']) {
      expect(text).toContain(shown);
    }
    expect(text).toContain(String(held.approvalId));
    expect(text).not.toContain('"text"');
    // One hand-off for one approval: the details do not repeat it.
    expect(root.find((node) => node.tag === 'button' && node.className === 'primary')).toHaveLength(1);
    const [handOff] = root.find((node) => node.tag === 'button' && node.className === 'primary');
    for (const listener of handOff?.listeners.click ?? []) listener();
    const open = posted.at(-1);
    expect(open).toMatchObject({ method: 'ui/open-link', params: { url: held.approvalUrl } });
    expect(posted.some((m) => m.method === 'tools/call')).toBe(false);
    // A host that refuses the link leaves the address for the person to open themselves.
    await deliver({ jsonrpc: '2.0', id: open?.id, error: { code: -32000, message: 'Link opening denied by user' } });
    expect(root.textContent).toContain(`Open this address yourself: ${held.approvalUrl}`);
    // A host may also refuse with a result that sets isError; that is no success either.
    for (const listener of handOff?.listeners.click ?? []) listener();
    const again = posted.at(-1);
    expect(again).toMatchObject({ method: 'ui/open-link', params: { url: held.approvalUrl } });
    const before = root.textContent;
    await deliver({ jsonrpc: '2.0', id: again?.id, result: { isError: true } });
    const added = root.textContent.slice(before.length);
    expect(added).toContain(`Open this address yourself: ${held.approvalUrl}`);
    expect(added).not.toContain('Opened the page');
    // Only a result without isError reports the page as opened.
    for (const listener of handOff?.listeners.click ?? []) listener();
    await deliver({ jsonrpc: '2.0', id: posted.at(-1)?.id, result: {} });
    expect(root.textContent.slice(before.length + added.length)).toContain('Opened the page');
    // The approval is still pending: reading and handing off decided nothing.
    const after = payload(
      await apps.callTool({ name: 'observability_get_approval', arguments: { id: held.approvalId } }),
    );
    expect(after.approval.status).toBe('pending');
    await apps.close();
  });

  it('say a pending approval can no longer be used only once its tool changed', async () => {
    for (const [revision, says] of [
      [{ current: 4, boundToCurrent: false }, 'The tool changed since the request'],
      [{ current: null, boundToCurrent: false }, 'The tool is no longer in the catalog'],
    ] as const) {
      const { root, deliver } = await startView('approvals');
      const card = {
        id: 'a1',
        status: 'pending',
        target: { connectionId: 'c', connectionName: 'n', tool: 't' },
        impact: { risk: 'write' },
        revision,
        expiresAt: '2000-01-01T00:00:00.000Z',
      };
      await deliver({
        jsonrpc: '2.0',
        method: 'ui/notifications/tool-result',
        params: { structuredContent: { approval: card } },
      });
      expect(root.textContent).toContain(says);
      expect(root.textContent).toContain('Risk write - Expiry passed');
      expect(root.textContent).not.toContain('waiting');
    }
  });

  it('offer no link that is not https, or http on loopback, or that carries credentials', async () => {
    const { root, posted, deliver } = await startView('approvals');
    const card = (approvalUrl: string, id: string) => ({
      id,
      status: 'pending',
      target: { connectionId: 'c', connectionName: 'n', tool: 't', toolTitle: null },
      binding: { fingerprint: 'f', argsDigest: 'd' },
      impact: { risk: 'write', state: 'active', annotations: null },
      revision: { current: 1, boundToCurrent: true },
      requesterClientId: 'agent',
      createdAt: '2026-12-06T00:00:00.000Z',
      expiresAt: '2026-12-06T00:10:00.000Z',
      decidedAt: null,
      consumedAt: null,
      approvalUrl,
    });
    const unsafe = ['javascript:alert(1)', 'data:text/html,x', 'http://example.com/a', 'https://user:pw@example.com/a'];
    const items = [...unsafe.map((url, i) => card(url, `u${i}`)), card('http://127.0.0.1:8787/approve/a', 'ok')];
    await deliver({
      jsonrpc: '2.0',
      method: 'ui/notifications/tool-result',
      params: { structuredContent: { schema: 'diagnostics/v1', status: 'pending', items, nextOffset: null } },
    });
    // Several wait: the first one is pinned, with how many wait, and no card shows until asked.
    expect(root.textContent).toContain('1 of 5 waiting');
    expect(root.find((node) => node.tag === 'section')).toHaveLength(0);
    openDetails(root);
    const links = root.find((node) => node.tag === 'button' && node.className === 'primary');
    expect(links).toHaveLength(items.length);
    expect(root.find((node) => node.tag === 'section')).toHaveLength(items.length);
    const offered = links.filter((node) => (node.listeners.click ?? []).length > 0);
    expect(offered).toHaveLength(1);
    // A refused link says why instead of leaving a dead button.
    expect(root.textContent).toContain('unavailable: the approval page address must use https');
    for (const node of links) for (const listener of node.listeners.click ?? []) listener();
    expect(posted.filter((m) => m.method === 'ui/open-link').map((m) => m.params?.url)).toEqual([
      'http://127.0.0.1:8787/approve/a',
    ]);
  });

  it('render the artifacts of this client and never ask for a download', async () => {
    const fixture = r2Fixture();
    const h = await createGatewayHarness(
      { ...ON, ARTIFACTS_ENABLED: 'true' },
      {},
      { artifactStorage: fixture.storage },
    );
    const created = await h.api('POST', '/artifacts', await h.token(MANAGE, 'user-1'), {
      filename: 'notes.txt',
      mimeType: 'text/plain',
      size: 3,
    });
    expect(created.status).toBe(201);
    const apps = await connect(h, await h.token(ALL, 'user-1'));
    const linked = await linkedViews(apps);
    expect(linked.artifact_list).toBe(VIEW('artifacts'));
    expect(linked.artifact_get).toBe(VIEW('artifacts'));
    expect((await apps.readResource({ uri: VIEW('artifacts') })).contents).toHaveLength(1);
    const { root, posted, deliver } = await startView('artifacts');
    await deliver({
      jsonrpc: '2.0',
      method: 'ui/notifications/tool-result',
      params: await apps.callTool({ name: 'artifact_list', arguments: {} }),
    });
    expect(root.textContent).toBe('Artifacts: 1Show details');
    openDetails(root);
    expect(root.textContent).toContain('notes.txt');
    click(drillButtons(root)[0]);
    const call = posted.at(-1);
    expect(call).toMatchObject({
      method: 'tools/call',
      params: { name: 'artifact_get', arguments: { artifactId: created.json.artifact.id } },
    });
    expect(call?.params?.arguments).not.toHaveProperty('includeDownload');
    const drill = await apps.callTool({ name: 'artifact_get', arguments: { artifactId: created.json.artifact.id } });
    await deliver({ jsonrpc: '2.0', id: call?.id, result: drill });
    expect(root.textContent).toContain('Downloads are not offered here');
    expect(root.textContent).toContain(String(created.json.artifact.id));
    await apps.close();
    fixture.cleanup();
  });

  it('writes nothing when a host lists, renders or refreshes a view', async () => {
    const h = await setup();
    const apps = await connect(h, await h.token(ALL, 'user-1'));
    const before = await auditCount(h);
    for (let i = 0; i < 2; i++) {
      const served = new Set([...Object.values(await linkedViews(apps)), ...UNLINKED.map(VIEW)]);
      for (const uri of served) await apps.readResource({ uri });
    }
    expect(await auditCount(h)).toBe(before);
    await apps.close();
  });
});

describe('MCP Apps subscription quota view', () => {
  const usage = {
    maxAgeSeconds: 600,
    accounts: [
      {
        account: {
          id: 'sa_x1',
          provider: 'codex',
          alias: 'Work',
          plan: 'pro',
          identity: 'provider',
          createdAt: '2026-12-11T10:00:00.000Z',
          updatedAt: '2026-12-11T10:00:00.000Z',
        },
        pools: [
          {
            workspace: null,
            group: 'default',
            reporters: 3,
            windows: [
              {
                kind: 'weekly',
                durationSeconds: 604_800,
                usedPercent: 30,
                remainingPercent: 70,
                resetAt: '2099-01-01T00:00:00.000Z',
                status: 'ok',
                freshness: 'fresh',
                provenance: {
                  sourceKind: 'device',
                  integration: 'codex_app_server',
                  bindingId: 'sb_x1',
                  observedAt: '2026-12-11T10:00:00.000Z',
                  receivedAt: '2026-12-11T10:00:01.000Z',
                },
              },
              {
                kind: 'five_hour',
                durationSeconds: null,
                usedPercent: null,
                remainingPercent: null,
                resetAt: null,
                status: 'unknown',
                freshness: 'stale',
                provenance: {
                  sourceKind: 'device',
                  integration: 'codex_app_server',
                  bindingId: 'sb_x1',
                  observedAt: '2026-12-11T09:00:00.000Z',
                  receivedAt: '2026-12-11T09:00:01.000Z',
                },
              },
            ],
          },
        ],
        truncated: false,
      },
    ],
    errors: [{ accountId: 'sa_gone', error: 'not_found', message: 'No subscription account' }],
    nextOffset: null,
  };

  it('is served only to a subscriptions:read caller whose subscription tools are registered', () => {
    const uris = (scopes: string, tools: string[]) =>
      servedViews(principal(scopes), new Set(tools)).map((view) => view.uri);
    expect(uris('subscriptions:read', ['subscription_usage'])).toEqual([VIEW('subscriptions')]);
    // The flag off registers no subscription tool, and a manage-only decider holds no quota scope.
    expect(uris('subscriptions:read', ['server_info'])).not.toContain(VIEW('subscriptions'));
    expect(uris('subscriptions:manage', ['subscription_usage', 'subscription_list'])).not.toContain(
      VIEW('subscriptions'),
    );
  });

  it('renders remaining percentage, local reset time and freshness as text, unknown never as zero', async () => {
    const { root, posted, deliver, view } = await startView('subscriptions', { locale: 'en-GB', timeZone: 'UTC' });
    await deliver({
      jsonrpc: '2.0',
      method: 'ui/notifications/tool-result',
      params: { content: [], structuredContent: usage },
    });
    expect(root.textContent).toBe('Subscription quota: 1 account, lowest 70% left, 1 not availableShow details');
    openDetails(root);
    const text = root.textContent;
    expect(text).toContain('Work (codex)');
    expect(text).toContain('70%');
    expect(text).toContain('unknown');
    expect(text).not.toContain('0%unknown');
    expect(text).toContain('1 Jan 2099, 00:00');
    expect(text).toContain('fresh');
    expect(text).toContain('stale');
    expect(text).toContain('3 devices');
    expect(text).toContain('sa_gone');
    // Rendering calls nothing; a drill-down calls only the view's read-only tools.
    expect(posted.some((m) => m.method === 'tools/call')).toBe(false);
    click(drillButtons(root)[0]);
    const call = posted.find((m) => m.method === 'tools/call');
    expect(call?.params).toEqual({ name: 'subscription_usage', arguments: { accountIds: ['sa_x1'] } });
    expect(view.appTools).toEqual(['subscription_usage', 'subscription_list']);
  });

  it('renders the account list with a quota drill-down', async () => {
    const { root, posted, deliver } = await startView('subscriptions');
    await deliver({
      jsonrpc: '2.0',
      method: 'ui/notifications/tool-result',
      params: { content: [], structuredContent: { accounts: [usage.accounts[0]?.account], nextOffset: null } },
    });
    expect(root.textContent).toBe('Subscription accounts: 1Show details');
    openDetails(root);
    const quota = root.find((node) => node.tag === 'button' && node.text === 'Quota');
    for (const listener of quota[0]?.listeners.click ?? []) listener();
    expect(posted.find((m) => m.method === 'tools/call')?.params?.name).toBe('subscription_usage');
  });
});

describe('MCP Apps Swarm run view', () => {
  const run = {
    runId: 'swr_1',
    state: 'waiting_budget',
    finished: false,
    goal: 'Compare three sources of a long question that goes on and on',
    reason: null,
    stale: false,
    deadlineAt: 0,
    spend: { chargedMicros: 30_000, capMicros: 5_000_000 },
    assignments: [{ id: 'main', title: 'Compare', state: 'running', reason: null }],
  };
  const show = async (structuredContent: unknown) => {
    const view = await startView('swarm-run');
    await view.deliver({
      jsonrpc: '2.0',
      method: 'ui/notifications/tool-result',
      params: { content: [], structuredContent },
    });
    return view;
  };

  it('opens as one line, is linked from the two tools that report a run and needs swarm:read', async () => {
    const { root, view } = await show(run);
    expect(root.textContent).toBe(
      'Swarm waiting at its spending limit: Compare three sources of a long question... (Simulated charge 0.03 USD of 5.00 USD)Show details',
    );
    expect(view.tools).toEqual(['swarm_status', 'swarm_result']);
    expect(view.allowed(principal('swarm:run'))).toBe(false);
    expect(view.allowed(principal('swarm:read'))).toBe(true);
  });

  it('shows the tasks once opened and only reads', async () => {
    const { root, posted, view } = await show(run);
    openDetails(root);
    expect(root.textContent).toContain('Compare three sources of a long question that goes on and on');
    expect(root.textContent).toContain('running');
    click(drillButtons(root)[0]);
    expect(posted.at(-1)).toMatchObject({
      method: 'tools/call',
      params: { name: 'swarm_status', arguments: { runId: 'swr_1' } },
    });
    expect(view.appTools).toEqual(['swarm_status', 'swarm_result']);
  });

  it('keeps every micro-dollar visible and separates metered usage from the simulated budget', async () => {
    const spend = {
      actualMicros: 4469,
      capMicros: 5,
      chargedMicros: 5,
      heldMicros: 2,
      unknownMicros: 1,
      remainingMicros: 0,
    };
    const { root, posted } = await show({ ...run, spend, runUrl: 'https://outside.invalid/' });
    expect(root.textContent).toContain('Simulated charge 0.000005 USD of 0.000005 USD');
    openDetails(root);
    for (const field of [
      'Metered0.004469 USD',
      'Reserved0.000002 USD',
      'Unconfirmed0.000001 USD',
      'Remaining0.00 USD',
      'AgentKit charges nothing.',
    ])
      expect(root.textContent).toContain(field);
    expect(root.textContent).not.toContain('outside.invalid');
    expect(posted.some((message) => ['tools/call', 'ui/open-link'].includes(message.method ?? ''))).toBe(false);
  });

  it('preserves zero and estimates missing charges from metered usage alone, even in recent runs', async () => {
    const list = await show({
      runs: [
        { ...run, spend: { actualMicros: 4469, capMicros: 4300, unknownMicros: 500, heldMicros: 1000 } },
        { ...run, spend: { actualMicros: 1, capMicros: null, unknownMicros: 500, heldMicros: 1000 } },
        { ...run, spend: { actualMicros: 200, chargedMicros: 0, capMicros: null } },
        { ...run, spend: { heldMicros: 3500 } },
      ],
    });
    openDetails(list.root);
    expect(list.root.textContent).toContain('Estimated simulated charge 0.0043 USD of 0.0043 USD');
    expect(list.root.textContent).toContain('Estimated simulated charge 0.000001 USD');
    expect(list.root.textContent).toContain('Simulated charge 0.00 USD');
    expect(list.root.textContent).not.toMatch(/NaN|0.0035 USD|0.0002 USD/);
    click(drillButtons(list.root)[0]);
    expect(list.posted.at(-1)).toMatchObject({ method: 'tools/call', params: { name: 'swarm_status' } });
  });

  it('links only to the configured gateway origin with a valid run path', () => {
    const id = `swr_${'e'.repeat(32)}`;
    for (const origin of ['https://example.test:8443', 'http://127.0.0.1:8787', 'http://[::1]']) {
      expect(swarmRunUrl(`${origin}/prefix/mcp`, id)).toBe(`${origin}/console/swarm/${id}`);
    }
    for (const bad of [
      undefined,
      '',
      '//untrusted.test',
      'https://user@example.test',
      'http://example.test',
      'ftp://localhost/mcp',
      'https://example.test/mcp?q=x',
      'https://example.test/#x',
      `https://${'x'.repeat(2048)}`,
    ]) {
      expect(swarmRunUrl(bad, id)).toBeUndefined();
    }
    expect(swarmRunUrl(RESOURCE, `${id}/../other`)).toBeUndefined();
  });

  it('gives both App and text clients a signed-in link only after an authorized single-run read', async () => {
    const s = await createSurface({ ...SWARM_ON, MCP_APPS_ENABLED: 'true' });
    const runId = await s.started();
    await s.later();
    const apps = await connect(s, s.agent);
    const plain = await connect(s, s.agent, { extensions: {} });
    const other = await connect(s, await s.token('swarm:read', 'user-2'));
    expect(await linkedViews(apps)).toMatchObject({ swarm_status: VIEW('swarm-run'), swarm_result: VIEW('swarm-run') });
    expect(await linkedViews(plain)).toEqual({});
    const runUrl = `https://gw.test/console/swarm/${runId}`;
    for (const name of ['swarm_status', 'swarm_result']) {
      const request = { name, arguments: { runId } };
      for (const client of [apps, plain]) {
        const answer = await client.callTool(request);
        expect(answer.structuredContent).toMatchObject({ runId, runUrl });
        expect(answer.content).toEqual([{ type: 'text', text: JSON.stringify(answer.structuredContent) }]);
      }
      const denied = await other.callTool(request);
      expect(denied.isError).toBe(true);
      expect(JSON.stringify(denied)).not.toContain(runUrl);
    }
    const list = await plain.callTool({ name: 'swarm_status', arguments: {} });
    expect(payload(list).runs).toHaveLength(1);
    expect(JSON.stringify(list)).not.toContain('runUrl');
  });

  it('names a list of runs and a result in one line', async () => {
    const list = await show({ runs: [run, { ...run, finished: true, state: 'completed' }] });
    expect(list.root.textContent).toBe('Swarm: 2 runs, 1 not finishedShow details');
    const result = await show({ ...run, state: 'completed', goal: undefined, assignments: [], files: [] });
    expect(result.root.textContent).toBe('Swarm completed result (Simulated charge 0.03 USD of 5.00 USD)Show details');
  });
});

describe('MCP Apps long details', () => {
  it('scroll as one named region the keyboard reaches, and short ones add no tab stop', async () => {
    const { root, deliver } = await startView('connections');
    const list = async (count: number) => {
      const servers = Array.from({ length: count }, (_, i) => ({ name: `s${i}`, status: 'error', lastRefreshedAt: 0 }));
      await deliver({
        jsonrpc: '2.0',
        method: 'ui/notifications/tool-result',
        params: { content: [], structuredContent: { servers } },
      });
      expect(root.textContent).toContain(`Connected MCP servers: ${count}, ${count} need`);
      openDetails(root);
      return root.children.at(-1);
    };
    expect(await list(30)).toMatchObject({ tabIndex: 0, attributes: { role: 'region', 'aria-label': 'Details' } });
    const short = await list(2);
    expect(short?.tabIndex).toBeUndefined();
    expect(short?.attributes).toEqual({ 'aria-live': 'off' });
    // The details are the only block that caps its height, so no scroll region sits inside another.
    expect(APP_STYLE.match(/max-height:\d+px/g)).toEqual(['max-height:400px', 'max-height:300px']);
    expect(APP_STYLE).toContain(
      '#ak-details{margin-top:var(--ak-space-2);max-height:400px;overflow:auto;position:relative}',
    );
  });
});

describe('MCP Apps compact lines', () => {
  const line = async (name: string, structuredContent: unknown) => {
    const { root, deliver } = await startView(name);
    await deliver({
      jsonrpc: '2.0',
      method: 'ui/notifications/tool-result',
      params: { content: [], structuredContent },
    });
    return root.children[0]?.textContent;
  };
  const decided = {
    id: 'a',
    status: 'denied',
    target: { connectionName: 'n', tool: 't' },
  };

  it('say nothing waits only for the whole pending list', async () => {
    const list = (status: string, items: unknown[], nextOffset: number | null = null) =>
      line('approvals', { status, items, nextOffset });
    expect(await list('pending', [])).toBe('Approvals: nothing waiting');
    expect(await list('pending', [], 20)).toBe('Approvals: none waiting on this page');
    expect(await list('denied', [decided])).toBe('Approvals (denied): 1 on this page');
    expect(await list('denied', [])).toBe('Approvals (denied): 0 on this page');
    expect(await list('all', [decided], 20)).toBe('Approvals: none waiting on this page');
  });

  it('say that a removed tool ends the approval', async () => {
    const card = {
      ...decided,
      status: 'pending',
      revision: { current: null, boundToCurrent: false },
    };
    const { root, deliver } = await startView('approvals');
    await deliver({
      jsonrpc: '2.0',
      method: 'ui/notifications/tool-result',
      params: { structuredContent: { approval: card } },
    });
    expect(root.textContent).toContain('no longer in the catalog: this approval can no longer be used');
  });

  it('claim no more than the result holds', async () => {
    expect(
      await line('attention', {
        items: [],
        nextCursor: null,
        truncated: false,
      }),
    ).toBe('Attention Inbox: no incidents in this list');
    expect(await line('attention', { items: [], nextCursor: null, truncated: true })).toBe(
      'Attention Inbox: no incidents in this list; more conditions hold than the inbox keeps',
    );
    const overview = (attention: number, denied: number) =>
      line('operations', {
        outcomes: { total: 1, error: 0, denied },
        connections: {
          attention: Array.from({ length: attention }, () => ({})),
        },
      });
    expect(await overview(9, 0)).toBe('Operational status: 1 recorded action, 0 errors, 9 connections to check');
    expect(await overview(10, 2)).toBe(
      'Operational status: 1 recorded action, 0 errors, 2 denied, 10+ connections to check',
    );
    expect(await line('usage', { items: [{}], nextCursor: 'c' })).toBe('Usage by tool: 1 tool on this page');
    expect(await line('capabilities', { results: [{}, {}] })).toBe('Skills: 2 found');
    expect(await line('capabilities', { skills: [{}] })).toBe('Skills: 1 you can read');
  });

  it('prefer a window that has not expired as the lowest', async () => {
    const quota = (windows: unknown[]) =>
      line('subscriptions', {
        maxAgeSeconds: 600,
        accounts: [{ pools: [{ windows }] }],
      });
    const expired = { remainingPercent: 5, freshness: 'expired' };
    const fresh = { remainingPercent: 60, freshness: 'fresh' };
    for (const windows of [
      [expired, fresh],
      [fresh, expired],
    ]) {
      expect(await quota(windows)).toBe('Subscription quota: 1 account, lowest 60% left');
    }
    expect(await quota([expired])).toBe('Subscription quota: 1 account, lowest 5% left (expired)');
  });
});

describe('MCP Apps drill-down focus', () => {
  const servers = {
    content: [],
    structuredContent: { servers: [{ name: 's', status: 'error' }] },
  };

  it('moves to the new result or to the line that says it failed, never on a result the host sends', async () => {
    for (const answer of [
      { result: servers },
      { result: { isError: true, content: [] } },
      { error: { code: -32000, message: 'no' } },
    ]) {
      const { root, posted, deliver } = await startView('connections');
      await deliver({
        jsonrpc: '2.0',
        method: 'ui/notifications/tool-result',
        params: servers,
      });
      expect(root.find((node) => node.focused > 0)).toEqual([]);
      openDetails(root);
      click(drillButtons(root)[0]);
      await deliver({ jsonrpc: '2.0', id: posted.at(-1)?.id, ...answer });
      const [at, ...others] = root.find((node) => node.focused > 0);
      expect(others).toEqual([]);
      if (answer.result === servers) expect(at).toBe(toggleOf(root));
      else expect(at).toMatchObject({ tag: 'p', tabIndex: -1 });
      expect(toggleOf(root)?.attributes['aria-live'] ?? 'off').toBe('off');
    }
  });
});
