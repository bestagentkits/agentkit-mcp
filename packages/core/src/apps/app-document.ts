/**
 * The HTML document every gateway-owned MCP Apps view is served as: one self-contained file with an
 * inline style and an inline script, nothing fetched. The document pins both by SHA-256 in its own
 * Content-Security-Policy, so it runs no other script or style even where the host's policy is
 * looser: `default-src 'none'`, no connections, frames, forms, images, fonts or base URI.
 *
 * The script speaks the view side of the MCP Apps postMessage dialect (`ui/initialize`,
 * `ui/notifications/initialized`, `ui/notifications/tool-result`, `ui/notifications/tool-cancelled`,
 * `ui/resource-teardown`, `ping`, `tools/call` for an explicit drill-down and `ui/open-link` for an
 * explicit hand-off to a trusted page) with the parent window only, answering any other request
 * with JSON-RPC `-32601`. It posts to the parent's origin once the
 * parent's first message names one. It renders with `textContent`
 * and `createElement` alone, never parses markup, never navigates and never calls a tool on its own:
 * it renders the result the host hands it, calls one of the view's listed read-only tools only when
 * the person clicks a drill-down button, and asks the host to open a link only when the person
 * clicks it (an https URL, or http on loopback, without credentials).
 *
 * A result opens compact, since a host opens a frame for every call of a linked tool: the view's
 * `summary` line, whatever it pins because the person must act on it, and a "Show details" button.
 * The view's `render` builds the details on the first opening. The runtime reports the height of its
 * content after every change, and again when a new width rewraps it, so the host's frame shrinks
 * again when the details are closed. The details as a whole are one scroll region of at most 400 px
 * (300 px under pinned content), so no block inside them scrolls on its own.
 */

import { DESIGN_TOKENS_CSS, DESIGN_TOKENS_VERSION } from './design-tokens.js';

/** The MCP Apps revision the view runtime speaks in `ui/initialize`. */
export const APPS_PROTOCOL_REVISION = '2026-01-26';

/** What one view contributes to its document. */
export interface AppDocumentSpec {
  /** The document title. */
  title: string;
  /** Read-only tools the view may call from a drill-down button; the host and gateway still authorize each call. */
  appTools: readonly string[];
  /**
   * The view's `summary(data, ui)` function body as JavaScript source, called with a result's
   * `structuredContent` and the runtime helpers. It returns the one short line a result opens with
   * (the title and the few facts that matter), or `{ line, pinned }` where `pinned` lists nodes shown
   * without a click. It throws on a result the view does not know.
   */
  summary: string;
  /**
   * The `render(data, ui)` function body as JavaScript source for the details, called like `summary`
   * when the person first opens them. It appends to `ui.root` and builds DOM with the helpers only.
   */
  render: string;
  /** Function declarations `summary` and `render` share, as JavaScript source. */
  helpers?: string;
}

/**
 * The view style: the shared design tokens first ({@link DESIGN_TOKENS_CSS}, generated from the web
 * console's `tokens.css`), then the view rules. Each rule reads the host's theme variable when the
 * host sends one (`--color-*`, `--font-*`, `--border-radius-*`) and falls back to the AgentKit token,
 * so a view matches its host where it can and the console everywhere else.
 */
