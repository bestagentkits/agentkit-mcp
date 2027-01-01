import type { McpServer, ServerContext, Tool } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { parseSharedServerName } from '../../apivault/sharing-model.js';
import { createApiVaultStore } from '../../apivault/store.js';
import { hasScope, SCOPES } from '../../auth/scopes.js';
import type { Principal } from '../../auth/verifier.js';
import type { CatalogSummary, CatalogTool, VisibleSummary } from '../../catalog/index.js';
import { capText, inputSchemasOf, policyRow, searchCatalog, visibleSummaries } from '../../catalog/index.js';
import { evaluatePolicy } from '../../policy/evaluate.js';
import { CALL_TOOL, READ_TOOL } from '../../tools/own-tools.js';
import { DESCRIBE_TOOL, fullToolDefinition, summary, unlistedOwnTools } from '../../tools/tool-listing.js';
import { jsonResult, toolError } from '../../tools/tool-results.js';
import { enableOperationsUrl } from './api-vault-next.js';
import { canAddServer } from './chat-tools.js';
import type { GatewayContext } from './context.js';
import { quarantinedTool } from './held-tool.js';
import { knownRead } from './invoke-tool.js';
import {
  consoleLink,
  DISCOVERY_ANNOTATIONS,
  enabledServer,
  guarded,
  isToolResult,
  ServerRef,
  ToolRef,
} from './meta-shared.js';
import { profileAllowsConnection, profileAllowsTool } from './profile-store.js';
import { reachableConnections } from './service-access.js';
import {
  memberSharedServers,
  resolveSharedServer,
  type SharedTarget,
  sharedDiscoverable,
  sharedVisibleTools,
  sharingOn,
} from './sharing-access.js';
import { compactSearchSchema, discoverFilter, toolSummary, visibleText } from './views.js';

/** What kind of thing a server is, in the words the console uses. */
const KINDS = { mcp: 'mcp', rest: 'api', database: 'database' } as const;

const ToolSummary = z.object({
  server: z.string(),
  tool: z.string(),
  title: z.string().nullable(),
  description: z.string(),
  risk: z.string(),
  state: z.string(),
});

/** How many of the best hits carry what a call needs, so a search can be followed by the call. */
const CALLABLE_HITS = 3;
/** Longest description of a gateway tool in a search hit. */
const MAX_OWN_DESCRIPTION = 500;

/** Where to go when discovery has nothing to show. */
const NEXT = {
  next: z.string().optional().describe('What to do when there is nothing to show'),
  consoleUrl: z.string().optional().describe('The web console page for that'),
};

/**
 * Discovery meta-tools; the caller already holds `mcp:discover`. Nothing here contacts an upstream.
 * Each answers only within the owner's effective exposure profile, the same scope direct tools and
 * `mcp_call_tool` use: an excluded connection is `server_not_found`, an excluded tool is missing.
 */
