import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import type { Principal } from '../../auth/verifier.js';
import { policyRow, searchCatalog, visibleTools } from '../../catalog/index.js';
import { evaluatePolicy } from '../../policy/evaluate.js';
import { jsonResult, toolError } from '../../tools/tool-results.js';
import type { GatewayContext } from './context.js';
import { DISCOVERY_ANNOTATIONS, enabledServer, guarded, isToolResult, ServerRef, ToolRef } from './meta-shared.js';
import { profileAllowsConnection, profileAllowsTool } from './profile-store.js';
import { discoverFilter, toolSummary, visibleText } from './views.js';

const ToolSummary = z.object({
  server: z.string(),
  tool: z.string(),
  title: z.string().nullable(),
  description: z.string(),
  risk: z.string(),
  state: z.string(),
});

/**
 * Discovery meta-tools; the caller already holds `mcp:discover`. Nothing here contacts an upstream.
 * Each answers only within the owner's effective exposure profile, the same scope direct tools and
 * `mcp_call_tool` use: an excluded connection is `server_not_found`, an excluded tool is missing.
 */
export function registerDiscoveryTools(
  server: McpServer,
  principal: Principal,
  load: () => Promise<GatewayContext>,
): void {
  const owner = principal.subject;

  server.registerTool(
    'mcp_list_servers',
    {
      title: 'List connected MCP servers',
      description: 'List your enabled upstream MCP servers. Search their tools with mcp_search_tools.',
      inputSchema: z.object({}).strict(),
      outputSchema: z.object({
        servers: z.array(z.object({ name: z.string(), status: z.string(), lastRefreshedAt: z.number().nullable() })),
      }),
      annotations: DISCOVERY_ANNOTATIONS,
    },
    () =>
      guarded(async () => {
        const ctx = await load();
        const [connections, profile] = await Promise.all([ctx.connections.list(owner), ctx.profiles.effective(owner)]);
        const servers = connections
          .filter((connection) => connection.enabled && profileAllowsConnection(profile, connection.id))
          .map((connection) => ({
            name: connection.name,
            status: connection.status,
            lastRefreshedAt: connection.lastRefreshedAt,
          }));
        return jsonResult({ servers });
      }),
  );

  server.registerTool(
    'mcp_search_tools',
    {
      title: 'Search upstream tools',
      description:
        'Keyword search over the tools of your connected MCP servers (BM25 over name and description). ' +
        'Inspect a hit with mcp_get_tool before calling it with mcp_call_tool. Finding a tool does not grant permission to call it.',
      inputSchema: z
        .object({
          query: z.string().min(1).max(200).describe('Keywords, e.g. "search pull requests"'),
          server: ServerRef.optional(),
          limit: z.number().int().min(1).max(25).default(10),
        })
        .strict(),
      outputSchema: z.object({ results: z.array(ToolSummary.extend({ score: z.number() })) }),
      annotations: DISCOVERY_ANNOTATIONS,
    },
    ({ query, server: name, limit }) =>
      guarded(async () => {
        const ctx = await load();
        const profile = await ctx.profiles.effective(owner);
        let connectionId: string | undefined;
        if (name !== undefined) {
          const connection = await enabledServer(ctx, owner, name, profile);
          if (isToolResult(connection)) return connection;
          connectionId = connection.id;
        }
        const discoverable = await discoverFilter(ctx.db, owner);
        const hits = await searchCatalog(ctx.db, owner, query, {
          limit,
          filter: (tool) => profileAllowsTool(profile, tool.connectionId, tool.name) && discoverable(tool),
          ...(connectionId ? { connectionId } : {}),
        });
        return jsonResult({
          results: hits.map((hit) => ({ ...toolSummary(hit.tool, hit.connectionName), score: hit.score })),
        });
      }),
  );

  server.registerTool(
    'mcp_list_tools',
    {
      title: 'List one server’s tools',
      description: 'List the discoverable tools of one connected server, a page at a time.',
      inputSchema: z
        .object({
          server: ServerRef,
          limit: z.number().int().min(1).max(100).default(50),
          offset: z.number().int().min(0).default(0),
        })
        .strict(),
      outputSchema: z.object({ tools: z.array(ToolSummary), nextOffset: z.number().nullable() }),
      annotations: DISCOVERY_ANNOTATIONS,
    },
    ({ server: name, limit, offset }) =>
      guarded(async () => {
        const ctx = await load();
        const profile = await ctx.profiles.effective(owner);
        const connection = await enabledServer(ctx, owner, name, profile);
        if (isToolResult(connection)) return connection;
        const filter = await discoverFilter(ctx.db, owner);
        const tools = (await visibleTools(ctx.db, owner, connection.id)).filter(
          (entry) => profileAllowsTool(profile, entry.tool.connectionId, entry.tool.name) && filter(entry.tool),
        );
        return jsonResult({
          tools: tools.slice(offset, offset + limit).map((entry) => toolSummary(entry.tool, entry.connectionName)),
          nextOffset: offset + limit < tools.length ? offset + limit : null,
        });
      }),
  );

  server.registerTool(
    'mcp_get_tool',
    {
      title: 'Inspect an upstream tool',
      description:
        'Return the exact input/output schema, fingerprint, revision and risk of one upstream tool. ' +
        'Pass the fingerprint to mcp_call_tool to make sure you call the definition you inspected.',
      inputSchema: z.object({ server: ServerRef, tool: ToolRef }).strict(),
      outputSchema: z.object({
        server: z.string(),
        tool: z.string(),
        title: z.string().nullable(),
        description: z.string().nullable(),
        inputSchema: z.record(z.string(), z.unknown()),
        outputSchema: z.record(z.string(), z.unknown()).nullable(),
        annotations: z.record(z.string(), z.unknown()).nullable(),
        fingerprint: z.string(),
        revision: z.number().int(),
        risk: z.string(),
        state: z.string(),
      }),
      annotations: DISCOVERY_ANNOTATIONS,
    },
    ({ server: name, tool: toolName }) =>
      guarded(async () => {
        const ctx = await load();
        const profile = await ctx.profiles.effective(owner);
        const connection = await enabledServer(ctx, owner, name, profile);
        if (isToolResult(connection)) return connection;
        const tool = await ctx.catalog.get(owner, connection.id, toolName);
        // A held row that turned stale is not discoverable at all (see `visibleTools`).
        const heldStale = tool?.hold != null && tool.state === 'stale';
        if (!tool?.enabled || heldStale || !profileAllowsTool(profile, connection.id, tool.name)) {
          return toolError('tool_not_found', `No enabled tool "${toolName}" on "${name}"`, 'Use mcp_search_tools.');
        }
        const decision = await evaluatePolicy(ctx.db, { subject: owner, action: 'discover', tool: policyRow(tool) });
        if (decision.effect !== 'allow')
          return toolError('policy_denied', 'Policy does not allow inspecting this tool');
        if (tool.state === 'quarantined') {
          return toolError(
            'tool_quarantined',
            tool.hold === null
              ? 'This tool is new or changed upstream and awaits approval by a manager'
              : 'A manager quarantined this tool; it stays hidden until a manager approves its current definition',
          );
        }
        return jsonResult({
          server: connection.name,
          tool: tool.name,
          ...visibleText(tool),
          inputSchema: tool.inputSchema,
          outputSchema: tool.outputSchema,
          annotations: tool.annotations,
          fingerprint: tool.fingerprint,
          revision: tool.revision,
          risk: tool.risk,
          state: tool.state,
        });
      }),
  );
}
