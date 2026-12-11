import type { CallToolResult, ReadResourceResult, ServerContext } from '@modelcontextprotocol/server';
import { APP_MIME_TYPE } from '../../apps/mcp-apps.js';
import type { Principal } from '../../auth/verifier.js';
import { toolNameHash } from '../../catalog/fingerprint.js';
import { appCallable, jsonBytes, MAX_VIEW_META_BYTES, type UpstreamToolView } from '../../catalog/upstream-view.js';
import { canonicalJson } from '../../policy/canonical-json.js';
import { toolError } from '../../tools/tool-results.js';
import { CONNECTION_NAME, type UpstreamConnection } from '../../upstream/connection-model.js';
import { toBase64Url } from '../../upstream/oauth-http.js';
import { readResource } from '../../upstream/upstream-client.js';
import { resourceNotFound } from './content-errors.js';
import type { GatewayContext } from './context.js';
import { META_FINGERPRINT, META_SERVER } from './direct-tools.js';
import { type DirectTool, loadOwnerPolicies, resolveDirectCall, toolAlias } from './exposure.js';
import { auditProbe, governed, PresentRefusal } from './federated-content.js';
import { profileCoversConnection } from './profile-store.js';

/**
 * Upstream MCP Apps views served through the gateway to qualified hosts (ADR 0026, Option C). A
 * model-visible direct tool whose upstream links a view is listed, to a qualifying request only,
 * with `_meta.ui.resourceUri` set to a gateway handle:
 * `ui://agentkit-mcp-upstream/<connection name>/<tool name hash>.<digest>`. The digest covers the
 * owner, the connection id, the tool, its current fingerprint (which covers the view link) and the
 * upstream's own view URI, so a handle is opaque, carries no secret and no upstream URI, never
 * collides across connections or owners, and stops resolving the moment any of them changes.
 *
 * A `resources/read` of a handle repeats every check at read time: the handle must resolve, for the
 * caller, to a tool of the caller's enabled connection that is exposable as a direct tool under the
 * effective profile and the owner's policies at its current fingerprint. Anything else, a guessed,
 * stale (fingerprint changed), expired (tool no longer listed upstream, so stale in the catalog) or
 * revoked (connection removed or disabled, tool disabled or quarantined, profile or policy changed)
 * handle included, answers resource-not-found like an unknown URI. A resolved handle is read from
 * that one connection's catalogued view URI through the governed federated path (rate limit,
 * connection policy, request budget, SSRF-safe egress, audit) and the answer is validated, never
 * rewritten: exactly one `text/html;profile=mcp-app` document of at most
 * {@link MAX_VIEW_DOCUMENT_BYTES}, `_meta.ui` of at most {@link MAX_VIEW_META_BYTES} with a
 * well-formed CSP, and no credential of the connection inside it; anything else is a typed refusal.
 * Upstream `permissions` and `domain` are always dropped.
 */

export const UPSTREAM_VIEW_URI_PREFIX = 'ui://agentkit-mcp-upstream/';
/** Largest upstream view document (UTF-8 bytes) served; a larger one is refused, never truncated. */
export const MAX_VIEW_DOCUMENT_BYTES = 512 * 1024;
/** Result byte cap of one view read: room for the document and its metadata as JSON. */
const MAX_VIEW_RESULT_BYTES = 2 * MAX_VIEW_DOCUMENT_BYTES + MAX_VIEW_META_BYTES;
/** Most entries in one CSP domain list of a view. */
export const MAX_VIEW_CSP_DOMAINS = 32;
/** The CSP domain lists the MCP Apps specification defines; others are dropped. */
const CSP_KEYS = ['connectDomains', 'resourceDomains', 'frameDomains', 'baseUriDomains'] as const;
/** An origin as a CSP source: https or wss, an optional leading `*.` label, an optional port. */
const CSP_ORIGIN =
  /^(?:https|wss):\/\/(?:\*\.)?[A-Za-z0-9](?:[A-Za-z0-9-]{0,62})(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,62}))*(?::\d{1,5})?$/;
