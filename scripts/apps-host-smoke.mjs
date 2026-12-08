#!/usr/bin/env node
// Real-browser check of the gateway-owned MCP Apps views: starts a local Node gateway with MCP Apps on,
// reads every view a declaring 2026-07-28 client is linked to, and renders each one in headless
// Chromium inside a sandboxed iframe (`sandbox="allow-scripts"`, so the view runs at an opaque origin
// apart from the host) of a minimal fake host page written for this check. The fake host answers
// `ui/initialize`, sends the linked tool's real result, relays a drill-down `tools/call` to the gateway
// and records `ui/open-link`. The check fails on any Content-Security-Policy violation, page error or
// missing render, and proves the policy is enforced with a tampered document that must be refused.
// It needs a built Node adapter (`pnpm --filter @agentkit-mcp/node build`) and the `playwright`
// package with Chromium already installed; it is not part of `pnpm test`.
// Usage: node scripts/apps-host-smoke.mjs   (APPS_SMOKE_PORT picks the gateway port, default 8797)
import { spawn } from 'node:child_process';
import { generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

const root = resolve(import.meta.dirname, '..');
const entry = resolve(root, 'apps/node/dist/main.js');
if (!existsSync(entry)) {
  console.error(`No Node build at ${entry}; run pnpm --filter @agentkit-mcp/node build first`);
  process.exit(2);
}
let chromium;
try {
  ({ chromium } = createRequire(import.meta.url)('playwright'));
} catch {
  console.error('The playwright package is not installed; install it (with Chromium) to run this check');
  process.exit(2);
}

const APPS = 'io.modelcontextprotocol/ui';
const APP_MIME = 'text/html;profile=mcp-app';
const port = Number(process.env.APPS_SMOKE_PORT ?? 8797);
const origin = `http://127.0.0.1:${port}`;
const resource = `${origin}/mcp`;

// A throwaway ES256 issuer on loopback; its key never leaves this process.
const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'smoke', alg: 'ES256', use: 'sig' };
const issuerServer = createServer((request, response) => {
  if (request.url === '/jwks') {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ keys: [jwk] }));
    return;
  }
  response.writeHead(404).end();
});
await new Promise((done) => issuerServer.listen(0, '127.0.0.1', done));
const issuer = `http://127.0.0.1:${issuerServer.address().port}`;

const b64 = (value) => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');
function mint(scope, subject = 'smoke-person') {
  const now = Math.floor(Date.now() / 1000);
  const header = b64({ alg: 'ES256', typ: 'at+jwt', kid: 'smoke' });
  const payload = b64({
    iss: issuer,
    aud: resource,
    sub: subject,
    client_id: 'smoke-host',
    scope,
    iat: now,
    exp: now + 600,
    jti: randomUUID(),
  });
  const signature = sign('sha256', Buffer.from(`${header}.${payload}`), { key: privateKey, dsaEncoding: 'ieee-p1363' });
  return `${header}.${payload}.${signature.toString('base64url')}`;
}

