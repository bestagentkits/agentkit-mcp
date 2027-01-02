import { deviceSweepStatements } from '../../apivault/device/device-store.js';
import { purgeHistoryBefore } from '../../apivault/history.js';
import { purgeExpiredDeliveries } from '../../apivault/protocols/webhook-store.js';
import { federationClient } from '../../apps/apps-federation.js';
import { type AuditPurgeResult, purgeAuditBefore } from '../../audit/audit.js';
import { rateLimitKey } from '../../auth/principal.js';
import { hasScope, SCHEDULING_SCOPES, SCOPES, SUBSCRIPTION_SCOPES } from '../../auth/scopes.js';
import type { Principal } from '../../auth/verifier.js';
import type { GatewayConfig } from '../../config.js';
import { enterpriseScopedContext } from '../../enterprise/ema-scope.js';
import {
  DEFAULT_DELIVERIES_PER_RUN,
  EVENT_DELIVERY_COST,
  EVENT_DELIVERY_STEP_COST,
  type EventDeliveryResult,
  type EventPurgeMode,
  eventRetentionCost,
} from '../../events/index.js';
import { logFailure } from '../../observability/log-line.js';
import { KIT_REVOCATION_PAGES, sweepKitLeaseRevocations } from '../../skills/kit-skills.js';
import { kitLeaseConfigOf } from '../../skillx/kit-lease.js';
import { batchChanges, ensureSchema, ensureSchemaCounted, type SqlDatabase } from '../../store/sql.js';
import { JOB_PAID_PURGE_LIMIT, JOB_START_GRACE_MS } from '../../tasks/job-runner.js';
import type { JobMaintenanceResult } from '../../tasks/job-store.js';
import type { GatewayModule, ModuleServices } from '../module.js';
import { collectSsh } from '../ssh/maintenance.js';
import { registerAddServerTool } from './add-server-tool.js';
import { registerCallBatchTool } from './api-call-batch-tool.js';
import { registerApiCredentialRequestTool } from './api-credential-request-tool.js';
import { registerApiDraftTools } from './api-draft-tools.js';
import { registerApiHistoryTools } from './api-history-tools.js';
import { runScheduledSync, type SyncRunResult } from './api-sync-schedule.js';
import { registerApiSyncTools } from './api-sync-tools.js';
import { registerApiVaultManageTools } from './api-vault-manage-tools.js';
import { registerApiVaultObservabilityTools } from './api-vault-observability-tools.js';
import { registerFileUploadTool } from './artifact-file-transfer.js';
import { registerArtifactTools } from './artifact-tools.js';
import {
  goesOn,
  inProcessBackground,
  mayDetach,
  registerCallResultTool,
  resumeAbandonedCalls,
} from './background-calls.js';
import { mayDetachCode } from './background-code.js';
import { mayDetachRun } from './background-runs.js';
import {
  gatewayJobRunner,
  gatewayTaskAccess,
  JOB_MAINTENANCE_COST,
  jobRecoveryCost,
  registerRefreshTask,
} from './catalog-refresh-jobs.js';
import { gatewayChangeFeed } from './change-feed.js';
import { canAddServer, canListApprovals, canSaveWorkflow, canUseMemory } from './chat-tools.js';
import { registerCodeModeTools } from './code-mode-tools.js';
import { gatewayContentSource, gatewayScopeChallenge } from './content-source.js';
import { contextLoader, type GatewayContext, type GatewayModuleOptions } from './context.js';
import { registerDecisionTools } from './decision-tools.js';
import { directToolSource } from './direct-tools.js';
import { registerFunctionTools } from './function-tools.js';
import {
  DAY_MS,
  DEFAULT_API_HISTORY_RETENTION_DAYS,
  DEFAULT_AUDIT_RETENTION_DAYS,
  DEFAULT_DIAGNOSTIC_RETENTION_DAYS,
  MAX_AUDIT_RETENTION_DAYS,
  MIN_AUDIT_RETENTION_DAYS,
  PURGE_AUDIT_ROUNDS,
  PURGE_COUNTER_ROUNDS,
} from './limits.js';
import { GATEWAY_CORE_TOOLS, listsCore, listsEveryTool, registerToolListingTool } from './listed-tools.js';
import { registerMemoryTools } from './memory-tools.js';
import { registerCallTool } from './meta-call-tool.js';
import { registerDiagnoseTool } from './meta-diagnose-tool.js';
import { registerDiscoveryTools } from './meta-discovery-tools.js';
import { consoleLink } from './meta-shared.js';
import { type RetentionWindows, registerObservabilityTools } from './observability-tools.js';
import { registerOperatorViewTools, registerTenantViewTools, viewServed } from './observability-view-tools.js';
import { registerPermissionModeTool } from './permission-mode-tool.js';
import {
  auditRateLimited,
  createRateLimiter,
  purgeExpiredRateLimits,
  rateLimitMessage,
  resolveRateLimitRules,
} from './rate-limit.js';
import {
  CACHE_RETENTION_STATEMENTS,
  type CacheRetentionResult,
  purgeAllEntries,
  purgeExpiredEntries,
} from './response-cache-store.js';
import { registerGatewayRoutes } from './rest-routes.js';
import {
  affordableUnits,
  createRunBudget,
  type RunBudget,
  type RunCost,
  runBudgetFor,
  WORKERS_PAID_RUN_BUDGET,
} from './run-budget.js';
import {
  capRefreshLimit,
  refreshStaleCatalogs,
  SCHEDULED_REFRESH_STEP_COST,
  type ScheduledRefreshOptions,
  type ScheduledRefreshResult,
  scheduledConnectionCost,
  schedulerPrincipal,
  validRefreshLimit,
} from './scheduled-refresh.js';
import { serviceScopedContext } from './service-access.js';
import {
  purgeIdleServiceTenants,
  SERVICE_TENANT_STEP_COST,
  SERVICE_TENANT_WORK_COST,
  touchServiceTenant,
} from './service-tenants.js';
import { registerSkillAuthoringTool } from './skill-authoring-tools.js';
import { registerSchedulingTool } from './subscription-schedule.js';
import { registerSubscriptionTools } from './subscription-tools.js';
import { purgeWorkflowRuns, WORKFLOW_PURGE_STATEMENTS, type WorkflowPurgeResult } from './workflow-store.js';
import { registerWorkflowTools } from './workflow-tools.js';

export {
  type CheckEntitlement,
  destinationPolicyFor,
  type EntitlementRequest,
  type GatewayContext,
  type GatewayModuleOptions,
} from './context.js';
export { MAX_ALIAS_LENGTH, toolAlias } from './exposure.js';
export {
  API_MUTATIONS_PER_DAY,
  API_MUTATIONS_PER_MINUTE,
  DEFAULT_AUDIT_RETENTION_DAYS,
  DEFAULT_DIAGNOSTIC_RETENTION_DAYS,
  MAX_CONNECTIONS_PER_OWNER,
  MAX_PENDING_APPROVALS_PER_CLIENT,
  MAX_PENDING_APPROVALS_PER_OWNER,
  MAX_POLICIES_PER_OWNER,
  PURGE_AUDIT_ROUNDS,
  PURGE_COUNTER_ROUNDS,
  TOOL_CALLS_PER_DAY,
  TOOL_CALLS_PER_WINDOW,
} from './limits.js';
export {
  BUILTIN_DEFAULT_PROFILE,
  DEFAULT_EXPOSURE_MODE,
  DEFAULT_HYBRID_LIMIT,
  EXPOSURE_MODES,
  type ExposureMode,
  type ExposureProfile,
  MAX_DIRECT_TOOLS,
  MAX_HYBRID_LIMIT,
  MAX_PROFILES_PER_OWNER,
} from './profile-store.js';
export {
  DEFAULT_RATE_LIMITS,
  type RateLimitBucket,
  RateLimitConfigError,
  type RateLimitDecision,
  type RateLimiter,
  type RateLimitRule,
} from './rate-limit.js';
export { MAX_BODY_BYTES } from './rest-helpers.js';
export {
  affordableUnits,
  createRunBudget,
  type RunBudget,
  type RunCost,
  runBudgetFor,
  UNBOUNDED_RUN_BUDGET,
  WORKERS_FREE_RUN_BUDGET,
  WORKERS_PAID_RUN_BUDGET,
} from './run-budget.js';
export {
  SCHEDULED_REFRESH_DEFAULTS,
  SCHEDULER_CLIENT_ID,
  type ScheduledRefreshOptions,
  type ScheduledRefreshResult,
} from './scheduled-refresh.js';

