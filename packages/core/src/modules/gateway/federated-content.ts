import type {
  CompleteRequest,
  CompleteResult,
  GetPromptResult,
  Prompt,
  ReadResourceResult,
  Resource,
  ResourceTemplateType,
  ServerContext,
} from '@modelcontextprotocol/server';
import type { AuditEvent } from '../../audit/audit.js';
import type { Principal } from '../../auth/verifier.js';
import {
  type CatalogItem,
  connectionCatalogItems,
  listCatalogItems,
  MAX_ITEM_DESCRIPTION_CHARS,
  type PromptDefinition,
  parseUriTemplate,
  type ResourceDefinition,
  type ResourceTemplateDefinition,
} from '../../catalog/catalog-items.js';
import { capText, MAX_DESCRIPTION_CHARS } from '../../catalog/index.js';
import { decideConnectionOperation, type PolicyRule } from '../../policy/evaluate.js';
import { startUpstreamSpan, type UpstreamSpanInfo } from '../../telemetry/instrument.js';
import { traceOf } from '../../telemetry/tracer.js';
import type { UpstreamConnection } from '../../upstream/connection-model.js';
import { credentialSecrets } from '../../upstream/credential.js';
import {
  type ContentCallOptions,
  completeArgument,
  getPrompt,
  readResource,
  type UpstreamTarget,
} from '../../upstream/upstream-client.js';
import { scrubUpstreamContent, scrubUpstreamText } from '../../upstream/upstream-error.js';
import { gatewayError, invalidParams, promptNotFound, resourceNotFound } from './content-errors.js';
import type { GatewayContext } from './context.js';
import { META_SERVER } from './direct-tools.js';
import { assignAliases, loadOwnerPolicies, toolAlias } from './exposure.js';
import { checkPromptArguments, FIRST_PARTY_PROMPT_NAMES } from './first-party-prompts.js';
import { type ExposureProfile, profileAllowsConnection } from './profile-store.js';
import { auditRateLimited, rateLimitMessage } from './rate-limit.js';
import {
  expandFromWrapped,
  splitUpstreamUri,
  unwrapResourceUri,
  wrapResourceUri,
  wrapUriTemplate,
} from './resource-uris.js';
import {
  CALL_BUDGET_EXCEEDED,
  CALL_MAX_REDIRECTS,
  CALL_MAX_REQUESTS,
  describeFailure,
  isRenewalBusy,
  RENEWAL_BUSY_RETRY_AFTER_S,
  recordFailure,
  requestBudget,
  targetFor,
} from './upstream-ops.js';

/**
 * Federated upstream resources, resource templates and prompts. Listing reads the catalog the
 * refresh stored (see `catalog-items.ts`) and never contacts an upstream. A read, a prompt get or a
 * completion contacts the owning upstream through the governed path a tool call takes, for an
 * operation that is read-only by nature: the per-owner tool call limit, the owner's enabled
 * connection inside the effective profile, user- and connection-level policy, argument checks, the
 * per-call request budget (4 requests, 2 redirects each), the result byte cap, cancellation through
 * the caller's request signal, hidden-character and credential scrubbing of what comes back, and an
 * audit event. Only active items are served (a changed definition stays quarantined until approved,
 * see `catalog-items.ts`). Disabled connections, connections the profile leaves out and other owners'
 * connections are never federated.
 */

/** `_meta` keys naming the upstream original of a federated item. */
export const META_URI = 'best.agentkit/uri';
export const META_URI_TEMPLATE = 'best.agentkit/uriTemplate';
export const META_PROMPT = 'best.agentkit/prompt';

/** Most values one completion answer carries (the protocol's own limit). */
export const MAX_COMPLETION_VALUES = 100;
/** Longest value of a federated prompt argument, and the total of all of them. */
export const MAX_PROMPT_ARGUMENT_CHARS = 8192;
export const MAX_PROMPT_ARGUMENTS_TOTAL_CHARS = 65_536;
/** Longest completion argument value or context value, and most context arguments. */
export const MAX_COMPLETION_VALUE_CHARS = 1024;
export const MAX_COMPLETION_CONTEXT_ARGUMENTS = 32;

