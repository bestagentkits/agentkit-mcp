import type {
  CompleteRequest,
  CompleteResult,
  ListPromptsResult,
  ListResourcesResult,
  ListResourceTemplatesResult,
  Prompt,
  Resource,
  ResourceTemplateType,
} from '@modelcontextprotocol/server';
import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import { federationRequest } from '../../apps/apps-federation.js';
import { hasScope, SCOPES, type Scope } from '../../auth/scopes.js';
import type { Principal } from '../../auth/verifier.js';
import {
  type CatalogItem,
  type CatalogItemDefinition,
  type CatalogItemPosition,
  listCatalogItemPage,
  MAX_RESOURCE_URI_CHARS,
} from '../../catalog/catalog-items.js';
import type { DynamicContentSource, ScopeChallenge, ScopeChallengeContext } from '../module.js';
import { artifactIdOfUri, readArtifactResource } from './artifact-tools.js';
import {
  guardedContent,
  insufficientScope,
  invalidParams,
  promptNotFound,
  resourceNotFound,
} from './content-errors.js';
import type { GatewayContext } from './context.js';
import { ALIAS_SEPARATOR } from './exposure.js';
import {
  auditProbe,
  checkCompletionRequest,
  completeFederated,
  type FederationScope,
  federationScope,
  getFederatedPrompt,
  itemOf,
  MAX_COMPLETION_VALUES,
  promptEntry,
  promptPage,
  readFederatedResource,
  resourceEntry,
  templateEntry,
} from './federated-content.js';
import {
  completesServerName,
  FIRST_PARTY_PROMPT_NAMES,
  firstPartyPrompts,
  getFirstPartyPrompt,
  type PromptTools,
} from './first-party-prompts.js';
import {
  DIAGNOSTICS_URI_TEMPLATE,
  DIAGNOSTICS_VARIABLE,
  firstPartyResources,
  firstPartyTemplates,
  POLICY_SUMMARY_URI,
  readFirstParty,
} from './first-party-resources.js';
import { FIRST_PARTY_URI_PREFIX, isGatewayUri, UPSTREAM_URI_PREFIX } from './resource-uris.js';
import { isUpstreamViewUri, readUpstreamView } from './upstream-views.js';

/** Entries in one page of a gateway resource, template or prompt list. */
export const CONTENT_PAGE_SIZE = 100;

/** Scopes a first-party (gateway-authored) resource or prompt needs. */
export const FIRST_PARTY_CONTENT_SCOPES: readonly Scope[] = [SCOPES.mcpDiscover];
/**
 * Scopes the policy summary resource needs: it shows the owner's whole rule set, which the
 * management API (`/api/v1/policies`) shows only to `mcp:manage`, so it needs that scope too.
 */
export const POLICY_SUMMARY_SCOPES: readonly Scope[] = [SCOPES.mcpManage];
/** Scopes a federated (upstream) resource, prompt or completion needs: it contacts the upstream. */
export const FEDERATED_CONTENT_SCOPES: readonly Scope[] = [SCOPES.mcpDiscover, SCOPES.mcpInvoke];
const DISCOVER = FIRST_PARTY_CONTENT_SCOPES;
const DISCOVER_INVOKE = FEDERATED_CONTENT_SCOPES;

/**
 * The scopes reading a gateway resource URI needs: discover, plus invoke for an upstream one, and
 * manage for the policy summary.
 */
function uriScopes(uri: string): readonly Scope[] {
  if (uri === POLICY_SUMMARY_URI) return POLICY_SUMMARY_SCOPES;
  return uri.startsWith(UPSTREAM_URI_PREFIX) ? DISCOVER_INVOKE : DISCOVER;
}

/** The scopes getting or completing a prompt needs, or null when the name is not the gateway's. */
function promptScopes(name: string): readonly Scope[] | null {
  if (FIRST_PARTY_PROMPT_NAMES.has(name)) return DISCOVER;
  return name.includes(ALIAS_SEPARATOR) ? DISCOVER_INVOKE : null;
}

const str = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);

/**
 * The scopes one content request needs, or null when the gateway does not serve it. Lists need none
 * here: without `mcp:discover` they are simply empty. First-party resources and prompts need
 * `mcp:discover` (the policy summary `mcp:manage` instead); federated ones contact an upstream and
 * need `mcp:invoke` as well.
 */
