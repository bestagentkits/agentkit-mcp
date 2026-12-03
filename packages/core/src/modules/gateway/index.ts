import { type AuditPurgeResult, purgeAuditBefore } from '../../audit/audit.js';
import { hasScope, SCOPES } from '../../auth/scopes.js';
import { ensureSchema, type SqlDatabase } from '../../store/sql.js';
import type { GatewayModule } from '../module.js';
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
import { registerDiagnoseTool } from './meta-diagnose-tool.js';
import { registerDiscoveryTools } from './meta-discovery-tools.js';
import { purgeExpiredRateLimits } from './rate-limit.js';
import { registerGatewayRoutes } from './rest-routes.js';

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
 * One run issues at most 2 schema-check queries, 2 × PURGE_AUDIT_ROUNDS audit deletes and
 * PURGE_COUNTER_ROUNDS counter deletes (37 by default), inside the 50-query D1 Free plan budget.
 * Idempotent; when `complete` is false a backlog may remain and the next run continues it.
 */
export async function purgeExpiredGatewayData(
  db: SqlDatabase,
  options: { now?: number; auditRetentionDays?: number } = {},
): Promise<GatewayPurgeResult> {
  const retentionDays = resolveAuditRetentionDays(options.auditRetentionDays);
  const now = options.now ?? Date.now();
  await ensureSchema(db);
  const audit = await purgeAuditBefore(db, now - retentionDays * DAY_MS, PURGE_AUDIT_ROUNDS);
  const counters = await purgeExpiredRateLimits(db, now, PURGE_COUNTER_ROUNDS);
  return { ...audit, rateLimitCountersDeleted: counters.deleted, complete: audit.complete && counters.complete };
}

/** The gateway module plus the purge bound to its configured retention and clock. */
export interface GatewayModuleWithMaintenance extends GatewayModule {
  purgeExpired(db: SqlDatabase): Promise<GatewayPurgeResult>;
}

/**
 * MCP over MCP: meta-tools to discover and invoke tools of the caller's connected upstream MCP
 * servers under policy and single-use approvals, plus the `/api/v1` management API. Needs a
 * database and the `DATA_ENCRYPTION_KEYS` keyring.
 */
export function createGatewayModule(options: GatewayModuleOptions = {}): GatewayModuleWithMaintenance {
  const auditRetentionDays = resolveAuditRetentionDays(options.auditRetentionDays);
  const load = contextLoader(options);
  return {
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
      if (hasScope(principal, SCOPES.mcpDiscover)) {
        registerDiscoveryTools(server, principal, context);
        registerDiagnoseTool(server, principal, context);
      }
      if (hasScope(principal, SCOPES.mcpInvoke)) registerCallTool(server, principal, context);
    },
    registerRoutes(app, services) {
      registerGatewayRoutes(app, services, load);
    },
    purgeExpired(db) {
      return purgeExpiredGatewayData(db, { now: (options.now ?? Date.now)(), auditRetentionDays });
    },
  };
}

/** The gateway module with production defaults (global fetch behind the SSRF guard). */
export const gatewayModule: GatewayModuleWithMaintenance = createGatewayModule();