/** What the owner's federation covers in one request. */
export interface FederationScope {
  profile: ExposureProfile;
  rules: PolicyRule[];
  /** Every connection of the owner, for the first-party diagnostics resources. */
  all: UpstreamConnection[];
  /**
   * Connections whose items are listed: enabled, in the profile, discoverable, and allowed to be
   * read under the owner's policies (a deny or an approve rule leaves a connection out, since none
   * of its items could be read).
   */
  federated: UpstreamConnection[];
}

/** The owner's federation scope: 3 D1 queries (profile, connections, policies). */
export async function federationScope(ctx: GatewayContext, owner: string): Promise<FederationScope> {
  const [profile, all, rules] = await Promise.all([
    ctx.profiles.effective(owner),
    ctx.connections.list(owner),
    loadOwnerPolicies(ctx.db, owner),
  ]);
  const federated = all.filter(
    (connection) =>
      connection.enabled &&
      profileAllowsConnection(profile, connection.id) &&
      decideConnectionOperation('discover', connection.id, rules).effect === 'allow' &&
      decideConnectionOperation('invoke', connection.id, rules).effect === 'allow',
  );
  return { profile, rules, all, federated };
}

const provenance = (what: string, name: string, connectionName: string) =>
  `${what} "${name}" of your connected MCP server "${connectionName}", served through the AgentKit gateway under your policies.`;

const withDescription = (prefix: string, description: string | null) =>
  description ? `${prefix} ${description}` : prefix;

export async function resourceEntry({
  connectionName,
  definition,
}: CatalogItem<ResourceDefinition>): Promise<Resource> {
  return {
    uri: wrapResourceUri(connectionName, definition.uri),
    name: await toolAlias(connectionName, definition.name),
    ...(definition.title ? { title: definition.title } : {}),
    description: withDescription(provenance('Resource', definition.name, connectionName), definition.description),
    ...(definition.mimeType ? { mimeType: definition.mimeType } : {}),
    ...(definition.size !== null ? { size: definition.size } : {}),
    _meta: { [META_SERVER]: connectionName, [META_URI]: definition.uri },
  };
}

export async function templateEntry({
  connectionName,
  definition,
}: CatalogItem<ResourceTemplateDefinition>): Promise<ResourceTemplateType | null> {
  const parsed = parseUriTemplate(definition.uriTemplate);
  if (!parsed) return null;
  return {
    uriTemplate: wrapUriTemplate(connectionName, parsed),
    name: await toolAlias(connectionName, definition.name),
    ...(definition.title ? { title: definition.title } : {}),
    description: withDescription(
      provenance('Resource template', definition.name, connectionName),
      definition.description,
    ),
    ...(definition.mimeType ? { mimeType: definition.mimeType } : {}),
    _meta: { [META_SERVER]: connectionName, [META_URI_TEMPLATE]: definition.uriTemplate },
  };
}

/** A federated prompt with the alias it is listed and called by. */
export interface AliasedPrompt {
  alias: string;
  item: CatalogItem<PromptDefinition>;
}

/** Every federated prompt of the scope with its alias (one D1 query); first-party names are reserved. */
export async function aliasedPrompts(ctx: GatewayContext, owner: string, scope: FederationScope) {
  const items = await listCatalogItems(
    ctx.db,
    owner,
    'prompt',
    scope.federated.map((connection) => connection.id),
  );
  const named = await assignAliases(
    items,
    (item) => ({ connectionName: item.connectionName, name: item.definition.name }),
    FIRST_PARTY_PROMPT_NAMES,
  );
  return named.map(({ alias, entry }): AliasedPrompt => ({ alias, item: entry }));
}

export function promptEntry({ alias, item }: AliasedPrompt): Prompt {
  const { connectionName, definition } = item;
  return {
    name: alias,
    ...(definition.title ? { title: definition.title } : {}),
    description: withDescription(provenance('Prompt', definition.name, connectionName), definition.description),
    arguments: definition.arguments.map((argument) => ({
      name: argument.name,
      ...(argument.description ? { description: argument.description } : {}),
      required: argument.required,
    })),
    _meta: { [META_SERVER]: connectionName, [META_PROMPT]: definition.name },
  };
}

/** The audit action of each federated operation. */
type FederatedAction = 'gateway.resource.read' | 'gateway.prompt.get' | 'gateway.completion.complete';

