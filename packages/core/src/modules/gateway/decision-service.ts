import * as z from 'zod/v4';
import { rateLimitKey } from '../../auth/principal.js';
import type { Principal } from '../../auth/verifier.js';
import {
  CAPABILITY_KINDS,
  type CapabilityKind,
  CapabilityKindSchema,
  DecisionConfig,
  MAX_RECOMMENDATIONS,
} from '../../decisions/decision-config.js';
import {
  capabilityView,
  MAX_TASK_CHARS,
  RouteResultView,
  routeResultView,
  routeTask,
  type SearchResultView,
  searchCandidates,
} from '../../decisions/decision-engine.js';
import type { SkillProvider } from '../../skills/skill-provider.js';
import { type CandidateAccess, collectCandidates } from './capability-candidates.js';
import type { GatewayContext } from './context.js';
import { recordProviderFailure } from './decision-provider-store.js';
import { type RerankPlan, rerankPlanFor } from './decision-rerank.js';
import { type DecisionConfigView, readDecisionConfig } from './decision-store.js';
import { auditRateLimited, type RateLimitRefusal } from './rate-limit.js';

/**
 * The one service behind unified capability search and the Decision Layer; the MCP tools and the
 * REST routes are adapters over it. Each call gathers the caller's candidate set first (see
 * `collectCandidates`), so a result can only ever name a capability the caller may use.
 */

/** Results a capability search answers unless it asks for another number. */
export const DEFAULT_SEARCH_RESULTS = 10;
export const MAX_SEARCH_RESULTS = 25;

const Kinds = z
  .array(CapabilityKindSchema)
  .min(1)
  .max(CAPABILITY_KINDS.length)
  .describe('Only these capability kinds\n\nDefaults to every kind (routing: the configured kinds).');

export const SearchInput = z
  .object({
    query: z.string().min(1).max(200).describe('Keywords, e.g. "search pull requests"'),
    kinds: Kinds.optional(),
    limit: z.number().int().min(1).max(MAX_SEARCH_RESULTS).optional(),
  })
  .strict();
export type SearchInput = z.infer<typeof SearchInput>;

export const RouteInput = z
  .object({
    task: z.string().min(1).max(MAX_TASK_CHARS).describe('The task, in your own words'),
    kinds: Kinds.optional(),
    limit: z
      .number()
      .int()
      .min(1)
      .max(MAX_RECOMMENDATIONS)
      .optional()
      .describe("Most recommendations\n\nNever more than the config's maxRecommendations."),
  })
  .strict();

/**
 * The route input with the opt-in rerank field, served instead of {@link RouteInput} only with
 * `DECISION_RERANK_ENABLED`, so an instance with the feature off advertises nothing new.
 */
export const RerankRouteInput = RouteInput.extend({
  rerank: z
    .boolean()
    .optional()
    .describe(
      "Ask the owner's own model provider to reorder the deterministic candidates (true), or never (false); " +
        "omitted, the owner's rerankByDefault decides. Falls back to the deterministic order on any failure",
    ),
}).strict();
export type RouteInput = z.infer<typeof RerankRouteInput>;

export const DecisionTestInput = RouteInput.extend({
  config: DecisionConfig.optional().describe(
    'A config to try (its schema: mcp_get_tool)\n\nOmitted, your stored config (or the defaults).',
  ),
}).strict();
export type DecisionTestInput = z.infer<typeof DecisionTestInput>;

export const DecisionTestResultView = RouteResultView.extend({
  dryRun: z.literal(true),
  configSource: z.enum(['supplied', 'stored', 'default']),
  config: DecisionConfig,
});

/**
 * Charge one search or route to the owner's `decision_query` limit, auditing the first refusal per
 * window as `action`. Returns the refusal, or null when the call may proceed.
 */
export async function chargeDecisionQuery(
  ctx: GatewayContext,
  principal: Principal,
  action: string,
): Promise<RateLimitRefusal | null> {
  const decision = await ctx.rateLimiter.checkAndConsume(rateLimitKey(principal), 'decision_query');
  if (decision.ok) return null;
  await auditRateLimited(ctx.audit, principal, action, decision);
  return decision;
}

export interface DecisionCaller {
  ctx: GatewayContext;
  principal: Principal;
  skills: SkillProvider | undefined;
  access: CandidateAccess;
}