const HANDLE = /^ui:\/\/agentkit-mcp-upstream\/([^/]{1,64})\/([0-9a-f]{8})\.([A-Za-z0-9_-]{32})$/;
/** Most catalog rows one handle's name hash may match (a hash collision is rare). */
const MAX_HANDLE_ROWS = 8;
const HANDLE_PURPOSE = 'agentkit-mcp/upstream-view/v1';

const encoder = new TextEncoder();

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Whether `uri` is in the upstream view namespace (it may still name nothing). */
export function isUpstreamViewUri(uri: string): boolean {
  return uri.startsWith(UPSTREAM_VIEW_URI_PREFIX);
}

/** The digest part of a handle, the only part of it the audit records (never the upstream URI). */
export function handleDigest(handle: string): string {
  return handle.slice(handle.lastIndexOf('/') + 1);
}

/** The gateway handle of one tool's view for `owner`. */
export async function viewHandle(owner: string, connectionName: string, tool: DirectTool['tool']): Promise<string> {
  if (!tool.view?.resourceUri) throw new Error('the tool links no view');
  const material = canonicalJson({
    purpose: HANDLE_PURPOSE,
    owner,
    connectionId: tool.connectionId,
    tool: tool.name,
    fingerprint: tool.fingerprint,
    uri: tool.view.resourceUri,
  });
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(material)));
  return `${UPSTREAM_VIEW_URI_PREFIX}${connectionName}/${await toolNameHash(tool.name)}.${toBase64Url(digest.subarray(0, 24))}`;
}

/**
 * The `_meta.ui` a direct tool is listed with on a qualifying request: the handle of its view and
 * its visibility, or the visibility alone of a model-only tool without a view (so the host refuses
 * a view's call to it), or null when the catalog keeps neither.
 */
export async function listedViewMeta(owner: string, entry: DirectTool): Promise<Record<string, unknown> | null> {
  const { view } = entry.tool;
  if (!view) return null;
  return {
    ...(view.resourceUri ? { resourceUri: await viewHandle(owner, entry.connectionName, entry.tool) } : {}),
    ...(view.visibility ? { visibility: view.visibility } : {}),
  };
}

/** A handle resolved for its caller: the connection and the exposable direct tool whose view it names. */
export interface ResolvedView {
  connection: UpstreamConnection;
  entry: DirectTool & { tool: DirectTool['tool'] & { view: UpstreamToolView & { resourceUri: string } } };
}

/**
 * Resolve a handle for `principal`, or null. At most 4 D1 queries before the candidate checks
 * (profile, connection, the rows with the handle's name hash), then the direct call resolution of
 * each candidate (normally one).
 */
export async function resolveViewHandle(
  ctx: GatewayContext,
  principal: Principal,
  uri: string,
): Promise<ResolvedView | null> {
  const parsed = HANDLE.exec(uri);
  const connectionName = parsed?.[1];
  const nameHash = parsed?.[2];
  if (!connectionName || !nameHash || !CONNECTION_NAME.test(connectionName)) return null;
  const owner = principal.subject;
  const [profile, connection] = await Promise.all([
    ctx.profiles.effective(owner),
    ctx.connections.getByName(owner, connectionName),
  ]);
  // The owner's opt-in is checked on every read and marked call, so opting out revokes every handle at once.
  if (!connection?.enabled || !connection.appsFederation || !profileCoversConnection(profile, connection.id)) {
    return null;
  }
  const { results } = await ctx.db
    .prepare(
      `SELECT name FROM catalog_tools
       WHERE owner = ? AND connection_id = ? AND name_hash = ? AND ui_view IS NOT NULL LIMIT ?`,
    )
    .bind(owner, connection.id, nameHash, MAX_HANDLE_ROWS)
    .all<{ name: string }>();
  for (const { name } of results) {
    const entry = await resolveDirectCall(ctx, owner, profile, await toolAlias(connection.name, name));
    if (typeof entry === 'string' || entry.tool.connectionId !== connection.id || entry.tool.name !== name) continue;
    if (!entry.tool.view?.resourceUri || (await viewHandle(owner, connection.name, entry.tool)) !== uri) continue;
    return { connection, entry: entry as ResolvedView['entry'] };
  }
  return null;
}

