import {
  type ListToolsResult,
  type McpServer,
  type ReadResourceResult,
  ResourceNotFoundError,
  type ServerContext,
} from '@modelcontextprotocol/server';
import type { Principal } from '../auth/verifier.js';
import { appDocument } from './app-document.js';
import { APP_URI_PREFIX, APP_VIEWS, type AppView } from './app-views.js';

/**
 * The MCP Apps extension (`io.modelcontextprotocol/ui`, SEP-1865) as the gateway serves it: its own
 * read-only views, never an upstream's. With `MCP_APPS_ENABLED`, the registry advertises the
 * extension on the 2026-07-28 era. Then, only on a request whose client declares the extension with
 * the `text/html;profile=mcp-app` MIME type in its per-request capabilities:
 *
 * - `tools/list` adds `_meta.ui.resourceUri` to the linked tools of each view the caller may read.
 *   Tools a model calls as steps link no view ({@link AppView.linksTools}).
 *   No tool is added, and the tools' results are unchanged, so a host without MCP Apps works as before.
 * - `resources/read` serves a view's document for a `ui://agentkit-mcp/` URI. A view the caller may
 *   not read, or a request that did not declare the extension, gets resource-not-found, exactly
 *   like an unknown URI. Views are left out of `resources/list`, which the extension allows.
 *
 * The 2025-11-25 era is not served: serving is stateless, so no later request carries what the
 * client declared in `initialize`. Decisions are in ADR 0024.
 */

export const APPS_EXTENSION_ID = 'io.modelcontextprotocol/ui';
/** The MIME type of an MCP Apps HTML view. */
export const APP_MIME_TYPE = 'text/html;profile=mcp-app';

const MIN_PROTOCOL_VERSION = '2026-07-28';
const PROTOCOL_VERSION_KEY = 'io.modelcontextprotocol/protocolVersion';
const CLIENT_CAPABILITIES_KEY = 'io.modelcontextprotocol/clientCapabilities';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Advertise the extension on this request's server; the extension registry calls it. */
export function registerAppsExtension(server: McpServer): void {
  server.server.registerCapabilities({ extensions: { [APPS_EXTENSION_ID]: {} } });
}

/**
 * The settings object this request's client declared for extension `id` in its per-request
 * capabilities on the 2026-07-28 wire, or undefined (an older revision, no declaration, or settings
 * that are not an object).
 */
export function declaredExtension(ctx: ServerContext | undefined, id: string): Record<string, unknown> | undefined {
  const envelope: unknown = ctx?.mcpReq.envelope;
  if (!isRecord(envelope)) return undefined;
  const version = envelope[PROTOCOL_VERSION_KEY];
  if (typeof version !== 'string' || version < MIN_PROTOCOL_VERSION) return undefined;
  const capabilities = envelope[CLIENT_CAPABILITIES_KEY];
  const extensions = isRecord(capabilities) ? capabilities.extensions : undefined;
  const settings = isRecord(extensions) ? extensions[id] : undefined;
  return isRecord(settings) ? settings : undefined;
}

/** Whether this request's client declared MCP Apps with the HTML view MIME type on the 2026-07-28 wire. */
export function clientSupportsApps(ctx: ServerContext | undefined): boolean {
  const apps = declaredExtension(ctx, APPS_EXTENSION_ID);
  if (!apps || !Array.isArray(apps.mimeTypes)) return false;
  return apps.mimeTypes.includes(APP_MIME_TYPE);
}

/** The views served to `principal` given the tools registered for it on this request. */
export function servedViews(principal: Principal | undefined, registered: ReadonlySet<string>): AppView[] {
  return APP_VIEWS.filter((view) => view.allowed(principal) && view.tools.some((tool) => registered.has(tool)));
}

/** A view's document is the same for every caller, so it is built once per view and process. */
const documents = new Map<string, Promise<string>>();

function documentOf(view: AppView): Promise<string> {
  let document = documents.get(view.uri);
  if (!document) {
    document = appDocument(view);
    document.catch(() => documents.delete(view.uri));
    documents.set(view.uri, document);
  }
  return document;
}

/** The `resources/read` result of one view. Its CSP metadata declares no external domain and no permission. */
export async function readAppView(view: AppView): Promise<ReadResourceResult> {
  return {
    contents: [
      {
        uri: view.uri,
        mimeType: APP_MIME_TYPE,
        text: await documentOf(view),
        _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] }, prefersBorder: true } },
      },
    ],
  };
}

type Handler = (request: unknown, context: ServerContext) => Promise<unknown>;

/**
 * Serve the views on one per-request server, after every tool and content source is in place. The
 * SDK's current `tools/list` and `resources/read` handlers are taken through `_getRequestHandler`
 * (SDK internals pinned with the SDK version, as `serveDynamicTools` does) and wrapped; everything
 * that is not a view, and every request that did not declare the extension, reaches them unchanged.
 */
export function serveMcpApps(
  server: McpServer,
  deps: { principal: Principal | undefined; registered: ReadonlySet<string> },
): void {
  const views = servedViews(deps.principal, deps.registered);
  if (views.length === 0) return;
  const byUri = new Map(views.map((view) => [view.uri, view]));
  const linked = new Map<string, string>();
  for (const view of views) {
    if (view.linksTools === false) continue;
    for (const tool of view.tools) if (deps.registered.has(tool)) linked.set(tool, view.uri);
  }
  // Justified cast: the accessor is `protected` on the SDK's Protocol class and has no public twin.
  const protocol = server.server as unknown as { _getRequestHandler(method: string): Handler | undefined };
  const list = protocol._getRequestHandler('tools/list');
  const read = protocol._getRequestHandler('resources/read');
  if (!list) throw new Error('the MCP SDK did not install its tool handlers');
  server.server.setRequestHandler('tools/list', async (request, context) => {
    const listed = (await list(request, context)) as ListToolsResult;
    if (!clientSupportsApps(context)) return listed;
    return {
      ...listed,
      tools: listed.tools.map((tool) => {
        const resourceUri = linked.get(tool.name);
        return resourceUri ? { ...tool, _meta: { ...tool._meta, ui: { resourceUri } } } : tool;
      }),
    };
  });
  server.server.setRequestHandler('resources/read', async (request, context) => {
    const { uri } = request.params;
    if (uri.startsWith(APP_URI_PREFIX)) {
      const view = byUri.get(uri);
      if (!view || !clientSupportsApps(context)) throw new ResourceNotFoundError(uri);
      return readAppView(view);
    }
    if (!read) throw new ResourceNotFoundError(uri);
    return read(request, context) as never;
  });
}