/** Relevance search across every capability kind the caller may use; no preferences apply. */
export async function searchCapabilities(
  caller: DecisionCaller,
  input: SearchInput,
): Promise<z.infer<typeof SearchResultView>> {
  const kinds = input.kinds ?? CAPABILITY_KINDS;
  const { candidates, truncated } = await collectCandidates(
    caller.ctx,
    caller.principal,
    caller.skills,
    caller.access,
    kinds,
  );
  const hits = searchCandidates(input.query, candidates, kinds, input.limit ?? DEFAULT_SEARCH_RESULTS);
  return { results: hits.map((hit) => ({ ...capabilityView(hit.capability), score: hit.relevance })), truncated };
}

/**
 * Recommend capabilities for a task under `config`. Reads nothing besides the candidate set; with a
 * rerank plan, the engine may also call the owner's providers.
 */
async function routeUnder(
  caller: DecisionCaller,
  input: Omit<RouteInput, 'rerank'>,
  config: DecisionConfig,
  plan?: RerankPlan,
) {
  const kinds: CapabilityKind[] = config.kinds.filter(
    (kind) => input.kinds === undefined || input.kinds.includes(kind),
  );
  const { candidates, truncated } =
    kinds.length > 0
      ? await collectCandidates(caller.ctx, caller.principal, caller.skills, caller.access, kinds)
      : { candidates: [], truncated: false };
  const result = await routeTask(input.task, candidates, config, {
    limit: input.limit,
    kinds,
    ...(plan ? { reranker: plan.reranker, rerankTimeoutMs: plan.timeoutMs, rerankCandidates: plan.maxCandidates } : {}),
  });
  return routeResultView(result, truncated);
}

/** Recommend capabilities for a task under the caller's stored config (or the defaults). */
export async function routeDecision(
  caller: DecisionCaller,
  input: RouteInput,
): Promise<z.infer<typeof RouteResultView>> {
  const { rerank, ...route } = input;
  const owner = caller.principal.subject;
  const { config } = await readDecisionConfig(caller.ctx.db, owner);
  const plan = await rerankPlanFor(caller.ctx, caller.principal, rerank);
  const view = await routeUnder(caller, route, config, plan);
  if (plan && view.fallback) await recordProviderFailure(caller.ctx.db, owner, view.fallback, caller.ctx.now());
  return view;
}

/**
 * The caller's stored config (or the defaults) as the caller may read it. An enterprise principal's
 * context lists only the connections its organization approves (see `enterpriseScopedContext`), so
 * rules naming any other connection of the linked user are left out rather than reveal its name;
 * such a rule could never match one of that principal's candidates anyway. Other principals read the
 * config unchanged, with no extra query.
 */
export async function readVisibleDecisionConfig(
  ctx: GatewayContext,
  principal: Principal,
): Promise<DecisionConfigView> {
  const view = await readDecisionConfig(ctx.db, principal.subject);
  if (principal.kind !== 'enterprise' || !view.config.rules.some((rule) => rule.connection !== undefined)) return view;
  const visible = new Set((await ctx.connections.list(principal.subject)).map((connection) => connection.name));
  const rules = view.config.rules.filter((rule) => rule.connection === undefined || visible.has(rule.connection));
  return { ...view, config: { ...view.config, rules } };
}

/**
 * Dry-run a config against a sample task: the same route with the supplied config (or the stored
 * one, as {@link readVisibleDecisionConfig} shows it), changing nothing. A supplied config is
 * validated exactly like a stored one.
 */
export async function testDecision(
  caller: DecisionCaller,
  input: DecisionTestInput,
): Promise<z.infer<typeof DecisionTestResultView>> {
  const { config: supplied, ...route } = input;
  let config: DecisionConfig;
  let configSource: 'supplied' | 'stored' | 'default';
  if (supplied) {
    config = supplied;
    configSource = 'supplied';
  } else {
    const stored = await readVisibleDecisionConfig(caller.ctx, caller.principal);
    config = stored.config;
    configSource = stored.isDefault && stored.revision === 0 ? 'default' : 'stored';
  }
  return { ...(await routeUnder(caller, route, config)), dryRun: true, configSource, config };
}
