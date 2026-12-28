import type { Hono } from 'hono';
import * as z from 'zod/v4';
import { canDecideApprovals } from '../../auth/principal.js';
import { DecisionConfig } from '../../decisions/decision-config.js';
import {
  chatCompletionsUrl,
  DEFAULT_RERANK_LIMITS,
  MAX_RERANK_PROVIDERS,
  RerankLimits,
  RerankProviderInput,
  type RerankSettings,
  sameDestination,
} from '../../decisions/rerank-provider.js';
import { assertPublicDestination } from '../../net/destination-policy.js';
import { SafeFetchError } from '../../net/errors.js';
import type { ModuleServices } from '../module.js';
import { managementAccess } from './capability-candidates.js';
import {
  DECISION_PROVIDER_DELETE_ACTION,
  DECISION_PROVIDER_UPDATE_ACTION,
  deleteProviders,
  openProviderKeys,
  ProviderVersion,
  providerView,
  readProviders,
  writeProviders,
} from './decision-provider-store.js';
import { providerStatus, RERANK_BUDGET_KEY } from './decision-rerank.js';
import {
  chargeDecisionQuery,
  type DecisionCaller,
  DecisionTestInput,
  RerankRouteInput,
  RouteInput,
  routeDecision,
  SearchInput,
  searchCapabilities,
  testDecision,
} from './decision-service.js';
import { DECISION_CONFIG_UPDATE_ACTION, readDecisionConfig, writeDecisionConfig } from './decision-store.js';
import { DAY_MS } from './limits.js';
import { peekOwnerBudget, rateLimitMessage } from './rate-limit.js';
import { type ApiContext, type ApiEnv, apiError, readBody, refuseServicePrincipal } from './rest-helpers.js';

export const DecisionConfigUpdateBody = DecisionConfig.extend({
  revision: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe('The revision last read (0 while the defaults apply); refused with 409 `conflict` when it changed since'),
}).strict();

export const DecisionProviderUpdateBody = RerankLimits.partial()
  .extend({
    providerVersion: ProviderVersion.optional().describe(
      'The opaque version last read, to guard against deletion and recreation',
    ),
    providers: z
      .array(RerankProviderInput)
      .min(1)
      .max(MAX_RERANK_PROVIDERS)
      .describe('The primary provider first, then the fallbacks tried in order when one fails'),
    revision: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe(
        'The revision last read (0 while nothing is stored); refused with 409 `conflict` when it changed since',
      ),
  })
  .strict();
type DecisionProviderUpdateBody = z.infer<typeof DecisionProviderUpdateBody>;

/** Query parameters that are numbers on the wire, booleans, and comma-separated lists. */
const NUMERIC = new Set(['limit', 'workersAiIndex', 'revision']);
const BOOLEANS = new Set(['rerank']);
const LISTS = new Set(['kinds']);

/** The query string validated against the MCP tool's own input schema; messages name fields only. */
function parseQuery<T extends z.ZodType>(c: ApiContext, schema: T): z.infer<T> | Response {
  const raw: Record<string, unknown> = {};
  for (const [key, value] of new URL(c.req.url).searchParams) {
    if (key in raw) return apiError(c, 400, 'invalid_request', `Invalid or missing fields: ${key}`);
    if (NUMERIC.has(key) && /^\d{1,9}$/.test(value)) raw[key] = Number(value);
    else if (BOOLEANS.has(key) && (value === 'true' || value === 'false')) raw[key] = value === 'true';
    else if (LISTS.has(key)) raw[key] = value.split(',');
    else raw[key] = value;
  }
  const parsed = schema.safeParse(raw);
  if (parsed.success) return parsed.data;
  const fields = [
    ...new Set(
      parsed.error.issues.map(
        (issue) => issue.path.join('.') || (issue.code === 'unrecognized_keys' ? issue.keys.join(', ') : '(query)'),
      ),
    ),
  ];
  return apiError(c, 400, 'invalid_request', `Invalid or missing fields: ${fields.join(', ')}`);
}

/**
 * Unified capability search and the Decision Layer over REST, behind the management API's
 * `mcp:manage` gate. Search and routing preview what the owner's MCP sessions may use (see
 * `managementAccess`) and count against `decision_query`; the dry run is a POST, so it is also a
 * management request (no `mcp:invoke`, charged to `api_mutation`). Changing the config is a
 * management change committed with its durable audit record.
 */
