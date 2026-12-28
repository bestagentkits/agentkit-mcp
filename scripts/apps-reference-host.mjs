#!/usr/bin/env node
// MCP Apps reference host check: renders every gateway-owned view in a host built on the official
// ext-apps host bridge, not on a page written to match the views. A local Node gateway (MCP Apps on)
// serves the views; the host page bundles `AppBridge` and `PostMessageTransport` from
// `@modelcontextprotocol/ext-apps` (pinned in package.json) and frames each view through a sandbox
// proxy on another origin, in the double-iframe layout of the ext-apps basic-host example, with the
// proxy's Content-Security-Policy header built from the view resource's `_meta.ui.csp` as basic-host
// builds it. For each view the check proves that the official bridge completes `ui/initialize` with
// the view, that the view renders the linked tool's real result, resizes, follows a host theme change,
// answers `ui/resource-teardown`, and that a keyboard drill-down's `tools/call` round-trips through the
// bridge to the gateway. It then holds a real call to a loopback upstream for approval, renders that
// approval as a card, hands off to the approval page through `ui/open-link` (opened and refused), has
// the person decide outside the view, and follows the evidence: the call runs once, the card turns
// consumed and a repeat is not sent again. A client that does not declare MCP Apps gets no view and the same
// structured results. Any page error, bridge error or CSP violation fails the check, and a tampered
// view script must be refused under the combined policies.
// Needs a built Node adapter (`pnpm --filter @agentkit-mcp/node build`) and the `playwright` package
// with Chromium already installed; it is not part of `pnpm test`.
// Usage: pnpm apps:reference-host   (APPS_HOST_CHECK_PORT picks the gateway port, default 8798)
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { RESOURCE_MIME_TYPE } from '@modelcontextprotocol/ext-apps/app-bridge';
import { createMcpHandler, Server } from '@modelcontextprotocol/server';
import { build } from 'esbuild';
import {
  APPS,
  checkDisclosure,
  checkRewrap,
  checks,
  connectAppsClient,
  listen,
  MAX_OPENED_HEIGHT,
  requirePrerequisites,
  root,
  startGateway,
  startIssuer,
  UNLINKED_VIEWS,
  waitFor,
} from './lib/apps-gateway.mjs';

const chromium = requirePrerequisites();
const port = Number(process.env.APPS_HOST_CHECK_PORT ?? 8798);
const here = resolve(root, 'scripts/apps-reference-host');
const extAppsVersion = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')).devDependencies[
  '@modelcontextprotocol/ext-apps'
];
const { failures, check } = checks();

// --- A loopback upstream with one tool of unknown risk, which the gateway holds for approval. ---
const upstreamCalls = [];
function buildUpstream() {
  const server = new Server({ name: 'host-check-notes', version: '1.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler('tools/list', async () => ({
    tools: [
      {
        name: 'record_note',
        description: 'Records a note (a fixture of the MCP Apps reference host check)',
        inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
      },
    ],
  }));
  server.setRequestHandler('tools/call', async (request) => {
    upstreamCalls.push(request.params);
    return { content: [{ type: 'text', text: `recorded: ${String(request.params.arguments?.text)}` }] };
  });
  return server;
}
const upstreamHandler = createMcpHandler(buildUpstream, { legacy: 'stateless' });
const upstreamServer = createServer(async (incoming, outgoing) => {
  try {
    const chunks = [];
    for await (const chunk of incoming) chunks.push(chunk);
    const headers = new Headers();
    for (const [name, value] of Object.entries(incoming.headers)) {
      if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
    }
    const hasBody = incoming.method !== 'GET' && incoming.method !== 'HEAD' && chunks.length > 0;
    const response = await upstreamHandler.fetch(
      new Request(`http://127.0.0.1${incoming.url}`, {
        method: incoming.method,
        headers,
        ...(hasBody ? { body: Buffer.concat(chunks) } : {}),
      }),
    );
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    if (response.body) for await (const chunk of response.body) outgoing.write(chunk);
    outgoing.end();
  } catch (error) {
    outgoing.writeHead(500).end(String(error?.message ?? error));
  }
});

