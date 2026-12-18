import { createSyncStore } from '../../apivault/sync/sync-store.js';
import { AUTH_EXPIRY_WARNING_MS } from '../../observability/attention-views.js';
import { AUDIT_COLUMNS, type AuditRow, auditRecord } from '../../observability/envelope.js';
import type { UpstreamConnection } from '../../upstream/connection-model.js';
import type { OAuthGrantDescription } from '../../upstream/oauth-grant.js';
import { incidentIdFor } from './attention-inbox.js';
import { readRuleSettingRows, ruleSettingsOf } from './attention-settings.js';
import { fingerprintOf } from './attention-signals.js';
import { connectionHealth } from './connection-health.js';
import type { GatewayContext } from './context.js';
import {
  type AffectedProfile,
  type AffectedTool,
  affectedProfiles,
  affectedTool,
  changeIdOf,
  readBrokenTools,
  readOwnerProfiles,
  reviewLinks,
  SKILL_DEPENDENCIES,
} from './monitoring-impact.js';
import type { CredentialState, MonitoredCategory, MonitoredState } from './monitoring-states.js';
import { BUILTIN_DEFAULT_PROFILE } from './profile-store.js';

/**
 * The impact view of one connection (`GET /api/v1/connections/:id/impact`, ADR 0031): its monitored
 * health, the freshness of its catalog, the approved tools the upstream removed or redefined, the
 * exposure profiles and skills that depend on them, where to review the change and the inbox
 * incident that tracks it. Owner-scoped, bounded and secret-free: no credential, no upstream error
 * text, no tool description. Reading it never contacts the upstream, never calls a tool and changes
 * nothing; checking the upstream again is the separate `POST /connections/:id/test` (initialize
 * plus one `tools/list` page) or `/refresh`.
 */

const CATEGORY: Record<MonitoredState, MonitoredCategory> = {
  healthy: 'healthy',
  unchecked: 'unknown',
  unknown: 'unknown',
  unreachable: 'offline',
  auth_failed: 'failing',
  credential_expired: 'failing',
  credential_expiring: 'warning',
  service_failed: 'failing',
  disabled: 'disabled',
};

/** Error codes that mean the credential or its authorization, not the service, failed. */
const AUTH_CODES = new Set([
  'auth_required',
  'authorization_denied',
  'issuer_mismatch',
  'invalid_grant',
  'invalid_client',
  'unauthorized_client',
  'token_request_failed',
]);
/** Error codes that mean the upstream did not answer at all. */
const OFFLINE_CODES = new Set(['timeout', 'transport_error']);
/**
 * Error codes that say nothing about the upstream: another runtime held the connection's OAuth
 * renewal lease (nothing was sent), or the gateway's own request was cancelled.
 */
const TRANSIENT_CODES = new Set(['renewal_busy', 'cancelled']);

/** Classify a connection's recorded state; `now` and the expiry threshold decide grant expiry. */
export function monitoredState(
  connection: Pick<
    UpstreamConnection,
    'enabled' | 'status' | 'lastErrorCode' | 'lastSuccessAt' | 'lastErrorAt' | 'authType'
  >,
  grant: OAuthGrantDescription | null,
  now: number,
  expiryWarningMs: number,
): { state: MonitoredState; credential: CredentialState } {
  const credential: CredentialState =
    connection.status === 'auth_required'
      ? 'rejected'
      : connection.authType !== 'oauth'
        ? connection.authType === 'none'
          ? 'none'
          : 'valid'
        : grant === null
          ? 'unknown'
          : grant.expiresAt !== null && !grant.refreshable && grant.expiresAt <= now
            ? 'expired'
            : grant.expiresAt !== null && !grant.refreshable && grant.expiresAt - now <= expiryWarningMs
              ? 'expiring'
              : 'valid';
  if (!connection.enabled) return { state: 'disabled', credential };
  if (connection.status === 'auth_required') return { state: 'auth_failed', credential };
  if (connection.status === 'error') {
    const code = connection.lastErrorCode ?? '';
    if (AUTH_CODES.has(code)) return { state: 'auth_failed', credential };
    if (OFFLINE_CODES.has(code)) return { state: 'unreachable', credential };
    if (TRANSIENT_CODES.has(code)) return { state: 'unknown', credential };
    return { state: 'service_failed', credential };
  }
  if (connection.status === 'pending') {
    const never = connection.lastSuccessAt === null && connection.lastErrorAt === null;
    return { state: never ? 'unchecked' : 'unknown', credential };
  }
  if (credential === 'expired') return { state: 'credential_expired', credential };
  if (credential === 'expiring') return { state: 'credential_expiring', credential };
  return { state: 'healthy', credential };
}