export function registerDiscoveryTools(
  server: McpServer,
  principal: Principal,
  load: () => Promise<GatewayContext>,
  apiVault = false,
): void {
  const owner = principal.subject;
  // With API_VAULT_ENABLED, search also filters by REST operation tags (ADR 0034); off, the input
  // schema stays exactly what it was.
  const SearchInput = z
    .object({
      query: z.string().min(1).max(200),
      server: ServerRef.optional(),
      // Five hits keep the first answer short; a caller that needs more asks for up to 25.
      limit: z.number().int().min(1).max(25).default(5),
    })
    .strict();
  const searchInput = apiVault
    ? SearchInput.extend({
        tags: z
          .array(z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/))
          .min(1)
          .max(8)
          .optional(),
      }).strict()
    : SearchInput;

  server.registerTool(
    'mcp_list_servers',
    {
      title: 'List connected MCP servers',
      description:
        'List connected servers, API collections and databases.\n\n' +
        'kind says which each one is. None of their tools is listed by itself: search them with mcp_search_tools.',
      inputSchema: z.object({}).strict(),
      outputSchema: z.object({
        servers: z.array(
          z.object({
            name: z.string(),
            kind: z.enum(['mcp', 'api', 'database']),
            status: z.string(),
            lastRefreshedAt: z.number().nullable(),
          }),
        ),
        ...NEXT,
      }),
      annotations: DISCOVERY_ANNOTATIONS,
    },
    () =>
      guarded(async () => {
        const ctx = await load();
        const [connections, profile, shared, reachable] = await Promise.all([
          ctx.connections.list(owner),
          ctx.profiles.effective(owner),
          memberSharedServers(ctx, principal),
          reachableConnections(ctx, principal),
        ]);
        const servers = connections
          .filter(
            (connection) =>
              connection.enabled && profileAllowsConnection(profile, connection.id) && reachable(connection.id),
          )
          .map((connection) => ({
            name: connection.name,
            kind: KINDS[connection.kind],
            status: connection.status,
            lastRefreshedAt: connection.lastRefreshedAt,
          }));
        // Collections shared with the caller through a workspace (ADR 0039), read live.
        for (const target of shared) {
          servers.push({
            name: target.name,
            kind: KINDS.rest,
            status: target.connection.status,
            lastRefreshedAt: target.connection.lastRefreshedAt,
          });
        }
        return jsonResult({
          servers,
          ...(servers.length === 0 ? noServers(ctx, principal, connections.length > 0, apiVault) : {}),
        });
      }),
  );

  server.registerTool(
    'mcp_search_tools',
    {
      title: 'Search tools',
      description:
        'Search every tool you can use: connected tools, API endpoints, databases and this gateway’s own. Call a hit with the tool its callWith names.\n\n' +
        `The gateway lists only a few tools; the rest are found here. A hit without server is a gateway tool: call it with tool and arguments alone. Top hits carry inputSchema and fingerprint to pass on. query is keywords, matched by BM25 over name and description; server is a name from mcp_list_servers${apiVault ? ' (a REST collection is one too); tags keeps the REST operations with all of them' : ''}. The top ${CALLABLE_HITS} hits carry a compact input schema; for another hit, a schema too large to include, or the full definition, use mcp_get_tool. Finding a tool does not grant permission to call it.`,
      inputSchema: searchInput,
      outputSchema: z.object({
        results: z.array(
          ToolSummary.extend({
            server: z.string().optional().describe('Absent for one of this gateway’s own tools'),
            score: z.number(),
            callWith: z.enum([READ_TOOL, CALL_TOOL]),
            fingerprint: z.string().optional().describe('Pass it to mcp_call_tool'),
            inputSchema: z.record(z.string(), z.unknown()).optional(),
          }),
        ),
        ...NEXT,
      }),
      annotations: DISCOVERY_ANNOTATIONS,
    },
    (input, request) =>
      guarded(async () => {
        const { query, server: name, limit } = input;
        const tags = apiVault ? (input as { tags?: string[] }).tags : undefined;
        const ctx = await load();
        const profile = await ctx.profiles.effective(owner);
        let connectionId: string | undefined;
        // Shared collections (ADR 0039): one named shared server alone, or every one the caller
        // reaches now alongside the caller's own tools.
        let targets: SharedTarget[] = [];
        let sharedOnly = false;
        if (name !== undefined && sharingOn(ctx) && parseSharedServerName(name)) {
          const target = await resolveSharedServer(ctx, principal, name);
          if (!target) return notFound(name);
          targets = [target];
          sharedOnly = true;
        } else if (name !== undefined) {
          const connection = await enabledServer(ctx, owner, name, profile);
          if (isToolResult(connection)) return connection;
          connectionId = connection.id;
        } else {
          targets = await memberSharedServers(ctx, principal);
        }
        const discoverable = await discoverFilter(ctx.db, owner);
        const reachable = await reachableConnections(ctx, principal);
        const store = createApiVaultStore(ctx.db, ctx.now);
        // The tag filter narrows the candidates like the authorization filter, before ranking.
        const tagged = tags ? await store.operationsTagged(owner, tags) : null;
        let extra = await sharedVisibleTools(ctx, targets, visibleSummaries);
        if (tags && extra.length > 0) {
          const sharedTagged = new Set<string>();
          for (const shareOwner of new Set(targets.map((target) => target.access.share.owner))) {
            for (const ref of await store.operationsTagged(shareOwner, tags)) sharedTagged.add(ref);
          }
          extra = extra.filter((entry) => sharedTagged.has(`${entry.tool.connectionId}/${entry.tool.name}`));
        }
        // One server, or a tag only API operations have, leaves the gateway's own tools out.
        const own = name === undefined && !tags ? await unlistedOwnTools(server, request) : [];
        const hits = await searchCatalog<VisibleSummary | OwnEntry>(ctx.db, owner, query, {
          limit,
          filter: (tool) =>
            (tagged === null || tagged.has(`${tool.connectionId}/${tool.name}`)) &&
            profileAllowsTool(profile, tool.connectionId, tool.name) &&
            reachable(tool.connectionId) &&
            discoverable(tool),
          ...(connectionId ? { connectionId } : {}),
          extra: [...extra, ...own.map((tool) => ({ tool: ownText(tool), connectionName: '', own: tool }))],
          extraOnly: sharedOnly,
        });
        const reads = await knownReads(ctx, owner, targets, hits);
        // Only a tool that can be called now gets its schema; a stale one is inspected first.
        const callable = hits
          .slice(0, CALLABLE_HITS)
          .flatMap((hit) => ('own' in hit || hit.tool.state !== 'active' ? [] : [hit.tool]));
        const schemas = await inputSchemasOf(ctx.db, callable);
        const results = hits.map((hit, rank) => {
          if ('own' in hit) return ownHit(hit.own, hit.score, rank < CALLABLE_HITS);
          const shown = {
            ...toolSummary(hit.tool, hit.connectionName),
            score: hit.score,
            callWith: reads(hit.tool) ? READ_TOOL : CALL_TOOL,
          };
          const schema = schemas.get(hit.tool);
          if (!schema) return shown;
          const inputSchema = compactSearchSchema(schema);
          return { ...shown, fingerprint: hit.tool.fingerprint, ...(inputSchema ? { inputSchema } : {}) };
        });
        if (hits.some((hit) => !('own' in hit))) return jsonResult({ results });
        const connected = (await ctx.connections.list(owner)).length > 0;
        if (results.length > 0) {
          if (connected || targets.length > 0) return jsonResult({ results });
          // Gateway tools may be all the caller needs; connecting something is the next step if not.
          const start = noServers(ctx, principal, false, apiVault);
          return jsonResult({ results, ...start, next: `If none of these fits: ${start.next}` });
        }
        return jsonResult({
          results,
          ...(connected || targets.length > 0
            ? {
                next: `No tool matches. Try fewer or other keywords, or see what is connected with mcp_list_servers.${canAddServer(ctx.config, principal) ? ' To connect something new, use mcp_add_server.' : ''}`,
              }
            : noServers(ctx, principal, false, apiVault)),
        });
      }),
  );

  server.registerTool(
    'mcp_list_tools',
    {
      title: 'List one server’s tools',
      description:
        'List one server’s tools.\n\nThe discoverable tools of a server named by mcp_list_servers, a page at a time.',
      inputSchema: z
        .object({
          server: ServerRef,
          limit: z.number().int().min(1).max(100).default(50),
          offset: z.number().int().min(0).default(0),
        })
        .strict(),
      outputSchema: z.object({ tools: z.array(ToolSummary), nextOffset: z.number().nullable(), ...NEXT }),
      annotations: DISCOVERY_ANNOTATIONS,
    },
    ({ server: name, limit, offset }) =>
      guarded(async () => {
        const ctx = await load();
        if (sharingOn(ctx) && parseSharedServerName(name)) {
          const target = await resolveSharedServer(ctx, principal, name);
          if (!target) return notFound(name);
          const shared = await sharedVisibleTools(ctx, [target], visibleSummaries);
          return jsonResult({
            tools: shared.slice(offset, offset + limit).map((entry) => toolSummary(entry.tool, entry.connectionName)),
            nextOffset: offset + limit < shared.length ? offset + limit : null,
          });
        }
        const profile = await ctx.profiles.effective(owner);
        const connection = await enabledServer(ctx, owner, name, profile);
        if (isToolResult(connection)) return connection;
        const filter = await discoverFilter(ctx.db, owner);
        const tools = (await visibleSummaries(ctx.db, owner, connection.id)).filter(
          (entry) => profileAllowsTool(profile, entry.tool.connectionId, entry.tool.name) && filter(entry.tool),
        );
        return jsonResult({
          tools: tools.slice(offset, offset + limit).map((entry) => toolSummary(entry.tool, entry.connectionName)),
          nextOffset: offset + limit < tools.length ? offset + limit : null,
          ...(tools.length === 0 ? noTools(ctx, connection.id) : {}),
        });
      }),
  );

  server.registerTool(
    DESCRIBE_TOOL,
    {
      title: 'Inspect a tool',
      description:
        'Full definition of an upstream tool (server, tool) or a gateway tool (tool alone).\n\n' +
        'A gateway tool is listed in short; this returns its whole description and schema. ' +
        'An upstream tool comes with its input/output schema, fingerprint, revision and risk. Pass the fingerprint to mcp_call_tool to make sure you call the definition you inspected.',
      inputSchema: z
        .object({
          server: ServerRef.optional(),
          tool: ToolRef,
        })
        .strict(),
      outputSchema: z.object({
        server: z.string().nullable().describe('null for one of this gateway’s own tools'),
        tool: z.string(),
        title: z.string().nullable(),
        description: z.string().nullable(),
        inputSchema: z.record(z.string(), z.unknown()),
        outputSchema: z.record(z.string(), z.unknown()).nullable(),
        annotations: z.record(z.string(), z.unknown()).nullable(),
        // Upstream tools only.
        fingerprint: z.string().optional(),
        revision: z.number().int().optional(),
        risk: z.string().optional(),
        state: z.string().optional(),
      }),
      annotations: DISCOVERY_ANNOTATIONS,
    },
    ({ server: name, tool: toolName }, context) =>
      guarded(async () => {
        if (name === undefined) return describeOwnTool(server, toolName, context);
        const ctx = await load();
        if (sharingOn(ctx) && parseSharedServerName(name)) {
          const target = await resolveSharedServer(ctx, principal, name);
          if (!target) return notFound(name);
          const tool = await ctx.catalog.get(target.access.share.owner, target.connection.id, toolName);
          const heldStale = tool?.hold != null && tool.state === 'stale';
          if (!tool?.enabled || heldStale || !(await sharedDiscoverable(ctx, target, tool))) {
            return toolError('tool_not_found', `No enabled tool "${toolName}" on "${name}"`, 'Use mcp_search_tools.');
          }
          return describeTool(name, tool);
        }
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
        return describeTool(
          connection.name,
          tool,
          connection.kind === 'rest' && ctx.config.consoleEnabled
            ? enableOperationsUrl(ctx.config.resourceUrl, connection.id, [tool.name])
            : undefined,
        );
      }),
  );
}

