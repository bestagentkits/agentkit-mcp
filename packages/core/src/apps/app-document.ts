/**
 * The HTML document every gateway-owned MCP Apps view is served as: one self-contained file with an
 * inline style and an inline script, nothing fetched. The document pins both by SHA-256 in its own
 * Content-Security-Policy, so it runs no other script or style even where the host's policy is
 * looser: `default-src 'none'`, no connections, frames, forms, images, fonts or base URI.
 *
 * The script speaks the view side of the MCP Apps postMessage dialect (`ui/initialize`,
 * `ui/notifications/initialized`, `ui/notifications/tool-result`, `ui/notifications/tool-cancelled`,
 * `ui/resource-teardown`, `ping`, and `tools/call` for an explicit drill-down) with the parent window
 * only, answering any other request with JSON-RPC `-32601`. It posts to the parent's origin once the
 * parent's first message names one. It renders with `textContent`
 * and `createElement` alone, never parses markup, never navigates and never calls a tool on its own:
 * it renders the result the host hands it, and calls one of the view's listed read-only tools only
 * when the person clicks a drill-down button.
 */

/** The MCP Apps revision the view runtime speaks in `ui/initialize`. */
export const APPS_PROTOCOL_REVISION = '2026-01-26';

/** What one view contributes to its document. */
export interface AppDocumentSpec {
  /** The document title. */
  title: string;
  /** Read-only tools the view may call from a drill-down button; the host and gateway still authorize each call. */
  appTools: readonly string[];
  /**
   * The view's `render(data, ui)` function body as JavaScript source, called with a result's
   * `structuredContent` and the runtime helpers. It builds DOM with the helpers only.
   */
  render: string;
}

const STYLE = `
:root{color-scheme:light dark;font-family:var(--font-sans,system-ui,sans-serif);font-size:14px;line-height:1.45}
body{margin:0;padding:12px;background:var(--color-background-primary,Canvas);color:var(--color-text-primary,CanvasText)}
h1{font-size:1.15em;margin:0 0 8px}h2{font-size:1em;margin:14px 0 6px}
p{margin:4px 0}.muted{opacity:.72}.error{color:#b42318}
table{border-collapse:collapse;width:100%;margin:4px 0}
th,td{text-align:left;padding:4px 6px;border-bottom:1px solid var(--color-border-primary,#8884);vertical-align:top;word-break:break-word}
th{font-weight:600}
pre{white-space:pre-wrap;word-break:break-word;font-family:var(--font-mono,ui-monospace,monospace);font-size:12px;margin:4px 0;padding:6px;border:1px solid var(--color-border-primary,#8884);border-radius:var(--border-radius-md,4px);max-height:320px;overflow:auto}
button{font:inherit;padding:2px 8px;border:1px solid var(--color-border-primary,#8886);border-radius:var(--border-radius-md,4px);background:transparent;color:inherit;cursor:pointer}
button:focus-visible{outline:2px solid var(--color-ring-primary,Highlight)}
.chips span{display:inline-block;margin:2px 4px 2px 0;padding:1px 6px;border:1px solid var(--color-border-primary,#8884);border-radius:9px;font-size:12px}
`;

/**
 * The runtime the view's `render` runs inside. `ui` gives it: `el(tag, text?, className?)`,
 * `table(headers, rows)` where a cell is text or a node, `kv(pairs)`, `chips(values)`, `pre(value)`,
 * `button(label, tool, args)` for a drill-down, `text(value)` and `when(iso)`.
 */