/** The upstream span operation of each federated action. */
const SPAN_OPERATION = {
  'gateway.resource.read': 'read_resource',
  'gateway.prompt.get': 'get_prompt',
  'gateway.completion.complete': 'complete',
} as const satisfies Record<FederatedAction, UpstreamSpanInfo['operation']>;

interface FederatedOperation<T, R> {
  action: FederatedAction;
  connection: UpstreamConnection;
  rules: readonly PolicyRule[];
  /** The catalog item the operation is on (its kind and key), recorded with the audit event. */
  kind: string;
  item: string;
  /** Argument checks run after policy and before the upstream, like a tool call's. */
  validate?: () => Error | null;
  run(target: UpstreamTarget, options: ContentCallOptions): Promise<T>;
  /** Shape the upstream answer for the caller; `secrets` are the connection's credential values. */
  present(result: T, secrets: readonly string[]): R;
}

/**
 * The governed path of one federated operation, in the order of a tool call: consume the per-owner
 * tool call limit, decide connection-level `invoke` policy (a deny refuses, and so does an approve
 * rule: these read-only operations have no approval flow), check the arguments, then contact the
 * upstream with the stored credential under the per-call request budget and the result byte cap,
 * inheriting the caller's request signal. Every outcome is audited with ids, timing and the number
 * of upstream requests sent (`upstreamRequests`, as a tool call records), never with argument values
 * or content.
 */
async function governed<T, R>(
  ctx: GatewayContext,
  principal: Principal,
  request: ServerContext,
  op: FederatedOperation<T, R>,
): Promise<R> {
  const owner = principal.subject;
  const { connection } = op;
  const base = { connectionId: connection.id, kind: op.kind, item: op.item };
  const audit = (event: Omit<AuditEvent, 'action' | 'target'>) =>
    ctx.audit.record(principal, {
      action: op.action,
      target: connection.id,
      ...event,
      detail: { ...base, ...event.detail },
    });
  const limit = await ctx.rateLimiter.checkAndConsume(owner, 'tool_call');
  if (!limit.ok) {
    await auditRateLimited(ctx.audit, principal, op.action, limit, connection.id);
    throw gatewayError(
      'rate_limited',
      rateLimitMessage(limit),
      `Wait ${limit.retryAfter} seconds before trying again.`,
      {
        retryAfter: limit.retryAfter,
      },
    );
  }
  const decision = decideConnectionOperation('invoke', connection.id, op.rules);
  if (decision.effect !== 'allow') {
    await audit({ outcome: 'denied', detail: { reason: decision.reason } });
    throw decision.effect === 'deny'
      ? gatewayError(
          'policy_denied',
          `Not allowed (${decision.reason})`,
          'A policy on this connection denies it; a person can change it through the management API.',
        )
      : gatewayError(
          'policy_denied',
          'A policy on this connection requires a human approval for every call, which resource reads, prompts and completions cannot obtain (policy_approve)',
          'Ask a person to change the policy through the management API, or use a tool through mcp_call_tool.',
        );
  }
  const refusal = op.validate?.() ?? null;
  if (refusal) {
    await audit({ outcome: 'denied', detail: { reason: 'invalid_arguments' } });
    throw refusal;
  }
  const startedAt = Date.now();
  const budget = requestBudget(CALL_MAX_REQUESTS, { maxRedirects: CALL_MAX_REDIRECTS, reseal: true });
  const span = startUpstreamSpan(traceOf(request.http?.authInfo), {
    operation: SPAN_OPERATION[op.action],
    connectionId: connection.id,
  });
  let upstream: UpstreamTarget | undefined;
  // The span describes the upstream exchange only: once the upstream answered, a later local failure
  // (restoring the connection, shaping the answer) is the audit's to record, not the span's.
  let answered = false;
  try {
    upstream = await targetFor(ctx, connection, budget);
    const result = await op.run(
      { ...upstream, fetch: span.countBytes(upstream.fetch) },
      { signal: request.mcpReq.signal, maxResultBytes: ctx.config.upstreamMaxResultBytes },
    );
    answered = true;
    span.end('success');
    if (connection.status === 'auth_required') {
      await ctx.connections.restoreConnected(owner, connection.id, upstream.credential);
    }
    const presented = op.present(result, credentialSecrets(upstream.credential));
    await audit({
      outcome: 'success',
      detail: { durationMs: Date.now() - startedAt, upstreamRequests: budget.used() },
    });
    return presented;
  } catch (error) {
    const failure = budget.caused(error) ? CALL_BUDGET_EXCEEDED : describeFailure(error);
    if (!answered) span.end(failure.code);
    if (failure.code === 'auth_required') await recordFailure(ctx, connection, failure, upstream?.credential);
    await audit({
      outcome: 'error',
      detail: { code: failure.code, durationMs: Date.now() - startedAt, upstreamRequests: budget.used() },
    });
    if (isRenewalBusy(failure)) {
      throw gatewayError(
        failure.code,
        failure.message,
        'Repeat the request in a few seconds; nothing was sent upstream.',
        {
          retryable: true,
          retryAfterSeconds: RENEWAL_BUSY_RETRY_AFTER_S,
        },
      );
    }
    throw gatewayError(failure.code, failure.message);
  }
}