/**
 * Purge rounds in one scheduled run: 2 audit rounds (two statements each, up to 500 events past the
 * audit retention plus 500 diagnostic events past the diagnostics retention, and 500 payloads per
 * round) and 1 counter round (up to 500 counters). Small enough to leave the default
 * catalog refresh inside the Workers Free per-invocation budget; at the 15-minute cron that still
 * removes up to 96,000 events and 48,000 counters a day, and a larger backlog continues next run.
 */
export const SCHEDULED_PURGE_AUDIT_ROUNDS = 2;
export const SCHEDULED_PURGE_COUNTER_ROUNDS = 1;

/** A configured audit retention in whole days, or the default; out-of-range values are refused. */
export function resolveAuditRetentionDays(days: number | undefined): number {
  if (days === undefined) return DEFAULT_AUDIT_RETENTION_DAYS;
  if (!Number.isSafeInteger(days) || days < MIN_AUDIT_RETENTION_DAYS || days > MAX_AUDIT_RETENTION_DAYS) {
    throw new RangeError(
      `auditRetentionDays must be an integer from ${MIN_AUDIT_RETENTION_DAYS} to ${MAX_AUDIT_RETENTION_DAYS}`,
    );
  }
  return days;
}

/**
 * A configured diagnostics retention in whole days, or the default, never longer than the audit
 * retention (diagnostic rows are audit rows, so the audit purge removes them by then anyway).
 */
export function resolveDiagnosticRetentionDays(days: number | undefined, auditRetentionDays: number): number {
  if (days === undefined) return Math.min(DEFAULT_DIAGNOSTIC_RETENTION_DAYS, auditRetentionDays);
  if (!Number.isSafeInteger(days) || days < MIN_AUDIT_RETENTION_DAYS || days > auditRetentionDays) {
    throw new RangeError(
      `diagnosticRetentionDays must be an integer from ${MIN_AUDIT_RETENTION_DAYS} to the audit retention (${auditRetentionDays})`,
    );
  }
  return days;
}

export interface GatewayPurgeResult extends AuditPurgeResult {
  /** Rate limit counters whose window had ended. */
  rateLimitCountersDeleted: number;
}

/**
 * Housekeeping for a scheduled job (for example a Workers cron trigger): deletes audit events and
 * recorded payloads older than the audit retention, diagnostic events older than the (shorter,
 * independent) diagnostics retention, and rate limit counters whose window has ended.
 * One run issues at most 2 schema-check queries, 2 × `auditRounds` audit deletes and
 * `counterRounds` counter deletes (PURGE_AUDIT_ROUNDS and PURGE_COUNTER_ROUNDS, 37 in total, by
 * default), inside the 50-query D1 Free plan budget. Idempotent; when `complete` is false a
 * backlog may remain and the next run continues it.
 */
export async function purgeExpiredGatewayData(
  db: SqlDatabase,
  options: {
    now?: number;
    auditRetentionDays?: number;
    diagnosticRetentionDays?: number;
    auditRounds?: number;
    counterRounds?: number;
  } = {},
): Promise<GatewayPurgeResult> {
  const retentionDays = resolveAuditRetentionDays(options.auditRetentionDays);
  const diagnosticDays = resolveDiagnosticRetentionDays(options.diagnosticRetentionDays, retentionDays);
  const now = options.now ?? Date.now();
  await ensureSchema(db);
  const audit = await purgeAuditBefore(
    db,
    now - retentionDays * DAY_MS,
    options.auditRounds ?? PURGE_AUDIT_ROUNDS,
    now - diagnosticDays * DAY_MS,
  );
  const counters = await purgeExpiredRateLimits(db, now, options.counterRounds ?? PURGE_COUNTER_ROUNDS);
  return { ...audit, rateLimitCountersDeleted: counters.deleted, complete: audit.complete && counters.complete };
}

/** Options of one scheduled maintenance run: the catalog refresh options plus the purge size. */
export interface GatewayMaintenanceOptions extends ScheduledRefreshOptions {
  /**
   * Audit purge rounds (two statements each: up to 500 events and 500 diagnostic events, then 500
   * payloads per round). Defaults
   * to {@link SCHEDULED_PURGE_AUDIT_ROUNDS}, sized for Workers Free; a runtime without a
   * per-invocation query limit (Node) passes `PURGE_AUDIT_ROUNDS`.
   */
  purgeAuditRounds?: number;
  /** Rate limit counter purge rounds (up to 500 counters each); defaults to {@link SCHEDULED_PURGE_COUNTER_ROUNDS}. */
  purgeCounterRounds?: number;
  /**
   * The run's per-invocation budget: D1 queries (each batched statement counted) and external
   * fetches. Defaults to the configured `SCHEDULED_RUN_BUDGET` plan (`free`: 45 queries and 50
   * fetches; `paid`: 900 and 900); a runtime without per-invocation limits (Node) passes
   * `UNBOUNDED_RUN_BUDGET`.
   */
  runBudget?: RunCost;
  /**
   * Most MCP Events webhook deliveries one run attempts (with `MCP_EVENTS_ENABLED`); defaults to
   * `DEFAULT_DELIVERIES_PER_RUN`. The run budget may allow fewer.
   */
  eventDeliveryLimit?: number;
  /**
   * Events tables the run purges: `rotate` cleans one table per run, sized for Workers Free; `all`
   * cleans all three. Defaults to `all` with a Workers Paid (or unbounded) budget, else `rotate`.
   */
  eventPurge?: EventPurgeMode;
}

/** Steps a run left for the next one because their worst case no longer fitted its budget. */
export type DeferredStep =
  | 'service_tenants'
  | 'refresh'
  | 'job_maintenance'
  | 'job_recovery'
  | 'event_retention'
  | 'event_delivery'
  | 'artifact_gc'
  | 'workflow_retention'
  | 'response_cache_retention'
  | 'api_history_retention'
  | 'api_webhook_retention'
  | 'device_retention'
  | 'api_sync'
  | 'kit_leases'
  | 'purge';

/** Queries the schema check makes on a migrated database; a pending migration adds its statements. */
export const SCHEMA_CHECK_QUERIES = 2;

/**
 * What the purge costs at most: 2 statements per audit round and one per counter round. It is the
 * run's first step and starts only when that worst case fits what the schema check left, so a run
 * whose migrations used up the budget defers it to the next run instead of overspending.
 */
export function scheduledPurgeCost(auditRounds: number, counterRounds: number): RunCost {
  return { queries: 2 * auditRounds + counterRounds, fetches: 0 };
}

/** Most purge rounds of either kind one scheduled run accepts. */
const MAX_SCHEDULED_PURGE_ROUNDS = 100;

function purgeRounds(name: string, value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_SCHEDULED_PURGE_ROUNDS) {
    throw new RangeError(`${name} must be an integer from 1 to ${MAX_SCHEDULED_PURGE_ROUNDS}`);
  }
  return value;
}

