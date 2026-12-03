import { type AuditPurgeResult, purgeAuditBefore } from '../../audit/audit.js';
import { hasScope, SCOPES } from '../../auth/scopes.js';
import { ensureSchema, type SqlDatabase } from '../../store/sql.js';
import type { GatewayModule, ModuleServices } from '../module.js';
import { contextLoader, type GatewayModuleOptions } from './context.js';
import {
  DAY_MS,
  DEFAULT_AUDIT_RETENTION_DAYS,
  MAX_AUDIT_RETENTION_DAYS,
  MIN_AUDIT_RETENTION_DAYS,
  PURGE_AUDIT_ROUNDS,
  PURGE_COUNTER_ROUNDS,
} from './limits.js';
import { registerCallTool } from './meta-call-tool.js';
import { registerDiscoveryTools } from './meta-discovery-tools.js';
import { purgeExpiredRateLimits } from './rate-limit.js';
import { registerGatewayRoutes } from './rest-routes.js';
import {
  refreshStaleCatalogs,
  type ScheduledRefreshOptions,
  type ScheduledRefreshResult,
} from './scheduled-refresh.js';

export { destinationPolicyFor, type GatewayContext, type GatewayModuleOptions } from './context.js';
export {
  API_MUTATIONS_PER_DAY,
  API_MUTATIONS_PER_MINUTE,
  DEFAULT_AUDIT_RETENTION_DAYS,
  MAX_CONNECTIONS_PER_OWNER,
  MAX_PENDING_APPROVALS_PER_OWNER,
  MAX_POLICIES_PER_OWNER,
  TOOL_CALLS_PER_DAY,
  TOOL_CALLS_PER_MINUTE,
} from './limits.js';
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

/** What one scheduled maintenance run did. A step that did not run, or failed, is null. */
export interface GatewayMaintenanceResult {
  refresh: ScheduledRefreshResult | null;
  purge: GatewayPurgeResult | null;
  /** Steps that failed; each was logged by error name only. */
  failed: ('refresh' | 'purge')[];
}

/** The gateway module plus the purge and the scheduled run bound to its configured retention and clock. */
export interface GatewayModuleWithMaintenance extends GatewayModule {
  purgeExpired(db: SqlDatabase): Promise<GatewayPurgeResult>;
  /**
   * One scheduled maintenance run for a runtime timer (the Workers cron trigger, or a Node
   * interval): purge expired audit events and rate limit counters whenever a database is bound,
   * then refresh due catalogs when the module is enabled and available on this instance, up to the
   * configured `SCHEDULED_REFRESH_LIMIT` unless `options.limit` overrides it. A failing step never
   * skips the other.
   */
  runScheduled(services: ModuleServices, options?: ScheduledRefreshOptions): Promise<GatewayMaintenanceResult>;
}

/**
 * MCP over MCP: meta-tools to discover and invoke tools of the caller's connected upstream MCP
 * servers under policy and single-use approvals, plus the `/api/v1` management API. Needs a
 * database and the `DATA_ENCRYPTION_KEYS` keyring.
 */
export function createGatewayModule(options: GatewayModuleOptions = {}): GatewayModuleWithMaintenance {
  const auditRetentionDays = resolveAuditRetentionDays(options.auditRetentionDays);
  const load = contextLoader(options);
  const module: GatewayModuleWithMaintenance = {
    id: 'gateway',
    description: 'MCP over MCP: policy-governed discovery and invocation of connected upstream MCP tools',
    scopes: [SCOPES.mcpDiscover, SCOPES.mcpInvoke, SCOPES.mcpManage],
    available(services) {
      if (!services.db) return { ok: false, reason: 'needs a database binding' };
      if (!services.config.dataEncryptionKeys) return { ok: false, reason: 'needs DATA_ENCRYPTION_KEYS' };
      return { ok: true };
    },
    registerTools(server, services, principal) {
      // Anonymous callers hold no scope, so they see no gateway tool.
      const context = () => load(services);
      if (hasScope(principal, SCOPES.mcpDiscover)) registerDiscoveryTools(server, principal, context);
      if (hasScope(principal, SCOPES.mcpInvoke)) registerCallTool(server, principal, context);
    },
    registerRoutes(app, services) {
      registerGatewayRoutes(app, services, load);
    },
    purgeExpired(db) {
      return purgeExpiredGatewayData(db, { now: (options.now ?? Date.now)(), auditRetentionDays });
    },
    async runScheduled(services, runOptions = {}) {
      const result: GatewayMaintenanceResult = { refresh: null, purge: null, failed: [] };
      const { db } = services;
      if (!db) return result;
      const now = runOptions.now ?? (options.now ?? Date.now)();
      // Purge first, bounded to a few statements, so retention never depends on the refresh
      // fitting the invocation's budget; a backlog continues on the next run.
      try {
        result.purge = await purgeExpiredGatewayData(db, {
          now,
          auditRetentionDays,
          auditRounds: SCHEDULED_PURGE_AUDIT_ROUNDS,
          counterRounds: SCHEDULED_PURGE_COUNTER_ROUNDS,
        });
      } catch (error) {
        console.error('scheduled gateway purge failed', error instanceof Error ? error.name : 'unknown');
        result.failed.push('purge');
      }
      if (services.config.enabledModules.includes(module.id) && module.available(services).ok) {
        try {
          await ensureSchema(db);
          result.refresh = await refreshStaleCatalogs(await load(services), {
            ...runOptions,
            limit: runOptions.limit ?? services.config.scheduledRefreshLimit,
            now,
          });
        } catch (error) {
          console.error('scheduled catalog refresh failed', error instanceof Error ? error.name : 'unknown');
          result.failed.push('refresh');
        }
      }
      return result;
    },
  };
  return module;
}

/** The gateway module with production defaults (global fetch behind the SSRF guard). */
export const gatewayModule: GatewayModuleWithMaintenance = createGatewayModule();
