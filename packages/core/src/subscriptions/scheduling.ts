import { effectiveRemaining, type UsagePool, type UsageWindow } from './snapshot.js';
import type { SubscriptionAccount } from './subscription-store.js';

/**
 * Advisory eligibility of subscription pools for Hybrid Runtime and Mesh scheduling
 * ([ADR 0028](../../../../docs/adr/0028-advisory-quota-scheduling-context.md)). A pure function of
 * what the access service read for one caller: which of its granted pools could serve a request
 * for a provider and model group, in which order, and why every other pool was left out. It never
 * reads or writes storage, never refreshes and never dispatches anything: the answer is a dry-run
 * recommendation, and execution needs a separate device execution grant and a runtime approval that
 * is not enabled.
 *
 * Rules, in the order they are checked:
 * 1. **Owner policy.** An account the owner excluded is listed once, with no pool and no figure.
 * 2. **Model.** With a model group asked for, a pool of exactly that group serves it; an account
 *    with no such pool falls back to its `default` group. Every other pool is excluded
 *    (`model_not_reported`), and a `default` pool beside an exact one is `model_group_preferred`.
 * 3. **Devices.** Availability is per pool: a linked binding that reported the pool must have a
 *    paired device that polled recently (`devices_offline`). A device of the same account that
 *    reported only other pools (another workspace, say) does not make the pool available.
 * 4. **Quota.** Every window must be known (`quota_unknown`: unknown is never zero or unlimited),
 *    observed within the freshness window (`quota_stale`), before its reset (`quota_expired`), and
 *    not exhausted (`quota_exhausted`). When not every sample of the account could be read in one
 *    answer, a dropped window could be any of those, so every pool of the account is
 *    `quota_unknown`.
 *
 * A pool fails with every reason that applies, so an exclusion explains itself completely. Eligible
 * pools rank by their lowest remaining share (the window that runs out first), then by online
 * devices, then by the newest of their oldest observations, then by ids, so the order is
 * deterministic. A pool several devices report is one candidate: it counts once.
 */

export const EXCLUSION_REASONS = [
  'excluded_by_owner',
  'no_quota_data',
  'model_not_reported',
  'model_group_preferred',
  'devices_offline',
  'quota_unknown',
  'quota_stale',
  'quota_expired',
  'quota_exhausted',
] as const;
export type ExclusionReason = (typeof EXCLUSION_REASONS)[number];

export const RECOMMENDATION_REASONS = [
  'model_group',
  'model_default_group',
  'any_model',
  'devices_online',
  'quota_fresh',
  'remaining_percent',
  'shared_pool',
  'execution_granted',
  'advisory_only',
] as const;
export type RecommendationReason = (typeof RECOMMENDATION_REASONS)[number];

/** The model group that meters a provider's models without a group of their own. */
export const DEFAULT_GROUP = 'default';
/** How the recommendations are ordered, as the answer states it. */
export const RANKING =
  'Lowest remaining share first-to-run-out, descending; then online devices, descending; then the newest oldest observation; then account, workspace and group ids';

export interface Explanation<C extends string> {
  code: C;
  message: string;
}

/** An active, still valid device execution grant of the caller on one binding. */
export interface ExecutionGrantRef {
  id: string;
  bindingId: string;
  expiresAt: string;
}

/** A merged pool with the linked bindings that reported it. */
export interface SchedulingPool extends UsagePool {
  /** Ids of the linked bindings whose samples make up the pool. */
  bindings: readonly string[];
}

/** One granted account as the access service read it. */
export interface SchedulingCandidate {
  account: SubscriptionAccount;
  pools: SchedulingPool[];
  /** True when not every window sample of the account was read: its quota is then unknown. */
  quotaTruncated?: boolean;
  /** Ids of the account's linked bindings whose paired device polled recently. */
  devices: { online: readonly string[] };
  /** The caller's valid execution grants on the account's bindings. */
  executionGrants: ExecutionGrantRef[];
}

export interface RankInput {
  /** The model group asked for, or null for any. */
  model: string | null;
  candidates: readonly SchedulingCandidate[];
  /** Accounts the owner keeps out of scheduling. */
  excludedAccountIds: ReadonlySet<string>;
  /** The freshness window, in seconds, the windows were judged with. */
  maxAgeSeconds: number;
  /** How recently a device must have polled to count as online, in seconds. */
  onlineSeconds: number;
}