export function registerDecisionRoutes(api: Hono<ApiEnv>, services: ModuleServices): void {
  const callerOf = (c: ApiContext): DecisionCaller => ({
    ctx: c.var.gateway,
    principal: c.var.principal,
    skills: services.skills,
    access: managementAccess(c.var.principal),
  });

  /** Charge the caller's `decision_query` limit: the 429 answer, or null. */
  async function limited(c: ApiContext, action: string): Promise<Response | null> {
    const refusal = await chargeDecisionQuery(c.var.gateway, c.var.principal, action);
    if (!refusal) return null;
    c.header('Retry-After', String(refusal.retryAfter));
    return c.json({ error: refusal.error, message: rateLimitMessage(refusal), retryAfter: refusal.retryAfter }, 429);
  }

  api.get('/capability-search', async (c) => {
    const input = parseQuery(c, SearchInput);
    if (input instanceof Response) return input;
    const refused = await limited(c, 'gateway.decisions.search');
    if (refused) return refused;
    return c.json(await searchCapabilities(callerOf(c), input));
  });

  const rerankEnabled = services.config.decisionRerankEnabled;
  api.get('/decisions/route', async (c) => {
    // `rerank` is accepted only while the feature is on; otherwise it is an unknown field (400).
    const input = parseQuery(c, rerankEnabled ? RerankRouteInput : RouteInput);
    if (input instanceof Response) return input;
    const refused = await limited(c, 'gateway.decisions.route');
    if (refused) return refused;
    return c.json(await routeDecision(callerOf(c), input));
  });

  api.post('/decisions/test', async (c) => {
    const input = await readBody(c, DecisionTestInput);
    if (input instanceof Response) return input;
    const refused = await limited(c, 'gateway.decisions.test');
    if (refused) return refused;
    return c.json(await testDecision(callerOf(c), input));
  });

  api.get('/decisions/config', async (c) =>
    c.json(await readDecisionConfig(c.var.gateway.db, c.var.principal.subject)),
  );

  api.put('/decisions/config', async (c) => {
    const { gateway, principal } = c.var;
    // A service tenant's rows are deleted with the tenant by the scheduled run, whose budget this
    // table is not part of, so a service principal keeps the defaults rather than leave a row behind.
    if (principal.kind === 'service') {
      return refuseServicePrincipal(
        c,
        DECISION_CONFIG_UPDATE_ACTION,
        'A service principal routes with the default decision config; change it as a person or delegated actor',
      );
    }
    const body = await readBody(c, DecisionConfigUpdateBody);
    if (body instanceof Response) return body;
    const { revision, ...config } = body;
    const result = await writeDecisionConfig(gateway.db, gateway.audit, principal, config, revision, gateway.now());
    if (!result.ok) {
      return apiError(c, 409, 'conflict', 'The decision config changed since that revision; read it again and retry');
    }
    return c.json(result.view);
  });

  // The owner's own rerank model providers: mounted only with DECISION_RERANK_ENABLED (404 otherwise).
  if (rerankEnabled) registerProviderRoutes(api);
}

/** The last characters of a key that a read may show: at most 4, fewer for a short key. */
const keyHint = (key: string) => key.slice(-Math.min(4, Math.floor(key.length / 4)));

/** A refusal while resolving a provider change, before it becomes a Response. */
type Refusal = { status: 400 | 409; error: string; message: string };

/**
 * The providers of a change with their keys: a supplied key, or the key stored at the same position
 * when its provider and destination are unchanged (a key never follows a new base URL or account).
 * An `openai_compatible` base URL must be a public destination, refused like an upstream URL that
 * is not, and private networks are refused whatever the upstream opt-in says.
 */
async function resolveProviders(
  c: ApiContext,
  body: DecisionProviderUpdateBody,
): Promise<
  | {
      settings: RerankSettings;
      keys: string[];
      keysReplaced: number;
      expected: number | undefined;
      providerVersion: string | undefined;
    }
  | Refusal
> {
  const { gateway, principal } = c.var;
  for (const [index, provider] of body.providers.entries()) {
    if (provider.provider !== 'openai_compatible') continue;
    try {
      await assertPublicDestination(chatCompletionsUrl(provider), {
        ...gateway.destinationPolicy,
        allowPrivateNetworks: false,
      });
    } catch (error) {
      if (!(error instanceof SafeFetchError)) throw error;
      return { status: 400, error: error.code, message: `providers.${index}.baseUrl: ${error.message}` };
    }
  }
  const stored = await readProviders(gateway.db, principal.subject);
  const storedRevision = stored?.revision ?? 0;
  const version = stored?.providerVersion ?? 'empty';
  if (
    (body.revision !== undefined && body.revision !== storedRevision) ||
    (body.providerVersion !== undefined && body.providerVersion !== version)
  ) {
    return { status: 409, error: 'conflict', message: CONFLICT };
  }
  let storedKeys: string[] | null = null;
  const keys: string[] = [];
  for (const [index, { key, ...target }] of body.providers.entries()) {
    if (key !== undefined) {
      keys.push(key);
      continue;
    }
    const previous = stored?.settings?.providers[index];
    if (stored && previous && sameDestination(previous, target)) {
      try {
        storedKeys ??= await openProviderKeys(gateway.vault, principal.subject, stored.envelope);
      } catch {
        storedKeys = [];
      }
      const reused = storedKeys[index];
      if (reused !== undefined) {
        keys.push(reused);
        continue;
      }
    }
    return {
      status: 400,
      error: 'invalid_request',
      message: `providers.${index}.key is required: no stored key exists for this provider and destination`,
    };
  }
  const { providers, revision, providerVersion, ...limits } = body;
  const settings: RerankSettings = {
    ...DEFAULT_RERANK_LIMITS,
    ...limits,
    providers: providers.map(({ key: _key, ...target }, index) => ({
      ...target,
      keySet: true as const,
      keyHint: keyHint(keys[index] as string),
    })),
  };
  const keysReplaced = providers.filter((provider) => provider.key !== undefined).length;
  // A reused key is only valid for the row it was read from, so the write is then conditional on it.
  const expected =
    revision ?? (providerVersion !== undefined || keysReplaced < providers.length ? storedRevision : undefined);
  // Compare the same row again in the atomic write, including when a REST caller only supplied revision.
  return { settings, keys, keysReplaced, expected, providerVersion: expected === undefined ? undefined : version };
}

