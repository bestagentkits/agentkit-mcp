import { hasScope, SCOPES } from '../auth/scopes.js';
import type { Principal } from '../auth/verifier.js';
import { OVERVIEW_ATTENTION } from '../observability/views.js';
import type { AppDocumentSpec } from './app-document.js';
import { SWARM_RUN_VIEW } from './swarm-run-view.js';

/**
 * The gateway-owned MCP Apps views. Each is a read-only rendering of the `structuredContent` its
 * linked tools already return; the document carries no data of its own, so reading it reveals
 * nothing beyond the view's code. A view is served to a caller only when {@link AppView.allowed}
 * holds and at least one of the tools it renders is registered for the caller on this request (which is
 * where module, flag and scope gates already decided). Drill-down buttons call only the view's
 * `appTools`, all read-only, and each call is authorized again by the tool itself.
 */

/** The `ui://` authority every gateway-owned view lives under. */
export const APP_URI_PREFIX = 'ui://agentkit-mcp/';

export interface AppView extends AppDocumentSpec {
  uri: string;
  /** Resource name, unique among the gateway's resources. */
  name: string;
  description: string;
  /**
   * Tools whose results this view renders, and on whose registration it is served. They carry
   * `_meta.ui.resourceUri` for a negotiating client, unless {@link AppView.linksTools} is false.
   */
  tools: readonly string[];
  /**
   * False for a view no tool links, because a model calls its tools as steps and a host opens a frame
   * per call (ADR 0024). The document stays readable for a host whose cached tool list names it.
   */
  linksTools?: false;
  /** The server-side scope gate for reading the view, on top of a linked tool being registered. */
  allowed: (principal: Principal | undefined) => boolean;
}

const signedIn = (principal: Principal | undefined): principal is Principal => principal !== undefined;

const CAPABILITIES_SUMMARY = `
  if (Array.isArray(data.modules)) {
    var on = data.modules.filter(function (m) { return m.enabled; }).length;
    var tools = data.capabilities && data.capabilities.tools;
    return ui.text(data.name) + ' v' + ui.text(data.version) + ': ' + ui.plural(on, 'module') + ' on' +
      (Array.isArray(tools) ? ', ' + ui.plural(tools.length, 'tool') : '');
  }
  var skills = Array.isArray(data.skills) ? data.skills : data.results;
  if (!Array.isArray(skills)) throw new Error('unknown result');
  return 'Skills: ' + skills.length + (skills === data.results ? ' found' : ' you can read');
`;

const CAPABILITIES_RENDER = `
  if (Array.isArray(data.modules)) {
    ui.root.appendChild(ui.el('p', 'Environment ' + ui.text(data.environment) + ' - auth ' + ui.text(data.authMode), 'muted'));
    if (data.principal) {
      ui.root.appendChild(ui.el('h2', 'Your access (' + ui.text(data.principal.kind) + ')'));
      ui.root.appendChild(ui.chips(data.principal.scopes));
    }
    ui.root.appendChild(ui.el('h2', 'Modules'));
    ui.root.appendChild(ui.table(['Module', 'Enabled', 'Status'], data.modules.map(function (m) {
      return [m.id, m.enabled ? 'yes' : 'no', m.status];
    })));
    var caps = data.capabilities || {};
    if (Array.isArray(caps.extensions)) {
      ui.root.appendChild(ui.el('h2', 'Extensions'));
      ui.root.appendChild(ui.table(['Extension', 'Stage', 'Served', 'Without it'], caps.extensions.map(function (x) {
        return [x.id, x.stage, x.enabled ? (x.protocolVersions || []).join(', ') : 'no', x.degradesTo];
      })));
    }
    if (Array.isArray(caps.tools)) {
      ui.root.appendChild(ui.el('h2', 'Tools (' + caps.tools.length + ')'));
      ui.root.appendChild(ui.table(['Tool', 'Module', 'Scopes'], caps.tools.map(function (t) {
        return [t.name, t.module, (t.scopes || []).join(' ')];
      })));
    }
    ui.root.appendChild(ui.el('p', ''));
    ui.root.appendChild(ui.button('Browse skills', 'skills_list_available', {}));
    return;
  }
  var skills = Array.isArray(data.skills) ? data.skills : data.results;
  ui.root.appendChild(ui.table(['Skill', 'Description', 'Files', 'URI'], skills.map(function (s) {
    return [s.name, s.description, s.files < 0 ? 'dynamic' : s.files, s.uri];
  })));
`;

const CONNECTIONS_SUMMARY = `
  if (Array.isArray(data.servers)) {
    var off = data.servers.filter(function (s) { return s.status !== 'connected'; }).length;
    return 'Connected MCP servers: ' + data.servers.length + (off ? ', ' + off + (off === 1 ? ' needs' : ' need') + ' attention' : '');
  }
  if (!data.health) throw new Error('unknown result');
  return 'Health of ' + ui.text(data.server) + ': ' + ui.text(data.health.status);
`;

