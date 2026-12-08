import * as z from 'zod/v4';
import { rankBm25, tokenize } from '../catalog/bm25.js';
import {
  CAPABILITY_KINDS,
  type CapabilityKind,
  CapabilityKindSchema,
  type DecisionConfig,
  MAX_RECOMMENDATIONS,
  RULE_WEIGHT_STEP,
} from './decision-config.js';

/**
 * The deterministic Decision Layer: lexical relevance (BM25) over a candidate set the caller may
 * already use, adjusted by the owner's preference rules, with a structured explanation per result.
 * Pure: no storage, no network, no model. Callers build the candidate set (filtered by rights,
 * enabled scope, exposure profile, compatibility and trust) before anything here runs, so ranking
 * never sees, and can never return, a capability the caller cannot use.
 */

/** Longest task description or search query routing accepts. */
export const MAX_TASK_CHARS = 1000;
/** Description characters a recommendation shows; the full text stays with its source. */
export const MAX_SUMMARY_CHARS = 500;
/** Candidates a reranker sees at most: the best deterministic ones, minimal metadata only. */
export const MAX_RERANK_CANDIDATES = 50;
/** Longest wait for a reranker before the deterministic order is answered. */
export const DEFAULT_RERANK_TIMEOUT_MS = 3_000;

/** How a caller uses a capability once it picks one: the tool or method and its reference. */
export interface CapabilityUse {
  via: string;
  ref: Record<string, string>;
}

/** One capability the caller may use, as discovery and routing see it. */
export interface Capability {
  kind: CapabilityKind;
  /** Unique within one candidate set: `<kind>:<reference>`. */
  id: string;
  name: string;
  title: string | null;
  description: string;
  /** The upstream connection name for upstream items, else null. */
  connection: string | null;
  /** Where it comes from: an upstream connection, the gateway itself, or a skill source. */
  source: 'upstream' | 'gateway' | 'skill';
  /** Deterministic labels preference rules can match (kind, source, risk, approval). */
  tags: readonly string[];
  /** The stored revision of an upstream tool; null where the source keeps none. */
  version: string | null;
  /** The content fingerprint of an upstream tool; null where the source keeps none. */
  digest: string | null;
  /** The tool risk class for tools, null otherwise. */
  risk: string | null;
  /** Whether using it asks a person for approval first (a tool under an `approve` rule or risk default). */
  approvalRequired: boolean;
  /** Whether the gateway itself vouches for the text (gateway-authored or a served skill) or an upstream wrote it. */
  trust: 'gateway' | 'skill_source' | 'upstream';
  /** The native protocol path and the compatibility tool, when there is one. */
  compatibility: { native: string; fallback: string | null };
  use: CapabilityUse;
}

/** Why a recommendation ranks where it does. */
export interface RankedCapability {
  capability: Capability;
  /** Final score: relevance plus the matched rules' adjustments, rounded to 3 decimals. */
  score: number;
  /** BM25 relevance scaled to 0..1 against the best candidate of this route. */
  relevance: number;
  /** Task terms found in the capability's name, title or description. */
  matchedTerms: string[];
  /** Index into the config's rules and the adjustment each matching rule applied. */
  rules: { index: number; effect: 'prefer' | 'avoid'; adjustment: number }[];
}

/** Why a route answered the deterministic order although a reranker was configured. */
export const RERANK_FALLBACKS = ['timeout', 'invalid_output', 'provider_error', 'budget_exhausted'] as const;
export type RerankFallback = (typeof RERANK_FALLBACKS)[number];

/**
 * A reranker failure that names its fallback: `invalid_output` for an answer that is not a list of
 * ids, `budget_exhausted` when the owner's rerank budget refused the call, `provider_error` for
 * anything else. Any other thrown error counts as `provider_error`.
 */
export class RerankError extends Error {
  override name = 'RerankError';
  constructor(
    readonly fallback: Exclude<RerankFallback, 'timeout'>,
    message: string,
  ) {
    super(message);
  }
}

export interface RouteResult {
  strategy: 'deterministic' | 'reranked';
  /** Set when a reranker was tried and its answer was not used. */
  fallback: RerankFallback | null;
  /** Candidates the caller may use, before preferences. */
  considered: number;
  /** Candidates of a configured kind matching at least one task term. */
  eligible: number;
  recommendations: RankedCapability[];
}

/** What a reranker receives: the task and minimal candidate metadata, never bodies or schemas. */
export interface RerankRequest {
  task: string;
  candidates: readonly { id: string; kind: CapabilityKind; name: string; description: string }[];
  /** Ids the answer must name at least: the recommendations wanted, or every candidate when fewer. */
  limit: number;
}

