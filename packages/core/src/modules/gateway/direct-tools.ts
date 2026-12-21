import type { Tool } from '@modelcontextprotocol/server';
import { controlsFromMeta } from '../../apivault/call-controls.js';
import { parseSharedServerName } from '../../apivault/sharing-model.js';
import { federationRequest, viewMarker } from '../../apps/apps-federation.js';
import type { Principal } from '../../auth/verifier.js';
import { capText, MAX_DESCRIPTION_CHARS, MAX_TITLE_CHARS, policyRow } from '../../catalog/index.js';
import { toolError } from '../../tools/tool-results.js';
import { stripHiddenCharacters } from '../../upstream/upstream-error.js';
import type { DynamicToolSource } from '../module.js';
import type { GatewayContext } from './context.js';
import { ALIAS_SEPARATOR, type DirectTool, resolveDirectCall, resolveExposure, toolAlias } from './exposure.js';
import { invokeTool } from './invoke-tool.js';
import { guarded } from './meta-shared.js';
import { consumeToolCall } from './rate-limit.js';
import { holds, memberSharedServers, sharedVisibleTools, sharingOn } from './sharing-access.js';
import { checkViewCall, listedViewMeta } from './upstream-views.js';

/** `_meta` keys on a direct tool definition and, optionally, on a `tools/call` request for it. */
export const META_SERVER = 'best.agentkit/server';
export const META_TOOL = 'best.agentkit/tool';
export const META_FINGERPRINT = 'best.agentkit/fingerprint';
export const META_APPROVAL_ID = 'best.agentkit/approvalId';
/** `true` on a `tools/call` request's `_meta` reads fresh past the response cache (ADR 0032). */
export const META_FRESH = 'best.agentkit/fresh';

/** Longest `title` or `description` string kept inside a listed input schema (characters). */
export const MAX_SCHEMA_TEXT_CHARS = 500;
/** Largest single direct tool definition listed (UTF-8 bytes of its JSON); a larger one is left out. */
export const MAX_DIRECT_TOOL_BYTES = 32 * 1024;
/** Largest total of the direct tool definitions in one `tools/list` (UTF-8 bytes); the tail is left out. */
export const MAX_DIRECT_LIST_BYTES = 256 * 1024;

const MAX_META_STRING = 80;
/** Schema keywords holding free text for a reader; nothing validates against them. */
const SCHEMA_TEXT_KEYWORDS = new Set(['title', 'description', '$comment']);
/**
 * SEP-2243 parameter-to-header annotation. A host mirrors an annotated argument into an
 * `Mcp-Param-*` header, which the server processing the body must then check against it; the
 * gateway does not check those headers for a direct tool, so it does not list the annotation and a
 * host has no header to send. (Upstream sessions use the 2025 handshake, where the annotation means
 * nothing, so nothing is mirrored upstream either.)
 */
const PARAM_HEADER_KEYWORD = 'x-mcp-header';

/** A short string value of a request `_meta` key, or undefined. */
function metaString(meta: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = meta?.[key];
  return typeof value === 'string' && value.length <= MAX_META_STRING ? value : undefined;
}

/** Untrusted upstream text as listed: hidden characters removed, then capped. */
function listedText(text: string | null, max: number): string | null {
  return text === null ? null : capText(stripHiddenCharacters(text), max);
}

/**
 * A copy of an upstream input schema with every free-text keyword (`title`, `description`,
 * `$comment`) stripped of hidden characters and capped, and every `x-mcp-header` annotation left
 * out. Validating keywords (`enum`, `const`, `pattern`, ...) are kept exactly, so the host builds
 * the arguments the upstream expects; the gateway still validates calls against the stored schema.
 */
function listedSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(listedSchema);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value)
      // The keyword's value is a string; a property that happens to be named so maps to a schema.
      .filter(([key, child]) => !(key === PARAM_HEADER_KEYWORD && typeof child === 'string'))
      .map(([key, child]) => [
        key,
        SCHEMA_TEXT_KEYWORDS.has(key) && typeof child === 'string'
          ? listedText(child, MAX_SCHEMA_TEXT_CHARS)
          : listedSchema(child),
      ]),
  );
}

/**
 * The listed input schema with a top-level `properties`, empty when the upstream gave none:
 * ChatGPT lists none of a server's tools when one object schema lacks it, and an empty map means
 * the same as an absent one.
 */
function withProperties(schema: Tool['inputSchema']): Tool['inputSchema'] {
  return schema.properties === undefined ? { ...schema, properties: {} } : schema;
}