interface RefreshRow {
  stale_since: number | null;
  attempted_at: number | null;
  failures: number;
}

export interface ConnectionImpact {
  connectionId: string;
  checkedAt: number;
  health: {
    state: MonitoredState;
    category: MonitoredCategory;
    status: UpstreamConnection['status'];
    lastErrorCode: string | null;
    lastSuccessAt: number | null;
    lastErrorAt: number | null;
    credential: { type: UpstreamConnection['authType']; state: CredentialState; expiresAt: number | null };
  };
  catalog: {
    stale: boolean;
    staleSince: number | null;
    lastRefreshedAt: number | null;
    lastAttemptAt: number | null;
    refreshFailures: number;
  };
  change: {
    id: string | null;
    removed: number;
    changed: number;
    tools: AffectedTool[];
    truncated: boolean;
  };
  profiles: AffectedProfile[];
  skills: typeof SKILL_DEPENDENCIES;
  review: ReturnType<typeof reviewLinks>;
  /** `path` only with `OBSERVABILITY_ENABLED`, which serves the incident routes. */
  incident: { id: string; status: string; path?: string } | null;
  /** Pending sync proposals (ADR 0045), with `API_VAULT_SYNC_ENABLED` and a REST connection only. */
  sync: { pending: number; latestProposalId: string | null; latestAt: number | null; path: string } | null;
  /**
   * The latest failed calls of the affected tools (ADR 0046), each with its trace id, so the change
   * leads to the calls it broke; empty when no tool is affected.
   */
  recentFailures: RecentFailure[];
}

/** One failed call of an affected tool: ids and a gateway error code, never its arguments. */
export interface RecentFailure {
  tool: string;
  at: number;
  errorCode: string | null;
  invocationId: string | null;
  traceId: string | null;
  /** The call chain view of its trace id, with `OBSERVABILITY_ENABLED` and a REST collection. */
  chainPath: string | null;
}

/** How far back, and how many, failed calls of affected tools the impact view lists. */
export const RECENT_FAILURE_WINDOW_MS = 24 * 60 * 60_000;
export const MAX_RECENT_FAILURES = 10;

/**
 * The owner's latest failed calls of `tools` on the connection: one query on the owner's audit
 * records of the window (the `(subject, at)` index), never more than the bounded tool list.
 */
async function recentFailures(
  gateway: GatewayContext,
  connection: UpstreamConnection,
  tools: readonly string[],
  now: number,
): Promise<RecentFailure[]> {
  if (tools.length === 0) return [];
  const targets = tools.map((tool) => `${connection.id}/${tool}`);
  const { results } = await gateway.db
    .prepare(
      `SELECT ${AUDIT_COLUMNS} FROM audit_events
        WHERE subject = ? AND at >= ? AND action = 'gateway.tool.invoke' AND outcome = 'error'
          AND target IN (${targets.map(() => '?').join(', ')})
        ORDER BY at DESC, id DESC LIMIT ?`,
    )
    .bind(connection.owner, now - RECENT_FAILURE_WINDOW_MS, ...targets, MAX_RECENT_FAILURES)
    .all<AuditRow>();
  const chains = gateway.config.observabilityEnabled && gateway.config.apiVaultEnabled && connection.kind === 'rest';
  return results.map((row) => {
    const record = auditRecord(row);
    const traceId = record.correlation.traceId;
    return {
      tool: (row.target ?? '').slice(connection.id.length + 1),
      at: row.at,
      errorCode: record.errorCode,
      invocationId: record.correlation.invocationId,
      traceId,
      chainPath: chains && traceId ? `/api/v1/observability/api-vault/chains/${traceId}` : null,
    };
  });
}