const CONNECTIONS_RENDER = `
  if (Array.isArray(data.servers)) {
    if (data.servers.length === 0) { ui.root.appendChild(ui.el('p', 'No enabled server in your exposure profile.', 'muted')); return; }
    ui.root.appendChild(ui.table(['Server', 'Status', 'Last refreshed', ''], data.servers.map(function (s) {
      return [s.name, s.status, ui.when(s.lastRefreshedAt), ui.button('Diagnose', 'mcp_diagnose', { server: s.name })];
    })));
    return;
  }
  var h = data.health;
  ui.root.appendChild(ui.kv([
    ['Status', h.status], ['Enabled', h.enabled ? 'yes' : 'no'], ['Last success', ui.when(h.lastSuccessAt)],
    ['Last error', ui.when(h.lastErrorAt)], ['Last error code', h.lastErrorCode], ['Last refreshed', ui.when(h.lastRefreshedAt)],
    ['Protocol version', h.negotiatedVersion], ['Authorization', h.auth ? h.auth.type : '']
  ]));
  if (h.hint) ui.root.appendChild(ui.el('p', 'Next step: ' + ui.text(h.hint)));
  ui.root.appendChild(ui.button('All servers', 'mcp_list_servers', {}));
`;

const TOOL_REVIEW_SUMMARY = `
  var rows = Array.isArray(data.tools) ? data.tools : data.results;
  if (Array.isArray(rows)) return 'Tools: ' + rows.length + (typeof data.nextOffset === 'number' ? ' on this page' : '');
  if (!data.inputSchema) throw new Error('unknown result');
  return ui.text(data.server) + ' / ' + ui.text(data.tool) + ': risk ' + ui.text(data.risk) + ', ' + ui.text(data.state);
`;

const TOOL_REVIEW_RENDER = `
  if (Array.isArray(data.tools) || Array.isArray(data.results)) {
    var rows = Array.isArray(data.tools) ? data.tools : data.results;
    ui.root.appendChild(ui.table(['Server', 'Tool', 'Risk', 'State', ''], rows.map(function (t) {
      return [t.server, t.title ? t.tool + ' - ' + t.title : t.tool, t.risk, t.state,
        ui.button('Review', 'mcp_get_tool', { server: t.server, tool: t.tool })];
    })));
    if (typeof data.nextOffset === 'number' && rows.length > 0) {
      ui.root.appendChild(ui.button('Next page', 'mcp_list_tools', { server: rows[0].server, offset: data.nextOffset }));
    }
    return;
  }
  if (data.description) ui.root.appendChild(ui.el('p', data.description));
  ui.root.appendChild(ui.kv([
    ['Risk', data.risk], ['State', data.state], ['Revision', data.revision], ['Fingerprint', data.fingerprint]
  ]));
  var annotations = data.annotations || {};
  var keys = Object.keys(annotations);
  if (keys.length > 0) {
    ui.root.appendChild(ui.el('h2', 'Annotations'));
    ui.root.appendChild(ui.kv(keys.map(function (k) { return [k, annotations[k]]; })));
  }
  var props = data.inputSchema.properties || {};
  var required = Array.isArray(data.inputSchema.required) ? data.inputSchema.required : [];
  ui.root.appendChild(ui.el('h2', 'Arguments'));
  ui.root.appendChild(ui.table(['Name', 'Type', 'Required', 'Description'], Object.keys(props).map(function (k) {
    var p = props[k] || {};
    return [k, ui.text(p.type), required.indexOf(k) >= 0 ? 'yes' : 'no', ui.text(p.description)];
  })));
  ui.root.appendChild(ui.el('h2', 'Input schema'));
  ui.root.appendChild(ui.pre(data.inputSchema));
  if (data.outputSchema) { ui.root.appendChild(ui.el('h2', 'Output schema')); ui.root.appendChild(ui.pre(data.outputSchema)); }
  ui.root.appendChild(ui.button('All tools of ' + ui.text(data.server), 'mcp_list_tools', { server: data.server }));
`;

const OPERATIONS_SUMMARY = `
  var partial = data.partial ? ' (partial)' : '';
  if (data.outcomes) {
    var o = data.outcomes;
    var pending = data.approvals && data.approvals.pending;
    var attention = data.connections && data.connections.attention;
    var off = Array.isArray(attention) ? attention.length : 0;
    // The outcomes count audit records, not only tool calls, and the overview lists a capped number of connections.
    var cap = ${OVERVIEW_ATTENTION};
    return 'Operational status: ' + ui.plural(o.total, 'recorded action') + ', ' + ui.plural(o.error, 'error') +
      (o.denied ? ', ' + o.denied + ' denied' : '') +
      (pending ? ', ' + ui.plural(pending, 'pending approval') : '') +
      (off ? ', ' + (off >= cap ? cap + '+ connections' : ui.plural(off, 'connection')) + ' to check' : '') + partial;
  }
  if (Array.isArray(data.groups)) return 'Error groups: ' + data.groups.length + partial;
  if (!data.record) throw new Error('unknown result');
  return 'Record: ' + ui.text(data.record.action) + ', ' + ui.text(data.record.outcome);
`;