const RUNTIME = `
(function () {
  'use strict';
  var root = document.getElementById('app');
  var host = window.parent;
  var nextId = 1;
  var pending = {};
  var MAX_ROWS = 200;
  // The parent's origin, once its first valid message names one; '*' only until then, or when the
  // origin is opaque ('null'), since the target window is fixed as the parent either way.
  var target = '*';
  function send(message) { host.postMessage(message, target); }
  function request(method, params) {
    var id = nextId++;
    return new Promise(function (resolve, reject) {
      pending[id] = { resolve: resolve, reject: reject };
      send({ jsonrpc: '2.0', id: id, method: method, params: params });
    });
  }
  function notify(method, params) { send({ jsonrpc: '2.0', method: method, params: params || {} }); }
  function text(value) {
    if (value === null || value === undefined) return '';
    if (typeof value === 'object') return JSON.stringify(value);
    return String(value);
  }
  function el(tag, content, className) {
    var node = document.createElement(tag);
    if (content !== undefined && content !== null) node.textContent = text(content);
    if (className) node.className = className;
    return node;
  }
  function append(parent, child) {
    parent.appendChild(child && typeof child === 'object' && child.nodeType ? child : el('span', child));
  }
  function table(headers, rows) {
    var t = el('table');
    var head = el('tr');
    headers.forEach(function (h) { head.appendChild(el('th', h)); });
    t.appendChild(head);
    rows.slice(0, MAX_ROWS).forEach(function (row) {
      var tr = el('tr');
      row.forEach(function (cell) { var td = el('td'); append(td, cell); tr.appendChild(td); });
      t.appendChild(tr);
    });
    if (rows.length > MAX_ROWS) {
      var more = el('tr');
      var cell = el('td', (rows.length - MAX_ROWS) + ' more not shown', 'muted');
      cell.colSpan = headers.length;
      more.appendChild(cell);
      t.appendChild(more);
    }
    return t;
  }
  function kv(pairs) { return table(['Field', 'Value'], pairs.map(function (p) { return [p[0], text(p[1])]; })); }
  function chips(values) {
    var box = el('div', null, 'chips');
    (values || []).forEach(function (v) { box.appendChild(el('span', v)); });
    return box;
  }
  function pre(value) { return el('pre', typeof value === 'string' ? value : JSON.stringify(value, null, 2).slice(0, 20000)); }
  function when(value) {
    if (value === null || value === undefined || value === '') return '';
    var d = new Date(typeof value === 'number' ? value : String(value));
    return isNaN(d.getTime()) ? text(value) : d.toISOString().replace('.000Z', 'Z');
  }
  function clear() { while (root.firstChild) root.removeChild(root.firstChild); }
  function status(message, className) { clear(); root.appendChild(el('p', message, className || 'muted')); }
  function resize() {
    notify('ui/notifications/size-changed', {
      width: document.documentElement.scrollWidth,
      height: document.documentElement.scrollHeight
    });
  }
  function errorText(result) {
    try {
      var first = (result.content || []).filter(function (c) { return c && c.type === 'text'; })[0];
      var body = first ? JSON.parse(first.text) : null;
      if (body && body.error) return text(body.error.code) + ': ' + text(body.error.message);
    } catch (ignored) { /* not the gateway's error envelope */ }
    return 'The tool reported an error.';
  }
  function show(result) {
    if (!result || typeof result !== 'object') { status('No result to show.'); return; }
    if (result.isError) { status(errorText(result), 'error'); resize(); return; }
    var data = result.structuredContent;
    if (!data || typeof data !== 'object') { status('This result has no structured data to show.'); return; }
    clear();
    try { render(data, ui); } catch (failure) { status('This view cannot show this result.', 'error'); }
    resize();
  }
  function button(label, tool, args) {
    var b = el('button', label);
    b.type = 'button';
    b.addEventListener('click', function () {
      if (APP_TOOLS.indexOf(tool) < 0) return;
      status('Loading ' + tool + '...');
      request('tools/call', { name: tool, arguments: args || {} }).then(show, function () {
        status('The host did not run ' + tool + '.', 'error');
      });
    });
    return b;
  }
  var ui = { el: el, table: table, kv: kv, chips: chips, pre: pre, button: button, text: text, when: when, root: root };
  function applyTheme(context) {
    var vars = context && context.styles && context.styles.variables;
    if (!vars || typeof vars !== 'object') return;
    Object.keys(vars).forEach(function (key) {
      var value = vars[key];
      if (/^--[a-z0-9-]{1,64}$/.test(key) && typeof value === 'string' && value.length <= 200 && value.indexOf('url(') < 0) {
        document.documentElement.style.setProperty(key, value);
      }
    });
  }
  window.addEventListener('message', function (event) {
    if (event.source !== host) return;
    var m = event.data;
    if (!m || typeof m !== 'object' || m.jsonrpc !== '2.0') return;
    if (target === '*' && typeof event.origin === 'string' && event.origin !== '' && event.origin !== 'null') {
      target = event.origin;
    }
    if (m.method === undefined && m.id !== undefined && pending[m.id]) {
      var waiter = pending[m.id];
      delete pending[m.id];
      if (m.error) waiter.reject(m.error); else waiter.resolve(m.result);
      return;
    }
    if (typeof m.method !== 'string') return;
    if (m.id === undefined || m.id === null) {
      if (m.method === 'ui/notifications/tool-result') show(m.params);
      else if (m.method === 'ui/notifications/tool-cancelled') { status('The tool call was cancelled.'); resize(); }
      else if (m.method === 'ui/notifications/host-context-changed') applyTheme(m.params);
      return;
    }
    if (m.method === 'ui/resource-teardown' || m.method === 'ping') send({ jsonrpc: '2.0', id: m.id, result: {} });
    else send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Method not found' } });
  });
  status('Waiting for the tool result...');
  request('ui/initialize', {
    protocolVersion: '${APPS_PROTOCOL_REVISION}',
    appInfo: { name: TITLE, version: '1' },
    appCapabilities: {}
  }).then(function (result) {
    applyTheme(result && result.hostContext);
    notify('ui/notifications/initialized');
  }, function () { status('This host did not start the view.', 'error'); });
})();
`;

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

async function sha256Base64(value: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)));
  return btoa(String.fromCharCode(...digest));
}

/** The inline script of a view: its constants, its `render` and the shared runtime. */
export function appScript(spec: AppDocumentSpec): string {
  // JSON is valid JavaScript for these literals; `<` is escaped so no value can close the script element.
  const literal = (value: unknown) => JSON.stringify(value).replace(/</g, '\\u003c');
  return [
    `var TITLE = ${literal(spec.title)};`,
    `var APP_TOOLS = ${literal(spec.appTools)};`,
    `function render(data, ui) {${spec.render}}`,
    RUNTIME,
  ].join('\n');
}

/** The view's Content-Security-Policy, pinning its one script and one style by digest. */
export async function appContentSecurityPolicy(script: string): Promise<string> {
  const [scriptHash, styleHash] = await Promise.all([sha256Base64(script), sha256Base64(STYLE)]);
  return [
    "default-src 'none'",
    `script-src 'sha256-${scriptHash}'`,
    `style-src 'sha256-${styleHash}'`,
    "img-src 'none'",
    "font-src 'none'",
    "connect-src 'none'",
    "frame-src 'none'",
    "child-src 'none'",
    "object-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
  ].join('; ');
}

/** The complete HTML document of a view. */
export async function appDocument(spec: AppDocumentSpec): Promise<string> {
  const script = appScript(spec);
  if (script.includes('</script')) throw new Error('a view script may not contain a closing script tag');
  const policy = await appContentSecurityPolicy(script);
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${escapeHtml(policy)}">`,
    '<meta name="referrer" content="no-referrer">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(spec.title)}</title>`,
    `<style>${STYLE}</style>`,
    '</head>',
    '<body>',
    '<main id="app" aria-live="polite"></main>',
    `<script>${script}</script>`,
    '</body>',
    '</html>',
  ].join('\n');
}