// --- The host page and the sandbox proxy, each on its own loopback origin. ---
const bundle = await build({
  entryPoints: [resolve(here, 'host-page.mjs')],
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'chrome120',
  write: false,
  logLevel: 'silent',
});
const HOST_SCRIPT = bundle.outputFiles[0].text;
const HOST_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><link rel="icon" href="data:,"><title>MCP Apps reference host check</title></head>
<body><div id="slot"></div><script type="module" src="/host.js"></script></body></html>`;
const hostServer = createServer((request, response) => {
  if (request.url === '/host') {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    response.end(HOST_PAGE);
  } else if (request.url === '/host.js') {
    response.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' });
    response.end(HOST_SCRIPT);
  } else {
    response.writeHead(404).end();
  }
});

/** basic-host's sandbox policy: domains a view declares are sanitized, everything else stays closed. */
function sandboxPolicy(csp) {
  const domains = (list) =>
    Array.isArray(list) ? list.filter((d) => typeof d === 'string' && !/[;\r\n'" ]/.test(d)) : [];
  const resource = domains(csp?.resourceDomains).join(' ');
  const connect = domains(csp?.connectDomains).join(' ');
  const frame = domains(csp?.frameDomains).join(' ');
  const base = domains(csp?.baseUriDomains).join(' ');
  return [
    "default-src 'self' 'unsafe-inline'",
    `script-src 'self' 'unsafe-inline' 'unsafe-eval' blob: data: ${resource}`.trim(),
    `style-src 'self' 'unsafe-inline' blob: data: ${resource}`.trim(),
    `img-src 'self' data: blob: ${resource}`.trim(),
    `font-src 'self' data: blob: ${resource}`.trim(),
    `media-src 'self' data: blob: ${resource}`.trim(),
    `connect-src 'self' ${connect}`.trim(),
    `worker-src 'self' blob: ${resource}`.trim(),
    frame ? `frame-src ${frame}` : "frame-src 'none'",
    "object-src 'none'",
    base ? `base-uri ${base}` : "base-uri 'none'",
  ].join('; ');
}
const SANDBOX_PAGE = readFileSync(resolve(here, 'sandbox.html'), 'utf8');
let sandboxPolicies = 0;
const sandboxServer = createServer((request, response) => {
  const url = new URL(request.url ?? '/', 'http://127.0.0.1');
  if (url.pathname !== '/sandbox.html') {
    response.writeHead(404).end();
    return;
  }
  let csp;
  try {
    csp = JSON.parse(url.searchParams.get('csp') ?? 'null') ?? undefined;
  } catch {
    csp = undefined;
  }
  sandboxPolicies++;
  response.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'content-security-policy': sandboxPolicy(csp),
    'cache-control': 'no-cache, no-store, must-revalidate',
  });
  response.end(SANDBOX_PAGE);
});

/** The tool each view is checked with, its arguments and a text its render must show. */
const SAMPLES = {
  'ui://agentkit-mcp/capabilities': ['server_info', {}, 'agentkit-mcp'],
  'ui://agentkit-mcp/connections': ['mcp_list_servers', {}, 'Connected MCP servers'],
  'ui://agentkit-mcp/tool-review': ['mcp_search_tools', { query: 'record' }, 'record_note'],
  'ui://agentkit-mcp/operations': ['observability_get_overview', {}, 'Operational status'],
  'ui://agentkit-mcp/approvals': ['observability_list_approvals', {}, 'record_note'],
  'ui://agentkit-mcp/attention': ['observability_get_health_snapshot', {}, 'your functions'],
  'ui://agentkit-mcp/usage': ['observability_get_usage', {}, 'Top tools'],
  'ui://agentkit-mcp/artifacts': ['artifact_list', {}, 'notes.txt'],
};

/** The JSON a gateway tool returns as its first text content. */
const answer = (result) => JSON.parse(result.content?.find((c) => c.type === 'text')?.text ?? '{}');

let browser;
let agent;
let gateway;
const { issuer, mint, close: closeIssuer } = await startIssuer();
/** Stops everything this run started, once, whether it ends normally, fails or is interrupted. */
let cleaning;
const cleanup = () => {
  cleaning ??= (async () => {
    await agent?.close().catch(() => undefined);
    await browser?.close().catch(() => undefined);
    await gateway?.stop().catch(() => undefined);
    closeIssuer();
    upstreamServer.close();
    hostServer.close();
    sandboxServer.close();
  })();
  return cleaning;
};
// An interrupt skips the `finally` below, so it runs the same cleanup before exiting.
for (const [signal, code] of [
  ['SIGINT', 130],
  ['SIGTERM', 143],
]) {
  process.once(signal, () => {
    console.error(`${signal}: stopping the gateway and the loopback servers`);
    cleanup().finally(() => process.exit(code));
  });
}
try {
  const upstreamUrl = `${await listen(upstreamServer)}/mcp`;
  const hostUrl = `${await listen(hostServer)}/host`;
  const sandboxUrl = `${await listen(sandboxServer)}/sandbox.html`;
  gateway = await startGateway({ port, issuer, env: { UPSTREAM_ALLOW_PRIVATE_NETWORKS: 'true' } });
  const { origin, resource } = gateway;
  console.log(`host bridge: @modelcontextprotocol/ext-apps ${extAppsVersion} (AppBridge, PostMessageTransport)`);

  // The person, signed in on the console client, connects the upstream and later decides.
  const manager = mint(resource, 'mcp:manage', { clientId: 'console' });
  const restCall = async (method, path, body) => {
    const res = await fetch(`${origin}/api/v1${path}`, {
      method,
      headers: { authorization: `Bearer ${manager}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, json: await res.json().catch(() => null) };
  };
  const added = await restCall('POST', '/connections', { name: 'notes', url: upstreamUrl });
  check(added.status === 201, `the person connects a loopback upstream (HTTP ${added.status})`);
  // An account runs calls without asking by default (ADR 0050), so the person puts this tool on "ask".
  const connectionId = added.json?.connection?.id ?? added.json?.id;
  const asked = await restCall('PUT', '/permissions/overrides', { connectionId, tool: 'record_note', mode: 'ask' });
  check(asked.status === 200, `the person asks to approve record_note first (HTTP ${asked.status})`);

  // The agent, on its own client, declares MCP Apps.
  agent = await connectAppsClient(resource, mint(resource, 'mcp:discover mcp:invoke observability:read skills:read'));
  check(agent.getNegotiatedProtocolVersion() === '2026-07-28', 'the agent negotiated the 2026-07-28 era');
  check(APPS in (agent.getServerCapabilities()?.extensions ?? {}), 'the gateway advertises MCP Apps');
  const upload = await agent.callTool({
    name: 'artifact_create_upload',
    arguments: { filename: 'notes.txt', mimeType: 'text/plain', size: 3 },
  });
  check(!upload.isError, 'an artifact is reserved for the artifacts view');

  const heldCall = { server: 'notes', tool: 'record_note', arguments: { text: 'reference host check' } };
  const held = answer(await agent.callTool({ name: 'mcp_call_tool', arguments: heldCall }));
  check(held.status === 'approval_required' && typeof held.approvalUrl === 'string', 'the upstream call is held');
  check(upstreamCalls.length === 0, 'a held call does not reach the upstream');

  const { tools } = await agent.listTools();
  const linked = new Map();
  for (const tool of tools) {
    const uri = tool._meta?.ui?.resourceUri;
    if (uri) linked.set(uri, [...(linked.get(uri) ?? []), tool.name]);
  }
  check(
    [...linked.keys()].sort().join() ===
      Object.keys(SAMPLES)
        .filter((uri) => !UNLINKED_VIEWS.includes(uri))
        .sort()
        .join(),
    `every view is linked (${linked.size})`,
  );

  browser = await chromium.launch();
  const page = await browser.newPage();
  const pageErrors = [];
  const cspErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('console', (message) => {
    if (message.type() !== 'error') return;
    if (/Content Security Policy/i.test(message.text())) cspErrors.push(message.text());
    else pageErrors.push(message.text());
  });
  await page.exposeFunction('__callTool', async (name, args) => agent.callTool({ name, arguments: args ?? {} }));
  await page.goto(hostUrl);
  await page.waitForFunction(() => typeof window.__mount === 'function');

  const events = () => page.evaluate(() => window.__events);
  const proxyFrame = () => page.frames().find((frame) => frame.parentFrame() === page.mainFrame());
  const viewFrame = () => {
    const proxy = proxyFrame();
    return proxy && page.frames().find((frame) => frame.parentFrame() === proxy);
  };
  const viewText = async () =>
    (await viewFrame()
      ?.evaluate(() => document.getElementById('app')?.textContent ?? '')
      .catch(() => '')) ?? '';

  /** Reads a view as basic-host's getUiResource does: one content, the app MIME type, HTML and `_meta.ui`. */
  async function readView(uri) {
    const read = await agent.readResource({ uri });
    const content = read.contents?.[0];
    check(
      read.contents?.length === 1 && content?.mimeType === RESOURCE_MIME_TYPE,
      `${uri}: one ${RESOURCE_MIME_TYPE} content`,
    );
    const html = 'blob' in content ? Buffer.from(content.blob, 'base64').toString('utf8') : content.text;
    return { html, csp: content._meta?.ui?.csp, permissions: content._meta?.ui?.permissions };
  }

  /** Frames a view and starts it without waiting, so a view that never initializes cannot hang the check. */
  async function mount(view, toolInput, toolResult, theme = 'light') {
    cspErrors.length = 0;
    await page.evaluate(
      (args) => {
        window.__mounted = window.__mount(args).then(
          () => 'ok',
          (error) => `error: ${error?.message ?? error}`,
        );
      },
      { sandboxUrl, ...view, toolInput, toolResult, theme },
    );
  }
  const mounted = () => waitFor(async () => (await events()).some((e) => e.type === 'result-sent'), 'the bridge');

  for (const [uri, [tool, args, shows]] of Object.entries(SAMPLES)) {
    const view = await readView(uri);
    const title = JSON.parse(/var TITLE = ("(?:[^"\\]|\\.)*");/.exec(view.html)?.[1] ?? '""');
    const appTools = JSON.parse(/var APP_TOOLS = (\[[^\]]*\]);/.exec(view.html)?.[1] ?? '[]');
    const result = await agent.callTool({ name: tool, arguments: args });
    check(!result.isError, `${uri}: ${tool} answers`);
    await mount(view, args, result);
    await mounted();
    const init = (await events()).find((e) => e.type === 'initialized');
    check(
      init?.app?.name === title && init.app.version === '1',
      `${uri}: the official AppBridge completed ui/initialize with "${init?.app?.name}"`,
    );
    await waitFor(async () => (await viewText()).includes('Show details'), `${uri} to render`);
    const frame = viewFrame();
    const height = async () => (await events()).findLast((e) => e.type === 'size-changed')?.height;
    const pending = uri.endsWith('/approvals');
    await checkDisclosure({ uri, frame, height, check, pending });
    await waitFor(async () => (await viewText()).includes(shows), `${uri} to show "${shows}"`);
    check(true, `${uri}: renders the real ${tool} result sent by AppBridge.sendToolResult`);
    if (uri.endsWith('/capabilities')) {
      check(
        (await frame.locator('#ak-details[role="region"]').count()) === 1,
        `${uri}: its long details scroll as a region`,
      );
      await checkRewrap({ uri, page, frame, height, check });
    }
    check(
      (await frame.evaluate(() => window.origin)) === new URL(sandboxUrl).origin,
      `${uri}: the view runs in the sandbox proxy's origin, apart from the host`,
    );
    await waitFor(
      async () => (await events()).some((e) => e.type === 'size-changed' && e.height > 0),
      `${uri} to report its size`,
    );
    check(true, `${uri}: the bridge received ui/notifications/size-changed`);
    check(!(await events()).some((e) => e.type === 'tools/call'), `${uri}: rendering called no tool`);

    await page.evaluate(() => window.__setTheme('dark'));
    await waitFor(
      async () => (await frame.evaluate(() => document.documentElement.getAttribute('data-theme'))) === 'dark',
      `${uri} to follow the host theme`,
    );
    check(true, `${uri}: follows a host-context-changed theme`);

    const drill = frame.locator('button:not(.primary):not(.toggle):visible').first();
    if (await drill.count()) {
      await drill.focus();
      await drill.press('Enter');
      const call = await waitFor(
        async () => (await events()).find((e) => e.type === 'tools/call'),
        `${uri} drill-down to reach the bridge`,
      );
      check(appTools.includes(call.name), `${uri}: a keyboard drill-down calls only the view's own ${call.name}`);
      await waitFor(async () => !(await viewText()).startsWith('Loading'), `${uri} to render the drill-down`);
      const after = await viewText();
      const drilled = (await height()) ?? 0;
      check(
        drilled <= MAX_OPENED_HEIGHT,
        `${uri}: the drill-down result is ${drilled} px, at most ${MAX_OPENED_HEIGHT}`,
      );
      check(
        !after.includes('cannot show') && !after.includes('did not run'),
        `${uri}: the drill-down result round-trips through the bridge and renders`,
      );
    }

    const teardown = await page.evaluate(() => window.__teardown());
    check(teardown && Object.keys(teardown).length === 0, `${uri}: answers ui/resource-teardown with {}`);
    const bridgeErrors = (await events()).filter((e) => e.type === 'error');
    check(
      bridgeErrors.length === 0,
      `${uri}: no bridge error (${bridgeErrors.map((e) => e.message).join('; ') || 'none'})`,
    );
    check(cspErrors.length === 0, `${uri}: no CSP violation (${cspErrors.join('; ') || 'none'})`);
  }
  check(
    sandboxPolicies >= Object.keys(SAMPLES).length,
    'each view ran under a sandbox policy built from its _meta.ui.csp',
  );

  // --- The approval round trip: card, hand-off, a decision outside the view, then the evidence. ---
  const approvalsView = await readView('ui://agentkit-mcp/approvals');
  const pending = await agent.callTool({ name: 'observability_list_approvals', arguments: {} });
  const card = pending.structuredContent?.items?.find((item) => item.id === held.approvalId);
  check(
    card?.status === 'pending' && card.approvalUrl === held.approvalUrl && card.target?.tool === 'record_note',
    'the held call is a pending card naming its exact target and approval page',
  );
  await mount(approvalsView, {}, pending);
  await mounted();
  await waitFor(async () => (await viewText()).includes('record_note'), 'the pending card');
  await viewFrame().locator('button.primary').first().click();
  const opened = await waitFor(
    async () => (await events()).find((e) => e.type === 'open-link'),
    'ui/open-link at the bridge',
  );
  check(opened.url === held.approvalUrl, 'the decide button asks the host to open the exact approval page');
  await waitFor(async () => (await viewText()).includes('Opened the page'), 'the opened notice');
  check(true, 'the view reports the page as opened once the host opened it');

  await page.evaluate(() => {
    window.__openLinks = 'refuse';
  });
  await viewFrame().locator('button.primary').first().click();
  await waitFor(
    async () => (await events()).filter((e) => e.type === 'open-link').length === 2,
    'the second ui/open-link',
  );
  await waitFor(async () => (await viewText()).includes('did not open the page'), 'the refused notice', 3_000).catch(
    () => undefined,
  );
  const refusedText = await viewText();
  check(
    refusedText.includes('did not open the page') && refusedText.includes(held.approvalUrl),
    'a host that refuses the link ({ isError: true }) gets no false success: the view shows the address',
  );
  check(!(await events()).some((e) => e.type === 'tools/call'), 'handing off decided nothing and called no tool');
  check(upstreamCalls.length === 0, 'the view did not release the held call');
  await page.evaluate(() => {
    window.__openLinks = 'open';
  });

  // The person decides on the trusted surface (the approval page's own REST call), not in the view.
  const decided = await restCall('POST', `/approvals/${held.approvalId}/decision`, { decision: 'approved' });
  check(decided.status === 200, `the person approves outside the view (HTTP ${decided.status})`);
  const ran = await agent.callTool({
    name: 'mcp_call_tool',
    arguments: { ...heldCall, approvalId: held.approvalId },
  });
  check(
    !ran.isError && upstreamCalls.length === 1 && upstreamCalls[0].arguments?.text === heldCall.arguments.text,
    'the approved exact call runs once at the upstream',
  );
  // The gateway keeps the approved call's answer (ADR 0053): a repeat reads it and sends nothing.
  const repeat = await agent.callTool({
    name: 'mcp_call_tool',
    arguments: { ...heldCall, approvalId: held.approvalId },
  });
  check(
    !repeat.isError && JSON.stringify(repeat.content) === JSON.stringify(ran.content) && upstreamCalls.length === 1,
    'a repeat of the approved call gets the kept answer and is not sent again',
  );

  const all = await agent.callTool({ name: 'observability_list_approvals', arguments: { status: 'all' } });
  await mount(approvalsView, { status: 'all' }, all);
  await mounted();
  await waitFor(async () => (await viewText()).includes('none waiting on this page'), 'the compact list');
  await viewFrame().locator('button.toggle').click();
  await waitFor(async () => (await viewText()).includes('consumed'), 'the consumed card');
  check(
    !(await viewText()).includes('Review and decide'),
    'the used approval renders as consumed, with no hand-off left',
  );
  await viewFrame().getByRole('button', { name: 'Details', exact: true }).first().click();
  const details = await waitFor(
    async () => (await events()).find((e) => e.type === 'tools/call' && e.name === 'observability_get_approval'),
    'the Details drill-down',
  );
  check(details.arguments.id === held.approvalId, 'Details reads that one approval through the bridge');
  await waitFor(async () => (await viewText()).startsWith('Approval'), 'the single approval');
  const single = await viewText();
  check(single.includes(held.approvalId) && single.includes('consumed'), 'the evidence: the approval is consumed');

  // A view whose script no longer matches its pinned digest must not run, whatever the host allows.
  const tampered = { ...approvalsView, html: approvalsView.html.replace('var TITLE = ', 'var TITLE =  ') };
  await mount(tampered, {}, pending);
  await waitFor(async () => (await events()).some((e) => e.type === 'proxy-ready'), 'the proxy for the tampered view');
  await new Promise((done) => setTimeout(done, 750));
  check(
    cspErrors.length > 0 && !(await events()).some((e) => e.type === 'initialized') && (await viewText()) === '',
    'a tampered view script is refused under the proxy and view policies together',
  );
  cspErrors.length = 0;

  // A host without MCP Apps: no view links, no view documents, the same structured results.
  const plain = new Client(
    { name: 'apps-unsupported-host', version: '1.0.0' },
    { versionNegotiation: { mode: 'auto' } },
  );
  await plain.connect(
    new StreamableHTTPClientTransport(new URL(resource), {
      requestInit: { headers: { Authorization: `Bearer ${mint(resource, 'mcp:discover observability:read')}` } },
    }),
  );
  try {
    const plainTools = (await plain.listTools()).tools;
    check(!plainTools.some((t) => t._meta?.ui), 'an unsupported host sees no view link');
    const refused = await plain.readResource({ uri: 'ui://agentkit-mcp/approvals' }).then(
      () => false,
      () => true,
    );
    check(refused, 'an unsupported host cannot read a view document');
    const fallback = await plain.callTool({ name: 'observability_list_approvals', arguments: { status: 'all' } });
    check(
      fallback.structuredContent?.items?.some((item) => item.id === held.approvalId),
      'an unsupported host gets the same structured approval result',
    );
  } finally {
    await plain.close().catch(() => undefined);
  }

  check(pageErrors.length === 0, `no page error (${pageErrors.join('; ') || 'none'})`);
} catch (error) {
  failures.push(error instanceof Error ? error.message : String(error));
} finally {
  await cleanup();
}

if (failures.length > 0) {
  if (gateway) console.error(gateway.tail());
  for (const failure of failures) console.error(`FAIL ${failure}`);
  process.exit(1);
}
console.log('The MCP Apps reference host check passed');
