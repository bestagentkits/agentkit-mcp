// Browser entry of the MCP Apps reference host check, bundled by `apps-reference-host.mjs` with
// esbuild. It is the host side of the ext-apps basic-host example reduced to what the check drives:
// the official `AppBridge` and `PostMessageTransport` from `@modelcontextprotocol/ext-apps` talk to the
// view through a sandbox proxy on another origin. `window.__mount` frames one view the way basic-host's
// `initializeApp` does (proxy ready, connect, sandbox-resource-ready, wait for `initialized`, tool input,
// tool result). A view's `tools/call` goes to `window.__callTool`, which the check exposes and relays
// to the gateway with its own MCP client; basic-host would forward it with an in-browser MCP client.
// Every bridge event is recorded in `window.__events` for the check to read.
import { AppBridge, PostMessageTransport, SANDBOX_PROXY_READY_METHOD } from '@modelcontextprotocol/ext-apps/app-bridge';

const HOST_INFO = { name: 'agentkit-mcp reference host check', version: '1.0.0' };
const HOST_STYLE_VARIABLES = { '--color-background-primary': '#fdfdfd', '--font-sans': 'system-ui, sans-serif' };

const events = [];
window.__events = events;
/** What the host answers a view's `ui/open-link`: `open` succeeds, `refuse` reports `isError`. */
window.__openLinks = 'open';
let bridge = null;

function record(type, detail = {}) {
  events.push({ type, ...detail });
}

window.__mount = async ({ sandboxUrl, html, csp, permissions, toolInput, toolResult, theme }) => {
  if (bridge) {
    await bridge.close().catch(() => undefined);
    bridge = null;
  }
  events.length = 0;
  const slot = document.getElementById('slot');
  slot.textContent = '';
  const frame = document.createElement('iframe');
  frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms');
  frame.setAttribute('title', 'MCP App');
  frame.style.width = '390px';
  frame.style.height = '720px';
  const ready = new Promise((resolve) => {
    const onMessage = (event) => {
      if (event.source === frame.contentWindow && event.data?.method === SANDBOX_PROXY_READY_METHOD) {
        window.removeEventListener('message', onMessage);
        resolve();
      }
    };
    window.addEventListener('message', onMessage);
  });
  const url = new URL(sandboxUrl);
  if (csp) url.searchParams.set('csp', JSON.stringify(csp));
  frame.src = url.toString();
  slot.appendChild(frame);
  await ready;
  record('proxy-ready');

  const next = new AppBridge(
    null,
    HOST_INFO,
    { openLinks: {}, serverTools: {}, logging: {} },
    {
      hostContext: {
        theme,
        platform: 'web',
        styles: { variables: HOST_STYLE_VARIABLES },
        containerDimensions: { maxHeight: 6000 },
        displayMode: 'inline',
        availableDisplayModes: ['inline'],
      },
    },
  );
  bridge = next;
  next.onerror = (error) => record('error', { message: String(error?.message ?? error) });
  next.oncalltool = async (params) => {
    record('tools/call', { name: params.name, arguments: params.arguments ?? {} });
    return window.__callTool(params.name, params.arguments ?? {});
  };
  next.onopenlink = async (params) => {
    record('open-link', { url: params.url, answer: window.__openLinks });
    return window.__openLinks === 'refuse' ? { isError: true } : {};
  };
  next.onsizechange = (params) => {
    // The frame follows the height the view reports, as a host's does.
    if (params.height) frame.style.height = `${params.height}px`;
    record('size-changed', params);
  };
  next.onmessage = async (params) => {
    record('message', params);
    return {};
  };
  const initialized = new Promise((resolve) => next.addEventListener('initialized', () => resolve()));
  await next.connect(new PostMessageTransport(frame.contentWindow, frame.contentWindow));
  await next.sendSandboxResourceReady({ html, csp, permissions });
  await initialized;
  record('initialized', { app: next.getAppVersion() ?? null, capabilities: next.getAppCapabilities() ?? null });
  await next.sendToolInput({ arguments: toolInput });
  await next.sendToolResult(toolResult);
  record('result-sent');
};

/** Changes the host theme, as a host does when the person switches it. */
window.__setTheme = async (theme) => {
  await bridge.sendHostContextChange({ theme });
};

/** Asks the view to tear down; resolves with the view's answer. */
window.__teardown = async () => bridge.teardownResource({});