const OPERATIONS_RENDER = `
  var range = data.window ? { since: data.window.since, until: data.window.until } : {};
  function windowLine() {
    if (!data.window) return;
    var note = data.partial ? ' (partial: ' + (data.partialReasons || []).join(', ') + ')' : '';
    ui.root.appendChild(ui.el('p', ui.when(data.window.since) + ' to ' + ui.when(data.window.until) + note, 'muted'));
  }
  function recordRows(items) {
    return items.map(function (r) {
      return [ui.when(r.eventTime), r.action, r.outcome, r.errorCode, ui.button('Open', 'observability_get_log', { id: r.id })];
    });
  }
  if (data.outcomes) {
    windowLine();
    var o = data.outcomes;
    ui.root.appendChild(ui.kv([
      ['Total', o.total], ['Success', o.success], ['Allowed', o.allowed], ['Approval required', o.approval_required],
      ['Denied', o.denied], ['Error', o.error]
    ]));
    var c = data.connections || {};
    ui.root.appendChild(ui.el('h2', 'Connections: ' + ui.text(c.healthy) + ' of ' + ui.text(c.total) + ' healthy'));
    if (Array.isArray(c.attention) && c.attention.length > 0) {
      ui.root.appendChild(ui.table(['Server', 'Status', 'Last error code', 'Last error', 'Refresh failures'], c.attention.map(function (a) {
        return [a.name, a.status, a.lastErrorCode, ui.when(a.lastErrorAt), a.refreshFailures];
      })));
    }
    ui.root.appendChild(ui.el('p', 'Pending approvals: ' + ui.text(data.approvals && data.approvals.pending) +
      ' - failed jobs: ' + ui.text(data.jobs && data.jobs.failed)));
    if (Array.isArray(data.recentErrors) && data.recentErrors.length > 0) {
      ui.root.appendChild(ui.el('h2', 'Latest errors'));
      ui.root.appendChild(ui.table(['When', 'Action', 'Outcome', 'Code', ''], recordRows(data.recentErrors)));
    }
    ui.root.appendChild(ui.button('Error groups', 'observability_list_errors', range));
    return;
  }
  if (Array.isArray(data.groups)) {
    windowLine();
    ui.root.appendChild(ui.table(['Action', 'Outcome', 'Code', 'Count', 'Last seen', ''], data.groups.map(function (g) {
      return [g.action, g.outcome, g.errorCode, g.count, ui.when(g.lastSeen), ui.button('Latest record', 'observability_get_log', { id: g.sampleId })];
    })));
    ui.root.appendChild(ui.button('Overview', 'observability_get_overview', range));
    return;
  }
  var r = data.record;
  ui.root.appendChild(ui.kv([
    ['Record', r.id], ['When', ui.when(r.eventTime)], ['Severity', r.severity], ['Action', r.action], ['Outcome', r.outcome],
    ['Error code', r.errorCode], ['Target', r.target]
  ]));
  ui.root.appendChild(ui.el('h2', 'Details'));
  ui.root.appendChild(ui.pre(r));
  ui.root.appendChild(ui.button('Error groups', 'observability_list_errors', {}));
`;

// A pending approval asks the person to act, so what they need to choose and the hand-off show
// without a click: the summary pins them for the first pending one and the details hold every field.
const APPROVALS_HELPERS = `
function approvalCards(data) {
  var cards = data.approval && typeof data.approval === 'object' ? [data.approval] : data.items;
  if (!Array.isArray(cards)) throw new Error('unknown result');
  return cards;
}
function firstPending(cards) { return cards.filter(function (a) { return a.status === 'pending'; })[0]; }
function approvalNote(ui) { return ui.el('p', 'This view cannot approve or deny.', 'muted'); }
function approvalName(a, ui) {
  var t = a.target || {};
  return ui.text(t.connectionName || t.connectionId) + ' / ' + ui.text(t.tool);
}
function approvalChange(a) {
  var rev = a.revision || {};
  if (rev.current === null || rev.current === undefined) return 'The tool is no longer in the catalog: this approval can no longer be used';
  return rev.boundToCurrent ? '' : 'The tool changed since the request: this approval can no longer be used';
}
function approvalLink(a, ui) {
  return ui.link('Review and decide on the approval page', a.approvalUrl);
}
function approvalCard(a, ui, single, pinned) {
  var tones = { pending: 'warn', approved: 'ok', consumed: 'ok', denied: 'error', expired: 'unknown' };
  var t = a.target || {};
  var box = ui.card(approvalName(a, ui));
  box.appendChild(ui.badge(a.status, tones[a.status]));
  var ann = (a.impact && a.impact.annotations) || {};
  var hints = ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'].filter(function (k) {
    return Object.prototype.hasOwnProperty.call(ann, k);
  }).map(function (k) { return k + ' ' + ui.text(ann[k]); });
  var rev = a.revision || {};
  var revision = approvalChange(a) || ui.text(rev.current) + ', the definition this approval binds';
  var expiry = ui.when(a.expiresAt) + (a.status === 'pending' ? ' (' + ui.remaining(a.expiresAt) + ')' : '');
  box.appendChild(ui.kv([
    ['Approval', a.id],
    ['Connection', ui.text(t.connectionName || 'removed') + ' (' + ui.text(t.connectionId) + ')'],
    ['Tool', ui.text(t.tool) + (t.toolTitle ? ' - ' + ui.text(t.toolTitle) : '')],
    ['Risk', a.impact && a.impact.risk], ['Tool state', a.impact && a.impact.state],
    ['Declared hints', hints.length > 0 ? hints.join(', ') : 'none'],
    ['Current revision', revision],
    ['Tool fingerprint', a.binding && a.binding.fingerprint], ['Arguments digest', a.binding && a.binding.argsDigest],
    ['Requested by client', a.requesterClientId], ['Requested', ui.when(a.createdAt)], ['Expires', expiry],
    ['Decided', ui.when(a.decidedAt)], ['Used', ui.when(a.consumedAt)]
  ]));
  // The pinned approval's hand-off already shows above the details.
  if (a.approvalUrl && !pinned) box.appendChild(approvalLink(a, ui));
  if (!single) box.appendChild(ui.button('Details', 'observability_get_approval', { id: a.id }));
  return box;
}
`;