/** What one scheduled maintenance run did. A step that did not run, or failed, is null. */
export interface GatewayMaintenanceResult {
  refresh: ScheduledRefreshResult | null;
  purge: GatewayPurgeResult | null;
  /** Idle service principal tenants deleted (see `purgeIdleServiceTenants`). */
  serviceTenantsPurged: number | null;
  /** Durable job upkeep: expired, settled and purged rows, plus abandoned jobs resumed. */
  jobs: GatewayJobsResult | null;
  /**
   * MCP Events retention and delivery; null when events are off, both were deferred or the step
   * failed. A deferred half reports zero counts.
   */
  events: EventDeliveryResult | null;
  /** Expired and deleted artifacts whose bytes and rows were removed; null when no storage is bound. */
  artifactsCollected: number | null;
  /**
   * Saved workflow run retention (with `GATEWAY_WORKFLOWS_ENABLED`): expired resume windows, abandoned
   * runs and runs past their retention; absent when the step did not run.
   */
  workflowRuns?: WorkflowPurgeResult;
  /**
   * What response cache retention deleted: with `GATEWAY_RESPONSE_CACHE_ENABLED`, expired entries,
   * unused purge marks and stale counters; with it off, entries whatever their expiry (`entries`
   * only). Absent when the step did not run.
   */
  responseCachePurged?: CacheRetentionResult;
  /**
   * REST call history rows past the history retention that were deleted (with `API_VAULT_ENABLED`);
   * absent when the step did not run.
   */
  apiHistoryPurged?: number;
  /**
   * Inbound webhook deliveries past their retention that were deleted with their sealed payloads
   * (with `webhooks` in `API_VAULT_PROTOCOLS`); absent when the step did not run.
   */
  apiWebhookDeliveriesPurged?: number;
  /**
   * Device route upkeep (with `API_VAULT_DEVICE_ENABLED`): orphaned started jobs ended `lost`, stale
   * queued jobs ended `expired`, and old jobs, nonces, expired enrollments and long-revoked devices
   * deleted. Absent when the step did not run.
   */
  deviceSweep?: DeviceSweepResult;
  /**
   * Scheduled sync checks of REST collection sources (with `API_VAULT_SYNC_ENABLED` and
   * `GATEWAY_MONITORING_ENABLED`, ADR 0045): sources checked and how they ended. Absent when the step
   * did not run.
   */
  apiSync?: SyncRunResult;
  /**
   * Paid kit syncs dropped because the revocation list named their lease; null when kit skills are
   * off, the sweep was deferred or it failed.
   */
  kitLeaseRevocations?: number | null;
  /** Steps that failed; each was logged by error name only. */
  failed: (
    | 'schema'
    | 'refresh'
    | 'purge'
    | 'service_tenants'
    | 'jobs'
    | 'events'
    | 'artifacts'
    | 'workflows'
    | 'response_cache'
    | 'api_history'
    | 'api_webhooks'
    | 'devices'
    | 'api_sync'
    | 'kit_leases'
    | 'swarm'
  )[];
  /** Steps left whole for the next run because the run budget could not afford them. */
  deferred: DeferredStep[];
  /** The run budget left after the run, worst cases charged; infinite when unbounded. */
  budgetRemaining: RunCost;
}

/** What one scheduled job upkeep did; the maintenance counts are 0 when that step was deferred. */
export interface GatewayJobsResult extends JobMaintenanceResult {
  recovered: number;
  /** Abandoned jobs given back unfinished because they did not fit the run's bounds. */
  deferred: number;
}

/**
 * Worst case of the scheduled artifact GC: the selection and the row delete, plus one storage call
 * (an R2 binding delete of up to 1,000 keys), charged as a fetch since bindings count toward the
 * Workers subrequest limit.
 */
export const ARTIFACT_GC_COST: RunCost = { queries: 2, fetches: 1 };
/** Expired artifacts one Workers Free run collects at most. */
export const ARTIFACT_GC_LIMIT = 50;
/** Expired artifacts one paid (or unbounded) run collects at most; within one R2 delete call. */
export const ARTIFACT_GC_PAID_LIMIT = 500;

/** Abandoned jobs one scheduled run resumes at most, whatever `SCHEDULED_REFRESH_LIMIT` says. */
export const SCHEDULED_JOB_RECOVERY_LIMIT = 1;

/** The gateway module plus the purge and the scheduled run bound to its configured retention and clock. */
export interface GatewayModuleWithMaintenance extends GatewayModule {
  /**
   * Purge expired data with the retention of `config` (its `AUDIT_RETENTION_DAYS` and
   * `DIAGNOSTIC_RETENTION_DAYS`, under any module option), or the module options alone without it.
   */
  purgeExpired(db: SqlDatabase, config?: GatewayConfig): Promise<GatewayPurgeResult>;
  /**
   * Run one attempt of a job this runtime was handed (see `GatewayModuleOptions.callBackground`).
   * `takeover` when an earlier attempt of it is known to have died with its runtime. `again` when the job
   * stored how far it got and wants another attempt at once.
   */
  runJob(services: ModuleServices, jobId: string, attempt?: { takeover?: boolean }): Promise<{ again: boolean }>;
  /**
   * One scheduled maintenance run for a runtime timer (the Workers cron trigger, or a Node
   * interval): purge expired audit events and rate limit counters whenever a database is bound,
   * then, when the module is enabled and available on this instance, delete idle service principal
   * tenants and refresh due catalogs, up to the
   * configured `SCHEDULED_REFRESH_LIMIT` unless `options.limit` overrides it, then expire, settle
   * and purge durable jobs and resume at most one abandoned job, whatever that limit, then, with
   * `MCP_EVENTS_ENABLED`, purge expired events data and deliver due webhooks, then, with
   * `GATEWAY_WORKFLOWS_ENABLED`, expire and purge saved workflow runs, then, with
   * `GATEWAY_RESPONSE_CACHE_ENABLED`, delete expired response cache entries and unused cache marks
   * and counters, then, when artifact storage is bound, remove a bounded batch of expired artifacts
   * (first instead of last in the first 15 minutes of each UTC hour), then, with the response cache
   * off and budget left, delete a bounded batch of any cache entries a rollback left. One run budget
   * (`options.runBudget`, else the configured `SCHEDULED_RUN_BUDGET` plan) is spent across the steps
   * in that order: each unit of work starts only when its worst case still fits, at least one
   * connection is refreshed when one fits, and work that does not fit stays pending for the next run
   * (`deferred`). The purge is bounded to the Workers Free rounds unless `options` sets more, and
   * runs first whenever its worst case fits after the schema check (a run that applied migrations
   * may defer it). A failing step never skips the others;
   * out-of-range purge-round options throw before either runs, while an out-of-range refresh option
   * fails only the refresh step.
   */
  runScheduled(services: ModuleServices, options?: GatewayMaintenanceOptions): Promise<GatewayMaintenanceResult>;
}

/** `count` units of work at `cost` each. */
function units(cost: RunCost, count: number): RunCost {
  return { queries: cost.queries * count, fetches: cost.fetches * count };
}

/**
 * Remove the bytes and rows of expired and deleted artifacts, a bounded batch per run, whenever
 * storage is bound (also with ARTIFACTS_ENABLED off, so bytes are removed after the feature is
 * turned off). Skipped, and listed in `deferred`, when its worst case no longer fits.
 */
async function collectArtifacts(
  load: (services: ModuleServices) => Promise<GatewayContext>,
  services: ModuleServices,
  budget: RunBudget,
  paid: boolean,
  result: GatewayMaintenanceResult,
): Promise<void> {
  if (!services.artifactStorage) return;
  if (!budget.canAfford(ARTIFACT_GC_COST)) {
    result.deferred.push('artifact_gc');
    return;
  }
  budget.charge(ARTIFACT_GC_COST);
  try {
    const artifacts = (await load(services)).artifacts;
    if (!artifacts) return;
    result.artifactsCollected = (await artifacts.collect(paid ? ARTIFACT_GC_PAID_LIMIT : ARTIFACT_GC_LIMIT)).collected;
  } catch (error) {
    logFailure('gateway.scheduled', 'artifact_gc_failed', error);
    result.failed.push('artifacts');
  }
}