/** One of this gateway's own tools among the candidates of a search. */
interface OwnEntry {
  tool: { name: string; description: string | null };
  connectionName: string;
  own: Tool;
}

/** Ranked by title and summary: the long detail of a gateway tool would match almost any query. */
const ownText = (tool: Tool) => ({
  name: tool.name,
  description: `${tool.title ?? ''} ${summary(tool.description ?? '')}`,
});

/** A gateway tool as a search hit. */
function ownHit(tool: Tool, score: number, callable: boolean) {
  const { readOnlyHint, destructiveHint } = tool.annotations ?? {};
  const inputSchema = callable ? compactSearchSchema(tool.inputSchema) : undefined;
  return {
    tool: tool.name,
    title: tool.title ?? null,
    description: capText(tool.description ?? '', MAX_OWN_DESCRIPTION),
    risk: readOnlyHint ? 'read' : destructiveHint ? 'destructive' : 'write',
    state: 'active',
    score,
    callWith: readOnlyHint ? READ_TOOL : CALL_TOOL,
    ...(inputSchema ? { inputSchema } : {}),
  };
}

/** Which of the connected tools found are known to only read; asks for the connections only when one may. */
async function knownReads(
  ctx: GatewayContext,
  owner: string,
  targets: readonly SharedTarget[],
  hits: readonly (VisibleSummary | OwnEntry)[],
): Promise<(tool: CatalogSummary) => boolean> {
  if (!hits.some((hit) => !('own' in hit) && hit.tool.risk === 'read')) return () => false;
  const connections = new Map(
    [...(await ctx.connections.list(owner)), ...targets.map((target) => target.connection)].map((connection) => [
      connection.id,
      connection,
    ]),
  );
  return (tool) => {
    const connection = connections.get(tool.connectionId);
    return connection !== undefined && knownRead(tool, connection);
  };
}