/**
 * Refuses a principal that is not a person acting directly ({@link canDecideApprovals}, the rule of
 * deciding an approval and of webhook subscriptions): the provider decides where the person's task
 * text is sent and what their account is billed, so a delegated actor (an agent acting for the
 * person) may use a provider but never choose, change or remove one, and a service tenant routes
 * deterministically and keeps none. The refusal is audited with the principal kind only.
 */
async function refuseNonPerson(c: ApiContext, action: string): Promise<Response | null> {
  const { principal } = c.var;
  if (canDecideApprovals(principal)) return null;
  return refuseServicePrincipal(
    c,
    action,
    'The rerank provider is chosen, changed and deleted by a person: use a management client signed in as a user, not a service principal or a delegated token',
    { detail: { kind: principal.kind } },
  );
}

const CONFLICT = 'The rerank provider config changed since that revision; read it again and retry';

function registerProviderRoutes(api: Hono<ApiEnv>): void {
  api.get('/decisions/provider', async (c) => c.json(await providerStatus(c.var.gateway, c.var.principal)));

  api.put('/decisions/provider', async (c) => {
    const { gateway, principal } = c.var;
    const refused = await refuseNonPerson(c, DECISION_PROVIDER_UPDATE_ACTION);
    if (refused) return refused;
    const body = await readBody(c, DecisionProviderUpdateBody);
    if (body instanceof Response) return body;
    const resolved = await resolveProviders(c, body);
    if ('error' in resolved) return apiError(c, resolved.status, resolved.error, resolved.message);
    const result = await writeProviders(
      gateway.db,
      gateway.audit,
      gateway.vault,
      principal,
      resolved,
      resolved.expected,
      gateway.now(),
      resolved.providerVersion,
    );
    if (!result.ok) return apiError(c, 409, 'conflict', CONFLICT);
    const used = await peekOwnerBudget(gateway.db, principal.subject, RERANK_BUDGET_KEY, DAY_MS, gateway.now());
    return c.json(providerView(result.stored, used, true));
  });

  api.delete('/decisions/provider', async (c) => {
    const { gateway, principal } = c.var;
    const refused = await refuseNonPerson(c, DECISION_PROVIDER_DELETE_ACTION);
    if (refused) return refused;
    // Keys are position-bound during a PUT. Remove a single entry here so a fallback that
    // moves up retains its own sealed key, without making the owner submit that key again.
    if (new URL(c.req.url).search) {
      const query = parseQuery(
        c,
        z
          .object({
            workersAiIndex: z
              .number()
              .int()
              .min(0)
              .max(MAX_RERANK_PROVIDERS - 1),
            revision: z.number().int().positive(),
            providerVersion: ProviderVersion.optional(),
          })
          .strict(),
      );
      if (query instanceof Response) return query;
      const { workersAiIndex: index, revision } = query;
      const stored = await readProviders(gateway.db, principal.subject);
      if (
        !stored?.settings ||
        stored.revision !== revision ||
        (query.providerVersion !== undefined && query.providerVersion !== stored.providerVersion) ||
        stored.settings.providers[index]?.provider !== 'workers_ai'
      )
        return apiError(c, 409, 'conflict', CONFLICT);
      const providers = stored.settings.providers.filter((_, i) => i !== index);
      if (providers.length === 0) {
        if (!(await deleteProviders(gateway.db, gateway.audit, principal, revision, stored.providerVersion)))
          return apiError(c, 409, 'conflict', CONFLICT);
      } else {
        const keys = await openProviderKeys(gateway.vault, principal.subject, stored.envelope).catch(() => null);
        if (!keys || keys.length !== stored.settings.providers.length)
          return apiError(c, 409, 'conflict', 'Cannot preserve the other provider keys. Nothing was removed.');
        const result = await writeProviders(
          gateway.db,
          gateway.audit,
          gateway.vault,
          principal,
          {
            settings: { ...stored.settings, providers },
            keys: keys.filter((_, i) => i !== index),
            keysReplaced: 0,
          },
          revision,
          gateway.now(),
          stored.providerVersion,
        );
        if (!result.ok) return apiError(c, 409, 'conflict', CONFLICT);
      }
      return c.body(null, 204);
    }
    if (!(await deleteProviders(gateway.db, gateway.audit, principal))) {
      return apiError(c, 404, 'not_found', 'No rerank provider is configured');
    }
    return c.body(null, 204);
  });
}