/**
 * Worst case of the scheduled kit lease revocation sweep: the cursor read, the revoked-lease insert
 * and its expiry delete, the lease lookup, the three-statement drop, the lease expiry delete and the
 * cursor write (9 queries); the client-credentials token plus
 * {@link KIT_REVOCATION_PAGES} revocation-list pages.
 */
export const KIT_LEASE_SWEEP_COST: RunCost = { queries: 9, fetches: 1 + KIT_REVOCATION_PAGES };

/**
 * Drop the paid kit syncs whose entitlement lease agentkit.best revoked (`KIT_SKILLS_ENABLED` only),
 * so the next listing asks again. Skipped, and listed in `deferred`, when its worst case does not fit.
 */
async function sweepKitLeases(
  services: ModuleServices,
  budget: RunBudget,
  result: GatewayMaintenanceResult,
  now: number,
  fetchImpl: typeof fetch,
): Promise<void> {
  const { config, db } = services;
  if (!config.kitSkills || !config.gatewayClient || !db) return;
  result.kitLeaseRevocations = null;
  if (!budget.canAfford(KIT_LEASE_SWEEP_COST)) {
    result.deferred.push('kit_leases');
    return;
  }
  budget.charge(KIT_LEASE_SWEEP_COST);
  try {
    result.kitLeaseRevocations = await sweepKitLeaseRevocations(db, kitLeaseConfigOf(config), fetchImpl, now);
  } catch (error) {
    logFailure('gateway.scheduled', 'kit_lease_sweep_failed', error);
    result.failed.push('kit_leases');
  }
}

/**
 * The gateway's budgeted steps of one scheduled run, in order: idle service tenants (before the
 * refresh, so a deleted tenant's connections are never refreshed in the same run), the catalog
 * refresh, job upkeep and recovery, MCP Events retention and delivery (after the refresh and job
 * upkeep, so events they committed go out in the same run), then the artifact GC (last, except in
 * the first 15 minutes of each UTC hour, when it runs first). A step whose worst case no longer
 * fits is skipped whole and listed in `result.deferred`; a failing step never skips the others.
 */
async function runGatewaySteps(
  load: (services: ModuleServices) => Promise<GatewayContext>,
  services: ModuleServices,
  budget: RunBudget,
  /** The ceiling `budget` was created with. */
  limits: RunCost,
  result: GatewayMaintenanceResult,
  runOptions: ScheduledRefreshOptions & { now: number },
  eventOptions: EventStepOptions,
  kitLeaseFetch: typeof fetch,
): Promise<void> {
  const { db } = services;
  if (!db) return;
  const { now } = runOptions;
  const events = services.config.mcpEventsEnabled;
  // A paid plan (or an unbounded budget) deletes more expired rows per run, also when another module
  // already used part of the plan's budget.
  const paid = services.config.scheduledRunBudget === 'paid' || limits.queries >= WORKERS_PAID_RUN_BUDGET.queries;
  // The artifact GC runs last, so it never displaces an earlier step, except in the run of each UTC
  // hour's first quarter, where it runs first: a Workers Free run that refreshes two catalogs has no
  // room left for it, and an instance with catalogs due every run would otherwise never collect.
  const gcFirst = new Date(now).getUTCMinutes() < 15;
  if (gcFirst) await collectArtifacts(load, services, budget, paid, result);
  // The revocation sweep is small and runs before the refresh, so a run that refreshes catalogs never
  // leaves it without room: a revoked lease must stop serving within one run.
  await sweepKitLeases(services, budget, result, now, kitLeaseFetch);
  if (
    budget.canAfford({
      queries: SERVICE_TENANT_STEP_COST.queries + SERVICE_TENANT_WORK_COST.queries,
      fetches: SERVICE_TENANT_STEP_COST.fetches + SERVICE_TENANT_WORK_COST.fetches,
    })
  ) {
    budget.charge(SERVICE_TENANT_STEP_COST);
    try {
      await ensureSchema(db);
      const purged = await purgeIdleServiceTenants(await load(services), schedulerPrincipal, now);
      result.serviceTenantsPurged = purged.purged;
      if (purged.worked) budget.charge(SERVICE_TENANT_WORK_COST);
    } catch (error) {
      logFailure('gateway.scheduled', 'service_tenant_purge_failed', error);
      result.failed.push('service_tenants');
      // It may have done any part of its work.
      budget.charge(SERVICE_TENANT_WORK_COST);
    }
  } else {
    result.deferred.push('service_tenants');
  }

  const connection = scheduledConnectionCost(runOptions.maxRequests, events);
  const limit = runOptions.limit ?? services.config.scheduledRefreshLimit;
  // An out-of-range limit still runs the step once, for its option check to fail it.
  const affordable = affordableUnits(budget, SCHEDULED_REFRESH_STEP_COST, connection, validRefreshLimit(limit) ?? 1);
  if (affordable > 0) {
    budget.charge(SCHEDULED_REFRESH_STEP_COST);
    const capped = capRefreshLimit(limit, affordable);
    try {
      await ensureSchema(db);
      result.refresh = await refreshStaleCatalogs(await load(services), { ...runOptions, limit: capped });
      budget.charge(units(connection, result.refresh.selected));
    } catch (error) {
      logFailure('gateway.scheduled', 'catalog_refresh_failed', error);
      result.failed.push('refresh');
      // It may have refreshed any of the connections it was allowed.
      budget.charge(units(connection, affordable));
    }
  } else {
    result.deferred.push('refresh');
  }

  // Job upkeep after the refresh: expire, settle and purge in one batch, then resume at most one
  // job a stopped runtime abandoned, bounded to the scheduled refresh's limits.
  const jobs: GatewayJobsResult = { expired: 0, cancelled: 0, purged: 0, recovered: 0, deferred: 0 };
  let ran = false;
  try {
    const runner = gatewayJobRunner(await load(services));
    if (budget.canAfford(JOB_MAINTENANCE_COST)) {
      budget.charge(JOB_MAINTENANCE_COST);
      ran = true;
      // A paid budget deletes more expired rows in the same one statement.
      Object.assign(jobs, await runner.maintain(paid ? { purgeLimit: JOB_PAID_PURGE_LIMIT } : {}));
    } else {
      result.deferred.push('job_maintenance');
    }
    const recovery = jobRecoveryCost(events);
    if (budget.canAfford(recovery)) {
      budget.charge(recovery);
      ran = true;
      Object.assign(jobs, await runner.recover(SCHEDULED_JOB_RECOVERY_LIMIT, { bounded: true }));
    } else {
      result.deferred.push('job_recovery');
    }
    if (ran) result.jobs = jobs;
  } catch (error) {
    logFailure('gateway.scheduled', 'job_upkeep_failed', error);
    result.failed.push('jobs');
  }

  if (events) await runEventSteps(load, services, budget, result, { ...eventOptions, now, paid });

  if (services.config.gatewayWorkflowsEnabled) await purgeWorkflows(db, budget, result, now);

  if (services.config.gatewayResponseCacheEnabled) await purgeResponseCache(db, budget, result, now);

  if (services.config.apiVaultEnabled) {
    const days = services.config.apiVaultHistoryRetentionDays ?? DEFAULT_API_HISTORY_RETENTION_DAYS;
    await purgeApiHistory(db, budget, result, now - days * DAY_MS);
  }

  if (services.config.apiVaultEnabled && services.config.apiVaultProtocols.includes('webhooks')) {
    await purgeWebhookDeliveries(db, budget, result, now);
  }

  if (services.config.apiVaultEnabled && services.config.apiVaultDeviceEnabled) {
    await sweepDevices(db, budget, result, now);
  }

  // Periodic source checks are part of connection monitoring (ADR 0031), so they need both flags.
  // A run with no source due spends only the selection; one without room for a source defers it.
  if (services.config.apiVaultSyncEnabled && services.config.gatewayMonitoringEnabled) {
    try {
      const synced = await runScheduledSync(load, services, budget, now, paid);
      if (synced === null) result.deferred.push('api_sync');
      else result.apiSync = synced;
    } catch (error) {
      logFailure('gateway.scheduled', 'api_sync_failed', error);
      result.failed.push('api_sync');
    }
  }

  if (!gcFirst) await collectArtifacts(load, services, budget, paid, result);

  // With the cache off, entries a rollback left behind go too, last and only from what is left.
  if (!services.config.gatewayResponseCacheEnabled) await clearResponseCache(db, budget, result);
}