const APPROVALS_SUMMARY = `
  var cards = approvalCards(data);
  var single = !Array.isArray(data.items);
  var first = firstPending(cards);
  if (first) {
    var waiting = cards.filter(function (a) { return a.status === 'pending'; }).length;
    var more = !single && typeof data.nextOffset === 'number' ? '+' : '';
    var left = ui.remaining(first.expiresAt);
    var facts = ui.el('p');
    facts.appendChild(ui.badge('pending', 'warn'));
    facts.appendChild(ui.el('span', 'Risk ' + ui.text((first.impact && first.impact.risk) || 'unknown') +
      (left === 'passed' ? ' - Expiry passed' : ' - Expires ' + left) +
      (waiting > 1 || more ? ' - 1 of ' + waiting + more + ' waiting' : '')));
    var pinned = [facts];
    if (approvalChange(first)) pinned.push(ui.el('p', approvalChange(first), 'error'));
    if (first.approvalUrl) pinned.push(approvalLink(first, ui));
    pinned.push(approvalNote(ui));
    return { line: approvalName(first, ui), pinned: pinned };
  }
  if (single) return 'Approval ' + ui.text(cards[0].status) + ': ' + approvalName(cards[0], ui);
  // Another filter or a list with a next page cannot say that nothing waits. The page does not say its offset.
  if (data.status === 'pending' && cards.length === 0 && typeof data.nextOffset !== 'number') return 'Approvals: nothing waiting';
  if (data.status === 'pending' || data.status === 'all') return 'Approvals: none waiting on this page';
  return 'Approvals (' + ui.text(data.status) + '): ' + cards.length + ' on this page';
`;

const APPROVALS_RENDER = `
  var cards = approvalCards(data);
  var single = !Array.isArray(data.items);
  var pinned = firstPending(cards);
  if (pinned) ui.root.appendChild(approvalCard(pinned, ui, single, true));
  else ui.root.appendChild(approvalNote(ui));
  if (cards.length === 0) ui.root.appendChild(ui.el('p', 'Nothing here.', 'muted'));
  cards.forEach(function (a) { if (a !== pinned) ui.root.appendChild(approvalCard(a, ui, single)); });
  if (!single && typeof data.nextOffset === 'number') {
    ui.root.appendChild(ui.button('Next page', 'observability_list_approvals', { status: data.status, offset: data.nextOffset }));
  }
  ui.root.appendChild(ui.button('Pending approvals', 'observability_list_approvals', {}));
  ui.root.appendChild(ui.button('All approvals', 'observability_list_approvals', { status: 'all' }));
`;

const ATTENTION_SUMMARY = `
  if (data.functional) {
    var att = data.attention || {};
    return 'Health: your functions are ' + ui.text(data.functional.status) + ', ' + ui.plural(att.open, 'open incident');
  }
  if (Array.isArray(data.items)) {
    // The result does not echo its filters, so an empty list says nothing about the whole inbox.
    var kept = data.truncated ? '; more conditions hold than the inbox keeps' : '';
    if (data.items.length === 0) return 'Attention Inbox: no incidents in this list' + kept;
    return 'Attention Inbox: ' + ui.plural(data.items.length, 'incident') +
      (typeof data.nextCursor === 'string' ? ' on this page' : '') + kept;
  }
  if (!data.incident) throw new Error('unknown result');
  var i = data.incident;
  return ui.text(i.title) + ' (' + ui.text(i.severity) + ', ' + ui.text(i.status) + ')';
`;

