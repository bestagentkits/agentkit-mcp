import { hasScope, SCOPES } from '../auth/scopes.js';
import type { Principal } from '../auth/verifier.js';
import type { AppDocumentSpec } from './app-document.js';

/**
 * The gateway-owned MCP Apps views. Each is a read-only rendering of the `structuredContent` its
 * linked tools already return; the document carries no data of its own, so reading it reveals
 * nothing beyond the view's code. A view is served to a caller only when {@link AppView.allowed}
 * holds and at least one of its linked tools is registered for the caller on this request (which is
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
  /** Tools whose results this view renders; they carry `_meta.ui.resourceUri` for a negotiating client. */
  tools: readonly string[];
  /** The server-side scope gate for reading the view, on top of a linked tool being registered. */
  allowed: (principal: Principal | undefined) => boolean;
}

const signedIn = (principal: Principal | undefined): principal is Principal => principal !== undefined;

const CAPABILITIES_RENDER = `
  if (Array.isArray(data.modules)) {
    ui.root.appendChild(ui.el('h1', ui.text(data.name) + ' ' + ui.text(data.version)));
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
  if (!Array.isArray(skills)) throw new Error('unknown result');
  ui.root.appendChild(ui.el('h1', 'Skills (' + skills.length + ')'));
  ui.root.appendChild(ui.table(['Skill', 'Description', 'Files', 'URI'], skills.map(function (s) {
    return [s.name, s.description, s.files < 0 ? 'dynamic' : s.files, s.uri];
  })));
`;

const CONNECTIONS_RENDER = `
  if (Array.isArray(data.servers)) {
    ui.root.appendChild(ui.el('h1', 'Connected MCP servers (' + data.servers.length + ')'));
    if (data.servers.length === 0) { ui.root.appendChild(ui.el('p', 'No enabled server in your exposure profile.', 'muted')); return; }
    ui.root.appendChild(ui.table(['Server', 'Status', 'Last refreshed', ''], data.servers.map(function (s) {
      return [s.name, s.status, ui.when(s.lastRefreshedAt), ui.button('Diagnose', 'mcp_diagnose', { server: s.name })];
    })));
    return;
  }
  if (!data.health) throw new Error('unknown result');
  var h = data.health;
  ui.root.appendChild(ui.el('h1', 'Health of ' + ui.text(data.server)));
  ui.root.appendChild(ui.kv([
    ['Status', h.status], ['Enabled', h.enabled ? 'yes' : 'no'], ['Last success', ui.when(h.lastSuccessAt)],
    ['Last error', ui.when(h.lastErrorAt)], ['Last error code', h.lastErrorCode], ['Last refreshed', ui.when(h.lastRefreshedAt)],
    ['Protocol version', h.negotiatedVersion], ['Authorization', h.auth ? h.auth.type : '']
  ]));
  if (h.hint) ui.root.appendChild(ui.el('p', 'Next step: ' + ui.text(h.hint)));
  ui.root.appendChild(ui.button('All servers', 'mcp_list_servers', {}));
`;

const TOOL_REVIEW_RENDER = `
  if (Array.isArray(data.tools) || Array.isArray(data.results)) {
    var rows = Array.isArray(data.tools) ? data.tools : data.results;
    ui.root.appendChild(ui.el('h1', 'Tools (' + rows.length + ')'));
    ui.root.appendChild(ui.table(['Server', 'Tool', 'Risk', 'State', ''], rows.map(function (t) {
      return [t.server, t.title ? t.tool + ' - ' + t.title : t.tool, t.risk, t.state,
        ui.button('Review', 'mcp_get_tool', { server: t.server, tool: t.tool })];
    })));
    if (typeof data.nextOffset === 'number' && rows.length > 0) {
      ui.root.appendChild(ui.button('Next page', 'mcp_list_tools', { server: rows[0].server, offset: data.nextOffset }));
    }
    return;
  }
  if (!data.inputSchema) throw new Error('unknown result');
  ui.root.appendChild(ui.el('h1', ui.text(data.server) + ' / ' + ui.text(data.tool)));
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
    ui.root.appendChild(ui.el('h1', 'Operational status'));
    windowLine();
    var o = data.outcomes;
    ui.root.appendChild(ui.table(['Total', 'Success', 'Allowed', 'Approval required', 'Denied', 'Error'],
      [[o.total, o.success, o.allowed, o.approval_required, o.denied, o.error]]));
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
    ui.root.appendChild(ui.el('h1', 'Error groups (' + data.groups.length + ')'));
    windowLine();
    ui.root.appendChild(ui.table(['Action', 'Outcome', 'Code', 'Count', 'Last seen', ''], data.groups.map(function (g) {
      return [g.action, g.outcome, g.errorCode, g.count, ui.when(g.lastSeen), ui.button('Latest record', 'observability_get_log', { id: g.sampleId })];
    })));
    ui.root.appendChild(ui.button('Overview', 'observability_get_overview', range));
    return;
  }
  if (!data.record) throw new Error('unknown result');
  var r = data.record;
  ui.root.appendChild(ui.el('h1', 'Record ' + ui.text(r.id)));
  ui.root.appendChild(ui.kv([
    ['When', ui.when(r.eventTime)], ['Severity', r.severity], ['Action', r.action], ['Outcome', r.outcome],
    ['Error code', r.errorCode], ['Target', r.target]
  ]));
  ui.root.appendChild(ui.el('h2', 'Details'));
  ui.root.appendChild(ui.pre(r));
  ui.root.appendChild(ui.button('Error groups', 'observability_list_errors', {}));
`;

export const APP_VIEWS: readonly AppView[] = [
  {
    uri: `${APP_URI_PREFIX}capabilities`,
    name: 'app_capabilities',
    title: 'Capabilities and skills',
    description:
      'Read-only browser of this gateway: modules, extensions, tools, your scopes and the skills you can read.',
    tools: ['server_info', 'skills_list_available', 'skills_search'],
    appTools: ['skills_list_available'],
    allowed: signedIn,
    render: CAPABILITIES_RENDER,
  },
  {
    uri: `${APP_URI_PREFIX}connections`,
    name: 'app_connections',
    title: 'Connections and health',
    description: 'Read-only view of your connected MCP servers and the health of each one.',
    tools: ['mcp_list_servers', 'mcp_diagnose'],
    appTools: ['mcp_list_servers', 'mcp_diagnose'],
    allowed: (principal) => hasScope(principal, SCOPES.mcpDiscover),
    render: CONNECTIONS_RENDER,
  },
  {
    uri: `${APP_URI_PREFIX}tool-review`,
    name: 'app_tool_review',
    title: 'Tool schema and profile review',
    description:
      'Read-only review of upstream tools: input and output schema, annotations, fingerprint, revision, risk and state.',
    tools: ['mcp_list_tools', 'mcp_search_tools', 'mcp_get_tool'],
    appTools: ['mcp_list_tools', 'mcp_get_tool'],
    allowed: (principal) => hasScope(principal, SCOPES.mcpDiscover),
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
    render: OPERATIONS_RENDER,
  },
];