export function contentScopes(method: string, params: Record<string, unknown> | undefined): readonly Scope[] | null {
  switch (method) {
    case 'resources/read': {
      const uri = str(params?.uri);
      return uri !== undefined && isGatewayUri(uri) ? uriScopes(uri) : null;
    }
    case 'prompts/get': {
      const name = str(params?.name);
      return name === undefined ? null : promptScopes(name);
    }
    case 'completion/complete': {
      const ref = params?.ref as Record<string, unknown> | undefined;
      if (ref?.type === 'ref/prompt') {
        const name = str(ref.name);
        return name === undefined ? null : promptScopes(name);
      }
      const uri = ref?.type === 'ref/resource' ? str(ref.uri) : undefined;
      return uri !== undefined && isGatewayUri(uri) ? uriScopes(uri) : null;
    }
    default:
      return null;
  }
}

/**
 * The HTTP scope challenge for a gateway content request whose token lacks a scope it needs, so a
 * host can ask the user to approve it before dispatch. None for anonymous callers or other requests.
 */
export function gatewayScopeChallenge(context: ScopeChallengeContext): ScopeChallenge | undefined {
  const { authInfo, request } = context;
  if (!authInfo) return undefined;
  const required = contentScopes(request.method, request.params);
  if (!required || required.every((scope) => authInfo.scopes.includes(scope))) return undefined;
  const [first, ...rest] = required;
  if (!first) return undefined;
  const list = required.join(' ');
  return {
    scopes: [first, ...rest],
    errorDescription: `This operation requires the ${list} scope${required.length > 1 ? 's' : ''}`,
  };
}

/** Refuse a principal missing one of `scopes`; an anonymous caller sees `notFound` instead. */
function requireScopes(principal: Principal | undefined, scopes: readonly Scope[], notFound: () => ProtocolError) {
  if (!principal) throw notFound();
  if (!scopes.every((scope) => hasScope(principal, scope))) throw insufficientScope(scopes);
  return principal;
}

const invalidCursor = () =>
  new ProtocolError(ProtocolErrorCode.InvalidParams, 'Invalid cursor; restart listing without one');

/**
 * Where a list page starts: an offset into the first-party entries (`f/<n>`), or the position after
 * a federated item (`u/<connection id>/<key>`, both percent-encoded; `u` alone is the first one).
 */
type Cursor = { firstParty: number } | { after: CatalogItemPosition | null };

const MAX_CURSOR_CHARS = 4 * MAX_RESOURCE_URI_CHARS;

function parseCursor(cursor: string | undefined): Cursor {
  if (cursor === undefined) return { firstParty: 0 };
  if (cursor.length > MAX_CURSOR_CHARS) throw invalidCursor();
  const offset = /^f\/(\d{1,4})$/.exec(cursor);
  if (offset) return { firstParty: Number(offset[1]) };
  if (cursor === 'u') return { after: null };
  const position = /^u\/([^/]{1,192})\/([^/]+)$/.exec(cursor);
  if (!position) throw invalidCursor();
  try {
    return {
      after: { connectionId: decodeURIComponent(position[1] ?? ''), key: decodeURIComponent(position[2] ?? '') },
    };
  } catch {
    throw invalidCursor();
  }
}

const cursorAfter = (position: CatalogItemPosition) =>
  `u/${encodeURIComponent(position.connectionId)}/${encodeURIComponent(position.key)}`;

/** One page of federated entries read from D1: the entries, the last position read, and whether more follow. */
interface FederatedPage<T> {
  entries: T[];
  last: CatalogItemPosition | null;
  more: boolean;
}

/**
 * One page of a gateway list: the first-party entries first (in memory, a handful), then the
 * federated ones, read one page at a time from D1 by keyset (`federated` reads at most `limit`
 * entries after a position; null when the caller sees none). A first-party offset past the end, or
 * a malformed cursor, is refused.
 */
async function contentPage<T>(
  own: readonly T[],
  cursor: string | undefined,
  federated: ((after: CatalogItemPosition | null, limit: number) => Promise<FederatedPage<T>>) | null,
): Promise<{ items: T[]; nextCursor?: string }> {
  const at = parseCursor(cursor);
  const items: T[] = [];
  let after: CatalogItemPosition | null = null;
  if ('firstParty' in at) {
    if (at.firstParty > own.length) throw invalidCursor();
    const next = at.firstParty + CONTENT_PAGE_SIZE;
    items.push(...own.slice(at.firstParty, next));
    if (next < own.length) return { items, nextCursor: `f/${next}` };
  } else {
    after = at.after;
  }
  if (!federated) return { items };
  const room = CONTENT_PAGE_SIZE - items.length;
  if (room === 0) return { items, nextCursor: after ? cursorAfter(after) : 'u' };
  const page = await federated(after, room);
  items.push(...page.entries);
  return page.more && page.last ? { items, nextCursor: cursorAfter(page.last) } : { items };
}