const ATTENTION_RENDER = `
  var tones = { healthy: 'ok', degraded: 'warn', failing: 'error', unknown: 'unknown', disabled: 'unknown',
    critical: 'error', warning: 'warn', info: 'unknown', open: 'warn', acknowledged: 'unknown', resolved: 'ok' };
  function signalRows(signals) {
    return Object.keys(signals || {}).map(function (name) {
      var s = signals[name] || {};
      return [name, ui.badge(s.status, tones[s.status]), s.count === undefined ? '' : s.count, ui.when(s.observedAt), s.reason];
    });
  }
  if (data.functional) {
    ui.root.appendChild(ui.el('p', 'Checked ' + ui.when(data.checkedAt) + ' - observed passively; no upstream was contacted', 'muted'));
    ui.root.appendChild(ui.badge('Your functions: ' + ui.text(data.functional.status), tones[data.functional.status]));
    ui.root.appendChild(ui.table(['Signal', 'Status', 'Items', 'Observed', 'Reason'], signalRows(data.functional.signals)));
    ui.root.appendChild(ui.el('h2', 'This gateway'));
    ui.root.appendChild(ui.table(['Signal', 'Status', 'Items', 'Observed', 'Reason'],
      signalRows({ liveness: data.liveness, readiness: data.readiness })));
    var att = data.attention || {};
    ui.root.appendChild(ui.el('p', 'Attention Inbox: ' + ui.text(att.open) + ' open, ' + ui.text(att.acknowledged) + ' acknowledged'));
    ui.root.appendChild(ui.button('Attention Inbox', 'observability_list_incidents', {}));
    return;
  }
  if (Array.isArray(data.items)) {
    if (data.items.length > 0) ui.root.appendChild(ui.table(['Severity', 'Status', 'Incident', 'Resource', 'Last seen', ''], data.items.map(function (i) {
      var r = i.resource || {};
      return [ui.badge(i.severity, tones[i.severity]), ui.badge(i.status, tones[i.status]), i.title,
        ui.text(r.type) + ' ' + ui.text(r.name || r.id), ui.when(i.lastSeenAt), ui.button('Open', 'observability_get_incident', { id: i.id })];
    })));
    if (typeof data.nextCursor === 'string') ui.root.appendChild(ui.button('Next page', 'observability_list_incidents', { cursor: data.nextCursor }));
    ui.root.appendChild(ui.button('Health', 'observability_get_health_snapshot', {}));
    return;
  }
  var i = data.incident;
  var r = i.resource || {};
  ui.root.appendChild(ui.badge(i.severity, tones[i.severity]));
  ui.root.appendChild(ui.badge(i.status, tones[i.status]));
  ui.root.appendChild(ui.el('p', i.summary));
  ui.root.appendChild(ui.kv([
    ['Rule', i.rule], ['Resource', ui.text(r.type) + ' ' + ui.text(r.name || '') + ' (' + ui.text(r.id) + ')'],
    ['First seen', ui.when(i.firstSeenAt)], ['Last seen', ui.when(i.lastSeenAt)], ['Acknowledged', ui.when(i.acknowledgedAt)],
    ['Resolved', ui.when(i.resolvedAt)], ['Reopened', i.reopenCount]
  ]));
  var facts = i.facts || {};
  if (Object.keys(facts).length > 0) {
    ui.root.appendChild(ui.el('h2', 'Facts'));
    ui.root.appendChild(ui.kv(Object.keys(facts).map(function (k) { return [k, facts[k]]; })));
  }
  var step = i.nextStep || {};
  ui.root.appendChild(ui.el('h2', 'Next step'));
  ui.root.appendChild(ui.el('p', step.description));
  if (step.path) ui.root.appendChild(ui.el('p', ui.text(step.method) + ' ' + ui.text(step.path), 'muted'));
  var ev = i.evidence || {};
  ui.root.appendChild(ui.el('h2', 'Evidence'));
  ui.root.appendChild(ui.kv([['Audit records', (ev.auditIds || []).join(', ')], ['Trace', ev.traceId], ['Audit search', ev.logSearch]]));
  ui.root.appendChild(ui.button('Attention Inbox', 'observability_list_incidents', {}));
`;

const USAGE_SUMMARY = `
  var partial = data.partial ? ' (partial)' : '';
  var span = data.window ? new Date(data.window.until).getTime() - new Date(data.window.since).getTime() : NaN;
  var over = isNaN(span) ? '' : ' in ' + (span >= 86400000
    ? ui.plural(Math.round(span / 86400000), 'day') : ui.plural(Math.max(1, Math.round(span / 3600000)), 'hour'));
  if (Array.isArray(data.figures)) {
    var calls = data.figures.filter(function (f) { return f.measure === 'tools.invoke.attempted'; })[0];
    return 'Usage: ' + (calls && typeof calls.value === 'number' ? ui.plural(calls.value, 'call') : 'calls unknown') + over + partial;
  }
  if (!Array.isArray(data.items)) throw new Error('unknown result');
  return 'Usage by tool: ' + ui.plural(data.items.length, 'tool') +
    (typeof data.nextCursor === 'string' ? ' on this page' : '') + over + partial;
`;

