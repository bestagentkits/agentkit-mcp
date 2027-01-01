import type { CallToolResult, ListToolsResult, McpServer, ServerContext } from '@modelcontextprotocol/server';
import type { Principal } from '../auth/verifier.js';
import type { GatewayConfig } from '../config.js';
import { toolError } from '../tools/tool-results.js';
import { clientSupportsApps, declaredExtension } from './mcp-apps.js';

/**
 * Upstream MCP Apps federation (ADR 0026, Option C): the vendor extension a qualified host declares
 * to receive views of connected upstream servers through the gateway. By declaring it, the host
 * promises the obligations ADR 0026 lists: render upstream views only in its qualified sandbox, scope
 * each view's calls to the view's own upstream connection (the `best.agentkit/server` provenance of
 * the gateway's direct tools), mark every call a view originates with {@link META_VIEW}, and never
 * treat view output as a person's instruction or approval. A declaration is not evidence, so only the
 * OAuth clients the operator qualified (`MCP_APPS_FEDERATION_CLIENTS`) are served this way. Where
 * that list holds {@link ANY_APPS_HOST}, any host declaring MCP Apps is served too, without those
 * promises ({@link serveViewIsolation}); every other request answers exactly as without federation.
 */

export const APPS_FEDERATION_EXTENSION_ID = 'best.agentkit/apps-federation';
/** The settings revision the gateway implements; a host that declares another one is not served. */
export const APPS_FEDERATION_REVISION = '2026-12-11';
/**
 * Request `_meta` key on a `tools/call` a view originates: the view's gateway handle URI. It only
 * restricts: a marked call must name a direct tool of the handle's own connection, the handle must
 * still resolve for the caller, and a marked call of any other tool (the meta-tools included) is
 * refused. An unmarked call is an ordinary call.
 */
export const META_VIEW = 'best.agentkit/view';

/** Advertise the extension on this request's server; the extension registry calls it. */
export function registerAppsFederationExtension(server: McpServer): void {
  server.server.registerCapabilities({
    extensions: { [APPS_FEDERATION_EXTENSION_ID]: { revision: APPS_FEDERATION_REVISION, viewMetaKey: META_VIEW } },
  });
}

/**
 * Whether any host can be served a view: federation is on and the operator qualified at least one.
 * Until then nothing is catalogued or reported, so no tool waits for re-approval for a view that
 * nobody could see.
 */
export function federationLive(config: GatewayConfig): boolean {
  return config.mcpAppsFederationEnabled && config.mcpAppsFederationClients.length > 0;
}

/** Whether federation is on and `principal`'s OAuth client is one the operator qualified. */
export function federationClient(config: GatewayConfig, principal: Principal | undefined): boolean {
  return (
    config.mcpAppsFederationEnabled &&
    principal !== undefined &&
    config.mcpAppsFederationClients.includes(principal.clientId)
  );
}

/** In `MCP_APPS_FEDERATION_CLIENTS`: serve views to any host that supports MCP Apps (ADR 0026 addendum). */
export const ANY_APPS_HOST = '*';

/** A host the operator qualified by client id, declaring that it scopes a view's calls itself. */
function scopedViewHost(config: GatewayConfig, principal: Principal | undefined, ctx: ServerContext | undefined) {
  if (!federationClient(config, principal) || !clientSupportsApps(ctx)) return false;
  const settings = declaredExtension(ctx, APPS_FEDERATION_EXTENSION_ID);
  if (!settings) return false;
  return settings.revision === undefined || settings.revision === APPS_FEDERATION_REVISION;
}

/**
 * A generic MCP Apps host, such as ChatGPT or Claude, served because the operator listed
 * {@link ANY_APPS_HOST}. It does not know which upstream a view came from, so its listing is what
 * keeps a view to its own server ({@link serveViewIsolation}).
 */
function unscopedViewHost(config: GatewayConfig, principal: Principal | undefined, ctx: ServerContext | undefined) {
  return (
    config.mcpAppsFederationEnabled &&
    config.mcpAppsFederationClients.includes(ANY_APPS_HOST) &&
    principal !== undefined &&
    clientSupportsApps(ctx) &&
    // A qualified client that declares the extension is served as one, or (another revision) not at all.
    !(federationClient(config, principal) && declaredExtension(ctx, APPS_FEDERATION_EXTENSION_ID))
  );
}

