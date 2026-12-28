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
import { mayCallHost, rateLimitKey } from '../../auth/principal.js';
import type { Principal } from '../../auth/verifier.js';
import {
  type CatalogItem,
  type CatalogItemPosition,
  type CatalogItemRow,
  connectionCatalogItems,
  isViewUri,
  listCatalogItemPage,
  MAX_ITEM_DESCRIPTION_CHARS,
  type ParsedUriTemplate,
  type PromptDefinition,
  parseUriTemplate,
  promptCandidates,
  type ResourceDefinition,
  type ResourceTemplateDefinition,
} from '../../catalog/catalog-items.js';
import { capText, MAX_DESCRIPTION_CHARS } from '../../catalog/index.js';
import { decideConnectionOperation, type PolicyRule } from '../../policy/evaluate.js';
import { STOPPED_BY_OWNER, STOPPED_HINT, STOPPED_MESSAGE, stoppedAt } from '../../policy/owner-stop.js';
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
import { scrubUpstreamBlob, scrubUpstreamContent, scrubUpstreamText } from '../../upstream/upstream-error.js';
import { gatewayError, invalidParams, promptNotFound, resourceNotFound } from './content-errors.js';
import type { GatewayContext } from './context.js';
import { META_SERVER } from './direct-tools.js';
import { ALIAS_SEPARATOR, hashedAliasParts, loadOwnerPolicies, MAX_ALIAS_LENGTH, toolAlias } from './exposure.js';
import { checkPromptArguments, FIRST_PARTY_PROMPT_NAMES } from './first-party-prompts.js';
import { type ExposureProfile, profileCoversConnection } from './profile-store.js';
import { auditRateLimited, consumeOrWait, rateLimitMessage } from './rate-limit.js';
import {
  expandFromWrapped,
  splitUpstreamUri,
  unwrapResourceUri,
  wrapResourceUri,
  wrapUriTemplate,
} from './resource-uris.js';
import { hostRefusal } from './service-access.js';
import {
  CALL_BUDGET_EXCEEDED,
  CALL_MAX_REDIRECTS,
  CALL_MAX_REQUESTS,
  describeFailure,
  eraTracking,
  isRenewalBusy,
  RENEWAL_BUSY_RETRY_AFTER_S,
  recordFailure,
  requestBudget,
  targetFor,
} from './upstream-ops.js';
import { isMatchableUriTemplate } from './uri-template.js';

/**
 * Federated upstream resources, resource templates and prompts. Listing reads the catalog the
 * refresh stored (see `catalog-items.ts`) and never contacts an upstream. A read, a prompt get or a
 * completion contacts the owning upstream through the governed path a tool call takes, for an
 * operation that is read-only by nature: the per-owner tool call limit, the owner's enabled
 * connection inside the effective profile, user- and connection-level policy, argument checks, the
 * per-call request budget (4 requests, 2 redirects each), the result byte cap, cancellation through
 * the caller's request signal, hidden-character and credential scrubbing of what comes back, and an
 * audit event. Only active items are served (a new definition waits for its first approval unless
 * the owner opted the connection in, and a changed one stays quarantined until approved, see
 * `catalog-items.ts`). Disabled connections, connections the effective profile does not cover (see
 * `profileCoversConnection`) and other owners' connections are never federated. A request for an
 * item the caller cannot see (an unknown URI, template or prompt, or one on a connection outside its
 * federation) is refused as not found and audited as `denied`, like a tool call for an unknown tool.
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
   * Connections whose items are listed: enabled, covered by the profile, discoverable, and allowed
   * to be read under the owner's policies (a deny or an approve rule leaves a connection out, since
   * none of its items could be read).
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
      profileCoversConnection(profile, connection.id) &&
      decideConnectionOperation('discover', connection.id, rules).effect === 'allow' &&
      decideConnectionOperation('invoke', connection.id, rules).effect === 'allow',
  );
  return { profile, rules, all, federated };
}

const provenance = (what: string, name: string, connectionName: string) =>
  `${what} "${name}" of your connected MCP server "${connectionName}", served through the AgentKit gateway under your policies.`;

const withDescription = (prefix: string, description: string | null) =>
  description ? `${prefix} ${description}` : prefix;

/**
 * A stored resource the gateway can serve: any but an MCP Apps view document (`ui:` URI). The
 * refresh no longer stores those, and this check keeps a row stored before that from being listed,
 * searched or read until the next refresh marks it stale.
 */