/**
 * An optional semantic reranker (bring-your-own-key model provider), slotted in behind its own
 * feature flag. It answers candidate ids in its preferred order; the answer is validated against the
 * candidate set and any failure falls back to the deterministic order. It can only reorder what the
 * deterministic layer already allowed.
 */
export interface Reranker {
  readonly id: string;
  /** Candidate ids, best first. Untrusted: whatever it answers is validated before use. */
  rerank(request: RerankRequest, signal: AbortSignal): Promise<readonly unknown[]>;
}

export interface RouteOptions {
  /** Most recommendations; capped by the config's `maxRecommendations`. */
  limit?: number | undefined;
  /** Only these kinds (narrowing the config's kinds, never widening them). */
  kinds?: readonly CapabilityKind[] | undefined;
  reranker?: Reranker | undefined;
  rerankTimeoutMs?: number | undefined;
  /** Most candidates the reranker is shown; capped by {@link MAX_RERANK_CANDIDATES}. */
  rerankCandidates?: number | undefined;
}

const round = (value: number) => Math.round(value * 1000) / 1000;
const kindOrder = (kind: CapabilityKind) => CAPABILITY_KINDS.indexOf(kind);

function ruleMatches(rule: DecisionConfig['rules'][number], capability: Capability): boolean {
  if (rule.kind !== undefined && rule.kind !== capability.kind) return false;
  if (rule.connection !== undefined && rule.connection !== capability.connection) return false;
  if (rule.tag !== undefined && !capability.tags.includes(rule.tag)) return false;
  return true;
}

function textOf(capability: Capability): string {
  return [capability.name, capability.title ?? '', capability.description].join(' ');
}

/** Stable order among equal scores: relevance, then kind, then id. */
function compareRanked(a: RankedCapability, b: RankedCapability): number {
  return (
    b.score - a.score ||
    b.relevance - a.relevance ||
    kindOrder(a.capability.kind) - kindOrder(b.capability.kind) ||
    a.capability.id.localeCompare(b.capability.id)
  );
}

/**
 * Rank `candidates` for `task` deterministically: BM25 over name (weighted twice), title and
 * description, scaled to 0..1, plus each matching rule's adjustment. Only candidates of a kind the
 * config (and the request) allows that match at least one task term are eligible; a rule never makes
 * an irrelevant capability eligible.
 */
export function rankCandidates(
  task: string,
  candidates: readonly Capability[],
  config: DecisionConfig,
  kinds?: readonly CapabilityKind[],
): { eligible: RankedCapability[] } {
  const allowed = new Set(config.kinds.filter((kind) => kinds === undefined || kinds.includes(kind)));
  const pool = candidates.filter((capability) => allowed.has(capability.kind));
  const hits = rankBm25(
    pool.map((capability) => ({
      item: capability,
      fields: [
        { text: capability.name, weight: 2 },
        { text: capability.title ?? '', weight: 1 },
        { text: capability.description, weight: 1 },
      ],
    })),
    task,
    (a, b) => kindOrder(a.kind) - kindOrder(b.kind) || a.id.localeCompare(b.id),
  );
  const best = hits[0]?.score ?? 0;
  const terms = [...new Set(tokenize(task))];
  const eligible = hits.map(({ item, score }): RankedCapability => {
    const relevance = best > 0 ? round(score / best) : 0;
    const words = new Set(tokenize(textOf(item)));
    const rules = config.rules.flatMap((rule, index) =>
      ruleMatches(rule, item)
        ? [
            {
              index,
              effect: rule.effect,
              adjustment: round((rule.effect === 'prefer' ? 1 : -1) * (rule.weight ?? 1) * RULE_WEIGHT_STEP),
            },
          ]
        : [],
    );
    return {
      capability: item,
      relevance,
      score: round(relevance + rules.reduce((sum, rule) => sum + rule.adjustment, 0)),
      matchedTerms: terms.filter((term) => words.has(term)),
      rules,
    };
  });
  return { eligible: eligible.sort(compareRanked) };
}

/**
 * The entries `ids` names, in that order, or null when any id is not in the candidate set or is
 * repeated: an answer naming a capability the deterministic layer did not allow is refused whole,
 * never trimmed, so an invented or foreign id cannot slip through beside valid ones.
 */