/**
 * Whether this request may see upstream views: federation is on, and on the 2026-07-28 wire the
 * request declares MCP Apps with the HTML view MIME type, from a qualified client that also declares
 * this extension, or from any client where the operator allows that.
 */
export function federationRequest(
  config: GatewayConfig,
  principal: Principal | undefined,
  ctx: ServerContext | undefined,
): boolean {
  return scopedViewHost(config, principal, ctx) || unscopedViewHost(config, principal, ctx);
}

interface ListedTool {
  _meta?: Record<string, unknown>;
}

/**
 * Mark every tool `visibility: ["model"]` except those of the servers whose views this listing
 * links, so a host refuses a view's call to a gateway tool or to another server. A listing that
 * links no upstream view is returned as it is.
 */
export function isolateViews<T extends ListedTool>(tools: T[], viewPrefix: string, serverKey: string): T[] {
  const uiOf = (tool: T) => tool._meta?.ui as Record<string, unknown> | undefined;
  const linked = tools.filter((tool) => String(uiOf(tool)?.resourceUri ?? '').startsWith(viewPrefix));
  if (linked.length === 0) return tools;
  // Only a named server is ever exempt: gateway tools name none.
  const viewing = new Set<unknown>(
    linked.map((tool) => tool._meta?.[serverKey]).filter((name) => typeof name === 'string'),
  );
  return tools.flatMap((tool) => {
    if (viewing.has(tool._meta?.[serverKey])) return [tool];
    // Listed for apps only (ADR 0086 holds it back from the model): no view may call it either, so it
    // leaves this listing instead of becoming the model's.
    const visibility = uiOf(tool)?.visibility;
    if (Array.isArray(visibility) && !visibility.includes('model')) return [];
    return [{ ...tool, _meta: { ...tool._meta, ui: { ...uiOf(tool), visibility: ['model'] } } }];
  });
}

/** Apply {@link isolateViews} to this server's `tools/list` for a generic host. */
export function serveViewIsolation(
  server: McpServer,
  config: GatewayConfig,
  principal: Principal | undefined,
  keys: { viewPrefix: string; serverKey: string },
): void {
  // Justified cast: the accessor is `protected` on the SDK's Protocol class and has no public twin.
  const protocol = server.server as unknown as { _getRequestHandler(method: string): Handler | undefined };
  const list = protocol._getRequestHandler('tools/list');
  if (!list) return;
  server.server.setRequestHandler('tools/list', async (request, context) => {
    const listed = (await list(request as never, context)) as ListToolsResult;
    if (!unscopedViewHost(config, principal, context)) return listed;
    return { ...listed, tools: isolateViews(listed.tools, keys.viewPrefix, keys.serverKey) };
  });
}

/** The view handle a `tools/call` request names in its `_meta` (any value, for the caller to check), or undefined. */
export function viewMarker(ctx: ServerContext | undefined): unknown {
  const meta = ctx?.mcpReq._meta as Record<string, unknown> | undefined;
  return meta?.[META_VIEW];
}

type Handler = (request: { params: { name: string } }, context: ServerContext) => Promise<unknown>;

/**
 * Refuse every view-marked `tools/call` of a statically registered tool (the meta-tools such as
 * `mcp_call_tool`, and every other gateway tool): a view may call only direct tools of its own
 * connection, which are dynamic and checked by their source. Installed once every tool handler is in
 * place, with federation on; the SDK handler is taken through `_getRequestHandler` as
 * `serveDynamicTools` does (SDK internals pinned with the SDK version).
 */
export function refuseViewCallsToGatewayTools(server: McpServer, staticTools: ReadonlySet<string>): void {
  // Justified cast: the accessor is `protected` on the SDK's Protocol class and has no public twin.
  const protocol = server.server as unknown as { _getRequestHandler(method: string): Handler | undefined };
  const call = protocol._getRequestHandler('tools/call');
  if (!call) return;
  server.server.setRequestHandler('tools/call', async (request, context) => {
    if (viewMarker(context) !== undefined && staticTools.has(request.params.name))
      return viewCallToGatewayToolRefusal();
    return (await call(request, context)) as CallToolResult;
  });
}

/** The refusal of a view-marked call to a tool that is not a direct upstream tool. */
export function viewCallToGatewayToolRefusal(): CallToolResult {
  return toolError(
    'view_scope_violation',
    "A view may call only its own server's direct tools",
    'Gateway and meta-tools are separate operations a person starts outside the view.',
  );
}
