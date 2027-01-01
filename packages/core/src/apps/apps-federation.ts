import type { CallToolResult, McpServer, ServerContext } from '@modelcontextprotocol/server';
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
 * OAuth clients the operator qualified (`MCP_APPS_FEDERATION_CLIENTS`) are served; every other
 * request answers exactly as without federation.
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

/**
 * Whether this request may see upstream views: federation is on, the caller's client is qualified,
 * and on the 2026-07-28 wire the request declares MCP Apps with the HTML view MIME type and this
 * extension (with no revision, or the one the gateway implements).
 */
export function federationRequest(
  config: GatewayConfig,
  principal: Principal | undefined,
  ctx: ServerContext | undefined,
): boolean {
  if (!federationClient(config, principal) || !clientSupportsApps(ctx)) return false;
  const settings = declaredExtension(ctx, APPS_FEDERATION_EXTENSION_ID);
  if (!settings) return false;
  return settings.revision === undefined || settings.revision === APPS_FEDERATION_REVISION;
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
