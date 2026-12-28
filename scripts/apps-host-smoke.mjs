#!/usr/bin/env node
// Real-browser check of the gateway-owned MCP Apps views: starts a local Node gateway with MCP Apps on,
// reads every view a declaring 2026-07-28 client is linked to, plus the views no tool links, and renders
// each one in headless Chromium, at a phone's width, inside a sandboxed iframe (`sandbox="allow-scripts"`, so the view runs at an opaque origin
// apart from the host) of a minimal fake host page written for this check. The fake host answers
// `ui/initialize`, sends the linked tool's real result, relays a drill-down `tools/call` to the gateway
// and records `ui/open-link`. It applies the height the view reports to the frame, so it can
// assert the compact opening and the "Show details" disclosure both ways. The check fails on any Content-Security-Policy violation, page error or
// missing render, and proves the policy is enforced with a tampered document that must be refused.
// It needs a built Node adapter (`pnpm --filter @agentkit-mcp/node build`) and the `playwright`
// package with Chromium already installed; it is not part of `pnpm test`.
// Usage: node scripts/apps-host-smoke.mjs   (APPS_SMOKE_PORT picks the gateway port, default 8797)
import { createServer } from 'node:http';
import {
  APPS,
  checkDisclosure,
  checkRewrap,
  checks,
  connectAppsClient,
  listen,
  requirePrerequisites,
  startGateway,
  startIssuer,
  UNLINKED_VIEWS,
  waitFor,
} from './lib/apps-gateway.mjs';

const chromium = requirePrerequisites();
const port = Number(process.env.APPS_SMOKE_PORT ?? 8797);
const resource = `http://127.0.0.1:${port}/mcp`;
const { issuer, mint: mintFor, close: closeIssuer } = await startIssuer();

// The fake host: one page that frames a view in a sandboxed iframe and speaks the host side of the
// MCP Apps postMessage dialect. It is served from its own loopback origin, apart from the gateway.
const HOST_PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><link rel="icon" href="data:,"><title>Fake MCP Apps host</title></head>
<body><div id="slot"></div><script>
window.__log = [];
// Set by the width check: this host applies the reported width too.
window.__applyWidth = false;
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
  frame.style.width = '390px';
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
  if (m.method === 'ui/notifications/size-changed') {
    frame.style.height = m.params.height + 'px';
    if (window.__applyWidth) frame.style.width = m.params.width + 'px';
  }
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
const hostUrl = `${await listen(hostServer)}/host`;

const { failures, check } = checks();

