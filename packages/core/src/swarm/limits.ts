import { type Capability, type RunRequest, WORKSPACE_PRICE_VERSION } from '@agentkit-mcp/swarm';
import { STORAGE_TIMEOUT_MS } from '../artifacts/storage.js';
import type { RunCost } from '../modules/gateway/run-budget.js';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/** Every Swarm limit and preset of this release. Nothing else in the gateway repeats one of them. */
export const SWARM_LIMITS = {
  runningRunsPerOwner: 1,
  maxConcurrentWorkers: 1,
  maxAttempts: 2,
  /** Staging only. Three retries follow the first attempt. A single task still has two hours. */
  g2: { runningRunsPerOwner: 2, maxAttempts: 4, teamRunMs: 12 * HOUR_MS },
  maxTurns: 200,
  /**
   * No preset for the tokens or the tool calls of a run: money, turns and time bound it already, and a
   * number made up here would end work that goes well today. A caller can name either. A smaller token
   * limit than this holds not even one model call, which reserves the most it can use.
   */
  smallestTokenLimit: 50_000,
  attemptLeaseMs: 2 * MINUTE_MS,
  stopGraceMs: 30_000,
  /** Longest a run may work. */
  runCeilingMs: 2 * HOUR_MS,
  /**
   * What one request for several issues or tasks may be. `issues` is the most an operator can allow with
   * SWARM_ISSUES_PER_RUN; the other two apply to every run of two or more.
   */
  team: { issues: 10, workers: 3, runMs: 8 * HOUR_MS },
  /** Issues or tasks one request may hold where the operator set nothing. */
  issuesPerRun: 1,
  /** How long its records stay readable after that. */
  retentionMs: 24 * HOUR_MS,
  /** The amount a person is asked about when the caller named none, and what a run needs left of the day. */
  defaultCapMicros: 5_000_000,
  /**
   * Smallest limit an owner can set, and the least a run without a named cap starts with: below it
   * hardly one call to a model fits. So a limit of 0 cannot act as a second emergency stop.
   */
  smallestLimitMicros: 100_000,
  /** Largest amount an owner can set, a caller can name or a run can be raised to. Above it, no limit says the same. */
  largestLimitMicros: 1_000_000_000_000,
  /** Apps one answer about limits lists. */
  limitedAppsMax: 100,
  /** Repository limits shown to their owner. */
  limitedRepositoriesMax: 100,
  /** The owner can group repositories under shared ceilings. */
  repositoriesPerProjectMax: 20,
  limitedProjectsMax: 100,
  /** How often a start is tried again when other starts used up what it had just been offered. */
  startTries: 5,
  /** How long a request waits for a decision, and how long an approval may be used once given. */
  approvalTtlMs: 30 * MINUTE_MS,
  /** Stopped apps one answer lists, latest first. */
  stoppedAppsListed: 100,
  openApprovalsPerOwner: 20,
  openApprovalsPerClient: 5,
  /**
   * Lowering a limit voids the open approvals and makes room for new ones. This many times the two
   * numbers above may be stored in all, so lowering again and again cannot fill the table.
   */
  supersededApprovalsFactor: 5,
  listPageDefault: 20,
  listPageMax: 50,
  eventsPageDefault: 50,
  eventsPageMax: 100,
  /** Pages of the largest size one filtered read of events looks through, before it answers with what it found. */
  eventsFilterPages: 5,
  pollIntervalMs: 15_000,
  /** A status read asks the runtime again only when the stored snapshot is older than this. */
  freshMs: 2_000,
  /** The scheduled pass picks up a run nobody read for this long. */
  reconcileAfterMs: 30_000,
  reconcileBatch: 5,
  purgeBatch: 50,
  /** Files and bytes one run may hand over, and what the Swarm files of one owner may take up. */
  filesPerRun: 40,
  /** A run of several agents may hand over this many files for each of them, where that is more. */
  filesPerAgent: 10,
  fileBytesPerRun: 50 * 1024 * 1024,
  fileQuota: { maxCount: 500, maxBytes: 500 * 1024 * 1024 },
  /** Longest one step of storing or deleting content may take before another caller may repeat it. */
  contentLeaseMs: 2 * MINUTE_MS,
  /** Longest one storage call of a step may take. A file is written and read back within one lease. */
  storageTimeoutMs: STORAGE_TIMEOUT_MS,
  /**
   * How long after a write began its key is looked at again: a write that was given up can still
   * reach storage, even after the file was deleted.
   */
  contentWriteWatchMs: 30 * MINUTE_MS,
  writeBatch: 5,
  /** Wait after a failed step; it doubles with every failure up to the longest. */
  contentRetryMs: MINUTE_MS,
  contentRetryMaxMs: 6 * HOUR_MS,
  contentBatch: 10,
  contentStepsPerRead: 2,
} as const;