/** A short MIME type an upstream sent, or nothing. */
function mime(value: unknown): { mimeType?: string } {
  return typeof value === 'string' && value.length <= 128 ? { mimeType: value } : {};
}

type ResourceContents = ReadResourceResult['contents'][number];

/** One upstream resource content block as the caller sees it: URI wrapped, text scrubbed, blob as is. */
function presentContents(
  content: ResourceContents,
  connectionName: string,
  secrets: readonly string[],
): ResourceContents | null {
  if (typeof content.uri !== 'string') return null;
  const uri = wrapResourceUri(connectionName, content.uri);
  if ('text' in content && typeof content.text === 'string') {
    return { uri, ...mime(content.mimeType), text: scrubUpstreamContent(content.text, secrets) };
  }
  if ('blob' in content && typeof content.blob === 'string')
    return { uri, ...mime(content.mimeType), blob: content.blob };
  return null;
}

/**
 * Read one federated resource: the URI must be a catalogued resource of the connection or an
 * expansion of one of its catalogued templates, so nothing reaches an upstream by guessing a URI.
 */
export async function readFederatedResource(
  ctx: GatewayContext,
  principal: Principal,
  uri: string,
  request: ServerContext,
): Promise<ReadResourceResult> {
  const split = splitUpstreamUri(uri);
  if (!split) throw resourceNotFound(uri);
  const owner = principal.subject;
  const [profile, connection] = await Promise.all([
    ctx.profiles.effective(owner),
    ctx.connections.getByName(owner, split.connectionName),
  ]);
  if (!connection?.enabled || !profileAllowsConnection(profile, connection.id)) throw resourceNotFound(uri);
  const [items, rules] = await Promise.all([
    connectionCatalogItems(ctx.db, owner, connection.id, ['resource', 'resource_template']),
    loadOwnerPolicies(ctx.db, owner),
  ]);
  if (decideConnectionOperation('discover', connection.id, rules).effect !== 'allow') throw resourceNotFound(uri);
  const target = matchResource(split.rest, items);
  if (!target) throw resourceNotFound(uri);
  return governed(ctx, principal, request, {
    action: 'gateway.resource.read',
    connection,
    rules,
    kind: target.kind,
    item: target.key,
    run: (upstream, options) => readResource(upstream, target.original, options),
    present: (result, secrets) => ({
      contents: result.contents.flatMap((content) => presentContents(content, connection.name, secrets) ?? []),
    }),
  });
}

/** The catalogued resource (exact URI) or template (an expansion of it) a wrapped remainder names. */
function matchResource(
  rest: string,
  items: ReadonlyArray<{ kind: string; definition: unknown }>,
): { kind: 'resource' | 'resource_template'; key: string; original: string } | null {
  const original = unwrapResourceUri(rest);
  if (original !== null) {
    for (const { kind, definition } of items) {
      if (kind === 'resource' && (definition as ResourceDefinition).uri === original) {
        return { kind, key: original, original };
      }
    }
  }
  for (const { kind, definition } of items) {
    if (kind !== 'resource_template') continue;
    const template = (definition as ResourceTemplateDefinition).uriTemplate;
    const parsed = typeof template === 'string' ? parseUriTemplate(template) : null;
    const expanded = parsed ? expandFromWrapped(rest, parsed) : null;
    if (expanded !== null) return { kind, key: template, original: expanded };
  }
  return null;
}