const USAGE_RENDER = `
  var range = data.window ? { since: data.window.since, until: data.window.until } : {};
  function head() {
    if (data.window) {
      var note = data.partial ? ' (partial: ' + (data.partialReasons || []).join(', ') + ')' : '';
      ui.root.appendChild(ui.el('p', ui.when(data.window.since) + ' to ' + ui.when(data.window.until) + note, 'muted'));
    }
  }
  function toolRows(items) {
    return items.map(function (t) {
      var name = t.connectionName || (t.connectionId ? 'removed connection' : '');
      return [name, t.tool, t.attempted, t.succeeded, t.toolError + t.failed, t.denied, t.approvalRequired];
    });
  }
  // The report holds every measure of its dictionary; the view names the ones a person asks about.
  // The first three always show, the others only when there is something to report.
  var MEASURES = [
    ['tools.invoke.attempted', 'Tool calls'], ['tools.invoke.succeeded', 'Succeeded'], ['tools.invoke.success_rate', 'Success rate'],
    ['tools.invoke.tool_error', 'Tool errors'], ['tools.invoke.failed', 'Failed'], ['tools.invoke.denied', 'Denied'],
    ['tools.invoke.approval_required', 'Held for approval'], ['tools.invoke.upstream_ms.p50', 'Typical response time'],
    ['tools.invoke.upstream_ms.p95', 'Slow response time (95th percentile)'], ['approvals.approved', 'Approvals approved'],
    ['approvals.denied', 'Approvals denied'], ['jobs.created', 'Background jobs'], ['jobs.failed', 'Background jobs failed'],
    ['artifacts.created', 'Files created'], ['skills.library_changes', 'Skill library changes']
  ];
  function measureValue(f) {
    if (f.value === null) return 'unknown';
    if (f.unit === 'ratio') return Math.round(f.value * 1000) / 10 + '%';
    return f.unit === 'ms' ? f.value + ' ms' : f.value;
  }
  function measureRows(figures) {
    var rows = [];
    MEASURES.forEach(function (entry, index) {
      var f = figures.filter(function (item) { return item.measure === entry[0]; })[0];
      if (!f || (index > 2 && !f.value)) return;
      var partial = f.value !== null && f.coverage && f.coverage.complete === false;
      rows.push([entry[1], partial ? measureValue(f) + ' (partial)' : measureValue(f)]);
    });
    return rows;
  }
  var TOOL_HEADERS = ['Connection', 'Tool', 'Attempts', 'Succeeded', 'Errors', 'Denied', 'Approval'];
  if (Array.isArray(data.figures)) {
    head();
    ui.root.appendChild(ui.table(['Measure', 'Value'], measureRows(data.figures)));
    ui.root.appendChild(ui.el('p', 'Other figures are left out here; ask for them in the chat.', 'muted'));
    var cost = data.cost;
    if (cost && typeof cost === 'object') {
      ui.root.appendChild(ui.el('h2', 'Cost estimate'));
      ui.root.appendChild(ui.el('p', cost.status === 'estimate' && cost.amount !== null
        ? ui.text(cost.amount) + ' ' + ui.text(cost.currency) + ' (rate card ' + ui.text(cost.rateVersion) + ')' + (cost.complete ? '' : ', a lower bound')
        : 'Unknown: ' + ui.text(cost.reason)));
      ui.root.appendChild(ui.el('p', 'An infrastructure estimate from the operator rate card, not a bill. Provider and model cost stay unknown.', 'muted'));
    }
    var tools = data.tools || {};
    ui.root.appendChild(ui.el('h2', 'Top tools (' + ui.text(tools.distinctTools) + ' in the window)'));
    ui.root.appendChild(ui.table(TOOL_HEADERS, toolRows(tools.items || [])));
    if (Array.isArray(data.daily) && data.daily.length > 0) {
      ui.root.appendChild(ui.el('h2', 'By UTC day'));
      ui.root.appendChild(ui.table(['Day', 'Attempts', 'Succeeded', 'Tool errors', 'Failed', 'Denied'], data.daily.map(function (d) {
        return [d.day, d.attempted, d.succeeded, d.toolError, d.failed, d.denied];
      })));
    }
    ui.root.appendChild(ui.button('All tools', 'observability_list_usage_tools', range));
    return;
  }
  head();
  ui.root.appendChild(ui.table(TOOL_HEADERS, toolRows(data.items)));
  if (typeof data.nextCursor === 'string') ui.root.appendChild(ui.button('Next page', 'observability_list_usage_tools', { cursor: data.nextCursor }));
  ui.root.appendChild(ui.button('Usage report', 'observability_get_usage', range));
`;

const ARTIFACTS_SUMMARY = `
  if (Array.isArray(data.artifacts)) return 'Artifacts: ' + ui.text(data.total);
  if (!data.artifact) throw new Error('unknown result');
  return ui.text(data.artifact.filename) + ': ' + ui.text(data.artifact.status);
`;

const ARTIFACTS_HELPERS = `
function size(value) {
  if (typeof value !== 'number') return text(value);
  if (value < 1024) return value + ' B';
  var units = ['KB', 'MB', 'GB'];
  var amount = value / 1024;
  var unit = 0;
  while (amount >= 1024 && unit < units.length - 1) { amount /= 1024; unit++; }
  return (amount < 10 ? amount.toFixed(1) : Math.round(amount)) + ' ' + units[unit];
}
`;

const ARTIFACTS_RENDER = `
  var tones = { ready: 'ok', pending: 'unknown', quarantined: 'error' };
  if (Array.isArray(data.artifacts)) {
    if (data.artifacts.length === 0) ui.root.appendChild(ui.el('p', 'This client has no artifact.', 'muted'));
    else ui.root.appendChild(ui.table(['File', 'Type', 'Size', 'Status', 'Expires', ''], data.artifacts.map(function (a) {
      return [a.filename, a.mimeType, size(a.size), ui.badge(a.status, tones[a.status]), ui.when(a.expiresAt),
        ui.button('Details', 'artifact_get', { artifactId: a.id })];
    })));
    if (typeof data.nextOffset === 'number') ui.root.appendChild(ui.button('Next page', 'artifact_list', { offset: data.nextOffset }));
    return;
  }
  var a = data.artifact;
  ui.root.appendChild(ui.badge(a.status, tones[a.status]));
  ui.root.appendChild(ui.kv([
    ['Id', a.id], ['Type', a.mimeType], ['Size', size(a.size)], ['SHA-256', a.sha256], ['Quarantine reason', a.quarantineReason],
    ['Origin', a.origin], ['Source host', a.sourceHost], ['Connection', a.connectionId], ['Created', ui.when(a.createdAt)],
    ['Finalized', ui.when(a.finalizedAt)], ['Expires', ui.when(a.expiresAt)]
  ]));
  ui.root.appendChild(ui.el('p', 'Downloads are not offered here; ask for one with artifact_get and includeDownload.', 'muted'));
  ui.root.appendChild(ui.button('All artifacts', 'artifact_list', {}));
`;

