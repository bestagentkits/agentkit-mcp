import { describe, expect, it } from 'vitest';
import { isViewUri } from '../../src/catalog/catalog-items.js';
import { isAppOnlyTool } from '../../src/catalog/catalog-model.js';
import { wrapResourceUri } from '../../src/modules/gateway/resource-uris.js';
import { syntheticResources, syntheticTemplates } from '../upstream/fake-upstream.js';
import {
  countRows,
  createGatewayHarness,
  defaultTools,
  type Payload,
  payload,
  type ToolDef,
} from './gateway-harness.js';

/**
 * MCP Apps lets an upstream mark a tool callable only by its own view (`_meta.ui.visibility` without
 * `"model"`) and serve view documents under `ui://`. The gateway forwards no upstream view, so such a
 * tool must never reach the model (listing, search, decisions or a call by name) and no `ui://`
 * resource or template is federated. Tools without that metadata are catalogued as before.
 */

const MANAGE = 'mcp:manage';
const AGENT = 'mcp:discover mcp:invoke';
const OBJECT = { type: 'object' as const, properties: { text: { type: 'string' } } };
const VIEW = 'ui://upstream/chart';

const appOnly: ToolDef = {
  name: 'chart_refresh',
  description: 'Refresh the chart view data',
  inputSchema: OBJECT,
  annotations: { readOnlyHint: true },
  _meta: { ui: { resourceUri: VIEW, visibility: ['app'] } },
};
const modelAndApp: ToolDef = {
  name: 'chart_render',
  description: 'Render a chart of the data',
  inputSchema: OBJECT,
  annotations: { readOnlyHint: true },
  _meta: { ui: { resourceUri: VIEW, visibility: ['model', 'app'] } },
};
const linkedOnly: ToolDef = {
  name: 'chart_open',
  description: 'Open the chart view',
  inputSchema: OBJECT,
  annotations: { readOnlyHint: true },
  _meta: { ui: { resourceUri: VIEW } },
};
/** A malformed visibility that names no model access is treated as app-only, never as visible. */
const malformed: ToolDef = {
  name: 'chart_export',
  description: 'Export the chart view',
  inputSchema: OBJECT,
  annotations: { readOnlyHint: true },
  _meta: { ui: { visibility: 'app' } },
};

async function setup() {
  const h = await createGatewayHarness(
    {},
    {},
    {
      content: {
        calls: [],
        resources: () => [
          ...syntheticResources(),
          { uri: VIEW, name: 'chart_view', mimeType: 'text/html;profile=mcp-app' },
          { uri: 'UI://upstream/other', name: 'other_view', mimeType: 'text/html;profile=mcp-app' },
        ],
        templates: () => [...syntheticTemplates(), { uriTemplate: 'ui://upstream/views/{id}', name: 'view_by_id' }],
      },
    },
  );
  h.tools.current = [...defaultTools(), appOnly, modelAndApp, linkedOnly, malformed];
  const manager = await h.token(MANAGE, 'user-1', 'console');
  const added = await h.addConnection(manager);
  expect(added.status).toBe(201);
  const connectionId = added.json.connection.id as string;
  expect((await h.api('PATCH', `/connections/${connectionId}`, manager, { autoApproveContent: true })).status).toBe(
    200,
  );
  const refreshed = await h.api('POST', `/connections/${connectionId}/refresh`, manager);
  expect(refreshed.status).toBe(200);
  const agent = await h.mcp(await h.token(AGENT, 'user-1', 'agent'));
  const metaCall = (tool: string) =>
    agent.callTool({ name: 'mcp_call_tool', arguments: { server: 'upstream', tool, arguments: { text: 'x' } } });
  return { ...h, manager, connectionId, agent, metaCall, catalog: refreshed.json.catalog as Payload };
}

const toolNames = (entries: Payload[]) => entries.map((entry) => entry.tool as string);