/** The federated prompt listed under `alias` with its connection, or null. 4 D1 queries. */
async function resolvePrompt(ctx: GatewayContext, owner: string, alias: string) {
  const scope = await federationScope(ctx, owner);
  const entry = (await aliasedPrompts(ctx, owner, scope)).find((candidate) => candidate.alias === alias);
  const connection = entry && scope.federated.find((candidate) => candidate.id === entry.item.connectionId);
  return entry && connection ? { entry, connection, scope } : null;
}

type PromptContent = GetPromptResult['messages'][number]['content'];

/**
 * One upstream prompt message content as the caller sees it: text scrubbed, resource URIs wrapped,
 * images and audio as they are, anything else dropped rather than passed on unknown.
 */
function presentPromptContent(
  content: PromptContent,
  connectionName: string,
  secrets: readonly string[],
): PromptContent | null {
  switch (content.type) {
    case 'text':
      return { type: 'text', text: scrubUpstreamContent(content.text, secrets) };
    case 'image':
    case 'audio':
      return { type: content.type, data: content.data, mimeType: content.mimeType };
    case 'resource_link': {
      const title = typeof content.title === 'string' ? scrubUpstreamText(content.title, secrets) : '';
      const description =
        typeof content.description === 'string'
          ? capText(scrubUpstreamContent(content.description, secrets), MAX_ITEM_DESCRIPTION_CHARS)
          : '';
      return {
        type: 'resource_link',
        uri: wrapResourceUri(connectionName, content.uri),
        name: scrubUpstreamText(content.name, secrets),
        ...(title ? { title } : {}),
        ...(description ? { description } : {}),
        ...mime(content.mimeType),
      };
    }
    case 'resource': {
      const resource = presentContents(content.resource, connectionName, secrets);
      return resource ? { type: 'resource', resource } : null;
    }
    default:
      return null;
  }
}

/** Get one federated prompt by its alias, with its arguments checked against the catalogued ones. */
export async function getFederatedPrompt(
  ctx: GatewayContext,
  principal: Principal,
  alias: string,
  args: Readonly<Record<string, string>>,
  request: ServerContext,
): Promise<GetPromptResult> {
  const resolved = await resolvePrompt(ctx, principal.subject, alias);
  if (!resolved) throw promptNotFound(alias);
  const { entry, connection, scope } = resolved;
  const { definition } = entry.item;
  return governed(ctx, principal, request, {
    action: 'gateway.prompt.get',
    connection,
    rules: scope.rules,
    kind: 'prompt',
    item: definition.name,
    validate: () => {
      const refusal = checkPromptArguments(definition.arguments, args, MAX_PROMPT_ARGUMENT_CHARS);
      if (refusal) return refusal;
      const total = Object.values(args).reduce((sum, value) => sum + value.length, 0);
      return total > MAX_PROMPT_ARGUMENTS_TOTAL_CHARS
        ? invalidParams(
            'invalid_arguments',
            `Prompt arguments exceed ${MAX_PROMPT_ARGUMENTS_TOTAL_CHARS} characters in total`,
          )
        : null;
    },
    run: (upstream, options) => getPrompt(upstream, definition.name, { ...args }, options),
    present: (result, secrets) => {
      const description =
        typeof result.description === 'string'
          ? capText(scrubUpstreamContent(result.description, secrets), MAX_DESCRIPTION_CHARS)
          : '';
      return {
        ...(description ? { description } : {}),
        messages: result.messages.flatMap((message) => {
          if (message.role !== 'user' && message.role !== 'assistant') return [];
          const content = presentPromptContent(message.content, connection.name, secrets);
          return content ? [{ role: message.role, content }] : [];
        }),
      };
    },
  });
}

/**
 * The completion answer as the caller sees it: at most 100 scrubbed, single-line values. A longer
 * upstream answer is truncated and marked `hasMore`, with `total` at least the number it sent.
 */
export function presentCompletion(result: CompleteResult, secrets: readonly string[]): CompleteResult {
  const sent = result.completion.values.length;
  const values = result.completion.values
    .slice(0, MAX_COMPLETION_VALUES)
    .map((value) => scrubUpstreamText(String(value), secrets))
    .filter((value) => value.length > 0);
  const { total, hasMore } = result.completion;
  const truncated = sent > MAX_COMPLETION_VALUES;
  const validTotal = typeof total === 'number' && Number.isSafeInteger(total) && total >= 0 ? total : undefined;
  const shownTotal = truncated ? Math.max(validTotal ?? 0, sent) : validTotal;
  return {
    completion: {
      values,
      ...(shownTotal === undefined ? {} : { total: shownTotal }),
      ...(truncated ? { hasMore: true } : typeof hasMore === 'boolean' ? { hasMore } : {}),
    },
  };
}