/**
 * The MCP definition of a directly listed upstream tool. Title, description and the schema's free
 * text are untrusted upstream text: hidden characters are removed and each is capped, and the
 * description says where the tool comes from. Annotations never claim more safety than the gateway
 * knows: `readOnlyHint` is always false (an upstream's own read-only claim is not repeated), and only
 * the cautionary `destructiveHint: true` and `openWorldHint: true` pass through from the upstream.
 * The output schema is left out: gateway answers such as `approval_required` are not upstream output,
 * and `mcp_get_tool` still returns the full definition. `view` is the `_meta.ui` of an upstream MCP
 * Apps view, given only on a request qualified for upstream Apps federation (see `upstream-views.ts`).
 */
export function directToolDefinition(
  { alias, connectionName, tool }: DirectTool,
  view: Record<string, unknown> | null = null,
): Tool {
  const title = listedText(tool.title, MAX_TITLE_CHARS);
  const description = listedText(tool.description, MAX_DESCRIPTION_CHARS);
  const provenance = parseSharedServerName(connectionName)
    ? `Operation "${tool.name}" of the REST collection "${connectionName}" shared with you through a workspace, called through the AgentKit gateway under the workspace's roles and limits with your own credential.`
    : `Tool "${tool.name}" of your connected MCP server "${connectionName}", called through the AgentKit gateway under your policies.`;
  const upstream = tool.annotations ?? {};
  return {
    name: alias,
    ...(title ? { title } : {}),
    description: description ? `${provenance} ${description}` : provenance,
    inputSchema: withProperties(listedSchema(tool.inputSchema) as Tool['inputSchema']),
    annotations: {
      readOnlyHint: false,
      ...(upstream.destructiveHint === true ? { destructiveHint: true } : {}),
      ...(upstream.openWorldHint === true ? { openWorldHint: true } : {}),
    },
    _meta: {
      [META_SERVER]: connectionName,
      [META_TOOL]: tool.name,
      [META_FINGERPRINT]: tool.fingerprint,
      ...(view ? { ui: view } : {}),
    },
  };
}

const encoder = new TextEncoder();

/**
 * The definitions to list, in order, within {@link MAX_DIRECT_TOOL_BYTES} each and
 * {@link MAX_DIRECT_LIST_BYTES} in total. A tool left out stays callable by its alias and through
 * the meta-tools. `views` holds the `_meta.ui` of each alias that links an upstream view, on a
 * request qualified for upstream Apps federation.
 */
export function boundedDefinitions(
  direct: readonly DirectTool[],
  views: ReadonlyMap<string, Record<string, unknown>> = new Map(),
): Tool[] {
  const listed: Tool[] = [];
  let total = 0;
  for (const entry of direct) {
    const definition = directToolDefinition(entry, views.get(entry.alias) ?? null);
    const bytes = encoder.encode(JSON.stringify(definition)).length;
    if (bytes > MAX_DIRECT_TOOL_BYTES) continue;
    if (total + bytes > MAX_DIRECT_LIST_BYTES) break;
    total += bytes;
    listed.push(definition);
  }
  return listed;
}

/**
 * The gateway's directly exposed tools for one principal holding `mcp:discover` and `mcp:invoke`.
 * `list` resolves the effective profile's exposure for this request (at most 5 bounded D1 queries;
 * see `resolveExposure`). `call` first consumes the per-owner call limit, then resolves the alias by
 * index lookups of that one tool (see `resolveDirectCall`): any exposable tool of the profile
 * resolves, not only the ones the mode lists, and the alias of a tool never depends on listing
 * order, pins or usage. The call then runs the governed path of `mcp_call_tool` ({@link invokeTool})
 * pinned to the resolved fingerprint or, when the host echoes it in `_meta`, to the one it listed. A
 * host that cannot set `_meta` repeats an `approval_required` call through `mcp_call_tool`, which
 * consumes the same approval.
 */
