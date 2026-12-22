import type { Capability, RunRequest } from '@agentkit-mcp/swarm';
import type { RunCost } from '../modules/gateway/run-budget.js';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/** Every Swarm limit and preset of this release. Nothing else in the gateway repeats one of them. */
export const SWARM_LIMITS = {
  runningRunsPerOwner: 1,
  maxConcurrentWorkers: 1,
  maxAttempts: 2,
  maxTurns: 200,
  attemptLeaseMs: 2 * MINUTE_MS,
  stopGraceMs: 30_000,
  /** Longest a run may work. */
  runCeilingMs: 2 * HOUR_MS,
  /** How long its records stay readable after that. */
  retentionMs: 24 * HOUR_MS,
  defaultCapMicros: 5_000_000,
  /** Largest cap a person may approve or raise a run to. */
  maxCapMicros: 20_000_000,
  /** How long a request waits for a decision, and how long an approval may be used once given. */
  approvalTtlMs: 30 * MINUTE_MS,
  openApprovalsPerOwner: 20,
  openApprovalsPerClient: 5,
  listPageDefault: 20,
  listPageMax: 50,
  eventsPageDefault: 50,
  eventsPageMax: 100,
  pollIntervalMs: 15_000,
  /** A status read asks the runtime again only when the stored snapshot is older than this. */
  freshMs: 2_000,
  /** The scheduled pass picks up a run nobody read for this long. */
  reconcileAfterMs: 30_000,
  reconcileBatch: 5,
  purgeBatch: 50,
} as const;

/** Names the simulated price list. A run is bound to the version its approval showed. */
export const SWARM_PRICE_VERSION = 'simulated-1';

/** The model preset. No provider call has been verified with it. */
export const SWARM_MODEL: RunRequest['model'] = { provider: 'deepseek', model: 'deepseek-flash' };

/** What each profile may use. Neither can publish: that needs a repository integration. */
export const SWARM_CAPABILITIES: Readonly<Record<RunRequest['profile'], readonly Capability[]>> = {
  research: ['web.search', 'web.fetch'],
  coding: ['web.search', 'web.fetch', 'repo.read', 'sandbox.exec', 'sandbox.packages'],
};

/**
 * Worst case of one reconciled run, of finding the due ones, and of one retention batch. A run that
 * starts and ends in one pass takes 19 queries; the rest is room for a race with another caller and
 * for deferring a run whose check failed.
 */
export const SWARM_RUN_COST: RunCost = { queries: 24, fetches: 4 };
export const SWARM_DUE_COST: RunCost = { queries: 1, fetches: 0 };
export const SWARM_PURGE_COST: RunCost = { queries: 2, fetches: 0 };