/** A reader of one page of the scope's active items of one kind, shaped by `entry` (null drops one). */
function federatedReader<K extends 'resource' | 'resource_template', T>(
  load: { ctx: GatewayContext; owner: string; scope: FederationScope },
  kind: K,
  entry: (item: CatalogItem<CatalogItemDefinition<K>>) => Promise<T | null>,
) {
  const names = new Map(load.scope.federated.map((connection) => [connection.id, connection.name]));
  return async (after: CatalogItemPosition | null, limit: number): Promise<FederatedPage<T>> => {
    const page = await listCatalogItemPage(load.ctx.db, load.owner, kind, [...names.keys()], after, limit);
    const entries = await Promise.all(page.rows.map((row) => entry(itemOf(row, names.get(row.connectionId) ?? ''))));
    return { entries: entries.filter((value) => value !== null), last: page.last, more: page.more };
  };
}

const withCursor = (nextCursor: string | undefined) => (nextCursor === undefined ? {} : { nextCursor });

/** Values of a local completion: those starting with what was typed, sorted, at most 100. */
function localCompletion(candidates: readonly string[], typed: string): CompleteResult {
  const matches = [...new Set(candidates)].filter((value) => value.startsWith(typed)).sort();
  const values = matches.slice(0, MAX_COMPLETION_VALUES);
  return { completion: { values, total: matches.length, hasMore: matches.length > values.length } };
}

type CompleteParams = CompleteRequest['params'];

/**
 * Complete an argument of a first-party prompt or of the diagnostics template from the caller's own
 * connections (one D1 query). Other arguments of a first-party prompt complete to nothing.
 */
async function completeFirstParty(
  load: () => Promise<GatewayContext>,
  owner: string,
  params: CompleteParams,
): Promise<CompleteResult> {
  const { ref, argument } = params;
  let names: readonly string[];
  let field: 'name' | 'id' | null;
  if (ref.type === 'ref/prompt') {
    names = (firstPartyPrompts().find((prompt) => prompt.name === ref.name)?.arguments ?? []).map((a) => a.name);
    field = completesServerName(ref.name, argument.name) ? 'name' : null;
  } else {
    names = [DIAGNOSTICS_VARIABLE];
    field = 'id';
  }
  const refusal = checkCompletionRequest(params, names);
  if (refusal) throw refusal;
  if (!field) return { completion: { values: [], total: 0, hasMore: false } };
  const connections = await (await load()).connections.list(owner);
  return localCompletion(
    connections.map((connection) => connection[field]),
    argument.value,
  );
}

/**
 * The gateway's resources, resource templates, prompts and completions for one request. Lists show
 * the first-party entries to a caller holding `mcp:discover`, and the federated ones when it also
 * holds `mcp:invoke` (each costs at most 4 D1 queries and never contacts an upstream). Requests for
 * an item outside the gateway's URIs and names return undefined, so the next source or the SDK
 * answers them. With `appsFederation` (MCP_APPS_FEDERATION_ENABLED), a read of an upstream view
 * handle (`ui://agentkit-mcp-upstream/`) is served to a qualified host's request and answers
 * resource-not-found to every other one; without it such a URI is not the gateway's.
 */