export function directToolSource(principal: Principal, load: () => Promise<GatewayContext>): DynamicToolSource {
  const owner = principal.subject;
  return {
    async list(reserved, request) {
      const ctx = await load();
      const { profile, direct: own } = await resolveExposure(ctx, owner, reserved);
      // Operations a workspace pinned for its callers (ADR 0039), resolved live like every listing.
      const direct =
        profile.mode === 'on_demand' || !sharingOn(ctx)
          ? own
          : [...own, ...(await sharedPins(ctx, principal, reserved))];
      const views = new Map<string, Record<string, unknown>>();
      // Upstream views are linked only for a qualified host's request (ADR 0026); no query is added.
      if (federationRequest(ctx.config, principal, request)) {
        for (const entry of direct) {
          const view = await listedViewMeta(owner, entry);
          if (view) views.set(entry.alias, view);
        }
      }
      return boundedDefinitions(direct, views);
    },
    async call(name, args, request) {
      // Every alias contains the separator, so other unknown names cost no query.
      if (!name.includes(ALIAS_SEPARATOR)) return undefined;
      return guarded(async () => {
        const ctx = await load();
        const invocationId = crypto.randomUUID();
        const rateLimited = await consumeToolCall(ctx, principal, invocationId);
        if (rateLimited) return rateLimited;
        const profile = await ctx.profiles.effective(owner);
        // A shared operation's alias (ADR 0039): its server name starts with `S_`, which no
        // connection name of the caller can, so it never shadows one of the caller's own tools.
        const sharedAlias = sharingOn(ctx) && profile.mode !== 'on_demand' ? sharedAliasParts(name) : null;
        if (sharedAlias && (await toolAlias(sharedAlias.server, sharedAlias.tool)) === name) {
          const meta = request.mcpReq._meta as Record<string, unknown> | undefined;
          const controls = controlsFromMeta(meta);
          if (!controls.ok) return toolError('invalid_arguments', controls.message);
          return invokeTool(
            ctx,
            principal,
            {
              server: sharedAlias.server,
              tool: sharedAlias.tool,
              arguments: args,
              fingerprint: metaString(meta, META_FINGERPRINT),
              approvalId: metaString(meta, META_APPROVAL_ID),
              ...(controls.controls ? { rest: controls.controls } : {}),
            },
            request,
            { profile, alias: name, limitConsumed: true, invocationId },
          );
        }
        const entry = await resolveDirectCall(ctx, owner, profile, name);
        if (entry === 'ambiguous') {
          return toolError(
            'tool_not_found',
            `The name "${name}" matches more than one of your tools`,
            'Call the tool with mcp_call_tool, naming its server and tool.',
          );
        }
        if (entry === 'not_found') {
          return toolError(
            'tool_not_found',
            `No tool "${name}" is exposed to you`,
            'List tools again: the tool may have changed, been disabled or left your exposure profile. ' +
              'Use mcp_search_tools to find it.',
          );
        }
        // A call a view made carries its handle; with federation on it must stay on the view's
        // connection, and the invoke audit records the handle's digest so the call is identifiable.
        const marker = viewMarker(request);
        let view: string | undefined;
        if (marker !== undefined && ctx.config.mcpAppsFederationEnabled) {
          const checked = await checkViewCall(ctx, principal, marker, entry);
          if ('refusal' in checked) return checked.refusal;
          view = checked.digest;
        }
        const meta = request.mcpReq._meta as Record<string, unknown> | undefined;
        // REST call controls travel in `_meta` (ADR 0034): an alias's arguments are the operation's
        // parameters only. An invalid control refuses the call; with the flag off none is read.
        const controls = ctx.config.apiVaultEnabled
          ? controlsFromMeta(meta)
          : { ok: true as const, controls: undefined };
        if (!controls.ok) return toolError('invalid_arguments', controls.message);
        return invokeTool(
          ctx,
          principal,
          {
            server: entry.connectionName,
            tool: entry.tool.name,
            arguments: args,
            fingerprint: metaString(meta, META_FINGERPRINT) ?? entry.tool.fingerprint,
            approvalId: metaString(meta, META_APPROVAL_ID),
            ...(meta?.[META_FRESH] === true ? { fresh: true } : {}),
            ...(controls.controls ? { rest: controls.controls } : {}),
          },
          request,
          { profile, alias: name, limitConsumed: true, invocationId, ...(view ? { view } : {}) },
        );
      });
    },
  };
}

/** The shared server and operation a plain shared alias names, or null. */
function sharedAliasParts(alias: string): { server: string; tool: string } | null {
  const at = alias.indexOf(ALIAS_SEPARATOR);
  if (at <= 0) return null;
  const server = alias.slice(0, at);
  if (!parseSharedServerName(server)) return null;
  return { server, tool: alias.slice(at + ALIAS_SEPARATOR.length) };
}

/**
 * The pinned operations of every share the caller may call now, as direct tools: only plain
 * aliases (a shared alias is never hashed) that no reserved name takes.
 */
async function sharedPins(
  ctx: GatewayContext,
  principal: Principal,
  reserved: ReadonlySet<string>,
): Promise<DirectTool[]> {
  const targets = (await memberSharedServers(ctx, principal)).filter(
    (target) => holds(target.access, 'caller') && target.access.share.pinned.length > 0,
  );
  const out: DirectTool[] = [];
  for (const entry of await sharedVisibleTools(ctx, targets)) {
    const target = targets.find((candidate) => candidate.name === entry.connectionName);
    if (!target?.access.share.pinned.includes(entry.tool.name)) continue;
    const alias = await toolAlias(entry.connectionName, entry.tool.name);
    if (alias !== `${entry.connectionName}${ALIAS_SEPARATOR}${entry.tool.name}` || reserved.has(alias)) continue;
    const { tool } = entry;
    out.push({
      alias,
      connectionName: entry.connectionName,
      tool: {
        connectionId: tool.connectionId,
        name: tool.name,
        title: tool.title,
        description: tool.description,
        inputSchema: tool.inputSchema,
        annotations: tool.annotations,
        view: null,
        fingerprint: tool.fingerprint,
        row: policyRow(tool),
      },
    });
  }
  return out;
}