/** The next step when the caller has no server to use: none connected, or none available to it. */
function noServers(ctx: GatewayContext, principal: Principal, connected: boolean, apiVault: boolean) {
  const url = consoleLink(ctx.config, connected ? '/connections' : '/connections/new');
  const where = url ? 'on the web console' : 'with the management API (ask whoever runs this gateway)';
  const importing =
    apiVault && hasScope(principal, SCOPES.mcpManage) ? ' A REST API can also be imported here with api_import.' : '';
  return {
    next: connected
      ? `Servers are connected, but none is enabled and available to this client. Turn one on or add it to the exposure profile ${where}.`
      : canAddServer(ctx.config, principal)
        ? `No server is connected yet. Add one with mcp_add_server (server url, database engine or SSH host): the owner confirms it on the web console link it returns; then search again.${importing}`
        : `No server is connected yet. The owner adds one ${where}; then search again.${importing}`,
    ...(url ? { consoleUrl: url } : {}),
  };
}

/** The next step when a server shows no tool. */
function noTools(ctx: GatewayContext, connectionId: string) {
  const url = consoleLink(ctx.config, `/connections/${encodeURIComponent(connectionId)}`);
  return {
    next: `This server shows no tool you can use. Its tools may need a refresh, a review or to be turned on ${url ? 'on the web console' : 'with the management API'}.`,
    ...(url ? { consoleUrl: url } : {}),
  };
}

/** A shared server the caller does not reach answers exactly like an unknown server. */
function notFound(name: string) {
  return toolError('server_not_found', `No enabled server named "${name}"`, 'List servers with mcp_list_servers.');
}

/** The answer of `mcp_get_tool` for one of this gateway's own tools, listed in short (ADR 0047). */
async function describeOwnTool(server: McpServer, name: string, context: ServerContext) {
  const tool = await fullToolDefinition(server, name, context);
  if (!tool) {
    return toolError(
      'tool_not_found',
      `No gateway tool "${name}"`,
      'Name a tool from tools/list, or pass server for an upstream tool.',
    );
  }
  return jsonResult({
    server: null,
    tool: tool.name,
    title: tool.title ?? null,
    description: tool.description ?? null,
    inputSchema: tool.inputSchema,
    outputSchema: tool.outputSchema ?? null,
    annotations: tool.annotations ?? null,
  });
}

/** The answer of `mcp_get_tool` for a discoverable tool, or its quarantine refusal. */
function describeTool(server: string, tool: CatalogTool, enableUrl?: string) {
  if (tool.state === 'quarantined') return quarantinedTool(tool, enableUrl);
  return jsonResult({
    server,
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
}