export function gatewayContentSource(
  principal: Principal | undefined,
  load: () => Promise<GatewayContext>,
  appsFederation = false,
  /** The web console, for the links first-party prompts give a person; null without one. */
  consoleUrl: string | null = null,
  promptTools: PromptTools = {},
): DynamicContentSource {
  const discover = hasScope(principal, SCOPES.mcpDiscover);
  const federates = discover && hasScope(principal, SCOPES.mcpInvoke);
  const owner = principal?.subject;

  /** The federation scope of the caller, or null without `mcp:discover`. */
  async function scope() {
    if (!discover || owner === undefined) return null;
    const ctx = await load();
    return { ctx, owner, scope: await federationScope(ctx, owner) };
  }

  return {
    async listResources(cursor): Promise<ListResourcesResult> {
      const { items, nextCursor } = await guardedContent(async () => {
        const loaded = await scope();
        if (!loaded) return contentPage<Resource>([], cursor, null);
        // The policy summary is listed only to a caller that may read it.
        const own = firstPartyResources(loaded.scope.all).filter(
          (resource) => resource.uri !== POLICY_SUMMARY_URI || hasScope(principal, SCOPES.mcpManage),
        );
        const federated = federates ? federatedReader(loaded, 'resource', resourceEntry) : null;
        return contentPage(own, cursor, federated);
      });
      return { resources: items, ...withCursor(nextCursor) };
    },

    async listResourceTemplates(cursor): Promise<ListResourceTemplatesResult> {
      const { items, nextCursor } = await guardedContent(async () => {
        if (!discover || owner === undefined) return contentPage<ResourceTemplateType>([], cursor, null);
        const own = firstPartyTemplates();
        const loaded = federates ? await scope() : null;
        const federated = loaded ? federatedReader(loaded, 'resource_template', templateEntry) : null;
        return contentPage(own, cursor, federated);
      });
      return { resourceTemplates: items, ...withCursor(nextCursor) };
    },

    async readResource(uri, request) {
      if (appsFederation && isUpstreamViewUri(uri)) {
        // Like a gateway-owned view: anything but a qualified, fully scoped request is not found.
        return guardedContent(async () => {
          const ctx = await load();
          if (
            !principal ||
            !FEDERATED_CONTENT_SCOPES.every((scope) => hasScope(principal, scope)) ||
            !federationRequest(ctx.config, principal, request)
          ) {
            throw resourceNotFound(uri);
          }
          return readUpstreamView(ctx, principal, uri, request);
        });
      }
      if (!isGatewayUri(uri)) return undefined;
      const caller = requireScopes(principal, uriScopes(uri), () => resourceNotFound(uri));
      return guardedContent(async () => {
        const ctx = await load();
        if (uri.startsWith(FIRST_PARTY_URI_PREFIX)) {
          const result = artifactIdOfUri(uri)
            ? await readArtifactResource(ctx, caller, uri)
            : await readFirstParty(ctx, caller.subject, uri, caller);
          if (!result) {
            // A probe for a first-party resource the caller does not have is limited and audited like a federated one.
            await auditProbe(ctx, caller, 'gateway.resource.read', 'gateway', 'resource_not_found');
            throw resourceNotFound(uri);
          }
          return result;
        }
        return readFederatedResource(ctx, caller, uri, request);
      });
    },

    async listPrompts(cursor): Promise<ListPromptsResult> {
      const { items, nextCursor } = await guardedContent(async () => {
        if (!discover || owner === undefined) return contentPage<Prompt>([], cursor, null);
        const own = firstPartyPrompts();
        const loaded = federates ? await scope() : null;
        const federated = loaded
          ? async (after: CatalogItemPosition | null, limit: number) => {
              const page = await promptPage(loaded.ctx, loaded.owner, loaded.scope, after, limit);
              return { entries: page.prompts.map(promptEntry), last: page.last, more: page.more };
            }
          : null;
        return contentPage(own, cursor, federated);
      });
      return { prompts: items, ...withCursor(nextCursor) };
    },

    async getPrompt(name, args, request) {
      const scopes = promptScopes(name);
      if (!scopes) return undefined;
      const caller = requireScopes(principal, scopes, () => promptNotFound(name));
      return guardedContent(async () => {
        if (FIRST_PARTY_PROMPT_NAMES.has(name)) {
          const result = getFirstPartyPrompt(name, args ?? {}, consoleUrl, promptTools);
          if (!result) throw promptNotFound(name);
          return result;
        }
        return getFederatedPrompt(await load(), caller, name, args ?? {}, request);
      });
    },

    async complete(params, request) {
      const scopes = contentScopes('completion/complete', params as unknown as Record<string, unknown>);
      if (!scopes) return undefined;
      const { ref } = params;
      const notFound = () =>
        ref.type === 'ref/prompt'
          ? promptNotFound(ref.name)
          : invalidParams(
              'resource_template_not_found',
              `Resource template ${ref.uri} not found`,
              'List resource templates again.',
            );
      const caller = requireScopes(principal, scopes, notFound);
      return guardedContent(async () => {
        const local =
          ref.type === 'ref/prompt' ? FIRST_PARTY_PROMPT_NAMES.has(ref.name) : ref.uri === DIAGNOSTICS_URI_TEMPLATE;
        if (local) return completeFirstParty(load, caller.subject, params);
        if (ref.type === 'ref/resource' && !ref.uri.startsWith(UPSTREAM_URI_PREFIX)) throw notFound();
        return completeFederated(await load(), caller, params, request);
      });
    },
  };
}
