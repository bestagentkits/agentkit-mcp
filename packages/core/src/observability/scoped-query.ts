import { droppedAuditRecords } from '../audit/audit.js';
import type { SqlDatabase } from '../store/sql.js';
import type { OtlpSignal, SignalHealth } from '../telemetry/otlp-exporter.js';
import { DIAGNOSTICS_SCHEMA } from './envelope.js';
import { type AuditScope, type ObservabilityService, resolveWindow } from './query-service.js';
import {
  type OperatorHealth,
  type OperatorOverview,
  TENANT_RECENT_ERRORS,
  type TenantOverview,
  VIEW_ERROR_GROUPS,
} from './scoped-views.js';
import type { TraceStoreStats } from './trace-store.js';
import type { AuditPage, AuditSearchQuery, WindowQuery } from './views.js';

/**
 * The tenant and operator diagnostics views. Both read through the person view's query service
 * (`summarize`, `errors`, `searchAudit`) with an {@link AuditScope} instead of one owner, so they
 * share its windows, filters, redaction, cursors and bounds; only the scope and the few aggregates
 * the person's view has no counterpart for live here. Read only.
 */

/** An organization as its tenant view names it. */
export interface TenantOrg {
  id: string;
  name: string;
  disabled: boolean;
}

/**
 * The audit rows of an organization's tenant view: rows its grants produced (the `enterprise`
 * column names the organization) for people whose link to it is active now. The members are read by
 * a subquery, never bound as a list, so a 1,000-member organization costs the same three bound values
 * as a one-member one. A member who unlinks leaves the view, history included. A member's own
 * activity outside the organization carries no organization label and is never selected.
 */
export function tenantScope(orgId: string, admin: string): AuditScope {
  return {
    where: `subject IN (SELECT agentkit_subject FROM ema_links
                         WHERE org_id = ? AND status = 'active' AND agentkit_subject IS NOT NULL)
            AND enterprise >= ? AND enterprise < ?`,
    // `org:<id>/` up to `org:<id>0` (`0` sorts right after `/`): every label of this organization.
    params: [orgId, `org:${orgId}/`, `org:${orgId}0`],
    cursorOwner: `observability-tenant:${orgId}:${admin}`,
  };
}

/** Every audit row of the instance: the operator view's aggregates only, never served as records. */
export const INSTANCE_SCOPE: AuditScope = {
  where: '1 = 1',
  params: [],
  cursorOwner: 'observability-operator',
};

/** The organization `admin` registered, or null for one they did not (another admin's reads alike). */
export async function findTenantOrg(db: SqlDatabase, admin: string, orgId: string): Promise<TenantOrg | null> {
  const row = await db
    .prepare('SELECT id, name, disabled_at FROM ema_orgs WHERE id = ? AND owner = ?')
    .bind(orgId, admin)
    .first<{ id: string; name: string; disabled_at: number | null }>();
  return row ? { id: row.id, name: row.name, disabled: row.disabled_at !== null } : null;
}

export interface ScopedViewOptions {
  db: SqlDatabase;
  now: () => number;
  service: ObservabilityService;
  eventsEnabled: boolean;
  exporter?: { health(): Record<OtlpSignal, SignalHealth> } | undefined;
  localTraces?: { stats(): TraceStoreStats } | undefined;
  retentionDays: number;
  diagnosticRetentionDays: number;
}

const iso = (ms: number) => new Date(ms).toISOString();
const isoOrNull = (ms: number | null) => (ms === null ? null : iso(ms));