describe('app-only upstream tools', () => {
  it('are never catalogued, while tools that the model may see are catalogued unchanged', async () => {
    const h = await setup();
    expect(h.catalog).toMatchObject({ total: 5, skipped: 0 });
    const { results } = await h.db
      .prepare('SELECT name FROM catalog_tools WHERE owner = ? ORDER BY name')
      .bind('user-1')
      .all<{ name: string }>();
    expect(results.map((row) => row.name)).toEqual([
      'chart_open',
      'chart_render',
      'echo',
      'fails',
      'search_pull_requests',
    ]);
  });

  it('are not listed, searched or offered as decision candidates', async () => {
    const h = await setup();
    const listed = payload(await h.agent.callTool({ name: 'mcp_list_tools', arguments: { server: 'upstream' } }));
    expect(toolNames(listed.tools)).toEqual(['chart_open', 'chart_render', 'echo', 'fails', 'search_pull_requests']);
    const searched = payload(await h.agent.callTool({ name: 'mcp_search_tools', arguments: { query: 'chart view' } }));
    expect(toolNames(searched.results).sort()).toEqual(['chart_open', 'chart_render']);
    const capabilities = payload(
      await h.agent.callTool({ name: 'capabilities_search', arguments: { query: 'refresh export chart view' } }),
    );
    const ids = (capabilities.results as Payload[]).map((entry) => entry.id as string);
    expect(ids).toContain('tool:upstream/chart_render');
    expect(ids).not.toContain('tool:upstream/chart_refresh');
    expect(ids).not.toContain('tool:upstream/chart_export');
    const route = payload(
      await h.agent.callTool({ name: 'decisions_route', arguments: { task: 'refresh the chart view data' } }),
    );
    expect(JSON.stringify(route)).not.toContain('chart_refresh');
  });

  it('are not listed as direct tools', async () => {
    const h = await setup();
    expect((await h.api('POST', '/profiles', h.manager, { name: 'p', isDefault: true, mode: 'direct' })).status).toBe(
      201,
    );
    const direct = (await h.agent.listTools()).tools.map((tool) => tool.name).filter((name) => name.includes('__'));
    expect(direct).toEqual([
      'upstream__chart_open',
      'upstream__chart_render',
      'upstream__echo',
      'upstream__fails',
      'upstream__search_pull_requests',
    ]);
    const refused = payload(await h.agent.callTool({ name: 'upstream__chart_refresh', arguments: { text: 'x' } }));
    expect(refused.error.code).toBe('tool_not_found');
  });

  it('refuse a call by name exactly like an unknown tool, without contacting the upstream', async () => {
    const h = await setup();
    const unknown = await h.metaCall('no_such_tool');
    const sent = h.upstream.requests.length;
    for (const name of ['chart_refresh', 'chart_export']) {
      const result = await h.metaCall(name);
      expect(result.isError).toBe(true);
      expect(payload(result).error).toEqual({
        ...payload(unknown).error,
        message: `No tool "${name}" on "upstream"`,
      });
    }
    expect(h.upstream.requests.length).toBe(sent);
  });

  it('leave the catalog when an upstream marks a listed tool app-only on a later refresh', async () => {
    const h = await setup();
    const echoed = await h.metaCall('echo');
    expect((echoed as { content: Array<{ text?: string }> }).content[0]?.text).toBe('x');
    h.tools.current = h.tools.current.map((tool) =>
      tool.name === 'echo' ? { ...tool, _meta: { ui: { resourceUri: VIEW, visibility: ['app'] } } } : tool,
    );
    const refreshed = await h.api('POST', `/connections/${h.connectionId}/refresh`, h.manager);
    expect(refreshed.status).toBe(200);
    expect(refreshed.json.catalog).toMatchObject({ total: 4, removed: 1 });
    // A stale row would stay visible to discovery, so the row is deleted and the tool is unknown.
    const sent = h.upstream.requests.length;
    expect(payload(await h.metaCall('echo')).error.code).toBe('tool_not_found');
    expect(h.upstream.requests.length).toBe(sent);
    expect(await countRows(h, "SELECT COUNT(*) AS n FROM catalog_tools WHERE name = 'echo'")).toBe(0);
    const listed = payload(await h.agent.callTool({ name: 'mcp_list_tools', arguments: { server: 'upstream' } }));
    expect(toolNames(listed.tools)).not.toContain('echo');
  });
});

describe('app-only names on refresh', () => {
  it('fail closed when one name is listed both app-only and for the model, in either order', async () => {
    for (const order of ['app-first', 'model-first'] as const) {
      const h = await setup();
      const echo = h.tools.current.find((tool) => tool.name === 'echo');
      if (!echo) throw new Error('the harness lists echo');
      const hidden = { ...echo, _meta: { ui: { visibility: ['app'] } } };
      const rest = h.tools.current.filter((tool) => tool.name !== 'echo');
      h.tools.current = order === 'app-first' ? [hidden, echo, ...rest] : [echo, hidden, ...rest];
      const refreshed = await h.api('POST', `/connections/${h.connectionId}/refresh`, h.manager);
      expect(refreshed.json.catalog, order).toMatchObject({ total: 4, removed: 1, skipped: 1 });
      expect(await countRows(h, "SELECT COUNT(*) AS n FROM catalog_tools WHERE name = 'echo'"), order).toBe(0);
      expect(payload(await h.metaCall('echo')).error.code, order).toBe('tool_not_found');
    }
  });

  it('count an app-only definition with an invalid name as skipped', async () => {
    const h = await setup();
    h.tools.current = [...h.tools.current, { ...appOnly, name: 'not a valid name!' }];
    const refreshed = await h.api('POST', `/connections/${h.connectionId}/refresh`, h.manager);
    expect(refreshed.json.catalog).toMatchObject({ total: 5, skipped: 1 });
  });

  it('do not count a tool that already left the catalog as removed again', async () => {
    const h = await setup();
    const echo = h.tools.current.find((tool) => tool.name === 'echo');
    if (!echo) throw new Error('the harness lists echo');
    h.tools.current = h.tools.current.filter((tool) => tool.name !== 'echo');
    const gone = await h.api('POST', `/connections/${h.connectionId}/refresh`, h.manager);
    expect(gone.json.catalog).toMatchObject({ removed: 1 });
    h.tools.current = [...h.tools.current, { ...echo, _meta: { ui: { visibility: ['app'] } } }];
    const appOnlyNow = await h.api('POST', `/connections/${h.connectionId}/refresh`, h.manager);
    expect(appOnlyNow.json.catalog).toMatchObject({ removed: 0 });
    expect(await countRows(h, "SELECT COUNT(*) AS n FROM catalog_tools WHERE name = 'echo'")).toBe(0);
  });
});

