import { type AuditPurgeResult, purgeAuditBefore } from '../../audit/audit.js';
import { hasScope, SCOPES } from '../../auth/scopes.js';
import type { Principal } from '../../auth/verifier.js';
import { DEFAULT_DELIVERIES_PER_RUN, type EventDeliveryResult } from '../../events/index.js';
import { ensureSchema, type SqlDatabase } from '../../store/sql.js';
import type { GatewayModule, ModuleServices } from '../module.js';
import { gatewayContentSource, gatewayScopeChallenge } from './content-source.js';
import { contextLoader, type GatewayModuleOptions } from './context.js';
import { directToolSource } from './direct-tools.js';
import {
  DAY_MS,
  DEFAULT_AUDIT_RETENTION_DAYS,
  MAX_AUDIT_RETENTION_DAYS,
  MIN_AUDIT_RETENTION_DAYS,
  PURGE_AUDIT_ROUNDS,
  PURGE_COUNTER_ROUNDS,
} from './limits.js';
import { registerCallTool } from './meta-call-tool.js';
import { registerDiagnoseTool } from './meta-diagnose-tool.js';
import { registerDiscoveryTools } from './meta-discovery-tools.js';
import { purgeExpiredRateLimits } from './rate-limit.js';
import { registerGatewayRoutes } from './rest-routes.js';
import {
  refreshLimitAfterTenantWork,
  refreshStaleCatalogs,
  SCHEDULED_REFRESH_DEFAULTS,
  type ScheduledRefreshOptions,
  type ScheduledRefreshResult,
  schedulerPrincipal,
} from './scheduled-refresh.js';
import { purgeIdleServiceTenants, touchServiceTenant } from './service-tenants.js';

export { destinationPolicyFor, type GatewayContext, type GatewayModuleOptions } from './context.js';
export { MAX_ALIAS_LENGTH, toolAlias } from './exposure.js';
export {
  API_MUTATIONS_PER_DAY,
  API_MUTATIONS_PER_MINUTE,
  DEFAULT_AUDIT_RETENTION_DAYS,
  MAX_CONNECTIONS_PER_OWNER,
  MAX_PENDING_APPROVALS_PER_OWNER,
  MAX_POLICIES_PER_OWNER,
  PURGE_AUDIT_ROUNDS,
  PURGE_COUNTER_ROUNDS,
  TOOL_CALLS_PER_DAY,
  TOOL_CALLS_PER_MINUTE,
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
  SCHEDULED_REFRESH_DEFAULTS,
  SCHEDULER_CLIENT_ID,
  type ScheduledRefreshOptions,
  type ScheduledRefreshResult,
} from './scheduled-refresh.js';

/**
 * Purge rounds in one scheduled run: 2 audit rounds (two statements each, up to 500 events and 500
 * payloads per round) and 1 counter round (up to 500 counters). Small enough to leave the default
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

export interface GatewayPurgeResult extends AuditPurgeResult {
  /** Rate limit counters whose window had ended. */
  rateLimitCountersDeleted: number;
}

/**
 * Housekeeping for a scheduled job (for example a Workers cron trigger): deletes audit events and
 * recorded payloads older than the retention, and rate limit counters whose window has ended.
 * One run issues at most 2 schema-check queries, 2 × `auditRounds` audit deletes and
 * `counterRounds` counter deletes (PURGE_AUDIT_ROUNDS and PURGE_COUNTER_ROUNDS, 37 in total, by
 * default), inside the 50-query D1 Free plan budget. Idempotent; when `complete` is false a
 * backlog may remain and the next run continues it.
 */
export async function purgeExpiredGatewayData(
  db: SqlDatabase,
  options: { now?: number; auditRetentionDays?: number; auditRounds?: number; counterRounds?: number } = {},
): Promise<GatewayPurgeResult> {
  const retentionDays = resolveAuditRetentionDays(options.auditRetentionDays);
  const now = options.now ?? Date.now();
  await ensureSchema(db);
  const audit = await purgeAuditBefore(db, now - retentionDays * DAY_MS, options.auditRounds ?? PURGE_AUDIT_ROUNDS);
  const counters = await purgeExpiredRateLimits(db, now, options.counterRounds ?? PURGE_COUNTER_ROUNDS);
  return { ...audit, rateLimitCountersDeleted: counters.deleted, complete: audit.complete && counters.complete };
}