/** The tool each view is checked with, its arguments and a text its render must show. */
const SAMPLES = {
  'ui://agentkit-mcp/capabilities': ['server_info', {}, 'agentkit-mcp'],
  'ui://agentkit-mcp/connections': ['mcp_list_servers', {}, 'Connected MCP servers'],
  'ui://agentkit-mcp/tool-review': ['mcp_search_tools', { query: 'search' }, 'Tools: '],
  'ui://agentkit-mcp/operations': ['observability_get_overview', {}, 'Operational status'],
  'ui://agentkit-mcp/approvals': ['observability_list_approvals', { status: 'all' }, 'cannot approve or deny'],
  'ui://agentkit-mcp/attention': ['observability_get_health_snapshot', {}, 'your functions'],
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
      target: {
        connectionId: 'conn',
        connectionName: 'example',
        tool: 'create_issue_with_a_long_unbroken_upstream_tool_name_for_the_tracker',
        toolTitle: 'Create an issue',
      },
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
let gateway;
try {
  gateway = await startGateway({ port, issuer });
  client = await connectAppsClient(
    resource,
    mintFor(resource, 'mcp:discover mcp:invoke observability:read skills:read'),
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
    [...linked.keys()].sort().join() ===
      Object.keys(SAMPLES)
        .filter((uri) => !UNLINKED_VIEWS.includes(uri))
        .sort()
        .join(),
    `only the views a person asks for are linked (${[...linked.keys()].join(', ')})`,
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
  const focused = () =>
    viewFrame().evaluate(() => {
      const node = document.activeElement;
      return { tag: node.tagName, className: node.className, tabIndex: node.tabIndex, text: node.textContent };
    });
  /** Nothing in the document or in its details is wider than its box. */
  const fits = () =>
    viewFrame().evaluate(() =>
      [document.documentElement, document.getElementById('ak-details')].every(
        (node) => node.scrollWidth <= node.clientWidth,
      ),
    );

  const viewFrame = () => page.frames().find((frame) => frame.parentFrame() === page.mainFrame());
  const hostLog = () => page.evaluate(() => window.__log);
  const viewText = async () => (await viewFrame()?.evaluate(() => document.getElementById('app')?.textContent)) ?? '';

  async function open(html, result, theme = 'light') {
    cspConsole.length = 0;
    await page.evaluate(([h, r, t]) => window.__start(h, r, t), [html, result, theme]);
    // Chromium can leave Playwright's frame.url() empty for an opaque sandboxed srcdoc.
    // Wait for the new document's static root, even when CSP must stop its script.
    await page.frameLocator('iframe').locator('main#app').waitFor({ state: 'attached', timeout: 10_000 });
    if (!(await viewFrame().evaluate(() => location.href === 'about:srcdoc')))
      throw new Error('Unexpected view document');
  }

  for (const [uri, [tool, args, shows]] of Object.entries(SAMPLES)) {
    const read = await client.readResource({ uri });
    const html = read.contents[0]?.text ?? '';
    const appTools = JSON.parse(/var APP_TOOLS = (\[[^\]]*\]);/.exec(html)?.[1] ?? '[]');
    const result = await client.callTool({ name: tool, arguments: args });
    check(!result.isError, `${uri}: ${tool} answers`);
    await open(html, result, uri.endsWith('/approvals') ? 'dark' : 'light');
    await waitFor(async () => (await viewText()).includes('Show details'), `${uri} to render`);
    const frame = viewFrame();
    const height = async () =>
      (await hostLog()).findLast((m) => m.method === 'ui/notifications/size-changed')?.params.height;
    await checkDisclosure({ uri, frame, height, check });
    await waitFor(async () => (await viewText()).includes(shows), `${uri} to show "${shows}"`);
    check(true, `${uri}: renders the real ${tool} result in a sandboxed frame`);
    if (uri.endsWith('/capabilities')) {
      check(
        (await frame.locator('#ak-details[role="region"]').count()) === 1,
        `${uri}: its long details scroll as a region`,
      );
      await checkRewrap({ uri, page, frame, height, check });
    }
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
    // Opened again from the host alone, so no earlier click of this check holds the focus.
    await open(html, result, uri.endsWith('/approvals') ? 'dark' : 'light');
    await waitFor(async () => (await viewText()).includes('Show details'), `${uri} to render again`);
    check((await focused()).tag === 'BODY', `${uri}: the result the host sends takes no focus`);
    await viewFrame().locator('button.toggle').click();

    // A drill-down: focus the first drill-down button with the keyboard and press Enter.
    const drill = viewFrame().locator('button:not(.primary):not(.toggle):visible').first();
    if (await drill.count()) {
      await drill.focus();
      await drill.press('Enter');
      const call = await waitFor(async () => (await hostLog()).find((m) => m.method === 'tools/call'), 'a drill-down');
      check(appTools.includes(call.params.name), `${uri}: a drill-down calls only the view's own ${call.params.name}`);
      await waitFor(async () => !(await viewText()).startsWith('Loading'), `${uri} to render the drill-down`);
      check(!(await viewText()).includes('cannot show'), `${uri}: the drill-down result renders`);
      check((await focused()).className === 'toggle', `${uri}: the drill-down result takes the focus on its toggle`);
    }

    const violations = (await viewFrame().evaluate(() => window.__violations ?? null)) ?? ['not observed'];
    check(
      violations.length === 0 && cspConsole.length === 0,
      `${uri}: no CSP violation (${[...violations, ...cspConsole].join('; ') || 'none'})`,
    );
  }

  // A drill-down that fails or that the host refuses leaves the focus on the line that says so.
  const connectionsHtml = (await client.readResource({ uri: 'ui://agentkit-mcp/connections' })).contents[0].text;
  const servers = { content: [], structuredContent: { servers: [{ name: 'gone', status: 'error' }] } };
  for (const [what, shows] of [
    ['missing', 'server_not_found'],
    ['refused', 'The host did not run mcp_diagnose.'],
  ]) {
    await open(connectionsHtml, servers);
    await waitFor(async () => (await viewText()).includes('Show details'), 'the server list');
    if (what === 'refused') {
      await page.evaluate(() => {
        window.__callTool = () => Promise.reject(new Error('refused'));
      });
    }
    await viewFrame().locator('button.toggle').click();
    await viewFrame().getByRole('button', { name: 'Diagnose' }).press('Enter');
    await waitFor(async () => (await viewText()).includes(shows), shows);
    const at = await focused();
    check(
      at.tag === 'P' && at.tabIndex === -1 && at.text.includes(shows),
      `a ${what} drill-down focuses the line that says so`,
    );
  }

  // A long unbroken file name wraps instead of pushing the frame sideways.
  const artifactsHtml = (await client.readResource({ uri: 'ui://agentkit-mcp/artifacts' })).contents[0].text;
  await open(artifactsHtml, {
    content: [],
    structuredContent: { artifact: { id: 'a', filename: `${'quarterly_report_'.repeat(8)}.txt`, status: 'ready' } },
  });
  await waitFor(async () => (await viewText()).includes('Show details'), 'the long file name');
  check(await fits(), 'a long file name does not overflow sideways, closed');
  await viewFrame().locator('button.toggle').click();
  check(await fits(), 'a long file name does not overflow sideways, open');

  // The approval hand-off: the decide button asks the host to open the trusted page and calls nothing.
  const approvalsHtml = (await client.readResource({ uri: 'ui://agentkit-mcp/approvals' })).contents[0].text;
  await open(approvalsHtml, { content: [], structuredContent: PENDING_CARD });
  await waitFor(async () => (await viewText()).includes('create_issue'), 'the pending card');
  await checkDisclosure({
    uri: 'the pending approval',
    frame: viewFrame(),
    height: async () => (await hostLog()).findLast((m) => m.method === 'ui/notifications/size-changed')?.params.height,
    check,
    pending: true,
  });
  check(await fits(), 'a long tool name does not overflow sideways, open');
  await viewFrame().locator('button.toggle').click();
  check(await fits(), 'a long tool name does not overflow sideways, closed');
  check(
    await viewFrame().locator('button.primary').first().isVisible(),
    'a pending approval shows its approval-page button without a click',
  );
  check(
    (await viewFrame().locator('button.toggle').getAttribute('aria-expanded')) === 'false',
    'its details stay closed',
  );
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

  // With classic scrollbars, in a host that applies width and height, toggling keeps the frame's width.
  const classic = await chromium.launch({ ignoreDefaultArgs: ['--hide-scrollbars'] });
  try {
    const wide = await classic.newPage();
    await wide.goto(hostUrl);
    await wide.evaluate(
      ([h, r]) => {
        window.__applyWidth = true;
        window.__start(h, r, 'light');
        document.querySelector('iframe').style.height = '80px';
      },
      [approvalsHtml, { content: [], structuredContent: PENDING_CARD }],
    );
    const view = () => wide.frames().find((frame) => frame.parentFrame() === wide.mainFrame());
    await waitFor(async () => (await view()?.locator('button.toggle').count()) === 1, 'the classic-scrollbar view');
    check(
      (await view().evaluate(() => {
        const probe = document.body.appendChild(document.createElement('div'));
        probe.style.cssText = 'width:100px;height:100px;overflow:scroll';
        const bar = probe.offsetWidth - probe.clientWidth;
        probe.remove();
        return bar;
      })) > 0,
      'the width check runs with classic scrollbars',
    );
    for (let i = 0; i < 8; i++) {
      await view().locator('button.toggle').click();
      await new Promise((done) => setTimeout(done, 150));
    }
    const widths = await wide.evaluate(() =>
      window.__log.filter((m) => m.method === 'ui/notifications/size-changed').map((m) => m.params.width),
    );
    const applied = await wide.evaluate(() => document.querySelector('iframe').style.width);
    check(
      applied === '390px' && widths.length > 1 && widths.every((width) => width === 390),
      `toggling eight times keeps the frame ${applied} wide (reported ${[...new Set(widths)].join(', ')})`,
    );
  } finally {
    await classic.close();
  }

  check(pageErrors.length === 0, `no page error (${pageErrors.join('; ') || 'none'})`);
} catch (error) {
  failures.push(error instanceof Error ? error.message : String(error));
} finally {
  await client?.close().catch(() => undefined);
  await browser?.close().catch(() => undefined);
  await gateway?.stop();
  closeIssuer();
  hostServer.close();
}

if (failures.length > 0) {
  if (gateway) console.error(gateway.tail());
  for (const failure of failures) console.error(`FAIL ${failure}`);
  process.exit(1);
}
console.log('The MCP Apps host check passed');