/** Worst case of the scheduled workflow run retention: one batch of its fixed statements. */
export const WORKFLOW_RETENTION_COST: RunCost = { queries: WORKFLOW_PURGE_STATEMENTS, fetches: 0 };

/**
 * Saved workflow run retention (ADR 0030), only with `GATEWAY_WORKFLOWS_ENABLED`: blocked runs past
 * their resume window lose their sealed state, abandoned runs fail and expired runs are deleted with
 * their steps, a bounded batch per run. Skipped, and listed in `deferred`, when it no longer fits.
 */
async function purgeWorkflows(
  db: SqlDatabase,
  budget: RunBudget,
  result: GatewayMaintenanceResult,
  now: number,
): Promise<void> {
  if (!budget.canAfford(WORKFLOW_RETENTION_COST)) {
    result.deferred.push('workflow_retention');
    return;
  }
  budget.charge(WORKFLOW_RETENTION_COST);
  try {
    result.workflowRuns = await purgeWorkflowRuns(db, now);
  } catch (error) {
    logFailure('gateway.scheduled', 'workflow_retention_failed', error);
    result.failed.push('workflows');
  }
}

/** Worst case of the scheduled REST call history retention: one bounded delete. */
export const API_HISTORY_RETENTION_COST: RunCost = { queries: 1, fetches: 0 };

/**
 * REST call history retention (ADR 0036), only with `API_VAULT_ENABLED`: across owners, up to
 * `HISTORY_PURGE_BATCH` rows older than the history retention are deleted with their sealed
 * payloads, one statement through the `at` index; a backlog continues on the next run. Skipped, and
 * listed in `deferred`, when it no longer fits.
 */
async function purgeApiHistory(
  db: SqlDatabase,
  budget: RunBudget,
  result: GatewayMaintenanceResult,
  cutoff: number,
): Promise<void> {
  if (!budget.canAfford(API_HISTORY_RETENTION_COST)) {
    result.deferred.push('api_history_retention');
    return;
  }
  budget.charge(API_HISTORY_RETENTION_COST);
  try {
    result.apiHistoryPurged = await purgeHistoryBefore(db, cutoff);
  } catch (error) {
    logFailure('gateway.scheduled', 'api_history_retention_failed', error);
    result.failed.push('api_history');
  }
}

/** Worst case of the webhook delivery retention step: one bounded delete. */
export const API_WEBHOOK_RETENTION_COST: RunCost = { queries: 1, fetches: 0 };

/**
 * Inbound webhook delivery retention (ADR 0044): across owners, up to `DELIVERY_PURGE_BATCH`
 * deliveries whose own `expires_at` passed are deleted through the expiry index; a backlog continues
 * on the next run. Skipped, and listed in `deferred`, when it no longer fits.
 */
async function purgeWebhookDeliveries(
  db: SqlDatabase,
  budget: RunBudget,
  result: GatewayMaintenanceResult,
  now: number,
): Promise<void> {
  if (!budget.canAfford(API_WEBHOOK_RETENTION_COST)) {
    result.deferred.push('api_webhook_retention');
    return;
  }
  budget.charge(API_WEBHOOK_RETENTION_COST);
  try {
    result.apiWebhookDeliveriesPurged = await purgeExpiredDeliveries(db, now);
  } catch (error) {
    logFailure('gateway.scheduled', 'api_webhook_retention_failed', error);
    result.failed.push('api_webhooks');
  }
}

/** What one scheduled device route upkeep did (each count bounded by `DEVICE_SWEEP_BATCH`). */
export interface DeviceSweepResult {
  jobsLost: number;
  jobsExpired: number;
  jobsDeleted: number;
  noncesDeleted: number;
  devicesDeleted: number;
}

/** Worst case of the scheduled device route upkeep: one batch of its five bounded statements. */
export const DEVICE_SWEEP_COST: RunCost = { queries: 5, fetches: 0 };

/**
 * Device route upkeep (ADR 0041), only with `API_VAULT_DEVICE_ENABLED`: a started job whose grant
 * expired while its waiting call was gone ends `lost` (so its late answer is refused), queued jobs
 * past it end `expired`, and ended jobs, old nonces, expired enrollments and devices revoked past
 * their retention are deleted, each statement bounded. Skipped, and listed in `deferred`, when it no
 * longer fits.
 */
async function sweepDevices(
  db: SqlDatabase,
  budget: RunBudget,
  result: GatewayMaintenanceResult,
  now: number,
): Promise<void> {
  if (!budget.canAfford(DEVICE_SWEEP_COST)) {
    result.deferred.push('device_retention');
    return;
  }
  budget.charge(DEVICE_SWEEP_COST);
  try {
    const [lost, expired, jobs, nonces, devices] = (await db.batch(deviceSweepStatements(db, now))).map((entry) =>
      batchChanges(entry),
    );
    result.deviceSweep = {
      jobsLost: lost ?? 0,
      jobsExpired: expired ?? 0,
      jobsDeleted: jobs ?? 0,
      noncesDeleted: nonces ?? 0,
      devicesDeleted: devices ?? 0,
    };
  } catch (error) {
    logFailure('gateway.scheduled', 'device_retention_failed', error);
    result.failed.push('devices');
  }
}

/** Worst case of the scheduled response cache retention: one batch of its bounded deletes. */
export const RESPONSE_CACHE_RETENTION_COST: RunCost = { queries: CACHE_RETENTION_STATEMENTS, fetches: 0 };

/** Cost of clearing the response cache with the flag off: one bounded delete, one cheap read when empty. */
export const RESPONSE_CACHE_CLEAR_COST: RunCost = { queries: 1, fetches: 0 };

/**
 * Response cache retention (ADR 0032), only with `GATEWAY_RESPONSE_CACHE_ENABLED`: across owners, a
 * bounded batch of expired entries, then of purge marks nothing needs and of stale counters, is
 * deleted. Skipped, and listed in `deferred`, when it no longer fits.
 */
async function purgeResponseCache(
  db: SqlDatabase,
  budget: RunBudget,
  result: GatewayMaintenanceResult,
  now: number,
): Promise<void> {
  if (!budget.canAfford(RESPONSE_CACHE_RETENTION_COST)) {
    result.deferred.push('response_cache_retention');
    return;
  }
  budget.charge(RESPONSE_CACHE_RETENTION_COST);
  try {
    result.responseCachePurged = await purgeExpiredEntries(db, now);
  } catch (error) {
    logFailure('gateway.scheduled', 'response_cache_retention_failed', error);
    result.failed.push('response_cache');
  }
}

/**
 * With `GATEWAY_RESPONSE_CACHE_ENABLED` off, a bounded batch of response cache entries is deleted
 * whatever their expiry, so turning the cache off (a rollback) leaves no sealed result behind for
 * long. It runs last, only when the run budget still affords it, and is not listed in `deferred`
 * otherwise: it is upkeep of a switched-off feature, retried by every later run.
 */