/** Options of one scheduled maintenance run: the catalog refresh options plus the purge size. */
export interface GatewayMaintenanceOptions extends ScheduledRefreshOptions {
  /**
   * Audit purge rounds (two statements each, up to 500 events and 500 payloads per round). Defaults
   * to {@link SCHEDULED_PURGE_AUDIT_ROUNDS}, sized for Workers Free; a runtime without a
   * per-invocation query limit (Node) passes `PURGE_AUDIT_ROUNDS`.
   */
  purgeAuditRounds?: number;
  /** Rate limit counter purge rounds (up to 500 counters each); defaults to {@link SCHEDULED_PURGE_COUNTER_ROUNDS}. */
  purgeCounterRounds?: number;
  /**
   * MCP Events webhook deliveries one run attempts (with `MCP_EVENTS_ENABLED`), used as given; a
   * runtime without per-invocation limits (Node) passes its own. Unset, the run sizes it for Workers
   * Free with {@link eventLimitAfterWork}.
   */
  eventDeliveryLimit?: number;
  /**
   * Events tables the run purges: `rotate` (default) cleans one table per run, sized for Workers
   * Free; `all` cleans all three.
   */
  eventPurge?: 'all' | 'rotate';
}

/**
 * Deliveries a Workers Free sized run attempts after its other work: `DEFAULT_DELIVERIES_PER_RUN`
 * normally, 1 after idle service tenant work (which already costs the refresh one connection), and
 * none after a refresh of two connections at a refresh limit of at most 2, whose worst case leaves
 * no D1 query and 2 subrequests, fewer than one delivery needs. Due deliveries then wait for the
 * next run. The whole run's worst cases (at most 50 of 50 D1 queries) are held under the Workers Free
 * limits by `scheduled-refresh-budget.test.ts`.
 */
export function eventLimitAfterWork(work: { tenantWork: boolean; refreshed: number; refreshLimit: number }): number {
  if (work.refreshLimit <= 2 && work.refreshed >= 2) return 0;
  if (work.tenantWork) return 1;
  return DEFAULT_DELIVERIES_PER_RUN;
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
  /** MCP Events delivery; null when events are off or the step failed. */
  events: EventDeliveryResult | null;
  /** Idle service principal tenants deleted (see `purgeIdleServiceTenants`). */
  serviceTenantsPurged: number | null;
  /** Steps that failed; each was logged by error name only. */
  failed: ('refresh' | 'purge' | 'events' | 'service_tenants')[];
}

/** The gateway module plus the purge and the scheduled run bound to its configured retention and clock. */
export interface GatewayModuleWithMaintenance extends GatewayModule {
  purgeExpired(db: SqlDatabase): Promise<GatewayPurgeResult>;
  /**
   * One scheduled maintenance run for a runtime timer (the Workers cron trigger, or a Node
   * interval): purge expired audit events and rate limit counters whenever a database is bound,
   * then, when the module is enabled and available on this instance, delete idle service principal
   * tenants, refresh due catalogs and deliver due MCP Events webhooks (only with
   * `MCP_EVENTS_ENABLED`), up to the
   * configured `SCHEDULED_REFRESH_LIMIT` unless `options.limit` overrides it. The purge is bounded
   * to the Workers Free rounds unless `options` sets more. A failing step never skips the others;
   * out-of-range purge-round options throw before either runs, while an out-of-range refresh option
   * fails only the refresh step.
   */
  runScheduled(services: ModuleServices, options?: GatewayMaintenanceOptions): Promise<GatewayMaintenanceResult>;
}

/**
 * MCP over MCP: meta-tools to discover and invoke tools of the caller's connected upstream MCP
 * servers under policy and single-use approvals, upstream tools listed directly as the owner's
 * exposure profile selects, the upstreams' resources and prompts under the same governance,
 * read-only first-party resources and prompts, plus the `/api/v1` management API. Needs a
 * database and the `DATA_ENCRYPTION_KEYS` keyring.
 */