const SUBSCRIPTIONS_SUMMARY = `
  if (!Array.isArray(data.accounts)) throw new Error('unknown result');
  if (typeof data.maxAgeSeconds !== 'number') return 'Subscription accounts: ' + data.accounts.length;
  var lowest = null;
  data.accounts.forEach(function (u) {
    (u.pools || []).forEach(function (p) {
      (p.windows || []).forEach(function (w) {
        if (typeof w.remainingPercent !== 'number') return;
        // An expired window says little about now, so it counts only when no other window has a number.
        var old = w.freshness === 'expired';
        var held = lowest && lowest.freshness === 'expired';
        if (!lowest || (held && !old) || (held === old && w.remainingPercent < lowest.remainingPercent)) lowest = w;
      });
    });
  });
  var failed = Array.isArray(data.errors) ? data.errors.length : 0;
  return 'Subscription quota: ' + ui.plural(data.accounts.length, 'account') +
    (lowest ? ', lowest ' + lowest.remainingPercent + '% left' + (lowest.freshness === 'fresh' ? '' : ' (' + ui.text(lowest.freshness) + ')')
      : ', remaining unknown') +
    (failed ? ', ' + failed + ' not available' : '');
`;

const SUBSCRIPTIONS_RENDER = `
  var tones = { fresh: 'ok', stale: 'warn', expired: 'error' };
  function local(value) {
    if (!value) return 'unknown';
    var left = ui.remaining(value);
    return left ? ui.when(value) + ' (' + left + ')' : ui.text(value);
  }
  function percent(value) { return typeof value === 'number' ? value + '%' : 'unknown'; }
  function title(a) { return a.alias ? ui.text(a.alias) + ' (' + ui.text(a.provider) + ')' : ui.text(a.provider); }
  if (typeof data.maxAgeSeconds === 'number' && Array.isArray(data.accounts)) {
    ui.root.appendChild(ui.el('p', 'Stored observations only; a window reads stale after ' + data.maxAgeSeconds +
      ' s. Unknown is never zero or unlimited. Resets are in your local time.', 'muted'));
    if (data.accounts.length === 0) ui.root.appendChild(ui.el('p', 'No account is shared with this client.', 'muted'));
    data.accounts.forEach(function (u) {
      var a = u.account || {};
      var card = ui.card(title(a));
      card.appendChild(ui.kv([['Plan', a.plan || 'unknown'], ['Account', a.id]]));
      (u.pools || []).forEach(function (p) {
        card.appendChild(ui.el('h3', 'Group ' + ui.text(p.group) + (p.workspace ? ' - workspace ' + ui.text(p.workspace) : '') +
          ' (' + p.reporters + ' device' + (p.reporters === 1 ? '' : 's') + ')'));
        card.appendChild(ui.table(['Window', 'Remaining', 'Used', 'Resets', 'Freshness', 'Observed'], (p.windows || []).map(function (w) {
          var src = w.provenance || {};
          return [w.kind, percent(w.remainingPercent), percent(w.usedPercent), local(w.resetAt),
            ui.badge(w.freshness, tones[w.freshness]), ui.when(src.observedAt) + ' via ' + ui.text(src.integration)];
        })));
      });
      if ((u.pools || []).length === 0) card.appendChild(ui.el('p', 'No device has reported this account yet.', 'muted'));
      if (u.truncated) card.appendChild(ui.el('p', 'Older observations were left out.', 'muted'));
      card.appendChild(ui.button('Only this account', 'subscription_usage', { accountIds: [a.id] }));
      ui.root.appendChild(card);
    });
    if (Array.isArray(data.errors) && data.errors.length > 0) {
      ui.root.appendChild(ui.el('h2', 'Not available'));
      ui.root.appendChild(ui.table(['Account', 'Error', 'Why'], data.errors.map(function (e) {
        return [e.accountId, e.error, e.message];
      })));
    }
    if (typeof data.nextOffset === 'number') ui.root.appendChild(ui.button('Next page', 'subscription_usage', { offset: data.nextOffset }));
    ui.root.appendChild(ui.button('All accounts', 'subscription_list', {}));
    return;
  }
  if (data.accounts.length === 0) ui.root.appendChild(ui.el('p', 'No account is shared with this client.', 'muted'));
  else ui.root.appendChild(ui.table(['Account', 'Plan', 'Identity', ''], data.accounts.map(function (a) {
    return [title(a), a.plan || 'unknown', a.identity, ui.button('Quota', 'subscription_usage', { accountIds: [a.id] })];
  })));
  if (typeof data.nextOffset === 'number') ui.root.appendChild(ui.button('Next page', 'subscription_list', { offset: data.nextOffset }));
  ui.root.appendChild(ui.button('Quota of every account', 'subscription_usage', {}));
`;