// The fake host: one page that frames a view in a sandboxed iframe and speaks the host side of the
// MCP Apps postMessage dialect. It is served from its own loopback origin, apart from the gateway.
const HOST_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Fake MCP Apps host</title></head>
<body><div id="slot"></div><script>
window.__log = [];
var frame = null;
function post(message) { frame.contentWindow.postMessage(message, '*'); }
window.__start = function (html, result, theme) {
  var slot = document.getElementById('slot');
  slot.textContent = '';
  window.__log = [];
  window.__result = result;
  window.__theme = theme;
  frame = document.createElement('iframe');
  frame.setAttribute('sandbox', 'allow-scripts');
  frame.setAttribute('title', 'MCP App view');
  frame.style.width = '960px';
  frame.style.height = '720px';
  frame.srcdoc = html;
  slot.appendChild(frame);
};
window.__deliver = function (result) { post({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: result }); };
window.__ping = function () { post({ jsonrpc: '2.0', id: 'host-ping', method: 'ping' }); };
window.addEventListener('message', function (event) {
  if (!frame || event.source !== frame.contentWindow) return;
  var m = event.data;
  window.__log.push(m);
  if (m.method === 'ui/initialize') {
    post({ jsonrpc: '2.0', id: m.id, result: {
      protocolVersion: m.params.protocolVersion,
      hostInfo: { name: 'agentkit-mcp fake host', version: '1' },
      hostCapabilities: { openLinks: {}, serverTools: {} },
      hostContext: { theme: window.__theme }
    } });
  } else if (m.method === 'ui/notifications/initialized') {
    post({ jsonrpc: '2.0', method: 'ui/notifications/tool-input', params: { arguments: {} } });
    window.__deliver(window.__result);
  } else if (m.method === 'tools/call') {
    window.__callTool(m.params.name, m.params.arguments).then(function (result) {
      post({ jsonrpc: '2.0', id: m.id, result: result });
    }, function (error) {
      post({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: String(error) } });
    });
  } else if (m.method === 'ui/open-link') {
    post({ jsonrpc: '2.0', id: m.id, result: {} });
  }
});
</script></body></html>`;
const hostServer = createServer((request, response) => {
  if (request.url === '/host') {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    response.end(HOST_PAGE);
    return;
  }
  response.writeHead(404).end();
});
await new Promise((done) => hostServer.listen(0, '127.0.0.1', done));
const hostUrl = `http://127.0.0.1:${hostServer.address().port}/host`;

const artifactsDir = mkdtempSync(join(tmpdir(), 'akmcp-apps-smoke-'));
const gateway = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', entry], {
  cwd: root,
  stdio: ['ignore', 'pipe', 'pipe'],
  env: {
    PATH: process.env.PATH,
    AGENTKIT_MCP_HOST: '127.0.0.1',
    PORT: String(port),
    DATABASE_PATH: ':memory:',
    MCP_RESOURCE_URL: resource,
    OAUTH_ISSUER: issuer,
    OAUTH_JWKS_URL: `${issuer}/jwks`,
    AUTH_MODE: 'required',
    DEPLOY_ENV: 'smoke',
    MODULES: 'gateway',
    DATA_ENCRYPTION_KEYS: JSON.stringify({ smoke: randomBytes(32).toString('base64') }),
    OBSERVABILITY_ENABLED: 'true',
    MCP_APPS_ENABLED: 'true',
    ARTIFACTS_ENABLED: 'true',
    ARTIFACTS_DIR: artifactsDir,
  },
});
let gatewayLog = '';
gateway.stdout.on('data', (chunk) => {
  gatewayLog += chunk;
});
gateway.stderr.on('data', (chunk) => {
  gatewayLog += chunk;
});

const failures = [];
const check = (condition, message) => {
  if (!condition) failures.push(message);
  else console.log(`ok  ${message}`);
};

/** The linked tool each view is checked with, its arguments and a text its render must show. */
const SAMPLES = {
  'ui://agentkit-mcp/capabilities': ['server_info', {}, 'agentkit-mcp'],
  'ui://agentkit-mcp/connections': ['mcp_list_servers', {}, 'Connected MCP servers'],
  'ui://agentkit-mcp/tool-review': ['mcp_search_tools', { query: 'search' }, 'Tools ('],
  'ui://agentkit-mcp/operations': ['observability_get_overview', {}, 'Operational status'],
  'ui://agentkit-mcp/approvals': ['observability_list_approvals', { status: 'all' }, 'cannot approve or deny'],
  'ui://agentkit-mcp/attention': ['observability_get_health_snapshot', {}, 'Your functions'],
  'ui://agentkit-mcp/usage': ['observability_get_usage', {}, 'Top tools'],
  'ui://agentkit-mcp/artifacts': ['artifact_list', {}, 'notes.txt'],
};