async function clearResponseCache(db: SqlDatabase, budget: RunBudget, result: GatewayMaintenanceResult): Promise<void> {
  if (!budget.canAfford(RESPONSE_CACHE_CLEAR_COST)) return;
  budget.charge(RESPONSE_CACHE_CLEAR_COST);
  try {
    const entries = await purgeAllEntries(db);
    if (entries > 0) result.responseCachePurged = { entries, marks: 0, stats: 0 };
  } catch (error) {
    logFailure('gateway.scheduled', 'response_cache_retention_failed', error);
    result.failed.push('response_cache');
  }
}

/** Whether this instance serves artifacts: the flag is on and an object store is bound. */
function artifactsServed(services: ModuleServices): boolean {
  return services.config.artifactsEnabled && services.artifactStorage !== undefined;
}

/** The MCP Events options of one scheduled run. */
interface EventStepOptions {
  deliveryLimit: number | undefined;
  purge: EventPurgeMode | undefined;
}

/**
 * MCP Events retention, then delivery, each only when its worst case still fits: the retention's
 * one delete per table it cleans (`all` with a paid budget, else the table whose turn it is), then
 * the delivery step's claim, load and subscription update plus one statement and three fetches per
 * delivery, as many deliveries as the budget affords up to the limit. Both run in one call; a half
 * that does not fit is skipped and listed in `result.deferred`.
 */
async function runEventSteps(
  load: (services: ModuleServices) => Promise<GatewayContext>,
  services: ModuleServices,
  budget: RunBudget,
  result: GatewayMaintenanceResult,
  run: EventStepOptions & { now: number; paid: boolean },
): Promise<void> {
  let allowed = 0;
  try {
    const service = (await load(services)).events;
    if (!service) return;
    const purge = run.purge ?? (run.paid ? 'all' : 'rotate');
    const retention = eventRetentionCost(purge);
    const retain = budget.canAfford(retention);
    if (retain) budget.charge(retention);
    else result.deferred.push('event_retention');
    const wanted = run.deliveryLimit ?? DEFAULT_DELIVERIES_PER_RUN;
    allowed = affordableUnits(budget, EVENT_DELIVERY_STEP_COST, EVENT_DELIVERY_COST, wanted);
    if (allowed > 0) budget.charge(EVENT_DELIVERY_STEP_COST);
    else if (wanted > 0) result.deferred.push('event_delivery');
    if (!retain && allowed === 0) return;
    result.events = await service.deliverDue({ now: run.now, limit: allowed, purge: retain ? purge : 'none' });
    budget.charge(units(EVENT_DELIVERY_COST, result.events.claimed));
  } catch (error) {
    logFailure('gateway.scheduled', 'event_delivery_failed', error);
    result.failed.push('events');
    // It may have attempted any of the deliveries it was allowed.
    budget.charge(units(EVENT_DELIVERY_COST, allowed));
  }
}

/**
 * MCP over MCP: meta-tools to discover and invoke tools of the caller's connected upstream MCP
 * servers under policy and single-use approvals, upstream tools listed directly as the owner's
 * exposure profile selects, the upstreams' resources and prompts under the same governance,
 * read-only first-party resources and prompts, plus the `/api/v1` management API. Needs a
 * database and the `DATA_ENCRYPTION_KEYS` keyring.
 */