/** The same owner bound applies to the quote, atomic admission and refusals. */
export const runningRunsPerOwner = (g2Limits = false) =>
  g2Limits ? SWARM_LIMITS.g2.runningRunsPerOwner : SWARM_LIMITS.runningRunsPerOwner;

/** How long the gateway keeps what a run produced. The operator's settings; each has a preset. */
export interface RetentionSettings {
  filesMs: number;
  logsMs: number;
  /** For the owner of a private run, to take its files before they are deleted. */
  exportMs: number;
  /** State, cost and approval of a run, without its content. */
  recordsMs: number;
}
export const DEFAULT_RETENTION: RetentionSettings = {
  filesMs: 30 * 24 * HOUR_MS,
  logsMs: 14 * 24 * HOUR_MS,
  exportMs: HOUR_MS,
  recordsMs: 90 * 24 * HOUR_MS,
};

/** The model new requests get, and the price list it is charged by. */
export interface ModelPreset {
  model: RunRequest['model'];
  priceVersion: string;
  /** Whether its provider was reviewed and approved for private work. Without that no private run is offered. */
  approvedForPrivate: boolean;
}
/** No provider call has been verified with it, and no model is approved for private work yet. */
export const SWARM_MODEL_PRESET: ModelPreset = {
  model: { provider: 'deepseek', model: 'deepseek-flash' },
  priceVersion: WORKSPACE_PRICE_VERSION,
  approvedForPrivate: false,
};
/** Personal subscription, or the runtime key for the one person named in `SWARM_OPENCODE_OWNER`. */
export const SWARM_OPENCODE_PRESET: ModelPreset = {
  model: { provider: 'opencode-go', model: 'deepseek-v4.1-flash' },
  priceVersion: WORKSPACE_PRICE_VERSION,
  approvedForPrivate: false,
};
export const SWARM_CHATGPT_PRESET: ModelPreset = {
  model: { provider: 'openai-codex', model: 'gpt-6-luna' },
  priceVersion: WORKSPACE_PRICE_VERSION,
  approvedForPrivate: false,
};

/** What each profile may use. With a connected GitHub account, coding may also open a draft pull request. */
export const SWARM_CAPABILITIES: Readonly<Record<RunRequest['profile'], readonly Capability[]>> = {
  research: ['web.search', 'web.fetch'],
  coding: ['web.search', 'web.fetch', 'repo.read', 'sandbox.exec', 'sandbox.packages'],
};

/**
 * Worst case of one reconciled run, of finding the due ones, and of one retention batch. A run that
 * starts and ends in one pass takes 20 queries including the final check before submit, and 2 more to
 * report its end with MCP Events on. The rest is room for a race with another caller and
 * for deferring a run whose check failed. Attached files add one query, and a read and a request each.
 */
export const SWARM_RUN_COST: RunCost = { queries: 26, fetches: 24 };
/** One step of storing or deleting the content of one run: at most one file is stored. */
export const SWARM_CONTENT_COST: RunCost = { queries: 15, fetches: 8 };
/** One look at the keys of earlier writes: one storage call deletes them, one each confirms it. */
export const SWARM_WRITES_COST: RunCost = { queries: 3, fetches: 1 + SWARM_LIMITS.writeBatch };
export const SWARM_DUE_COST: RunCost = { queries: 1, fetches: 0 };
export const SWARM_PURGE_COST: RunCost = { queries: 3, fetches: 0 };