export interface Recommendation {
  rank: number;
  accountId: string;
  provider: string;
  plan: string | null;
  workspace: string | null;
  group: string;
  modelMatch: 'group' | 'default_group' | 'any';
  /** The lowest remaining share across the pool's windows. */
  remainingPercent: number;
  /** The window that runs out first. */
  limitingWindow: { kind: UsageWindow['kind']; durationSeconds: number | null; resetAt: string | null };
  /** The oldest observation among the pool's windows: how old the figures it is ranked by are. */
  observedAt: string;
  /** Distinct devices or sources that reported the pool; it counts once. */
  reporters: number;
  /** The linked bindings that reported the pool, and those of them whose paired device polled recently. */
  devices: { linked: number; online: number; onlineBindingIds: string[] };
  /** Always advisory: dispatch needs an execution grant and a runtime approval that is not enabled. */
  execution: { mode: 'advisory'; grants: ExecutionGrantRef[] };
  reasons: Explanation<RecommendationReason>[];
}

export interface Exclusion {
  accountId: string;
  /** Null with `group` null when the whole account is excluded. */
  workspace: string | null;
  group: string | null;
  reasons: Explanation<ExclusionReason>[];
}

export interface RankResult {
  recommendations: Recommendation[];
  excluded: Exclusion[];
}

const MESSAGES: Record<ExclusionReason, (input: RankInput) => string> = {
  excluded_by_owner: () => 'The owner keeps this account out of scheduling',
  no_quota_data: () => 'No linked device or source has reported a pool for this account',
  model_not_reported: (input) => `The pool does not meter model group ${input.model ?? ''}`.trim(),
  model_group_preferred: (input) => `The account reports model group ${input.model ?? ''} separately`.trim(),
  devices_offline: (input) => `No paired device that reports this pool polled within ${input.onlineSeconds} s`,
  quota_unknown: () => 'A window does not report its remaining share: unknown is never zero or unlimited',
  quota_stale: (input) => `A window was observed more than ${input.maxAgeSeconds} s ago`,
  quota_expired: () => 'A window reset after it was observed and needs a fresh observation',
  quota_exhausted: () => 'A window has no quota left',
};

const explain = (input: RankInput, code: ExclusionReason): Explanation<ExclusionReason> => ({
  code,
  message: MESSAGES[code](input),
});

const TRUNCATED_MESSAGE =
  'Not every window sample of this account was read in one answer: its quota is unknown, never assumed';

/** The online bindings among those that reported `pool`, in the pool's order. */
const onlineOf = (pool: SchedulingPool, online: ReadonlySet<string>) =>
  pool.bindings.filter((binding) => online.has(binding));

/** The quota reasons a pool fails, in a fixed order, and its limiting window when it passes. */
function quotaOf(pool: UsagePool): { reasons: ExclusionReason[]; limiting: UsageWindow | null; remaining: number } {
  const reasons = new Set<ExclusionReason>();
  let limiting: UsageWindow | null = null;
  let remaining = Number.POSITIVE_INFINITY;
  if (pool.windows.length === 0) reasons.add('quota_unknown');
  for (const window of pool.windows) {
    const share = effectiveRemaining(window);
    if (share === null || window.status === 'unknown') reasons.add('quota_unknown');
    if (window.freshness === 'stale') reasons.add('quota_stale');
    if (window.freshness === 'expired') reasons.add('quota_expired');
    if (share === 0 || window.status === 'exhausted') reasons.add('quota_exhausted');
    if (share !== null && share < remaining) {
      remaining = share;
      limiting = window;
    }
  }
  const ordered = (['quota_unknown', 'quota_stale', 'quota_expired', 'quota_exhausted'] as const).filter((code) =>
    reasons.has(code),
  );
  return { reasons: ordered, limiting, remaining };
}