export async function connectionImpact(
  gateway: GatewayContext,
  connection: UpstreamConnection,
): Promise<ConnectionImpact> {
  const { db } = gateway;
  const owner = connection.owner;
  const now = gateway.now();
  const health = await connectionHealth(gateway, connection);
  let expiryWarningMs = AUTH_EXPIRY_WARNING_MS;
  try {
    const threshold = ruleSettingsOf(await readRuleSettingRows(db, owner)).auth_expiring.threshold;
    if (threshold !== null) expiryWarningMs = threshold * 3_600_000;
  } catch {
    // The default threshold applies when the owner's settings cannot be read.
  }
  const { state, credential } = monitoredState(connection, health.auth.oauth ?? null, now, expiryWarningMs);
  const refresh = await db
    .prepare(
      'SELECT stale_since, attempted_at, failures FROM catalog_refresh_state WHERE owner = ? AND connection_id = ?',
    )
    .bind(owner, connection.id)
    .first<RefreshRow>();
  const broken = await readBrokenTools(db, owner, connection.id);
  const tools = broken.rows.map(affectedTool);
  const profiles = affectedProfiles(
    await readOwnerProfiles(gateway.profiles, owner),
    BUILTIN_DEFAULT_PROFILE,
    connection.id,
    tools.map((tool) => tool.name),
  );
  const incidentId = await incidentIdFor(
    owner,
    fingerprintOf({ rule: 'breaking_change', resourceType: 'connection', resourceId: connection.id }),
  );
  const incident = await db
    .prepare('SELECT id, status FROM attention_incidents WHERE owner = ? AND id = ?')
    .bind(owner, incidentId)
    .first<{ id: string; status: string }>();
  const sync =
    gateway.config.apiVaultSyncEnabled && connection.kind === 'rest'
      ? await createSyncStore(db, gateway.now).pendingSummary(owner, connection.id)
      : null;
  return {
    connectionId: connection.id,
    checkedAt: now,
    health: {
      state,
      category: CATEGORY[state],
      status: connection.status,
      lastErrorCode: connection.lastErrorCode,
      lastSuccessAt: connection.lastSuccessAt,
      lastErrorAt: connection.lastErrorAt,
      credential: { type: connection.authType, state: credential, expiresAt: health.auth.oauth?.expiresAt ?? null },
    },
    catalog: {
      stale: refresh?.stale_since != null,
      staleSince: refresh?.stale_since ?? null,
      lastRefreshedAt: connection.lastRefreshedAt,
      lastAttemptAt: refresh?.attempted_at ?? null,
      refreshFailures: refresh?.failures ?? 0,
    },
    change: {
      id: await changeIdOf(broken.rows),
      removed: tools.filter((tool) => tool.change === 'removed').length,
      changed: tools.filter((tool) => tool.change === 'changed').length,
      tools,
      truncated: broken.truncated,
    },
    profiles,
    skills: SKILL_DEPENDENCIES,
    review: reviewLinks(connection.id),
    // The incident routes exist only with observability on; without it no path is offered.
    incident: incident
      ? {
          id: incident.id,
          status: incident.status,
          ...(gateway.config.observabilityEnabled ? { path: `/api/v1/observability/incidents/${incident.id}` } : {}),
        }
      : null,
    sync: sync
      ? {
          pending: sync.pending,
          latestProposalId: sync.latestId,
          latestAt: sync.latestAt,
          path: `/api/v1/connections/${connection.id}/sync/proposals`,
        }
      : null,
    recentFailures: await recentFailures(
      gateway,
      connection,
      tools.map((tool) => tool.name),
      now,
    ),
  };
}