export const APP_VIEWS: readonly AppView[] = [
  {
    uri: `${APP_URI_PREFIX}capabilities`,
    name: 'app_capabilities',
    title: 'Capabilities and skills',
    description:
      'Read-only browser of this gateway: modules, extensions, tools, your scopes and the skills you can read.',
    tools: ['server_info', 'skills_list_available', 'skills_search'],
    linksTools: false,
    appTools: ['skills_list_available'],
    allowed: signedIn,
    summary: CAPABILITIES_SUMMARY,
    render: CAPABILITIES_RENDER,
  },
  {
    uri: `${APP_URI_PREFIX}connections`,
    name: 'app_connections',
    title: 'Connections and health',
    description: 'Read-only view of your connected MCP servers and the health of each one.',
    tools: ['mcp_list_servers', 'mcp_diagnose'],
    linksTools: false,
    appTools: ['mcp_list_servers', 'mcp_diagnose'],
    allowed: (principal) => hasScope(principal, SCOPES.mcpDiscover),
    summary: CONNECTIONS_SUMMARY,
    render: CONNECTIONS_RENDER,
  },
  {
    uri: `${APP_URI_PREFIX}tool-review`,
    name: 'app_tool_review',
    title: 'Tool schema and profile review',
    description:
      'Read-only review of upstream tools: input and output schema, annotations, fingerprint, revision, risk and state.',
    tools: ['mcp_list_tools', 'mcp_search_tools', 'mcp_get_tool'],
    linksTools: false,
    appTools: ['mcp_list_tools', 'mcp_get_tool'],
    allowed: (principal) => hasScope(principal, SCOPES.mcpDiscover),
    summary: TOOL_REVIEW_SUMMARY,
    render: TOOL_REVIEW_RENDER,
  },
  {
    uri: `${APP_URI_PREFIX}operations`,
    name: 'app_operations',
    title: 'Operational status and errors',
    description:
      'Read-only operational status: outcomes, connection health, pending approvals and error groups, with drill-down to records.',
    tools: ['observability_get_overview', 'observability_list_errors', 'observability_get_log'],
    appTools: ['observability_get_overview', 'observability_list_errors', 'observability_get_log'],
    allowed: (principal) => hasScope(principal, SCOPES.observabilityRead),
    summary: OPERATIONS_SUMMARY,
    render: OPERATIONS_RENDER,
  },
  {
    uri: `${APP_URI_PREFIX}approvals`,
    name: 'app_approvals',
    title: 'Pending approvals',
    description:
      'Read-only approval cards: the exact target, impact, current revision and expiry of each approval, with a ' +
      'hand-off to the trusted approval page. The view never approves or denies.',
    tools: ['observability_list_approvals', 'observability_get_approval'],
    appTools: ['observability_list_approvals', 'observability_get_approval'],
    allowed: (principal) => hasScope(principal, SCOPES.observabilityRead),
    helpers: APPROVALS_HELPERS,
    summary: APPROVALS_SUMMARY,
    render: APPROVALS_RENDER,
  },
  {
    uri: `${APP_URI_PREFIX}attention`,
    name: 'app_attention',
    title: 'Health and Attention Inbox',
    description: 'Read-only functional health and your Attention Inbox incidents, with their evidence and next step.',
    tools: ['observability_get_health_snapshot', 'observability_list_incidents', 'observability_get_incident'],
    appTools: ['observability_get_health_snapshot', 'observability_list_incidents', 'observability_get_incident'],
    allowed: (principal) => hasScope(principal, SCOPES.observabilityRead),
    summary: ATTENTION_SUMMARY,
    render: ATTENTION_RENDER,
  },
  {
    uri: `${APP_URI_PREFIX}usage`,
    name: 'app_usage',
    title: 'Usage',
    description: 'Read-only usage report of your own gateway calls, with the per-tool drill-down.',
    tools: ['observability_get_usage', 'observability_list_usage_tools'],
    appTools: ['observability_get_usage', 'observability_list_usage_tools'],
    allowed: (principal) => hasScope(principal, SCOPES.observabilityRead),
    summary: USAGE_SUMMARY,
    render: USAGE_RENDER,
  },
  {
    uri: `${APP_URI_PREFIX}artifacts`,
    name: 'app_artifacts',
    title: 'Artifacts',
    description: 'Read-only list of the artifacts this client created, with the metadata of each. No download.',
    tools: ['artifact_list', 'artifact_get'],
    appTools: ['artifact_list', 'artifact_get'],
    allowed: (principal) => hasScope(principal, SCOPES.mcpDiscover),
    summary: ARTIFACTS_SUMMARY,
    helpers: ARTIFACTS_HELPERS,
    render: ARTIFACTS_RENDER,
  },
  {
    uri: `${APP_URI_PREFIX}subscriptions`,
    name: 'app_subscriptions',
    title: 'Subscription quota',
    description:
      'Read-only quota of the subscription accounts shared with this client: plan, groups, remaining percentage, ' +
      'reset in local time and freshness per window. Never refreshes, connects or disconnects.',
    tools: ['subscription_usage', 'subscription_list'],
    appTools: ['subscription_usage', 'subscription_list'],
    allowed: (principal) => hasScope(principal, SCOPES.subscriptionsRead),
    summary: SUBSCRIPTIONS_SUMMARY,
    render: SUBSCRIPTIONS_RENDER,
  },
  {
    ...SWARM_RUN_VIEW,
    uri: `${APP_URI_PREFIX}swarm-run`,
    name: 'app_swarm_run',
    description: 'Read-only view of a Swarm run: its state, cost, tasks and result. It controls nothing.',
    allowed: (principal) => hasScope(principal, SCOPES.swarmRead),
  },
];

/** The tool that opens each linked view: its first one, which a compact listing keeps for the model. */
export const VIEW_OPENERS: ReadonlySet<string> = new Set(
  APP_VIEWS.filter((view) => view.linksTools !== false).flatMap((view) => view.tools.slice(0, 1)),
);