export function createScopedViews(options: ScopedViewOptions) {
  const { db, service } = options;

  async function connectionCounts() {
    const row = await db
      .prepare(
        `SELECT COUNT(*) AS total,
                COALESCE(SUM(CASE WHEN c.enabled = 0 THEN 1 ELSE 0 END), 0) AS disabled,
                COALESCE(SUM(CASE WHEN c.enabled = 1 AND c.status = 'connected' AND COALESCE(r.failures, 0) = 0
                                  THEN 1 ELSE 0 END), 0) AS healthy
           FROM upstream_connections c
           LEFT JOIN catalog_refresh_state r ON r.connection_id = c.id AND r.owner = c.owner`,
      )
      .first<{ total: number; disabled: number; healthy: number }>();
    const total = row?.total ?? 0;
    const disabled = row?.disabled ?? 0;
    const healthy = row?.healthy ?? 0;
    return { total, healthy, unhealthy: total - healthy - disabled, disabled };
  }

  return {
    async tenantOverview(org: TenantOrg, admin: string, input: WindowQuery): Promise<TenantOverview> {
      const scope = tenantScope(org.id, admin);
      const summary = await service.summarize(scope, input, TENANT_RECENT_ERRORS);
      const { groups } = await service.errors(scope, { ...input, limit: VIEW_ERROR_GROUPS });
      const { results } = await db
        .prepare('SELECT status, COUNT(*) AS n FROM ema_links WHERE org_id = ? GROUP BY status')
        .bind(org.id)
        .all<{ status: string; n: number }>();
      const links = (status: string) => results.find((row) => row.status === status)?.n ?? 0;
      return {
        ...summary.meta,
        organization: org,
        members: { active: links('active'), pending: links('pending') },
        outcomes: summary.outcomes,
        errors: groups.map(({ sampleId: _sampleId, ...group }) => group),
        recentErrors: summary.recentErrors,
      };
    },

    tenantAudit(org: TenantOrg, admin: string, input: AuditSearchQuery): Promise<AuditPage> {
      return service.searchAudit(tenantScope(org.id, admin), input);
    },

    async operatorOverview(input: WindowQuery): Promise<OperatorOverview> {
      const window = resolveWindow(input, options.now());
      const summary = await service.summarize(INSTANCE_SCOPE, input, 0);
      const { groups } = await service.errors(INSTANCE_SCOPE, { ...input, limit: VIEW_ERROR_GROUPS });
      const owners = await db
        .prepare(
          "SELECT COUNT(DISTINCT subject) AS n FROM audit_events WHERE at >= ? AND at < ? AND subject IS NOT NULL AND principal_kind IN ('user', 'delegated')",
        )
        .bind(window.since, window.until)
        .first<{ n: number }>();
      const pending = await db
        .prepare("SELECT COUNT(*) AS n FROM approvals WHERE status = 'pending' AND expires_at > ?")
        .bind(options.now())
        .first<{ n: number }>();
      const failedJobs = await db
        .prepare("SELECT COUNT(*) AS n FROM jobs WHERE status = 'failed' AND updated_at >= ? AND updated_at < ?")
        .bind(window.since, window.until)
        .first<{ n: number }>();
      let eventDeliveries: Record<string, number> | null = null;
      if (options.eventsEnabled) {
        const { results } = await db
          .prepare(
            'SELECT status, COUNT(*) AS n FROM event_deliveries WHERE updated_at >= ? AND updated_at < ? GROUP BY status',
          )
          .bind(window.since, window.until)
          .all<{ status: string; n: number }>();
        eventDeliveries = Object.fromEntries(results.map((row) => [row.status, row.n]));
      }
      return {
        ...summary.meta,
        outcomes: summary.outcomes,
        activeOwners: owners?.n ?? 0,
        errors: groups.map(({ sampleId: _sampleId, ...group }) => group),
        connections: await connectionCounts(),
        approvals: { pending: pending?.n ?? 0 },
        jobs: { failed: failedJobs?.n ?? 0 },
        eventDeliveries,
      };
    },

    async operatorHealth(): Promise<OperatorHealth> {
      const health = options.exporter?.health();
      const signal = (name: OtlpSignal): OperatorHealth['exporter']['traces'] => {
        const state = health?.[name];
        if (!state?.enabled) return null;
        return {
          scope: 'process',
          lastSuccessAt: isoOrNull(state.lastSuccessAt),
          lastFailureAt: isoOrNull(state.lastFailureAt),
          lastFailureClass: state.lastFailureClass,
          dropped: state.dropped,
          lastDropAt: isoOrNull(state.lastDropAt),
          dropping: state.dropping,
          queuePressure: state.queuePressure,
        };
      };
      const traces = options.localTraces?.stats();
      const dropped = droppedAuditRecords();
      return {
        schema: DIAGNOSTICS_SCHEMA,
        checkedAt: iso(options.now()),
        server: { status: 'ok' },
        recording: {
          scope: 'process',
          since: dropped.since,
          droppedSecurityRecords: dropped.security,
          droppedDiagnosticRecords: dropped.diagnostic,
          auditRetentionDays: options.retentionDays,
          diagnosticRetentionDays: options.diagnosticRetentionDays,
        },
        exporter: { traces: signal('traces'), metrics: signal('metrics'), logs: signal('logs') },
        localTraces: traces
          ? {
              scope: 'process',
              since: iso(traces.since),
              stored: traces.stored,
              sampledOut: traces.sampledOut,
              skipped: traces.skipped,
              failed: traces.failed,
              lastFailureAt: isoOrNull(traces.lastFailureAt),
            }
          : null,
        connections: await connectionCounts(),
      };
    },
  };
}

export type ScopedViews = ReturnType<typeof createScopedViews>;