export function createGatewayModule(options: GatewayModuleOptions = {}): GatewayModuleWithMaintenance {
  const auditRetentionDays = resolveAuditRetentionDays(options.auditRetentionDays);
  const load = contextLoader(options);
  /** The gateway context for one caller; loading it records a service principal as seen. */
  const callerContext = (services: ModuleServices, principal: Principal | undefined) => async () => {
    const context = await load(services);
    if (principal) await touchServiceTenant(context.db, principal, context.now());
    return context;
  };
  const module: GatewayModuleWithMaintenance = {
    id: 'gateway',
    description: 'MCP over MCP: policy-governed discovery and invocation of connected upstream MCP tools',
    scopes: [SCOPES.mcpDiscover, SCOPES.mcpInvoke, SCOPES.mcpManage],
    // A service principal works in its own tenant (its client ID), never its owner's rows, and the
    // invocation path refuses it human approval; see invokeTool and the approval service.
    servicePrincipals: true,
    available(services) {
      if (!services.db) return { ok: false, reason: 'needs a database binding' };
      if (!services.config.dataEncryptionKeys) return { ok: false, reason: 'needs DATA_ENCRYPTION_KEYS' };
      return { ok: true };
    },
    registerTools(server, services, principal) {
      // Anonymous callers hold no scope, so they see no gateway tool.
      const context = callerContext(services, principal);
      if (hasScope(principal, SCOPES.mcpDiscover)) {
        registerDiscoveryTools(server, principal, context);
        registerDiagnoseTool(server, principal, context);
      }
      if (hasScope(principal, SCOPES.mcpInvoke)) registerCallTool(server, principal, context);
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
      return gatewayContentSource(principal, callerContext(services, principal));
    },
    scopeChallenge: gatewayScopeChallenge,
    registerRoutes(app, services) {
      registerGatewayRoutes(app, services, load);
    },
    purgeExpired(db) {
      return purgeExpiredGatewayData(db, { now: (options.now ?? Date.now)(), auditRetentionDays });
    },
    async runScheduled(services, maintenance = {}) {
      const { purgeAuditRounds, purgeCounterRounds, eventDeliveryLimit, eventPurge, ...runOptions } = maintenance;
      const auditRounds = purgeRounds('purgeAuditRounds', purgeAuditRounds, SCHEDULED_PURGE_AUDIT_ROUNDS);
      const counterRounds = purgeRounds('purgeCounterRounds', purgeCounterRounds, SCHEDULED_PURGE_COUNTER_ROUNDS);
      const result: GatewayMaintenanceResult = {
        refresh: null,
        purge: null,
        events: null,
        serviceTenantsPurged: null,
        failed: [],
      };
      const { db } = services;
      if (!db) return result;
      const now = runOptions.now ?? (options.now ?? Date.now)();
      // Purge first, bounded to a few statements, so retention never depends on the refresh
      // fitting the invocation's budget; a backlog continues on the next run.
      try {
        result.purge = await purgeExpiredGatewayData(db, {
          now,
          auditRetentionDays,
          auditRounds,
          counterRounds,
        });
      } catch (error) {
        console.error('scheduled gateway purge failed', error instanceof Error ? error.name : 'unknown');
        result.failed.push('purge');
      }
      const ready = services.config.enabledModules.includes(module.id) && module.available(services).ok;
      if (ready) {
        // Before the refresh, so a deleted tenant's connections are never refreshed in the same run.
        // A run that worked on an idle tenant (or failed partway) refreshes one connection fewer.
        let tenantWork = false;
        const refreshLimit = runOptions.limit ?? services.config.scheduledRefreshLimit;
        try {
          await ensureSchema(db);
          const purged = await purgeIdleServiceTenants(await load(services), schedulerPrincipal, now);
          result.serviceTenantsPurged = purged.purged;
          tenantWork = purged.worked;
        } catch (error) {
          console.error('scheduled service tenant purge failed', error instanceof Error ? error.name : 'unknown');
          result.failed.push('service_tenants');
          tenantWork = true;
        }
        try {
          await ensureSchema(db);
          result.refresh = await refreshStaleCatalogs(await load(services), {
            ...runOptions,
            limit: tenantWork ? refreshLimitAfterTenantWork(refreshLimit) : refreshLimit,
            now,
          });
        } catch (error) {
          console.error('scheduled catalog refresh failed', error instanceof Error ? error.name : 'unknown');
          result.failed.push('refresh');
        }
        // After the refresh, so events it committed (tool drift, a lost upstream) go out in this run;
        // requests deliver their own events right after committing them.
        if (services.config.eventsEnabled) {
          try {
            await ensureSchema(db);
            const events = (await load(services)).events;
            if (events) {
              const limit =
                eventDeliveryLimit ??
                eventLimitAfterWork({
                  tenantWork,
                  refreshed: result.refresh?.selected ?? 0,
                  refreshLimit: refreshLimit ?? SCHEDULED_REFRESH_DEFAULTS.limit,
                });
              result.events = await events.deliverDue({ now, limit, purge: eventPurge ?? 'rotate' });
            }
          } catch (error) {
            console.error('scheduled event delivery failed', error instanceof Error ? error.name : 'unknown');
            result.failed.push('events');
          }
        }
      }
      return result;
    },
  };
  return module;
}

/** The gateway module with production defaults (global fetch behind the SSRF guard). */
export const gatewayModule: GatewayModuleWithMaintenance = createGatewayModule();