describe('upstream ui:// resources and templates', () => {
  it('are neither stored nor listed', async () => {
    const h = await setup();
    expect(
      await countRows(
        h,
        "SELECT COUNT(*) AS n FROM catalog_items WHERE owner = ? AND (lower(item_key) LIKE 'ui:%')",
        'user-1',
      ),
    ).toBe(0);
    const resources = (await h.agent.listResources()).resources.map((resource) => resource.uri);
    expect(resources).toContain(wrapResourceUri('upstream', 'file:///notes/readme.md'));
    expect(resources.some((uri) => uri.includes('ui%3A') || uri.includes('UI%3A'))).toBe(false);
    const templates = (await h.agent.listResourceTemplates()).resourceTemplates.map((template) => template.uriTemplate);
    expect(templates.some((uri) => uri.includes('ui%3A'))).toBe(false);
  });

  it('are refused as not found, even when stored before they were excluded, without contacting the upstream', async () => {
    const h = await setup();
    // Rows an earlier version stored are served by nothing: listing, search and reads all skip them.
    const definition = { uri: VIEW, name: 'chart_view', title: null, description: null, mimeType: null, size: null };
    const template = { uriTemplate: 'ui://upstream/views/{id}', name: 'view_by_id', title: null, description: null };
    for (const [kind, key, value] of [
      ['resource', VIEW, definition],
      ['resource_template', template.uriTemplate, { ...template, mimeType: null }],
    ] as const) {
      await h.db
        .prepare(
          `INSERT INTO catalog_items (connection_id, owner, kind, item_key, definition, fingerprint,
             approved_fingerprint, state, discovered_at)
           VALUES (?, 'user-1', ?, ?, ?, 'sha256:x', 'sha256:x', 'active', 0)`,
        )
        .bind(h.connectionId, kind, key, JSON.stringify(value))
        .run();
    }
    const resources = (await h.agent.listResources()).resources.map((resource) => resource.uri);
    expect(resources).not.toContain(wrapResourceUri('upstream', VIEW));
    const templates = (await h.agent.listResourceTemplates()).resourceTemplates.map((entry) => entry.uriTemplate);
    expect(templates.some((uri) => uri.includes('ui%3A'))).toBe(false);
    const found = payload(
      await h.agent.callTool({ name: 'capabilities_search', arguments: { query: 'chart view', kinds: ['resource'] } }),
    );
    expect((found.results as Payload[]).some((entry) => entry.name === 'chart_view')).toBe(false);
    const sent = h.upstream.requests.length;
    for (const uri of [
      wrapResourceUri('upstream', VIEW),
      'agentkit-mcp://upstream/upstream/ui%3A%2F%2Fupstream%2Fviews%2F7',
    ]) {
      await expect(h.agent.readResource({ uri })).rejects.toMatchObject({ code: -32602 });
    }
    expect(h.upstream.requests.length).toBe(sent);
  });
});

describe('app-only and view detection', () => {
  it('treats a tool as app-only only when its visibility is present and grants no model access', () => {
    const withUi = (ui: unknown) => ({ name: 't', inputSchema: {}, _meta: { ui } });
    expect(isAppOnlyTool(withUi({ visibility: ['app'] }))).toBe(true);
    expect(isAppOnlyTool(withUi({ visibility: [] }))).toBe(true);
    expect(isAppOnlyTool(withUi({ visibility: 'model' }))).toBe(true);
    expect(isAppOnlyTool(withUi({ visibility: ['model'] }))).toBe(false);
    expect(isAppOnlyTool(withUi({ visibility: ['app', 'model'] }))).toBe(false);
    expect(isAppOnlyTool(withUi({ visibility: null }))).toBe(false);
    expect(isAppOnlyTool(withUi({ resourceUri: VIEW }))).toBe(false);
    expect(isAppOnlyTool(withUi('app'))).toBe(false);
    expect(isAppOnlyTool({ name: 't', inputSchema: {}, _meta: { 'ui/visibility': ['app'] } })).toBe(false);
    expect(isAppOnlyTool({ name: 't', inputSchema: {} })).toBe(false);
    expect(isAppOnlyTool(null)).toBe(false);
  });

  it('recognizes the ui scheme case-insensitively and nothing else', () => {
    expect(isViewUri('ui://server/view')).toBe(true);
    expect(isViewUri('UI://server/view')).toBe(true);
    expect(isViewUri('ui:{path}')).toBe(true);
    expect(isViewUri('file:///ui/view')).toBe(false);
    expect(isViewUri('https://ui.example/view')).toBe(false);
    expect(isViewUri('uix://server/view')).toBe(false);
  });
});