export function createGatewayModule(options: GatewayModuleOptions = {}): GatewayModuleWithMaintenance {
  // Module options are checked here, at construction; the environment settings were checked by parseConfig.
  const auditRetentionDays = resolveAuditRetentionDays(options.auditRetentionDays);
  const diagnosticRetentionDays = resolveDiagnosticRetentionDays(options.diagnosticRetentionDays, auditRetentionDays);
  const retentionByConfig = new WeakMap<GatewayConfig, RetentionWindows>();
  /**
   * The retention windows in force: a module option, else the environment setting
   * (`AUDIT_RETENTION_DAYS`, `DIAGNOSTIC_RETENTION_DAYS`), else the default; the diagnostics window
   * never outlasts the audit one. The purge, the scheduled run and every answer read the same windows.
   */
  const retentionOf = (config: GatewayConfig): RetentionWindows => {
    const known = retentionByConfig.get(config);
    if (known) return known;
    const audit =
      options.auditRetentionDays !== undefined
        ? auditRetentionDays
        : resolveAuditRetentionDays(config.auditRetentionDays);
    const diagnostic = options.diagnosticRetentionDays ?? config.diagnosticRetentionDays;
    const windows = {
      auditRetentionDays: audit,
      diagnosticRetentionDays: resolveDiagnosticRetentionDays(
        diagnostic === undefined ? undefined : Math.min(diagnostic, audit),
        audit,
      ),
    };
    retentionByConfig.set(config, windows);
    return windows;
  };
  const load = contextLoader(options, (context) =>
    options.callBackground === 'in-process'
      ? inProcessBackground(() => gatewayJobRunner(context), options.background)
      : options.callBackground,
  );
  const rateLimitRules = resolveRateLimitRules(options.rateLimits);
  /** Whether this caller's long calls can go on without it, so its tools say so. */
  const backgroundOn = (config: GatewayConfig) => config.backgroundCallsEnabled && options.callBackground !== undefined;
  const backgroundCalls = (config: GatewayConfig, principal: Principal) => backgroundOn(config) && mayDetach(principal);
  const codeInBackground = (config: GatewayConfig, principal: Principal | undefined) =>
    principal !== undefined &&
    backgroundOn(config) &&
    mayDetachCode(config, principal, options.callBackground === 'in-process');
  /**
   * The gateway context for one caller; loading it records a service principal as seen, and narrows
   * an enterprise principal to what its organization's policy approves and a service principal to the
   * hosts its owner named.
   */
  const callerContext = (services: ModuleServices, principal: Principal | undefined) => async () => {
    const context = await load(services);
    if (!principal) return context;
    await touchServiceTenant(context.db, principal, context.now());
    return enterpriseScopedContext(serviceScopedContext(context, principal), principal);
  };
  const module: GatewayModuleWithMaintenance = {
    id: 'gateway',
    description: 'MCP over MCP: policy-governed discovery and invocation of connected upstream MCP tools',
    area: 'API collections, workflows, functions, files, subscriptions, permissions, logs, errors and usage',
    coreTools: GATEWAY_CORE_TOOLS,
    scopes: [
      SCOPES.mcpDiscover,
      SCOPES.mcpInvoke,
      SCOPES.mcpManage,
      SCOPES.observabilityRead,
      SCOPES.observabilityTenant,
      SCOPES.observabilityOperator,
      ...SUBSCRIPTION_SCOPES,
      ...SCHEDULING_SCOPES,
      SCOPES.apiVaultDevice,
    ],
    // observability:read is enforced and advertised only with OBSERVABILITY_ENABLED, and the tenant
    // and operator view scopes only while their view is served (EMA_ENABLED, or named operators), so
    // an instance never advertises a scope its authorization server may not issue yet.
    scopesFor: (config) =>
      module.scopes.filter((scope) => {
        if (scope === SCOPES.observabilityRead) return config.observabilityEnabled;
        if (scope === SCOPES.observabilityTenant) return viewServed(config, 'tenant');
        if (scope === SCOPES.observabilityOperator) return viewServed(config, 'operator');
        // The subscription scopes only with SUBSCRIPTIONS_ENABLED (ADR 0027).
        if (SUBSCRIPTION_SCOPES.includes(scope)) return config.subscriptionsEnabled;
        // The scheduling scope only with SUBSCRIPTION_SCHEDULING_ENABLED as well (ADR 0028).
        // The device route's scope only while the device route is served (ADR 0041).
        if (scope === SCOPES.apiVaultDevice) return config.apiVaultEnabled && config.apiVaultDeviceEnabled;
        if (SCHEDULING_SCOPES.includes(scope)) {
          return config.subscriptionsEnabled && config.subscriptionSchedulingEnabled;
        }
        return true;
      }),
    // A service principal works in its own tenant (its client ID), never its owner's rows, and the
    // invocation path refuses it human approval; see invokeTool and the approval service.
    servicePrincipals: true,
    // An enterprise principal acts on its linked user's rows, narrowed to its organization's policy
    // (see enterpriseScopedContext); it never holds mcp:manage, never decides approvals and gets no
    // artifact tools (the capability document marks those tools `enterprisePrincipals: false`).
    enterprisePrincipals: true,
    enterpriseEntitlement: options.enterprise?.checkEntitlement ? 'deployment-hook' : 'organization-registry',
    available(services) {
      if (!services.db) return { ok: false, reason: 'needs a database binding' };
      if (!services.config.dataEncryptionKeys) return { ok: false, reason: 'needs DATA_ENCRYPTION_KEYS' };
      return { ok: true };
    },
    registerTools(server, services, principal) {
      // Anonymous callers hold no scope, so they see no gateway tool.
      const context = callerContext(services, principal);
      if (hasScope(principal, SCOPES.mcpDiscover)) {
        registerDiscoveryTools(server, principal, context, services.config.apiVaultEnabled);
        registerDiagnoseTool(server, principal, context);
        registerDecisionTools(server, principal, context, services.skills, services.config.decisionRerankEnabled);
      }
      // REST call history (ADR 0036): search for a person's own diagnostics scope, replay for invokers.
      if (services.config.apiVaultEnabled && principal) registerApiHistoryTools(server, principal, context);
      if (hasScope(principal, SCOPES.mcpInvoke)) {
        registerCallTool(
          server,
          principal,
          context,
          services.config.gatewayResponseCacheEnabled,
          services.config.apiVaultEnabled,
          backgroundCalls(services.config, principal),
        );
        if (
          backgroundCalls(services.config, principal) ||
          (services.config.gatewayWorkflowsEnabled && backgroundOn(services.config) && mayDetachRun(principal))
        ) {
          registerCallResultTool(server, principal, context);
        }
        // Batches of governed calls (ADR 0038): each item is its own invokeTool call.
        if (services.config.apiVaultEnabled) {
          registerCallBatchTool(server, principal, context, runBudgetFor(services.config.scheduledRunBudget).queries);
        }
      }
      // The permission mode (ADR 0051): a person's agent reads it and tightens it; loosening stays
      // with the person. An organization's client or a service never changes the person's settings.
      if (
        hasScope(principal, SCOPES.mcpDiscover) &&
        hasScope(principal, SCOPES.mcpInvoke) &&
        (principal.kind === 'user' || principal.kind === 'delegated')
      ) {
        registerPermissionModeTool(server, principal, context);
      }
      // The owner's "show all tools" switch (ADR 0086), for the callers listed the core.
      if (listsCore(principal)) registerToolListingTool(server, principal, context);
      // Credential requests (ADR 0048): an agent that manages collections asks the owner for a
      // credential through a console page; the tool never takes or answers a secret. Not listed for an
      // invoke-only token, whose compact listing stays inside the discovery budget (ADR 0047); its
      // `auth_required` answer names this tool and the console page instead.
      // The page lives in the web console, so the tool is offered only where the console is served.
      if (
        services.config.apiVaultEnabled &&
        services.config.consoleEnabled &&
        principal &&
        hasScope(principal, SCOPES.mcpManage)
      ) {
        registerApiCredentialRequestTool(server, principal, context);
      }
      // Setting up from chat (ADR 0088): a person's agent asks for a server, database or SSH host, and the
      // person confirms it on the console page the answer links to; nothing is stored by the call.
      if (principal && canAddServer(services.config, principal)) {
        registerAddServerTool(server, principal, context);
      }
      // Own diagnostics only; service and enterprise principals never hold the scope (effectiveScopes).
      if (services.config.observabilityEnabled && hasScope(principal, SCOPES.observabilityRead)) {
        registerObservabilityTools(server, principal, context, retentionOf(services.config));
        // API Vault latency, error and call-chain views (ADR 0046).
        if (services.config.apiVaultEnabled) registerApiVaultObservabilityTools(server, principal, context);
      }
      // The tenant and operator views: separate tools behind their own scopes, never mixed into the
      // person's own; each call also checks that the instance names the caller for the view.
      if (viewServed(services.config, 'tenant') && hasScope(principal, SCOPES.observabilityTenant)) {
        registerTenantViewTools(server, principal, context, retentionOf(services.config));
      }
      if (viewServed(services.config, 'operator') && hasScope(principal, SCOPES.observabilityOperator)) {
        registerOperatorViewTools(server, principal, context, retentionOf(services.config));
      }
      // Subscription quota (ADR 0027): each tool only for a caller holding its scope, and only with the
      // flag on; service and enterprise principals never hold the scopes.
      if (services.config.subscriptionsEnabled) registerSubscriptionTools(server, principal, context);
      // Advisory scheduling (ADR 0028): its own flag and scope on top; never dispatches work.
      if (services.config.subscriptionsEnabled && services.config.subscriptionSchedulingEnabled) {
        registerSchedulingTool(server, principal, context);
      }
      if (services.config.mcpTasksEnabled) registerRefreshTask(server, principal, context);
      // API authoring (ADR 0037): only with API_VAULT_ENABLED, and only for a management token that
      // cannot invoke (separation of duties, as for every management change): the client that drafts
      // an API never calls it, and no authoring tool saves, approves or sets a credential.
      if (
        services.config.apiVaultEnabled &&
        hasScope(principal, SCOPES.mcpManage) &&
        !hasScope(principal, SCOPES.mcpInvoke)
      ) {
        registerApiDraftTools(server, principal, context);
      }
      // API Vault management over MCP (ADR 0038): the management routes in process, behind their own
      // gate, so a token that can also invoke is refused every change exactly as the API refuses it.
      if (services.config.apiVaultEnabled && hasScope(principal, SCOPES.mcpManage)) {
        registerApiVaultManageTools(server, principal, context, {
          devices: services.config.apiVaultDeviceEnabled,
          webhooks: services.config.apiVaultProtocols.includes('webhooks'),
          consoleUrl: consoleLink(services.config, '/api-vault'),
        });
        // Sync sources and proposals (ADR 0045): proposes only; applying stays a person's act.
        if (services.config.apiVaultSyncEnabled) {
          registerApiSyncTools(server, principal, context, consoleLink(services.config, '/api-vault'));
        }
      }
      // Memory and skills saved from chat (ADR 0089): for a person or their delegated actor only.
      if (principal && canUseMemory(services.config, principal)) {
        registerMemoryTools(server, principal, context);
        // Skills written into the library (ADR 0093): the same people, and only with the library on.
        if (services.uploadedSkills) {
          registerSkillAuthoringTool(server, principal, context, services.uploadedSkills);
        }
      }
      // Saved workflows (ADR 0030): each tool only for a caller holding its scope, only with the flag on.
      if (services.config.gatewayWorkflowsEnabled) registerWorkflowTools(server, principal, context);
      // Code Mode (ADR 0042): declarations for discoverers, runs for invokers; every SDK call is governed.
      if (services.config.gatewayCodeModeEnabled) {
        registerCodeModeTools(server, principal, context, {
          budget: runBudgetFor(services.config.scheduledRunBudget),
          maxResultBytes: services.config.upstreamMaxResultBytes,
          background: codeInBackground(services.config, principal),
        });
      }
      // Reusable functions (ADR 0043): each tool only for a caller holding its scope, only with the flag on.
      if (services.config.gatewayFunctionsEnabled) {
        registerFunctionTools(server, principal, context, codeInBackground(services.config, principal));
      }
      // Artifacts run on the linked user's storage and budget and fetch arbitrary allowed URLs, which
      // an organization's role policy cannot narrow, so an enterprise principal gets no artifact tool.
      if (artifactsServed(services) && principal?.kind !== 'enterprise') {
        registerArtifactTools(server, principal, context);
        // The registry advertises the Files extension (see extensionDeps); only its tool lives here.
        if (services.config.fileTransferEnabled) {
          registerFileUploadTool(server, principal, context, services.config.artifactsMaxBytes);
        }
      }
    },
    extensionDeps(services, principal) {
      // Tasks ride on the gateway's durable jobs and the draft Files extension on its artifact store;
      // the registry attaches each one only when its dependency is present here.
      return {
        ...(services.config.mcpTasksEnabled
          ? { tasks: gatewayTaskAccess(callerContext(services, principal), JOB_START_GRACE_MS) }
          : {}),
        ...(artifactsServed(services) && services.config.fileTransferEnabled && principal?.kind !== 'enterprise'
          ? { files: { maxBytes: services.config.artifactsMaxBytes } }
          : {}),
        // The gateway-owned MCP Apps views: buildMcpServer serves them once every tool is registered.
        ...(services.config.mcpAppsEnabled ? { apps: true as const } : {}),
        // Upstream view federation is advertised only to the OAuth clients the operator qualified.
        ...(federationClient(services.config, principal) ? { appsFederation: true as const } : {}),
      };
    },
    listsEveryTool(services, principal) {
      if (!listsCore(principal) || !services.db) return undefined;
      const context = callerContext(services, principal);
      return async () => listsEveryTool(await context(), principal.subject);
    },
    dynamicTools(services, principal) {
      // A direct tool both reveals catalog metadata and invokes, so it needs both scopes.
      if (!principal || !hasScope(principal, SCOPES.mcpDiscover) || !hasScope(principal, SCOPES.mcpInvoke)) {
        return undefined;
      }
      return directToolSource(principal, callerContext(services, principal));
    },
    dynamicContent(services, principal) {
      // Returned for every caller so every caller sees the same capabilities; the source answers
      // anonymous and under-scoped callers with empty lists, not-found or insufficient_scope.
      return gatewayContentSource(
        principal,
        callerContext(services, principal),
        services.config.mcpAppsFederationEnabled,
        consoleLink(services.config),
        {
          addServer: canAddServer(services.config, principal),
          memory: canUseMemory(services.config, principal),
          saveWorkflow: canSaveWorkflow(services.config, principal),
          listApprovals: canListApprovals(services.config, principal),
        },
      );
    },
    changeFeed(services, principal) {
      const { db } = services;
      if (!db) return undefined;
      return gatewayChangeFeed(db, principal, {
        rateLimiter: createRateLimiter(db, { now: options.now ?? Date.now, rules: rateLimitRules }),
        rules: rateLimitRules,
        audit: services.audit,
      });
    },
    scopeChallenge: gatewayScopeChallenge,
    registerRoutes(app, services) {
      registerGatewayRoutes(app, services, load, retentionOf(services.config));
    },
    async chargeManagementChange(services, principal, action) {
      const { db } = services;
      if (!db) return { ok: true };
      const limiter = createRateLimiter(db, { now: options.now ?? Date.now, rules: rateLimitRules });
      const limited = await limiter.checkAndConsume(
        rateLimitKey(principal),
        action === 'console.catalog.read' ? 'decision_query' : 'api_mutation',
      );
      if (limited.ok) return { ok: true };
      await auditRateLimited(services.audit, principal, action, limited);
      return { ok: false, retryAfter: limited.retryAfter, message: rateLimitMessage(limited) };
    },
    purgeExpired(db, config) {
      const retention = config ? retentionOf(config) : { auditRetentionDays, diagnosticRetentionDays };
      return purgeExpiredGatewayData(db, { now: (options.now ?? Date.now)(), ...retention });
    },
    async runJob(services, jobId, attempt) {
      return { again: goesOn(await gatewayJobRunner(await load(services)).execute(jobId, attempt)) };
    },
    async runScheduled(services, maintenance = {}) {
      const { purgeAuditRounds, purgeCounterRounds, runBudget, eventDeliveryLimit, eventPurge, ...runOptions } =
        maintenance;
      const auditRounds = purgeRounds('purgeAuditRounds', purgeAuditRounds, SCHEDULED_PURGE_AUDIT_ROUNDS);
      const counterRounds = purgeRounds('purgeCounterRounds', purgeCounterRounds, SCHEDULED_PURGE_COUNTER_ROUNDS);
      const limits = runBudget ?? runBudgetFor(services.config.scheduledRunBudget);
      // Purge rounds a caller chose that could never fit next to the schema check would defer the
      // purge on every run, so retention would silently stop: refuse that combination instead.
      const roundsChosen = purgeAuditRounds !== undefined || purgeCounterRounds !== undefined;
      if (
        roundsChosen &&
        scheduledPurgeCost(auditRounds, counterRounds).queries + SCHEMA_CHECK_QUERIES > limits.queries
      ) {
        throw new RangeError(
          `purgeAuditRounds and purgeCounterRounds cost more than the run budget's ${limits.queries} queries allow`,
        );
      }
      const budget = createRunBudget(limits);
      const result: GatewayMaintenanceResult = {
        refresh: null,
        purge: null,
        serviceTenantsPurged: null,
        jobs: null,
        events: null,
        artifactsCollected: null,
        failed: [],
        deferred: [],
        budgetRemaining: budget.remaining(),
      };
      const { db } = services;
      if (!db) return result;
      const now = runOptions.now ?? (options.now ?? Date.now)();
      // The schema check runs before any step, so the statements it takes come out of this run's
      // budget before the steps size their work: its 2 checks whatever a cached handle skipped, and
      // every migration statement on a new or upgrading database. A run whose schema cannot be
      // brought up does nothing else.
      try {
        budget.charge({ queries: Math.max(SCHEMA_CHECK_QUERIES, await ensureSchemaCounted(db)), fetches: 0 });
      } catch (error) {
        logFailure('gateway.scheduled', 'schema_migration_failed', error);
        result.failed.push('schema');
        result.budgetRemaining = budget.remaining();
        return result;
      }
      // Purge first, bounded to a few statements, so retention never depends on the refresh
      // fitting the invocation's budget; a backlog continues on the next run. Only a run whose
      // migrations left too little for it defers it.
      const sshCost = { queries: 8, fetches: 1 };
      if (services.config.enabledModules.includes('ssh') && budget.canAfford(sshCost)) {
        budget.charge(sshCost);
        try {
          await collectSsh(services, now);
        } catch (error) {
          logFailure('gateway.scheduled', 'ssh_purge_failed', error);
          result.failed.push('purge');
        }
      }
      const purgeCost = scheduledPurgeCost(auditRounds, counterRounds);
      if (budget.canAfford(purgeCost)) {
        budget.charge(purgeCost);
        try {
          result.purge = await purgeExpiredGatewayData(db, {
            now,
            ...retentionOf(services.config),
            auditRounds,
            counterRounds,
          });
        } catch (error) {
          logFailure('gateway.scheduled', 'purge_failed', error);
          result.failed.push('purge');
        }
      } else {
        result.deferred.push('purge');
      }
      if (services.config.enabledModules.includes(module.id) && module.available(services).ok) {
        if (options.callBackground === 'in-process' && services.config.backgroundCallsEnabled) {
          // First, because maintenance ends a cancelled call without knowing what an interruption means for it.
          try {
            await resumeAbandonedCalls(await load(services));
          } catch (error) {
            logFailure('gateway.scheduled', 'calls_not_resumed', error);
            result.failed.push('jobs');
          }
        }
        await runGatewaySteps(
          load,
          services,
          budget,
          limits,
          result,
          { ...runOptions, now },
          { deliveryLimit: eventDeliveryLimit, purge: eventPurge },
          options.kitLeaseFetch ?? ((input, init) => globalThis.fetch(input, init)),
        );
      }
      result.budgetRemaining = budget.remaining();
      return result;
    },
  };
  return module;
}

/** The gateway module with production defaults (global fetch behind the SSRF guard). */
export const gatewayModule: GatewayModuleWithMaintenance = createGatewayModule();