type CompleteParams = CompleteRequest['params'];

/** The bounds a completion request must keep: argument and context sizes. */
export function checkCompletionRequest(params: CompleteParams, argumentNames: readonly string[]): Error | null {
  const { argument } = params;
  if (!argumentNames.includes(argument.name)) {
    return invalidParams('invalid_arguments', `Unknown argument "${argument.name.slice(0, 64)}" for this reference`);
  }
  if (argument.value.length > MAX_COMPLETION_VALUE_CHARS) {
    return invalidParams('invalid_arguments', `The value to complete exceeds ${MAX_COMPLETION_VALUE_CHARS} characters`);
  }
  const context = Object.entries(params.context?.arguments ?? {});
  if (
    context.length > MAX_COMPLETION_CONTEXT_ARGUMENTS ||
    context.some(
      ([name, value]) => name.length > 64 || typeof value !== 'string' || value.length > MAX_COMPLETION_VALUE_CHARS,
    )
  ) {
    return invalidParams(
      'invalid_arguments',
      `Completion context must hold at most ${MAX_COMPLETION_CONTEXT_ARGUMENTS} arguments of at most ${MAX_COMPLETION_VALUE_CHARS} characters`,
    );
  }
  return null;
}

/**
 * Complete an argument of a federated prompt (by alias) or resource template (by its wrapped
 * template), proxied to the owning upstream with the original name or template.
 */
export async function completeFederated(
  ctx: GatewayContext,
  principal: Principal,
  params: CompleteParams,
  request: ServerContext,
): Promise<CompleteResult> {
  const owner = principal.subject;
  const forward =
    (connection: UpstreamConnection, rules: readonly PolicyRule[], kind: string, item: string) =>
    (ref: CompleteParams['ref'], argumentNames: readonly string[]) =>
      governed(ctx, principal, request, {
        action: 'gateway.completion.complete',
        connection,
        rules,
        kind,
        item,
        validate: () => checkCompletionRequest(params, argumentNames),
        run: (upstream, options) =>
          completeArgument(
            upstream,
            { ref, argument: params.argument, ...(params.context ? { context: params.context } : {}) },
            options,
          ),
        present: presentCompletion,
      });
  if (params.ref.type === 'ref/prompt') {
    const resolved = await resolvePrompt(ctx, owner, params.ref.name);
    if (!resolved) throw promptNotFound(params.ref.name);
    const { definition } = resolved.entry.item;
    return forward(
      resolved.connection,
      resolved.scope.rules,
      'prompt',
      definition.name,
    )(
      { type: 'ref/prompt', name: definition.name },
      definition.arguments.map((argument) => argument.name),
    );
  }
  const wrapped = params.ref.uri;
  const split = splitUpstreamUri(wrapped);
  const unknown = () =>
    invalidParams(
      'resource_template_not_found',
      `Resource template ${wrapped} not found`,
      'List resource templates again.',
    );
  if (!split) throw unknown();
  const [profile, connection] = await Promise.all([
    ctx.profiles.effective(owner),
    ctx.connections.getByName(owner, split.connectionName),
  ]);
  if (!connection?.enabled || !profileAllowsConnection(profile, connection.id)) throw unknown();
  const [items, rules] = await Promise.all([
    connectionCatalogItems(ctx.db, owner, connection.id, ['resource_template']),
    loadOwnerPolicies(ctx.db, owner),
  ]);
  if (decideConnectionOperation('discover', connection.id, rules).effect !== 'allow') throw unknown();
  for (const { definition } of items) {
    const template = (definition as ResourceTemplateDefinition).uriTemplate;
    const parsed = typeof template === 'string' ? parseUriTemplate(template) : null;
    if (!parsed || wrapUriTemplate(connection.name, parsed) !== wrapped) continue;
    return forward(
      connection,
      rules,
      'resource_template',
      template,
    )({ type: 'ref/resource', uri: template }, parsed.variables);
  }
  throw unknown();
}