const oldestObservation = (pool: UsagePool) =>
  new Date(Math.min(...pool.windows.map((window) => Date.parse(window.provenance.observedAt)))).toISOString();

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Rank the caller's granted pools for one request: recommendations first, every exclusion explained. */
export function rankPools(input: RankInput): RankResult {
  const eligible: Omit<Recommendation, 'rank'>[] = [];
  const excluded: Exclusion[] = [];
  for (const candidate of input.candidates) {
    const { account } = candidate;
    if (input.excludedAccountIds.has(account.id)) {
      excluded.push({
        accountId: account.id,
        workspace: null,
        group: null,
        reasons: [explain(input, 'excluded_by_owner')],
      });
      continue;
    }
    if (candidate.pools.length === 0) {
      excluded.push({
        accountId: account.id,
        workspace: null,
        group: null,
        reasons: [explain(input, 'no_quota_data')],
      });
      continue;
    }
    const exact = input.model !== null && candidate.pools.some((pool) => pool.group === input.model);
    const online = new Set(candidate.devices.online);
    for (const pool of candidate.pools) {
      const modelReasons: ExclusionReason[] = [];
      let modelMatch: Recommendation['modelMatch'] = 'any';
      if (input.model !== null) {
        if (pool.group === input.model) modelMatch = 'group';
        else if (pool.group === DEFAULT_GROUP && !exact) modelMatch = 'default_group';
        else modelReasons.push(pool.group === DEFAULT_GROUP ? 'model_group_preferred' : 'model_not_reported');
      }
      const poolOnline = onlineOf(pool, online);
      const deviceReasons: ExclusionReason[] = poolOnline.length === 0 ? ['devices_offline'] : [];
      const quota = quotaOf(pool);
      const quotaReasons: ExclusionReason[] =
        candidate.quotaTruncated && !quota.reasons.includes('quota_unknown')
          ? ['quota_unknown', ...quota.reasons]
          : quota.reasons;
      const reasons = [...modelReasons, ...deviceReasons, ...quotaReasons];
      if (reasons.length > 0 || !quota.limiting) {
        excluded.push({
          accountId: account.id,
          workspace: pool.workspace,
          group: pool.group,
          reasons: (reasons.length > 0 ? reasons : (['quota_unknown'] as ExclusionReason[])).map((code) =>
            code === 'quota_unknown' && candidate.quotaTruncated
              ? { code, message: TRUNCATED_MESSAGE }
              : explain(input, code),
          ),
        });
        continue;
      }
      eligible.push(recommendationOf(input, candidate, pool, poolOnline, modelMatch, quota.limiting, quota.remaining));
    }
  }
  eligible.sort(
    (a, b) =>
      b.remainingPercent - a.remainingPercent ||
      b.devices.online - a.devices.online ||
      byText(b.observedAt, a.observedAt) ||
      byText(a.accountId, b.accountId) ||
      byText(a.workspace ?? '', b.workspace ?? '') ||
      byText(a.group, b.group),
  );
  return { recommendations: eligible.map((item, index) => ({ rank: index + 1, ...item })), excluded };
}

function recommendationOf(
  input: RankInput,
  candidate: SchedulingCandidate,
  pool: SchedulingPool,
  poolOnline: readonly string[],
  modelMatch: Recommendation['modelMatch'],
  limiting: UsageWindow,
  remaining: number,
): Omit<Recommendation, 'rank'> {
  const { account } = candidate;
  const online = new Set(poolOnline);
  const grants = candidate.executionGrants.filter((grant) => online.has(grant.bindingId));
  const reasons: Explanation<RecommendationReason>[] = [];
  if (modelMatch === 'group') {
    reasons.push({ code: 'model_group', message: `The pool meters model group ${pool.group}` });
  } else if (modelMatch === 'default_group') {
    reasons.push({
      code: 'model_default_group',
      message: `The account reports no group ${input.model ?? ''}; its default group meters it`,
    });
  } else {
    reasons.push({ code: 'any_model', message: 'No model group was asked for' });
  }
  reasons.push({
    code: 'devices_online',
    message: `${poolOnline.length} of ${pool.bindings.length} linked devices that report this pool polled within ${input.onlineSeconds} s`,
  });
  reasons.push({
    code: 'quota_fresh',
    message: `Every window was observed within ${input.maxAgeSeconds} s and before its reset`,
  });
  reasons.push({
    code: 'remaining_percent',
    message: `Lowest remaining share ${remaining}% (${limiting.kind} window${limiting.resetAt ? `, resets at ${limiting.resetAt}` : ''})`,
  });
  if (pool.reporters > 1) {
    reasons.push({ code: 'shared_pool', message: `Reported by ${pool.reporters} devices or sources; counted once` });
  }
  reasons.push(
    grants.length > 0
      ? {
          code: 'execution_granted',
          message: `This client holds an execution grant on ${grants.length} online device(s) that report this pool; dispatch still needs a runtime approval, which is not enabled`,
        }
      : {
          code: 'advisory_only',
          message:
            'This client holds no execution grant on an online device that reports this pool: recommendation only',
        },
  );
  return {
    accountId: account.id,
    provider: account.provider,
    plan: account.plan,
    workspace: pool.workspace,
    group: pool.group,
    modelMatch,
    remainingPercent: remaining,
    limitingWindow: { kind: limiting.kind, durationSeconds: limiting.durationSeconds, resetAt: limiting.resetAt },
    observedAt: oldestObservation(pool),
    reporters: pool.reporters,
    devices: { linked: pool.bindings.length, online: poolOnline.length, onlineBindingIds: [...poolOnline] },
    execution: { mode: 'advisory', grants },
    reasons,
  };
}