const VIEW_STYLE = `
:root{font-family:var(--font-sans,var(--ak-font-sans));font-size:var(--ak-text-sm);line-height:var(--ak-leading)}
body{margin:0;overflow-wrap:anywhere;padding:var(--ak-space-3);background:var(--color-background-primary,var(--ak-color-bg));color:var(--color-text-primary,var(--ak-color-text))}
h1{font-size:var(--ak-text-md);margin:0 0 var(--ak-space-1)}h2{font-size:var(--ak-text-md);margin:var(--ak-space-4) 0 var(--ak-space-2)}
p{margin:var(--ak-space-1) 0}.muted,td::before{color:var(--color-text-secondary,var(--ak-color-text-muted))}.error{color:var(--color-text-danger,var(--ak-color-error))}
#ak-details{margin-top:var(--ak-space-2);max-height:400px;overflow:auto;position:relative}#ak-details.short{max-height:300px}
table{border-collapse:collapse;width:100%;margin:var(--ak-space-1) 0}
th,td,.w tr{text-align:left;padding:var(--ak-space-1) var(--ak-space-2);border-bottom:1px solid var(--color-border-primary,var(--ak-color-border));vertical-align:top;word-break:break-word}
th{font-weight:600;word-break:normal;overflow-wrap:normal}td{min-width:7ch}td button,td .badge{overflow-wrap:normal;word-break:normal}
@media (max-width:560px){
table.w,table.w tr,table.w td{display:block}
table.w td{display:flex;align-items:baseline;gap:var(--ak-space-2);min-width:0;padding:1px 0;border:0}
table.w td::before{content:attr(data-label);content:attr(data-label) / "";flex:0 0 38%}
table.w td[data-label=""]::before{content:none}
table.w .head,table.w td.blank{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
}
pre{white-space:pre-wrap;word-break:break-word;font-family:var(--font-mono,var(--ak-font-mono));font-size:var(--ak-text-xs);margin:var(--ak-space-1) 0;padding:var(--ak-space-2);background:var(--color-background-secondary,var(--ak-color-surface-muted));border:1px solid var(--color-border-primary,var(--ak-color-border));border-radius:var(--border-radius-md,var(--ak-radius-sm))}
button{font:inherit;padding:2px var(--ak-space-2);margin:2px var(--ak-space-1) 2px 0;border:1px solid var(--color-border-primary,var(--ak-color-border));border-radius:var(--border-radius-md,var(--ak-radius-sm));background:var(--color-background-secondary,var(--ak-color-surface));color:inherit;cursor:pointer}
button.primary{background:var(--ak-color-accent);border-color:var(--ak-color-accent);color:var(--ak-color-accent-text)}
button:disabled{cursor:not-allowed;opacity:.6}
button:focus-visible,#ak-details:focus-visible{outline:var(--ak-focus-width) solid var(--color-ring-primary,var(--ak-color-focus));outline-offset:1px}
.card{margin:var(--ak-space-3) 0;padding:var(--ak-space-3);background:var(--color-background-secondary,var(--ak-color-surface));border:1px solid var(--color-border-primary,var(--ak-color-border));border-radius:var(--border-radius-lg,var(--ak-radius-md))}
.card h2{margin-top:0}
.chips span,.badge{display:inline-block;margin:2px var(--ak-space-1) 2px 0;padding:1px var(--ak-space-2);border:1px solid var(--color-border-primary,var(--ak-color-border));border-radius:9px;font-size:var(--ak-text-xs)}
.tone-ok{color:var(--ak-color-ok);background:var(--ak-color-ok-bg)}.tone-warn{color:var(--ak-color-warn);background:var(--ak-color-warn-bg)}
.tone-error{color:var(--ak-color-error);background:var(--ak-color-error-bg)}.tone-unknown{color:var(--ak-color-unknown);background:var(--ak-color-unknown-bg)}
`;

/** The one inline style of every view document; its SHA-256 is pinned in the view's policy. */
export const APP_STYLE = DESIGN_TOKENS_CSS + VIEW_STYLE;

/**
 * The runtime the view's `summary` and `render` run inside. `ui` gives them: `el(tag, text?, className?)`,
 * `plural(count, one, many?)`, `table(headers, rows)` where a cell is text or a node, `kv(pairs)`,
 * `chips(values)`, `pre(value)`,
 * `button(label, tool, args)` for a drill-down, `link(label, url)` that asks the host to open a
 * trusted page, `card(title?)`, `badge(text, tone)` with tone `ok`, `warn`, `error` or `unknown`,
 * `text(value)`, `when(iso)` (local date and time) and `remaining(iso)`.
 */