/** The view's CSP as relayed: the specification's domain lists, each validated; null when malformed. */
function relayedCsp(csp: unknown): Record<string, string[]> | null {
  if (csp === undefined) return {};
  if (!isRecord(csp)) return null;
  const relayed: Record<string, string[]> = {};
  for (const key of CSP_KEYS) {
    const list = csp[key];
    if (list === undefined) continue;
    if (!Array.isArray(list) || list.length > MAX_VIEW_CSP_DOMAINS) return null;
    if (!list.every((entry) => typeof entry === 'string' && entry.length <= 256 && CSP_ORIGIN.test(entry))) {
      return null;
    }
    relayed[key] = [...new Set(list as string[])];
  }
  return relayed;
}

const refuse = (code: string, message: string, remediation: string) => new PresentRefusal(code, message, remediation);
const UPSTREAM_FIX = "The upstream server's view must be fixed; the tool's text and structured result still work.";

/** The view document's text, decoded from a blob when the upstream sent one, or null. */
function documentText(content: Record<string, unknown>): string | null {
  if (typeof content.text === 'string') return content.text;
  if (typeof content.blob !== 'string') return null;
  try {
    const std = content.blob.replace(/-/g, '+').replace(/_/g, '/');
    const bytes = Uint8Array.from(atob(std), (c) => c.charCodeAt(0));
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/**
 * The view as a qualified host receives it, validated and never rewritten: the gateway handle as its
 * URI, the document unchanged, the relayed CSP and `prefersBorder`, and the gateway's provenance.
 */
export function presentView(
  result: ReadResourceResult,
  resolved: ResolvedView,
  handle: string,
  secrets: readonly string[],
): ReadResourceResult {
  const { tool } = resolved.entry;
  const contents = Array.isArray(result.contents) ? result.contents : [];
  const [content] = contents;
  if (contents.length !== 1 || !isRecord(content) || content.uri !== tool.view.resourceUri) {
    throw refuse('invalid_view', 'The upstream answered the view read without exactly one view document', UPSTREAM_FIX);
  }
  if (content.mimeType !== APP_MIME_TYPE) {
    throw refuse('invalid_view_mime_type', `The upstream view is not of type ${APP_MIME_TYPE}`, UPSTREAM_FIX);
  }
  const text = documentText(content);
  if (text === null) throw refuse('invalid_view', 'The upstream view document is not UTF-8 text', UPSTREAM_FIX);
  if (encoder.encode(text).length > MAX_VIEW_DOCUMENT_BYTES) {
    throw refuse('view_too_large', `The upstream view document exceeds ${MAX_VIEW_DOCUMENT_BYTES} bytes`, UPSTREAM_FIX);
  }
  if (secrets.some((secret) => secret.length > 0 && text.includes(secret))) {
    throw refuse(
      'view_contains_credential',
      "The upstream view document contains this connection's credential, so it is not served",
      'Rotate the credential and fix the upstream server, then reconnect.',
    );
  }
  const meta = isRecord(content._meta) ? content._meta : {};
  const ui = meta.ui;
  if (ui !== undefined && !isRecord(ui)) {
    throw refuse('invalid_view_metadata', 'The upstream view metadata is malformed', UPSTREAM_FIX);
  }
  if (ui !== undefined && jsonBytes(ui) > MAX_VIEW_META_BYTES) {
    throw refuse(
      'view_metadata_too_large',
      `The upstream view metadata exceeds ${MAX_VIEW_META_BYTES} bytes`,
      UPSTREAM_FIX,
    );
  }
  const csp = relayedCsp(ui?.csp);
  if (csp === null) throw refuse('invalid_view_metadata', 'The upstream view CSP is malformed', UPSTREAM_FIX);
  return {
    contents: [
      {
        uri: handle,
        mimeType: APP_MIME_TYPE,
        text,
        _meta: {
          // Upstream `permissions` and `domain` widen the sandbox and are always dropped.
          ui: { csp, ...(typeof ui?.prefersBorder === 'boolean' ? { prefersBorder: ui.prefersBorder } : {}) },
          [META_SERVER]: resolved.connection.name,
          [META_FINGERPRINT]: tool.fingerprint,
        },
      },
    ],
  };
}

/**
 * Read one upstream view for a qualifying request. An unresolvable handle is audited as a probe
 * (rate limited) and answers resource-not-found; a resolved one is read through the governed path.
 */
export async function readUpstreamView(
  ctx: GatewayContext,
  principal: Principal,
  uri: string,
  request: ServerContext,
): Promise<ReadResourceResult> {
  const action = 'gateway.resource.read';
  const resolved = await resolveViewHandle(ctx, principal, uri);
  if (!resolved) {
    await auditProbe(ctx, principal, action, 'upstream_view', 'resource_not_found');
    throw resourceNotFound(uri);
  }
  const rules = await loadOwnerPolicies(ctx.db, principal.subject);
  const { connection, entry } = resolved;
  return governed(ctx, principal, request, {
    action,
    connection,
    rules,
    kind: 'app_view',
    // The handle's digest, never the upstream URI.
    item: handleDigest(uri),
    maxResultBytes: MAX_VIEW_RESULT_BYTES,
    run: (upstream, options) => readResource(upstream, entry.tool.view.resourceUri, options),
    present: (result, secrets) => presentView(result, resolved, uri, secrets),
  });
}

/** What a view-marked call may do: proceed, recording the handle's digest, or the refusal to answer. */
export type ViewCallCheck = { digest: string } | { refusal: CallToolResult };

/**
 * Check a `tools/call` a view marked with its handle. The handle must still resolve for the caller,
 * name the same connection as the called direct tool, and the tool's visibility must include
 * `"app"` (a model-only tool is not a view's to call). A refusal is audited as a denied invoke; an
 * allowed call returns the handle's digest, which the invoke audit records so the call is
 * identifiable as a view's.
 */
export async function checkViewCall(
  ctx: GatewayContext,
  principal: Principal,
  marker: unknown,
  entry: DirectTool,
): Promise<ViewCallCheck> {
  const resolved = typeof marker === 'string' ? await resolveViewHandle(ctx, principal, marker) : null;
  const refusal = !resolved
    ? {
        reason: 'view_handle_invalid',
        result: toolError(
          'view_scope_violation',
          'The view that made this call is no longer valid for you',
          'Reopen the view from a fresh tool listing; a person can call the tool directly.',
        ),
      }
    : resolved.connection.id !== entry.tool.connectionId
      ? {
          reason: 'view_other_connection',
          result: toolError(
            'view_scope_violation',
            `A view of server "${resolved.connection.name}" may call only that server's tools`,
            'A call to another server is a separate operation a person starts outside the view.',
          ),
        }
      : !appCallable(entry.tool.view)
        ? {
            reason: 'view_tool_not_app_visible',
            result: toolError(
              'view_scope_violation',
              `The upstream marked tool "${entry.tool.name}" callable only by the model, not by a view`,
              'A person or the model can call the tool directly, outside the view.',
            ),
          }
        : null;
  if (!refusal) return { digest: handleDigest(marker as string) };
  await ctx.audit.record(principal, {
    action: 'gateway.tool.invoke',
    outcome: 'denied',
    target: `${entry.tool.connectionId}/${entry.tool.name}`,
    detail: {
      connectionId: entry.tool.connectionId,
      tool: entry.tool.name,
      reason: refusal.reason,
      // The digest of a handle that resolved for the caller; an unresolved marker is never echoed.
      ...(resolved ? { view: handleDigest(marker as string) } : {}),
    },
  });
  return { refusal: refusal.result };
}
