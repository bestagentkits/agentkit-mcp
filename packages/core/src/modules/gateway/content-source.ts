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
import { hasScope, SCOPES, type Scope } from '../../auth/scopes.js';
import type { Principal } from '../../auth/verifier.js';
import { listCatalogItems } from '../../catalog/catalog-items.js';
import type { DynamicContentSource, ScopeChallenge, ScopeChallengeContext } from '../module.js';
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
  aliasedPrompts,
  checkCompletionRequest,
  completeFederated,
  federationScope,
  getFederatedPrompt,
  MAX_COMPLETION_VALUES,
  promptEntry,
  readFederatedResource,
  resourceEntry,
  templateEntry,
} from './federated-content.js';
import {
  completesServerName,
  FIRST_PARTY_PROMPT_NAMES,
  firstPartyPrompts,
  getFirstPartyPrompt,
} from './first-party-prompts.js';
import {
  DIAGNOSTICS_URI_TEMPLATE,
  DIAGNOSTICS_VARIABLE,
  firstPartyResources,
  firstPartyTemplates,
  readFirstParty,
} from './first-party-resources.js';
import { FIRST_PARTY_URI_PREFIX, isGatewayUri, UPSTREAM_URI_PREFIX } from './resource-uris.js';

/** Entries in one page of a gateway resource, template or prompt list. */
export const CONTENT_PAGE_SIZE = 100;

/** Scopes a first-party (gateway-authored) resource or prompt needs. */
export const FIRST_PARTY_CONTENT_SCOPES: readonly Scope[] = [SCOPES.mcpDiscover];
/** Scopes a federated (upstream) resource, prompt or completion needs: it contacts the upstream. */
export const FEDERATED_CONTENT_SCOPES: readonly Scope[] = [SCOPES.mcpDiscover, SCOPES.mcpInvoke];
const DISCOVER = FIRST_PARTY_CONTENT_SCOPES;
const DISCOVER_INVOKE = FEDERATED_CONTENT_SCOPES;

/** The scopes reading a gateway resource URI needs: discover, plus invoke for an upstream one. */
function uriScopes(uri: string): readonly Scope[] {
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
 * `mcp:discover`; federated ones contact an upstream and need `mcp:invoke` as well.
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

/** One page of an in-memory list, by a decimal offset cursor. */
function page<T>(items: readonly T[], cursor: string | undefined): { items: T[]; nextCursor?: string } {
  const start = cursor === undefined ? 0 : /^\d{1,9}$/.test(cursor) ? Number(cursor) : Number.NaN;
  if (!Number.isInteger(start) || start > items.length) {
    throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Invalid cursor; restart listing without one');
  }
  const next = start + CONTENT_PAGE_SIZE;
  const slice = items.slice(start, next);
  return next < items.length ? { items: slice, nextCursor: String(next) } : { items: slice };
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
 * answers them.
 */
export function gatewayContentSource(
  principal: Principal | undefined,
  load: () => Promise<GatewayContext>,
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
      const resources = await guardedContent(async (): Promise<Resource[]> => {
        const loaded = await scope();
        if (!loaded) return [];
        const own = firstPartyResources(loaded.scope.all);
        if (!federates) return own;
        const ids = loaded.scope.federated.map((connection) => connection.id);
        const items = await listCatalogItems(loaded.ctx.db, loaded.owner, 'resource', ids);
        return [...own, ...(await Promise.all(items.map(resourceEntry)))];
      });
      const { items, nextCursor } = page(resources, cursor);
      return { resources: items, ...withCursor(nextCursor) };
    },

    async listResourceTemplates(cursor): Promise<ListResourceTemplatesResult> {
      const templates = await guardedContent(async (): Promise<ResourceTemplateType[]> => {
        if (!discover || owner === undefined) return [];
        const own = firstPartyTemplates();
        if (!federates) return own;
        const loaded = await scope();
        if (!loaded) return own;
        const ids = loaded.scope.federated.map((connection) => connection.id);
        const items = await listCatalogItems(loaded.ctx.db, loaded.owner, 'resource_template', ids);
        const entries = await Promise.all(items.map(templateEntry));
        return [...own, ...entries.filter((entry): entry is ResourceTemplateType => entry !== null)];
      });
      const { items, nextCursor } = page(templates, cursor);
      return { resourceTemplates: items, ...withCursor(nextCursor) };
    },

    async readResource(uri, request) {
      if (!isGatewayUri(uri)) return undefined;
      const caller = requireScopes(principal, uriScopes(uri), () => resourceNotFound(uri));
      return guardedContent(async () => {
        const ctx = await load();
        if (uri.startsWith(FIRST_PARTY_URI_PREFIX)) {
          const result = await readFirstParty(ctx, caller.subject, uri);
          if (!result) throw resourceNotFound(uri);
          return result;
        }
        return readFederatedResource(ctx, caller, uri, request);
      });
    },

    async listPrompts(cursor): Promise<ListPromptsResult> {
      const prompts = await guardedContent(async (): Promise<Prompt[]> => {
        if (!discover || owner === undefined) return [];
        const own = firstPartyPrompts();
        if (!federates) return own;
        const loaded = await scope();
        if (!loaded) return own;
        const federated = await aliasedPrompts(loaded.ctx, loaded.owner, loaded.scope);
        return [...own, ...federated.map(promptEntry)];
      });
      const { items, nextCursor } = page(prompts, cursor);
      return { prompts: items, ...withCursor(nextCursor) };
    },

    async getPrompt(name, args, request) {
      const scopes = promptScopes(name);
      if (!scopes) return undefined;
      const caller = requireScopes(principal, scopes, () => promptNotFound(name));
      return guardedContent(async () => {
        if (FIRST_PARTY_PROMPT_NAMES.has(name)) {
          const result = getFirstPartyPrompt(name, args ?? {});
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