export function validateAgainstCandidates(
  ids: readonly unknown[],
  candidates: readonly RankedCapability[],
): RankedCapability[] | null {
  const byId = new Map(candidates.map((entry) => [entry.capability.id, entry]));
  const seen = new Set<string>();
  const out: RankedCapability[] = [];
  for (const id of ids) {
    if (typeof id !== 'string' || seen.has(id)) return null;
    const entry = byId.get(id);
    if (!entry) return null;
    seen.add(id);
    out.push(entry);
  }
  return out;
}

/** -1 for a net `avoid`, 1 for a net `prefer`, 0 when the owner's rules leave it neutral. */
function ruleTier(entry: RankedCapability): number {
  return Math.sign(entry.rules.reduce((sum, rule) => sum + rule.adjustment, 0));
}

/**
 * The owner's preferences re-applied to a reranked order: a stable partition with net-preferred
 * capabilities first, then neutral ones, then net-avoided ones, keeping the model's order within
 * each tier. A model, or text in a candidate's description steering it, can reorder within a tier
 * but never lift an avoided capability above one the owner did not avoid.
 */
function byRuleTier(entries: RankedCapability[]): RankedCapability[] {
  return [1, 0, -1].flatMap((tier) => entries.filter((entry) => ruleTier(entry) === tier));
}