/** A pending approval card in the gateway's shape, for the hand-off check (no upstream runs here). */
const PENDING_CARD = {
  schema: 'diagnostics/v1',
  status: 'pending',
  items: [
    {
      id: 'smoke-approval',
      status: 'pending',
      target: { connectionId: 'conn', connectionName: 'example', tool: 'create_issue', toolTitle: 'Create an issue' },
      binding: { fingerprint: 'sha256:smoke', argsDigest: 'sha256:smoke-args' },
      impact: { risk: 'write', state: 'active', annotations: { readOnlyHint: false, destructiveHint: false } },
      revision: { current: 3, boundToCurrent: true },
      requesterClientId: 'agent',
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
      decidedAt: null,
      consumedAt: null,
      approvalUrl: `${issuer}/account/mcp/approvals/smoke-approval?resource=${encodeURIComponent(resource)}`,
    },
  ],
  nextOffset: null,
};

let browser;
let client;
try {
  const deadline = Date.now() + 30_000;
  for (;;) {
    if (gateway.exitCode !== null) throw new Error('The gateway exited during startup');
    try {
      if ((await fetch(`${origin}/healthz`)).ok) break;
    } catch {
      // Not listening yet.
    }
    if (Date.now() > deadline) throw new Error('The gateway did not answer /healthz within 30 s');
    await new Promise((done) => setTimeout(done, 250));
  }

  client = new Client(
    { name: 'apps-host-smoke', version: '1.0.0' },
    { capabilities: { extensions: { [APPS]: { mimeTypes: [APP_MIME] } } }, versionNegotiation: { mode: 'auto' } },
  );
  await client.connect(
    new StreamableHTTPClientTransport(new URL(resource), {
      requestInit: {
        headers: { Authorization: `Bearer ${mint('mcp:discover mcp:invoke observability:read skills:read')}` },
      },
    }),
  );
  check(client.getNegotiatedProtocolVersion() === '2026-07-28', 'the client negotiated the 2026-07-28 era');
  check(APPS in (client.getServerCapabilities()?.extensions ?? {}), 'the gateway advertises MCP Apps');

  const upload = await client.callTool({
    name: 'artifact_create_upload',
    arguments: { filename: 'notes.txt', mimeType: 'text/plain', size: 3 },
  });
  check(!upload.isError, 'an artifact is reserved for the artifacts view');

  const { tools } = await client.listTools();
  const linked = new Map();
  for (const tool of tools) {
    const uri = tool._meta?.ui?.resourceUri;
    if (uri) linked.set(uri, [...(linked.get(uri) ?? []), tool.name]);
  }
  check(
    [...linked.keys()].sort().join() === Object.keys(SAMPLES).sort().join(),
    `every view is linked (${[...linked.keys()].join(', ')})`,
  );

  browser = await chromium.launch();
  const context = await browser.newContext();
  await context.addInitScript(() => {
    window.__violations = [];
    document.addEventListener('securitypolicyviolation', (event) => {
      window.__violations.push(`${event.violatedDirective} ${event.blockedURI}`);
    });
  });
  const page = await context.newPage();
  const pageErrors = [];
  const cspConsole = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('console', (message) => {
    if (message.type() !== 'error') return;
    if (/Content Security Policy/i.test(message.text())) cspConsole.push(message.text());
    else pageErrors.push(message.text());
  });
  await page.exposeFunction('__callTool', async (name, args) => client.callTool({ name, arguments: args ?? {} }));
  await page.goto(hostUrl);

  const viewFrame = () => page.frames().find((frame) => frame.parentFrame() === page.mainFrame());
  const hostLog = () => page.evaluate(() => window.__log);
  const waitFor = async (predicate, what) => {
    const until = Date.now() + 10_000;
    for (;;) {
      const value = await predicate();
      if (value) return value;
      if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
      await new Promise((done) => setTimeout(done, 50));
    }
  };
  const viewText = async () => (await viewFrame()?.evaluate(() => document.getElementById('app')?.textContent)) ?? '';

  async function open(html, result, theme = 'light') {
    cspConsole.length = 0;
    await page.evaluate(([h, r, t]) => window.__start(h, r, t), [html, result, theme]);
    await waitFor(async () => viewFrame()?.url() === 'about:srcdoc', 'the view frame');
  }

  for (const [uri, [tool, args, shows]] of Object.entries(SAMPLES)) {
    const read = await client.readResource({ uri });
    const html = read.contents[0]?.text ?? '';
    const appTools = JSON.parse(/var APP_TOOLS = (\[[^\]]*\]);/.exec(html)?.[1] ?? '[]');
    const result = await client.callTool({ name: tool, arguments: args });
    check(!result.isError, `${uri}: ${tool} answers`);
    await open(html, result, uri.endsWith('/approvals') ? 'dark' : 'light');
    await waitFor(async () => (await viewText()).includes(shows), `${uri} to show "${shows}"`);
    check(true, `${uri}: renders the real ${tool} result in a sandboxed frame`);
    const frame = viewFrame();
    check(
      (await frame.evaluate(() => window.origin)) === 'null',
      `${uri}: the view runs at an opaque origin apart from the host`,
    );
    if (uri.endsWith('/approvals')) {
      check(
        (await frame.evaluate(() => document.documentElement.getAttribute('data-theme'))) === 'dark',
        `${uri}: the host theme selects the dark tokens`,
      );
    }
    await page.evaluate(() => window.__ping());
    await waitFor(
      async () => (await hostLog()).some((m) => m.id === 'host-ping' && m.result && Object.keys(m.result).length === 0),
      `${uri} to answer ping`,
    );
    check(!(await hostLog()).some((m) => m.method === 'tools/call'), `${uri}: rendering called no tool`);

    // A drill-down: focus the first drill-down button with the keyboard and press Enter.
    const drill = frame.locator('button:not(.primary)').first();
    if (await drill.count()) {
      await drill.focus();
      await drill.press('Enter');
      const call = await waitFor(async () => (await hostLog()).find((m) => m.method === 'tools/call'), 'a drill-down');
      check(appTools.includes(call.params.name), `${uri}: a drill-down calls only the view's own ${call.params.name}`);
      await waitFor(async () => !(await viewText()).startsWith('Loading'), `${uri} to render the drill-down`);
      check(!(await viewText()).includes('cannot show'), `${uri}: the drill-down result renders`);
    }

    const violations = (await frame.evaluate(() => window.__violations ?? null)) ?? ['not observed'];
    check(
      violations.length === 0 && cspConsole.length === 0,
      `${uri}: no CSP violation (${[...violations, ...cspConsole].join('; ') || 'none'})`,
    );
  }

  // The approval hand-off: the decide button asks the host to open the trusted page and calls nothing.
  const approvalsHtml = (await client.readResource({ uri: 'ui://agentkit-mcp/approvals' })).contents[0].text;
  await open(approvalsHtml, { content: [], structuredContent: PENDING_CARD });
  await waitFor(async () => (await viewText()).includes('create_issue'), 'the pending card');
  await viewFrame().locator('button.primary').first().click();
  const link = await waitFor(async () => (await hostLog()).find((m) => m.method === 'ui/open-link'), 'ui/open-link');
  check(link.params.url === PENDING_CARD.items[0].approvalUrl, 'the decide button opens the trusted approval page');
  check(!(await hostLog()).some((m) => m.method === 'tools/call'), 'handing off decides nothing and calls no tool');

  // The policy is enforced: a document whose script no longer matches its pinned digest must not run.
  const tampered = approvalsHtml.replace('var TITLE = ', 'var TITLE =  ');
  await open(tampered, { content: [], structuredContent: PENDING_CARD });
  await new Promise((done) => setTimeout(done, 500));
  const refused = (await viewFrame().evaluate(() => window.__violations ?? [])).length + cspConsole.length;
  check(refused > 0 && (await viewText()) === '', 'a tampered view script is refused by its CSP');

  check(pageErrors.length === 0, `no page error (${pageErrors.join('; ') || 'none'})`);
} catch (error) {
  failures.push(error instanceof Error ? error.message : String(error));
} finally {
  await client?.close().catch(() => undefined);
  await browser?.close().catch(() => undefined);
  gateway.kill('SIGTERM');
  issuerServer.close();
  hostServer.close();
  rmSync(artifactsDir, { recursive: true, force: true });
}

if (failures.length > 0) {
  console.error(gatewayLog.split('\n').slice(-20).join('\n'));
  for (const failure of failures) console.error(`FAIL ${failure}`);
  process.exit(1);
}
console.log('The MCP Apps host check passed');