function servableResource(definition: ResourceDefinition): boolean {
  return typeof definition.uri === 'string' && !isViewUri(definition.uri);
}

/** The listing entry of a stored resource, or null for one the gateway does not serve. */
export async function resourceEntry({
  connectionName,
  definition,
}: CatalogItem<ResourceDefinition>): Promise<Resource | null> {
  if (!servableResource(definition)) return null;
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

/**
 * A catalogued template the gateway can serve: one that parses, that some expansion can match
 * (see `isMatchableUriTemplate`) and that is no MCP Apps view (`ui:` URI, its scheme being literal
 * in every matchable template). Any other template is left out of listings and completions, and
 * every read of it answers not found.
 */
function servableTemplate(template: unknown): ParsedUriTemplate | null {
  const parsed = typeof template === 'string' && !isViewUri(template) ? parseUriTemplate(template) : null;
  return parsed && isMatchableUriTemplate(parsed) ? parsed : null;
}

export async function templateEntry({
  connectionName,
  definition,
}: CatalogItem<ResourceTemplateDefinition>): Promise<ResourceTemplateType | null> {
  const parsed = servableTemplate(definition.uriTemplate);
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

/** The connection names of the scope's federated connections, by id. */
function namesById(scope: FederationScope): Map<string, string> {
  return new Map(scope.federated.map((connection) => [connection.id, connection.name]));
}

/**
 * The aliases among `aliases` that more than one federated prompt carries (one query, none when no
 * alias is hashed). Plain aliases are unique by construction; a hashed one is checked against the
 * prompts of its candidate connections that share its name hash.
 */
async function ambiguousAliases(
  ctx: GatewayContext,
  owner: string,
  scope: FederationScope,
  aliases: readonly string[],
): Promise<Set<string>> {
  const ids = new Map(scope.federated.map((connection) => [connection.name, connection.id]));
  const names = namesById(scope);
  const byHash = new Map<string, readonly [string, string]>();
  for (const alias of aliases) {
    const parts = hashedAliasParts(alias);
    for (const name of parts?.connectionNames ?? []) {
      const id = ids.get(name);
      if (id && parts) byHash.set(`${id}/${parts.nameHash}`, [id, parts.nameHash]);
    }
  }
  if (byHash.size === 0) return new Set();
  const counts = new Map<string, number>();
  for (const row of await promptCandidates(ctx.db, owner, [], [...byHash.values()])) {
    const name = names.get(row.connectionId);
    if (name === undefined) continue;
    const alias = await toolAlias(name, row.key);
    counts.set(alias, (counts.get(alias) ?? 0) + 1);
  }
  return new Set([...counts].filter(([, count]) => count > 1).map(([alias]) => alias));
}

/**
 * One page of the scope's federated prompts with their aliases, after `after` (one query, plus one
 * when the page holds a hashed alias). An alias two prompts share, or one a first-party prompt
 * holds, is neither listed nor callable.
 */
export async function promptPage(
  ctx: GatewayContext,
  owner: string,
  scope: FederationScope,
  after: CatalogItemPosition | null,
  limit: number,
): Promise<{ prompts: AliasedPrompt[]; last: CatalogItemPosition | null; more: boolean }> {
  const names = namesById(scope);
  const page = await listCatalogItemPage(ctx.db, owner, 'prompt', [...names.keys()], after, limit);
  const named = await Promise.all(
    page.rows.map(async (row) => {
      const connectionName = names.get(row.connectionId) ?? '';
      return { alias: await toolAlias(connectionName, row.key), item: itemOf(row, connectionName) };
    }),
  );
  const ambiguous = await ambiguousAliases(
    ctx,
    owner,
    scope,
    named.map((entry) => entry.alias),
  );
  return {
    prompts: named.filter(({ alias }) => !ambiguous.has(alias) && !FIRST_PARTY_PROMPT_NAMES.has(alias)),
    last: page.last,
    more: page.more,
  };
}

/** A listing row as a catalog item of its connection. */
export function itemOf<T>(row: CatalogItemRow<T>, connectionName: string): CatalogItem<T> {
  return { connectionId: row.connectionId, connectionName, definition: row.definition };
}

/**
 * The federated prompt `alias` names in the scope, or null when none or more than one does (one
 * query, none for an alias that cannot name a federated connection). A plain alias names its
 * connection and prompt exactly (a primary key lookup); a hashed one is looked up by its candidate
 * connections and name hash. Each candidate's alias is recomputed and must equal `alias`.
 */
async function promptByAlias(
  ctx: GatewayContext,
  owner: string,
  scope: FederationScope,
  alias: string,
): Promise<{ entry: AliasedPrompt; connection: UpstreamConnection } | null> {
  if (alias.length > MAX_ALIAS_LENGTH || FIRST_PARTY_PROMPT_NAMES.has(alias)) return null;
  const byName = new Map(scope.federated.map((connection) => [connection.name, connection]));
  const parts = hashedAliasParts(alias);
  const lookups: { byName: Array<readonly [string, string]>; byHash: Array<readonly [string, string]> } = {
    byName: [],
    byHash: [],
  };
  if (parts) {
    for (const name of parts.connectionNames) {
      const connection = byName.get(name);
      if (connection) lookups.byHash.push([connection.id, parts.nameHash]);
    }
  } else {
    const at = alias.indexOf(ALIAS_SEPARATOR);
    const connection = at > 0 ? byName.get(alias.slice(0, at)) : undefined;
    if (connection) lookups.byName.push([connection.id, alias.slice(at + ALIAS_SEPARATOR.length)]);
  }
  const matches: Array<{ entry: AliasedPrompt; connection: UpstreamConnection }> = [];
  for (const row of await promptCandidates(ctx.db, owner, lookups.byName, lookups.byHash)) {
    const connection = scope.federated.find((candidate) => candidate.id === row.connectionId);
    if (!connection || (await toolAlias(connection.name, row.key)) !== alias) continue;
    matches.push({ entry: { alias, item: itemOf(row, connection.name) }, connection });
  }
  return matches.length === 1 ? (matches[0] ?? null) : null;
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
export type FederatedAction = 'gateway.resource.read' | 'gateway.prompt.get' | 'gateway.completion.complete';

/** The upstream span operation of each federated action. */
const SPAN_OPERATION = {
  'gateway.resource.read': 'read_resource',
  'gateway.prompt.get': 'get_prompt',
  'gateway.completion.complete': 'complete',
} as const satisfies Record<FederatedAction, UpstreamSpanInfo['operation']>;

/**
 * A refusal of what an upstream answered, raised by an operation's `present`: the operation is
 * audited as an error with this code and the caller gets it as a typed gateway error.
 */
export class PresentRefusal extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly remediation: string,
  ) {
    super(message);
    this.name = 'PresentRefusal';
  }
}

export interface FederatedOperation<T, R> {
  action: FederatedAction;
  /** A lower result byte cap than the configured one, for an operation with its own bound. */
  maxResultBytes?: number;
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
 * Take one unit of the operation's per-owner rate limit, or throw `rate_limited` (the refusal is
 * audited once per window, not per request). Completions arrive as the user types, so their own,
 * more generous `completion` bucket keeps tool calls usable; reads and prompt gets take `tool_call`.
 */
async function consumeLimit(
  ctx: GatewayContext,
  principal: Principal,
  action: FederatedAction,
  target: string,
  signal?: AbortSignal,
): Promise<void> {
  const bucket = action === 'gateway.completion.complete' ? 'completion' : 'tool_call';
  const key = rateLimitKey(principal);
  // A completion follows the user's typing, so a late one is worth nothing; the others wait for room.
  const limit =
    bucket === 'completion'
      ? await ctx.rateLimiter.checkAndConsume(key, bucket)
      : await consumeOrWait(ctx, key, signal);
  if (limit.ok) return;
  if (signal?.aborted) throw gatewayError('cancelled', 'The request was cancelled while waiting for the rate limit');
  await auditRateLimited(ctx.audit, principal, action, limit, target.slice(0, 128));
  throw gatewayError('rate_limited', rateLimitMessage(limit), `Wait ${limit.retryAfter} seconds before trying again.`, {
    retryAfter: limit.retryAfter,
  });
}

/**
 * The governed path of one federated operation, in the order of a tool call: consume the per-owner
 * tool call limit (completions consume their own `completion` limit), decide connection-level `invoke` policy (a deny refuses, and so does an approve
 * rule: these read-only operations have no approval flow), check the arguments, then contact the
 * upstream with the stored credential under the per-call request budget and the result byte cap,
 * inheriting the caller's request signal. Every outcome is audited with ids, timing and the number
 * of upstream requests sent (`upstreamRequests`, as a tool call records), never with argument values
 * or content.
 */
export async function governed<T, R>(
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
  await consumeLimit(ctx, principal, op.action, connection.id, request.mcpReq.signal);
  if ((await stoppedAt(ctx.db, principal)) !== null) {
    await audit({ outcome: 'denied', detail: { reason: STOPPED_BY_OWNER } });
    throw gatewayError(STOPPED_BY_OWNER, STOPPED_MESSAGE, STOPPED_HINT);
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
  if (!mayCallHost(principal, connection.url)) {
    await audit({ outcome: 'denied', detail: { reason: 'host_not_allowed' } });
    const { message, hint } = hostRefusal(ctx, principal);
    throw gatewayError('policy_denied', message, hint);
  }
  const refusal = op.validate?.() ?? null;
  if (refusal) {
    await audit({ outcome: 'denied', detail: { reason: 'invalid_arguments' } });
    throw refusal;
  }
  const startedAt = Date.now();
  const budget = requestBudget(CALL_MAX_REQUESTS, { maxRedirects: CALL_MAX_REDIRECTS, reseal: true });
  const trace = traceOf(request.http?.authInfo);
  const span = startUpstreamSpan(trace, {
    operation: SPAN_OPERATION[op.action],
    connectionId: connection.id,
  });
  const era = eraTracking(budget);
  let upstream: UpstreamTarget | undefined;
  // The span describes the upstream exchange only: once the upstream answered, a later local failure
  // (restoring the connection, shaping the answer) is the audit's to record, not the span's.
  let answered = false;
  try {
    upstream = await targetFor(ctx, connection, budget, principal, { trace, parent: span.span });
    const result = await op.run(
      { ...upstream, fetch: span.instrumentFetch(upstream.fetch) },
      {
        signal: request.mcpReq.signal,
        maxResultBytes: Math.min(ctx.config.upstreamMaxResultBytes, op.maxResultBytes ?? Number.POSITIVE_INFINITY),
        // The allowance never refills, so a refused resume would leave the read waiting out its deadline.
        resumeFailureIsFinal: (error) => budget.caused(error),
        ...era.options,
        // Also an unsure one, as for a tool call: a read ended early can be retried, while a read left
        // waiting holds the agent for the whole deadline.
        resumeFailureScope: 'possible-own',
      },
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
    if (error instanceof PresentRefusal) {
      await audit({
        outcome: 'error',
        detail: { code: error.code, durationMs: Date.now() - startedAt, upstreamRequests: budget.used() },
      });
      throw gatewayError(error.code, error.message, error.remediation);
    }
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
  } finally {
    await era.store(ctx, connection);
  }
}

/**
 * Audit a request for an item the caller cannot see as `denied`, the way a tool call for an unknown
 * server or tool is: the target is a connection id, or the name the caller gave (a well-formed
 * connection name, or a prompt alias cut to 128 characters), never a URI or argument value. Like
 * that tool call, the probe first takes a unit of the operation's rate limit, so a looping caller
 * is refused with `rate_limited` instead of writing an audit row per guess.
 */
export async function auditProbe(
  ctx: GatewayContext,
  principal: Principal,
  action: FederatedAction,
  target: string,
  reason: 'server_not_found' | 'resource_not_found' | 'resource_template_not_found' | 'prompt_not_found',
): Promise<void> {
  await consumeLimit(ctx, principal, action, target);
  await ctx.audit.record(principal, { action, outcome: 'denied', target: target.slice(0, 128), detail: { reason } });
}

/** A short MIME type an upstream sent, or nothing. */
function mime(value: unknown): { mimeType?: string } {
  return typeof value === 'string' && value.length <= 128 ? { mimeType: value } : {};
}

type ResourceContents = ReadResourceResult['contents'][number];

/**
 * One upstream resource content block as the caller sees it: URI wrapped, text scrubbed, and a blob
 * scrubbed when it decodes as UTF-8 text (see `scrubUpstreamBlob`; one that does not is binary data,
 * passed on within the result byte cap, and one that is not base64 is dropped).
 */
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
  if ('blob' in content && typeof content.blob === 'string') {
    const type = mime(content.mimeType);
    const blob = scrubUpstreamBlob(content.blob, type.mimeType ?? null, secrets);
    return blob === null ? null : { uri, ...type, blob };
  }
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
  const action = 'gateway.resource.read';
  const split = splitUpstreamUri(uri);
  if (!split) {
    await auditProbe(ctx, principal, action, 'upstream', 'resource_not_found');
    throw resourceNotFound(uri);
  }
  const owner = principal.subject;
  const [profile, connection] = await Promise.all([
    ctx.profiles.effective(owner),
    ctx.connections.getByName(owner, split.connectionName),
  ]);
  if (!connection?.enabled || !profileCoversConnection(profile, connection.id)) {
    await auditProbe(ctx, principal, action, split.connectionName, 'server_not_found');
    throw resourceNotFound(uri);
  }
  const [items, rules] = await Promise.all([
    connectionCatalogItems(ctx.db, owner, connection.id, ['resource', 'resource_template']),
    loadOwnerPolicies(ctx.db, owner),
  ]);
  if (decideConnectionOperation('discover', connection.id, rules).effect !== 'allow') {
    await auditProbe(ctx, principal, action, split.connectionName, 'server_not_found');
    throw resourceNotFound(uri);
  }
  const target = matchResource(split.rest, items);
  if (!target) {
    await auditProbe(ctx, principal, action, connection.id, 'resource_not_found');
    throw resourceNotFound(uri);
  }
  return governed(ctx, principal, request, {
    action,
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
      if (
        kind === 'resource' &&
        servableResource(definition as ResourceDefinition) &&
        (definition as ResourceDefinition).uri === original
      ) {
        return { kind, key: original, original };
      }
    }
  }
  for (const { kind, definition } of items) {
    if (kind !== 'resource_template') continue;
    const template = (definition as ResourceTemplateDefinition).uriTemplate;
    const parsed = servableTemplate(template);
    const expanded = parsed ? expandFromWrapped(rest, parsed) : null;
    if (expanded !== null) return { kind, key: template, original: expanded };
  }
  return null;
}

/** The federated prompt listed under `alias` with its connection, or null. At most 4 D1 queries. */
async function resolvePrompt(ctx: GatewayContext, owner: string, alias: string) {
  const scope = await federationScope(ctx, owner);
  const found = await promptByAlias(ctx, owner, scope, alias);
  return found ? { ...found, scope } : null;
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
  if (!resolved) {
    await auditProbe(ctx, principal, 'gateway.prompt.get', alias, 'prompt_not_found');
    throw promptNotFound(alias);
  }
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

/**
 * The bounds a completion request must keep: the argument and every context argument must be one the
 * prompt or template declares, within the size limits.
 */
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
  const unknown = context.find(([name]) => !argumentNames.includes(name));
  if (unknown) {
    return invalidParams(
      'invalid_arguments',
      `Unknown context argument "${unknown[0].slice(0, 64)}" for this reference`,
      'Send only arguments the prompt or resource template declares.',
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
  const action = 'gateway.completion.complete';
  const forward =
    (connection: UpstreamConnection, rules: readonly PolicyRule[], kind: string, item: string) =>
    (ref: CompleteParams['ref'], argumentNames: readonly string[]) =>
      governed(ctx, principal, request, {
        action,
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
    if (!resolved) {
      await auditProbe(ctx, principal, action, params.ref.name, 'prompt_not_found');
      throw promptNotFound(params.ref.name);
    }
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
  if (!split) {
    await auditProbe(ctx, principal, action, 'upstream', 'resource_template_not_found');
    throw unknown();
  }
  const [profile, connection] = await Promise.all([
    ctx.profiles.effective(owner),
    ctx.connections.getByName(owner, split.connectionName),
  ]);
  if (!connection?.enabled || !profileCoversConnection(profile, connection.id)) {
    await auditProbe(ctx, principal, action, split.connectionName, 'server_not_found');
    throw unknown();
  }
  const [items, rules] = await Promise.all([
    connectionCatalogItems(ctx.db, owner, connection.id, ['resource_template']),
    loadOwnerPolicies(ctx.db, owner),
  ]);
  if (decideConnectionOperation('discover', connection.id, rules).effect !== 'allow') {
    await auditProbe(ctx, principal, action, split.connectionName, 'server_not_found');
    throw unknown();
  }
  for (const { definition } of items) {
    const template = (definition as ResourceTemplateDefinition).uriTemplate;
    const parsed = servableTemplate(template);
    if (!parsed || wrapUriTemplate(connection.name, parsed) !== wrapped) continue;
    return forward(
      connection,
      rules,
      'resource_template',
      template,
    )({ type: 'ref/resource', uri: template }, parsed.variables);
  }
  await auditProbe(ctx, principal, action, connection.id, 'resource_template_not_found');
  throw unknown();
}