const RUNTIME = `
(function () {
  'use strict';
  var root = document.getElementById('app');
  var host = window.parent;
  var nextId = 1;
  var pending = {};
  var MAX_ROWS = 200;
  // The details of the result shown: the one block that scrolls once it is long.
  var panel = null;
  // The last size reported. A held view keeps its frame, whatever its content does, until resize().
  var reported = '';
  var held = true;
  var CANNOT = 'This view cannot show this result.';
  // The host's locale and time zone, when it names them; otherwise the browser's.
  var locale;
  var zone;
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
  function plural(count, one, many) { return text(count) + ' ' + (count === 1 ? one : many || one + 's'); }
  function append(parent, child) {
    parent.appendChild(child && typeof child === 'object' && child.nodeType ? child : el('span', child));
  }
  function role(node, name) { node.setAttribute('role', name); return node; }
  function table(headers, rows) {
    // Four columns or more stack into labelled rows on a narrow frame. The roles keep the table's
    // meaning for a screen reader once the style stops laying it out as one.
    var t = role(el('table', null, headers.length > 3 ? 'w' : ''), 'table');
    var head = role(el('tr', null, 'head'), 'row');
    headers.forEach(function (h) {
      var th = role(el('th', h), 'columnheader');
      th.scope = 'col';
      head.appendChild(th);
    });
    t.appendChild(head);
    rows.slice(0, MAX_ROWS).forEach(function (row) {
      var tr = role(el('tr'), 'row');
      row.forEach(function (cell, column) {
        var blank = cell === null || cell === undefined || cell === '';
        var td = role(el('td', null, blank ? 'blank' : ''), 'cell');
        td.setAttribute('data-label', text(headers[column]));
        append(td, cell);
        tr.appendChild(td);
      });
      t.appendChild(tr);
    });
    if (rows.length > MAX_ROWS) {
      var more = role(el('tr'), 'row');
      var cell = role(el('td', (rows.length - MAX_ROWS) + ' more not shown', 'muted'), 'cell');
      cell.colSpan = headers.length;
      cell.setAttribute('data-label', '');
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
  function badge(value, tone) { return el('span', value, 'badge tone-' + (tone || 'unknown')); }
  function card(title) {
    var box = el('section', null, 'card');
    if (title !== undefined) box.appendChild(el('h2', title));
    return box;
  }
  function pre(value) {
    return el('pre', typeof value === 'string' ? value : JSON.stringify(value, null, 2).slice(0, 20000));
  }
  function when(value) {
    if (value === null || value === undefined || value === '') return '';
    var d = new Date(typeof value === 'number' ? value : String(value));
    if (isNaN(d.getTime())) return text(value);
    var options = { dateStyle: 'medium', timeStyle: 'short' };
    if (zone) options.timeZone = zone;
    // A locale the browser refuses must not cost the host's time zone, so each is dropped on its own.
    try { return d.toLocaleString(locale, options); } catch (badLocale) {}
    try { return d.toLocaleString(undefined, options); } catch (badZone) {}
    delete options.timeZone;
    return d.toLocaleString(undefined, options);
  }
  function remaining(value) {
    var ms = new Date(String(value)).getTime() - Date.now();
    if (isNaN(ms)) return '';
    if (ms <= 0) return 'passed';
    var minutes = Math.ceil(ms / 60000);
    return minutes < 120 ? 'in ' + minutes + ' min' : 'in ' + Math.round(minutes / 60) + ' h';
  }
  function clear() { panel = null; while (root.firstChild) root.removeChild(root.firstChild); }
  // A quiet status keeps the frame's height, for a state that is about to be replaced.
  function status(message, className, quiet) {
    clear();
    var line = root.appendChild(el('p', message, className || 'muted'));
    if (quiet) held = true;
    else resize();
    return line;
  }
  // The drill-down's button is gone with the result it sat in, so focus moves to what replaced it.
  function focusStatus(message, className) {
    var line = status(message, className);
    line.tabIndex = -1;
    line.focus();
  }
  function resize() {
    held = false;
    // Details that overflow are reachable by keyboard and have a name; short ones add no tab stop.
    if (panel && (panel.scrollHeight > panel.clientHeight || panel.scrollWidth > panel.clientWidth)) {
      panel.tabIndex = 0;
      panel.setAttribute('role', 'region');
      panel.setAttribute('aria-label', 'Details');
    } else if (panel) {
      panel.removeAttribute('tabindex');
      panel.removeAttribute('role');
      panel.removeAttribute('aria-label');
    }
    // The content's height, not the document's: that one never gets smaller than the frame.
    var size = {
      // The frame's own width, scrollbar included: a host that applies it must not narrow the frame.
      width: Math.ceil(window.innerWidth),
      height: Math.ceil(document.body.getBoundingClientRect().height)
    };
    // Only a changed size is sent, so a host that resizes the frame in answer starts no loop.
    var next = size.width + 'x' + size.height;
    if (next === reported) return;
    reported = next;
    notify('ui/notifications/size-changed', size);
  }
  function errorText(result) {
    try {
      var first = (result.content || []).filter(function (c) { return c && c.type === 'text'; })[0];
      var body = first ? JSON.parse(first.text) : null;
      if (body && body.error) return text(body.error.code) + ': ' + text(body.error.message);
    } catch (ignored) { /* not the gateway's error envelope */ }
    return 'The tool reported an error.';
  }
  // The compact result: its line, what it pins and the button that opens and closes the details.
  function present(data, open) {
    clear();
    var head = summary(data, ui);
    if (typeof head === 'string') head = { line: head };
    var details = el('div', null, head.pinned ? 'short' : '');
    details.id = 'ak-details';
    // Opening details is the person's own action, so their content is not announced as a whole.
    details.setAttribute('aria-live', 'off');
    var toggle = el('button', '', 'toggle');
    toggle.type = 'button';
    toggle.setAttribute('aria-controls', details.id);
    toggle.setAttribute('aria-live', 'off');
    var built = false;
    function set(value) {
      open = value;
      if (open && !built) {
        built = true;
        ui.root = details;
        try { render(data, ui); } catch (failure) { details.appendChild(el('p', CANNOT, 'error')); }
        ui.root = root;
      }
      details.hidden = !open;
      toggle.textContent = open ? 'Hide details' : 'Show details';
      toggle.setAttribute('aria-expanded', String(open));
      resize();
    }
    toggle.addEventListener('click', function () { set(!open); });
    root.appendChild(el('h1', head.line));
    (head.pinned || []).forEach(function (node) { root.appendChild(node); });
    root.appendChild(toggle);
    root.appendChild(details);
    panel = details;
    set(open);
    return toggle;
  }
  // open is true for a drill-down the person clicked: its result stays open and takes the focus. A
  // result the host sends on its own never moves the focus.
  function show(result, open) {
    var say = open ? focusStatus : status;
    if (!result || typeof result !== 'object') { say('No result to show.'); return; }
    if (result.isError) { say(errorText(result), 'error'); return; }
    var data = result.structuredContent;
    if (!data || typeof data !== 'object') { say('This result has no structured data to show.'); return; }
    var toggle;
    try { toggle = present(data, open); } catch (failure) { say(CANNOT, 'error'); return; }
    if (open) toggle.focus();
  }
  function button(label, tool, args) {
    var b = el('button', label);
    b.type = 'button';
    b.addEventListener('click', function () {
      if (APP_TOOLS.indexOf(tool) < 0) return;
      status('Loading ' + tool + '...', 'muted', true);
      request('tools/call', { name: tool, arguments: args || {} }).then(function (result) { show(result, true); }, function () {
        focusStatus('The host did not run ' + tool + '.', 'error');
      });
    });
    return b;
  }
  // Only an https URL, or http on loopback, without credentials; anything else is not offered.
  function safeLink(value) {
    if (typeof value !== 'string' || value.length > 2048) return null;
    var url;
    try { url = new URL(value); } catch (invalid) { return null; }
    if (url.username || url.password) return null;
    var loopback = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]';
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) return null;
    return url.toString();
  }
  // Asks the host to open a trusted page (ui/open-link); the view itself never navigates. The page
  // decides; this button only hands the person over to it.
  function link(label, url) {
    var b = el('button', label, 'primary');
    b.type = 'button';
    var page = safeLink(url);
    if (!page) {
      // Say why, rather than leave a dead button: the gateway's approval page address is not https.
      b = el('button', label + ' (unavailable: the approval page address must use https)', 'primary');
      b.type = 'button';
      b.disabled = true;
      return b;
    }
    function refused() {
      root.appendChild(el('p', 'The host did not open the page. Open this address yourself: ' + page, 'error'));
      resize();
    }
    b.addEventListener('click', function () {
      // A host refuses either with a JSON-RPC error or with a result that sets isError (for example
      // under its link policy); only a result without isError means the page opened.
      request('ui/open-link', { url: page }).then(function (result) {
        if (result && result.isError) { refused(); return; }
        root.appendChild(el('p', 'Opened the page in your browser. Decide there, then come back.', 'muted'));
        resize();
      }, refused);
    });
    return b;
  }
  var ui = {
    el: el, plural: plural, table: table, kv: kv, chips: chips, pre: pre, button: button, link: link, card: card, badge: badge,
    text: text, when: when, remaining: remaining, root: root
  };
  function applyContext(context) {
    if (context && typeof context.locale === 'string') locale = context.locale;
    if (context && typeof context.timeZone === 'string') zone = context.timeZone;
    var theme = context && context.theme;
    if (theme === 'light' || theme === 'dark') document.documentElement.setAttribute('data-theme', theme);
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
      if (m.method === 'ui/notifications/tool-result') show(m.params, false);
      else if (m.method === 'ui/notifications/tool-cancelled') status('The tool call was cancelled.');
      else if (m.method === 'ui/notifications/host-context-changed') applyContext(m.params);
      return;
    }
    if (m.method === 'ui/resource-teardown' || m.method === 'ping') send({ jsonrpc: '2.0', id: m.id, result: {} });
    else send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Method not found' } });
  });
  // A new width rewraps the content, so the host hears the new height.
  if (typeof window.ResizeObserver === 'function') {
    new window.ResizeObserver(function () { if (!held) resize(); }).observe(document.body);
  }
  status('Waiting for the tool result...', 'muted', true);
  request('ui/initialize', {
    protocolVersion: '${APPS_PROTOCOL_REVISION}',
    appInfo: { name: TITLE, version: '1' },
    appCapabilities: {}
  }).then(function (result) {
    applyContext(result && result.hostContext);
    notify('ui/notifications/initialized');
    resize();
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

/** The inline script of a view: its constants, its `summary` and `render` and the shared runtime. */
export function appScript(spec: AppDocumentSpec): string {
  // JSON is valid JavaScript for these literals; `<` is escaped so no value can close the script element.
  const literal = (value: unknown) => JSON.stringify(value).replace(/</g, '\\u003c');
  // Comment lines and indentation are dropped to keep each document small; no literal spans lines.
  const compact = (source: string) => source.replace(/^\s*\/\/.*$/gm, '').replace(/^\s+/gm, '');
  return compact(
    [
      `var TITLE = ${literal(spec.title)};`,
      `var APP_TOOLS = ${literal(spec.appTools)};`,
      spec.helpers ?? '',
      `function summary(data, ui) {${spec.summary}}`,
      `function render(data, ui) {${spec.render}}`,
      RUNTIME,
    ].join('\n'),
  );
}

/** The view's Content-Security-Policy, pinning its one script and one style by digest. */
export async function appContentSecurityPolicy(script: string): Promise<string> {
  const [scriptHash, styleHash] = await Promise.all([sha256Base64(script), sha256Base64(APP_STYLE)]);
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
    `<meta name="ak-design-tokens" content="${DESIGN_TOKENS_VERSION}">`,
    `<title>${escapeHtml(spec.title)}</title>`,
    `<style>${APP_STYLE}</style>`,
    '</head>',
    '<body>',
    '<main id="app" aria-live="polite"></main>',
    `<script>${script}</script>`,
    '</body>',
    '</html>',
  ].join('\n');
}