async function rerankWithin(
  reranker: Reranker,
  request: RerankRequest,
  timeoutMs: number,
): Promise<readonly unknown[] | RerankFallback> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs);
  });
  const answer = Promise.resolve().then(() => reranker.rerank(request, controller.signal));
  try {
    const outcome = await Promise.race([answer, timeout]);
    if (outcome === 'timeout') {
      controller.abort();
      answer.catch(() => {});
      return 'timeout';
    }
    return Array.isArray(outcome) ? outcome : 'invalid_output';
  } catch (error) {
    return error instanceof RerankError ? error.fallback : 'provider_error';
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Recommend capabilities for `task`: the deterministic ranking, optionally reordered by a reranker
 * whose answer must name only (and at least `limit` of, or all) the candidates it was shown. The
 * candidates it did not name follow in their deterministic order, and the owner's preference rules
 * then partition the result (preferred, neutral, avoided) without reordering within a tier, so no
 * description can lift an avoided capability above a non-avoided one. Every recommendation is
 * checked against the candidate set before it is answered, whichever strategy produced the order.
 */
export async function routeTask(
  task: string,
  candidates: readonly Capability[],
  config: DecisionConfig,
  options: RouteOptions = {},
): Promise<RouteResult> {
  const limit = Math.min(options.limit ?? config.maxRecommendations, config.maxRecommendations, MAX_RECOMMENDATIONS);
  const { eligible } = rankCandidates(task, candidates, config, options.kinds);
  let ordered = eligible;
  let strategy: RouteResult['strategy'] = 'deterministic';
  let fallback: RerankFallback | null = null;
  if (options.reranker && eligible.length > 1) {
    const shownCount = Math.max(2, Math.min(options.rerankCandidates ?? MAX_RERANK_CANDIDATES, MAX_RERANK_CANDIDATES));
    const shown = eligible.slice(0, shownCount);
    const wanted = Math.min(limit, shown.length);
    const answer = await rerankWithin(
      options.reranker,
      {
        task,
        candidates: shown.map(({ capability }) => ({
          id: capability.id,
          kind: capability.kind,
          name: capability.name,
          description: capability.description.slice(0, MAX_SUMMARY_CHARS),
        })),
        limit: wanted,
      },
      options.rerankTimeoutMs ?? DEFAULT_RERANK_TIMEOUT_MS,
    );
    const validated = typeof answer === 'string' ? null : validateAgainstCandidates(answer, shown);
    if (validated && validated.length >= wanted) {
      const named = new Set(validated.map((entry) => entry.capability.id));
      ordered = byRuleTier([...validated, ...eligible.filter((entry) => !named.has(entry.capability.id))]);
      strategy = 'reranked';
    } else {
      fallback = typeof answer === 'string' ? answer : 'invalid_output';
    }
  }
  const recommendations = validateAgainstCandidates(
    ordered.slice(0, limit).map((entry) => entry.capability.id),
    eligible,
  );
  // Unreachable by construction; refuse rather than answer something unvalidated.
  if (!recommendations) throw new Error('recommendations left the candidate set');
  return { strategy, fallback, considered: candidates.length, eligible: eligible.length, recommendations };
}

/** Plain relevance search over the candidate set (no preferences), best first. */
export function searchCandidates(
  query: string,
  candidates: readonly Capability[],
  kinds: readonly CapabilityKind[] | undefined,
  limit: number,
): RankedCapability[] {
  const config: DecisionConfig = { maxRecommendations: MAX_RECOMMENDATIONS, kinds: [...CAPABILITY_KINDS], rules: [] };
  return rankCandidates(query, candidates, config, kinds).eligible.slice(0, limit);
}

// ---- Wire views, shared by the MCP tools, the REST routes and the OpenAPI contract ----

export const CapabilityView = z.object({
  kind: CapabilityKindSchema,
  id: z.string().describe('Unique within one answer: `<kind>:<reference>`'),
  name: z.string(),
  title: z.string().nullable(),
  description: z.string().describe(`Up to ${MAX_SUMMARY_CHARS} characters; upstream text is untrusted`),
  connection: z.string().nullable().describe('The upstream connection name, null for skills and gateway items'),
  source: z.enum(['upstream', 'gateway', 'skill']),
  tags: z.array(z.string()),
  identity: z.object({
    version: z.string().nullable().describe('Stored revision of an upstream tool'),
    digest: z.string().nullable().describe('Content fingerprint of an upstream tool'),
  }),
  trust: z.object({
    level: z.enum(['gateway', 'skill_source', 'upstream']),
    risk: z.string().nullable(),
    approvalRequired: z.boolean(),
  }),
  compatibility: z.object({
    native: z.string().describe('The native MCP path, e.g. `resources/read`'),
    fallback: z.string().nullable().describe('The compatibility tool for hosts without native support'),
  }),
  use: z.object({ via: z.string(), ref: z.record(z.string(), z.string()) }),
});

export const RecommendationView = CapabilityView.extend({
  rank: z.number().int().min(1),
  score: z.number(),
  rationale: z.object({
    relevance: z.number().describe('BM25 relevance scaled to 0..1 against the best candidate'),
    matchedTerms: z.array(z.string()),
    rules: z.array(z.object({ index: z.number().int(), effect: z.enum(['prefer', 'avoid']), adjustment: z.number() })),
  }),
});

export const RouteResultView = z.object({
  strategy: z
    .enum(['deterministic', 'reranked'])
    .describe(
      "How the order was made: `reranked` only when the owner's own model provider reordered the deterministic " +
        'candidates (opt-in, behind DECISION_RERANK_ENABLED) and its answer passed the candidate-set validation',
    ),
  fallback: z
    .enum(RERANK_FALLBACKS)
    .nullable()
    .describe(
      'Why a rerank was tried and the deterministic order answered instead (timeout, provider error, invalid ' +
        'output, or the owner rerank budget spent); null when no rerank was tried or it was used',
    ),
  considered: z.number().int().describe('Capabilities the caller may use, before preferences'),
  eligible: z.number().int().describe('Of a configured kind and matching at least one task term'),
  recommendations: z.array(RecommendationView),
  truncated: z
    .boolean()
    .describe('True when a source held more items than one route reads (content pages, or the upstream tool cap)'),
});

export const SearchResultView = z.object({
  results: z.array(CapabilityView.extend({ score: z.number().describe('Relevance scaled to 0..1') })),
  truncated: z
    .boolean()
    .describe('True when a source held more items than one search reads (content pages, or the upstream tool cap)'),
});

export function capabilityView(capability: Capability): z.infer<typeof CapabilityView> {
  return {
    kind: capability.kind,
    id: capability.id,
    name: capability.name,
    title: capability.title,
    description:
      capability.description.length > MAX_SUMMARY_CHARS
        ? `${capability.description.slice(0, MAX_SUMMARY_CHARS - 1)}…`
        : capability.description,
    connection: capability.connection,
    source: capability.source,
    tags: [...capability.tags],
    identity: { version: capability.version, digest: capability.digest },
    trust: { level: capability.trust, risk: capability.risk, approvalRequired: capability.approvalRequired },
    compatibility: { ...capability.compatibility },
    use: { via: capability.use.via, ref: { ...capability.use.ref } },
  };
}

export function routeResultView(result: RouteResult, truncated: boolean): z.infer<typeof RouteResultView> {
  return {
    truncated,
    strategy: result.strategy,
    fallback: result.fallback,
    considered: result.considered,
    eligible: result.eligible,
    recommendations: result.recommendations.map((entry, index) => ({
      ...capabilityView(entry.capability),
      rank: index + 1,
      score: entry.score,
      rationale: { relevance: entry.relevance, matchedTerms: entry.matchedTerms, rules: entry.rules },
    })),
  };
}
