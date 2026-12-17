import { MAX_ARTIFACT_BYTES_PER_OWNER, MAX_ARTIFACTS_PER_OWNER } from '../../artifacts/artifact-service.js';
import {
  APPROVAL_WAIT_ALERT_MS,
  ARTIFACT_QUOTA_WARNING_RATIO,
  AUTH_EXPIRY_WARNING_MS,
  EXPORTER_OBSERVATION_FRESH_MS,
  FAILURE_LOOKBACK_MS,
  type IncidentResolution,
  type IncidentRule,
  type IncidentSeverity,
  type OwnerSignal,
  type OwnerSignalName,
  REFRESH_STALE_ALERT_MS,
  type ResourceType,
  type SignalStatus,
} from '../../observability/attention-views.js';
import { AUDIT_COLUMNS, type AuditRow, auditRecord, type DiagnosticRecord } from '../../observability/envelope.js';
import { ownerScope } from '../../store/owner-scope.js';
import type { SqlDatabase } from '../../store/sql.js';
import { JOB_LEASE_MS, JOB_START_GRACE_MS } from '../../tasks/job-runner.js';
import { OTLP_SIGNALS, type OtlpSignal, type SignalHealth } from '../../telemetry/otlp-exporter.js';
import type { UpstreamConnection } from '../../upstream/connection-model.js';
import type { OAuthGrantDescription } from '../../upstream/oauth-grant.js';
import {
  API_ERROR_RATE_ALERT_PERCENT,
  API_LATENCY_ALERT_MS,
  type ApiAlertThresholds,
  apiVaultSource,
} from './api-vault-alerts.js';
import { diagnosticHint } from './connection-health.js';
import { type MonitoringDeps, monitoringSource } from './monitoring-signals.js';

/**
 * The passive signals behind the functional health snapshot and the Attention Inbox. Every read is
 * bounded and filtered by the owner, uses state the gateway already records, never contacts an
 * upstream and never calls a tool. A read that fails leaves its signal `unknown`, never healthy.
 */

/** Where a rule's condition is read from; a source that could not be read leaves its incidents alone. */
export type SignalSource =
  | 'connections'
  | 'auth'
  | 'catalog'
  | 'approvals'
  | 'jobs'
  | 'events'
  | 'artifacts'
  | 'rateLimits'
  | 'exporter'
  | 'monitoring'
  | 'apiVault';

export const RULE_SOURCE: Record<IncidentRule, SignalSource> = {
  connection_failure: 'connections',
  auth_stale: 'connections',
  auth_expiring: 'auth',
  schema_drift: 'catalog',
  approval_waiting: 'approvals',
  job_stuck: 'jobs',
  job_failed: 'jobs',
  event_delivery_failure: 'events',
  artifact_quota: 'artifacts',
  rate_limited: 'rateLimits',
  exporter_failure: 'exporter',
  breaking_change: 'monitoring',
  api_error_rate: 'apiVault',
  api_latency: 'apiVault',
};

export type Fact = string | number | boolean | null;

export interface NextStep {
  description: string;
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE' | null;
  path: string | null;
  tool: string | null;
}

export interface Evidence {
  auditIds: string[];
  traceId: string | null;
  logSearch: Record<string, string>;
}

/** A condition that holds now; it becomes (or keeps) one incident, keyed by rule and resource. */
export interface Finding {
  rule: IncidentRule;
  severity: IncidentSeverity;
  resourceType: ResourceType;
  resourceId: string;
  resourceName: string | null;
  title: string;
  summary: string;
  facts: Record<string, Fact>;
  nextStep: NextStep;
  /** Which of the owner's recent failure records relate to it, and how to search for more. */
  related: (record: DiagnosticRecord) => boolean;
  logSearch: Record<string, string>;
  /**
   * When the condition was last observed, for a source whose observation can be older than what an
   * incident already records (export health kept per process): an observation no newer than the
   * incident's resolution does not re-open it.
   */
  observedAt?: number;
  /** How many items stand behind the finding (failed jobs, refused requests, ...), on rules that count them. */
  samples?: number;
}

/**
 * What one source observed: `observed` (its findings are the whole truth for its rules),
 * `disabled` (its feature is off, so its incidents are closed as such) or `unknown` (its read
 * failed). `unobserved` lists fingerprints whose own state could not be read this time.
 */
export interface SourceResult {
  state: 'observed' | 'disabled' | 'unknown';
  findings: Finding[];
  unobserved?: string[];
  /**
   * When each fingerprint was last observed clear, for a source whose findings carry `observedAt`:
   * an incident recovers only on a clear observation newer than the condition it records.
   */
  clearedAt?: Record<string, number>;
}

export interface SignalReadDeps {
  db: SqlDatabase;
  connections: {
    list(owner: string): Promise<UpstreamConnection[]>;
    oauthGrantSummaries(owner: string): Promise<{ connectionId: string; grant: OAuthGrantDescription | null }[]>;
  };
  eventsEnabled: boolean;
  artifacts: { usage(scope: ReturnType<typeof ownerScope>): Promise<{ count: number; bytes: number }> } | undefined;
  exporter: { health(): Record<OtlpSignal, SignalHealth> } | undefined;
  /** Whether the instance configures OTLP export at all. */
  exporterConfigured: boolean;
  /** Connection monitoring (`GATEWAY_MONITORING_ENABLED`); absent when it is off. */
  monitoring?: MonitoringDeps | undefined;
  /** Whether API Vault is on (`API_VAULT_ENABLED`), so its error rate and latency rules apply. */
  apiVault?: boolean | undefined;
}

/** The owner's thresholds of the rules that have one, in milliseconds or as a ratio. */
export interface SignalThresholds extends ApiAlertThresholds {
  approvalWaitMs: number;
  authExpiryMs: number;
  artifactQuotaRatio: number;
}

export const DEFAULT_THRESHOLDS: SignalThresholds = {
  approvalWaitMs: APPROVAL_WAIT_ALERT_MS,
  authExpiryMs: AUTH_EXPIRY_WARNING_MS,
  artifactQuotaRatio: ARTIFACT_QUOTA_WARNING_RATIO,
  apiErrorRatePercent: API_ERROR_RATE_ALERT_PERCENT,
  apiLatencyP95Ms: API_LATENCY_ALERT_MS,
};

/** A duration in words, for gateway-written reasons: `5 minutes`, `1 hour`, `2 days`. */
export function durationText(ms: number): string {
  const unit = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
  if (ms % 86_400_000 === 0) return unit(ms / 86_400_000, 'day');
  if (ms % 3_600_000 === 0) return unit(ms / 3_600_000, 'hour');
  return unit(Math.max(1, Math.round(ms / 60_000)), 'minute');
}

/** The fingerprint of a finding: unique per owner, rule and resource. */
export const fingerprintOf = (finding: Pick<Finding, 'rule' | 'resourceType' | 'resourceId'>) =>
  `${finding.rule}/${finding.resourceType}/${finding.resourceId}`;

const iso = (ms: number) => new Date(ms).toISOString();
const isoOrNull = (ms: number | null | undefined) => (ms === null || ms === undefined ? null : iso(ms));
/** Rounded down to the minute: gateway-wide times never show when another owner's request ran. */
export const minuteIso = (ms: number | null) => (ms === null ? null : iso(ms - (ms % 60_000)));

export function ownerSignal(
  status: SignalStatus,
  reason: string,
  observedAt: number | null,
  count: number | null = null,
): OwnerSignal {
  return { status, observedAt: isoOrNull(observedAt), reason, count };
}

const unknownSignal = (reason: string) => ownerSignal('unknown', reason, null);
const UNREADABLE = 'The state behind this signal could not be read; try again shortly';

/** Runs a read, turning a failure into null so the caller reports the signal as unknown. */
async function attempt<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch {
    return null;
  }
}

const max = (values: (number | null)[]) =>
  values.reduce<number | null>(
    (best, value) => (value !== null && (best === null || value > best) ? value : best),
    null,
  );

const connectionRoute = (id: string) => `/api/v1/connections/${id}`;

/** The read-only next step of a connection incident: its health view, naming the fix the hint gives. */
function connectionStep(connection: UpstreamConnection): NextStep {
  return {
    description:
      diagnosticHint(connection) ??
      `Read the connection health, then run POST ${connectionRoute(connection.id)}/test to check it again`,
    method: 'GET',
    path: `${connectionRoute(connection.id)}/health`,
    tool: 'mcp_diagnose',
  };
}

const byConnection = (id: string) => (record: DiagnosticRecord) => record.correlation.connectionId === id;

interface RefreshRow {
  connection_id: string;
  stale_since: number | null;
  attempted_at: number | null;
  failures: number;
}

export interface CollectedSignals {
  signals: Record<OwnerSignalName, OwnerSignal>;
  sources: Record<SignalSource, SourceResult>;
  /** The owner's failure records of the lookback window, newest first, for evidence; empty when unreadable. */
  failures: DiagnosticRecord[];
  /**
   * Why an incident's resource stopped producing findings when the owner turned it off rather than
   * it recovering: `disabled` for a disabled connection, `resource_removed` for a deleted one, null
   * otherwise or when the connections could not be read.
   */
  retired: (resource: { resourceType: string; resourceId: string }) => IncidentResolution | null;
}

/** Reads every source for one owner. Each read is independent: one failing leaves only its own signals unknown. */
export async function collectSignals(
  deps: SignalReadDeps,
  owner: string,
  now: number,
  thresholds: SignalThresholds = DEFAULT_THRESHOLDS,
): Promise<CollectedSignals> {
  const { db } = deps;
  const signals = {} as Record<OwnerSignalName, OwnerSignal>;
  const sources = {} as Record<SignalSource, SourceResult>;

  // Connections, their catalog refresh state and auth: every connection of the owner (at most
  // MAX_CONNECTIONS_PER_OWNER), never its free-text error, which can quote the upstream.
  const list = await attempt(() => deps.connections.list(owner));
  const refresh = await attempt(async () => {
    const { results } = await db
      .prepare('SELECT connection_id, stale_since, attempted_at, failures FROM catalog_refresh_state WHERE owner = ?')
      .bind(owner)
      .all<RefreshRow>();
    return new Map(results.map((row) => [row.connection_id, row]));
  });
  const names = new Map((list ?? []).map((connection) => [connection.id, connection.name]));
  if (list === null) {
    signals.connections = unknownSignal(UNREADABLE);
    signals.catalogRefresh = unknownSignal(UNREADABLE);
    signals.auth = unknownSignal(UNREADABLE);
    sources.connections = { state: 'unknown', findings: [] };
    sources.auth = { state: 'unknown', findings: [] };
  } else {
    const enabled = list.filter((connection) => connection.enabled);
    const observedAt = max(enabled.flatMap((c) => [c.lastSuccessAt, c.lastErrorAt]));
    const findings: Finding[] = [];
    const unobserved: string[] = [];
    let failing = 0;
    let degraded = 0;
    let unread = 0;
    for (const connection of enabled) {
      const failures = refresh?.get(connection.id)?.failures ?? 0;
      const base = {
        resourceType: 'connection' as const,
        resourceId: connection.id,
        resourceName: connection.name,
        nextStep: connectionStep(connection),
        related: byConnection(connection.id),
        logSearch: { connectionId: connection.id, severity: 'error' },
      };
      const facts = {
        status: connection.status,
        lastErrorCode: connection.lastErrorCode,
        lastErrorAt: isoOrNull(connection.lastErrorAt),
        lastSuccessAt: isoOrNull(connection.lastSuccessAt),
      };
      if (connection.status === 'auth_required') {
        failing += 1;
        findings.push({
          ...base,
          rule: 'auth_stale',
          severity: 'error',
          title: `Connection ${connection.name} needs authorization`,
          summary:
            'The upstream rejected the stored credential, so calls through this connection fail until it is replaced or re-authorized.',
          facts,
        });
      } else if (connection.status === 'error') {
        failing += 1;
        findings.push({
          ...base,
          rule: 'connection_failure',
          severity: 'error',
          title: `Connection ${connection.name} is failing`,
          summary: `The last upstream operation failed${connection.lastErrorCode ? ` with ${connection.lastErrorCode}` : ''}.`,
          facts,
        });
      } else if (connection.status === 'pending') {
        degraded += 1;
      } else if (refresh === null) {
        // Its refresh failures could not be read: neither raised nor recovered this time.
        unread += 1;
        unobserved.push(
          fingerprintOf({ rule: 'connection_failure', resourceType: 'connection', resourceId: connection.id }),
        );
      } else if (failures > 0) {
        degraded += 1;
        findings.push({
          ...base,
          rule: 'connection_failure',
          severity: 'warning',
          title: `Catalog refresh of ${connection.name} keeps failing`,
          summary: 'The connection answers, but the scheduled refresh of its catalog failed on its last attempts.',
          facts: { ...facts, refreshFailures: failures },
          samples: failures,
        });
      }
    }
    if (list.length === 0) signals.connections = ownerSignal('disabled', 'You have no upstream connections', null, 0);
    else if (enabled.length === 0)
      signals.connections = ownerSignal('disabled', 'Every connection is disabled', null, 0);
    else if (failing > 0) {
      signals.connections = ownerSignal(
        'failing',
        'A connection is failing or needs authorization',
        observedAt,
        failing + degraded,
      );
    } else if (degraded > 0) {
      signals.connections = ownerSignal(
        'degraded',
        'A connection is unchecked or its catalog refresh is failing',
        observedAt,
        degraded,
      );
    } else if (unread > 0) {
      signals.connections = ownerSignal('unknown', 'The catalog refresh state could not be read', observedAt, unread);
    } else signals.connections = ownerSignal('healthy', 'Every enabled connection is connected', observedAt, 0);
    sources.connections = { state: 'observed', findings, unobserved };

    // The scheduled refresh: the gateway keeps no run log, so freshness is read from what each run
    // leaves on the owner's own connections.
    if (enabled.length === 0)
      signals.catalogRefresh = ownerSignal('disabled', 'No enabled connection to refresh', null, 0);
    else if (refresh === null) signals.catalogRefresh = unknownSignal(UNREADABLE);
    else {
      const states = enabled.map((connection) => refresh.get(connection.id));
      const lagging = states.filter(
        (state) => state?.stale_since != null && now - state.stale_since > REFRESH_STALE_ALERT_MS,
      ).length;
      const attempted = max(states.map((state) => state?.attempted_at ?? null));
      signals.catalogRefresh =
        lagging > 0
          ? ownerSignal(
              'degraded',
              'A catalog has waited more than an hour for the scheduled refresh',
              attempted,
              lagging,
            )
          : ownerSignal('healthy', 'No catalog is waiting long for the scheduled refresh', attempted, 0);
    }

    // OAuth grants that cannot renew themselves; a refreshable grant is renewed before it expires.
    const oauth = enabled.filter((connection) => connection.authType === 'oauth');
    if (enabled.length === 0) {
      signals.auth = ownerSignal('disabled', 'No enabled connection holds a credential', null, 0);
      sources.auth = { state: 'disabled', findings: [] };
    } else {
      const grants = oauth.length === 0 ? [] : await attempt(() => deps.connections.oauthGrantSummaries(owner));
      const stale = enabled.filter((connection) => connection.status === 'auth_required').length;
      if (grants === null) {
        signals.auth =
          stale > 0
            ? ownerSignal('failing', 'A connection needs authorization', now, stale)
            : unknownSignal(UNREADABLE);
        sources.auth = { state: 'unknown', findings: [] };
      } else {
        const authFindings: Finding[] = [];
        const unobserved: string[] = [];
        let expired = 0;
        let expiring = 0;
        let unreadable = 0;
        const byId = new Map(grants.map((entry) => [entry.connectionId, entry.grant]));
        for (const connection of oauth) {
          // A connection already reported as needing authorization is not reported twice.
          if (connection.status === 'auth_required') continue;
          const resource = {
            rule: 'auth_expiring' as const,
            resourceType: 'connection' as const,
            resourceId: connection.id,
          };
          if (!byId.has(connection.id)) continue;
          const grant = byId.get(connection.id) ?? null;
          if (grant === null) {
            unreadable += 1;
            unobserved.push(fingerprintOf(resource));
            continue;
          }
          if (grant.refreshable || grant.expiresAt === null || grant.expiresAt - now > thresholds.authExpiryMs)
            continue;
          const past = grant.expiresAt <= now;
          if (past) expired += 1;
          else expiring += 1;
          authFindings.push({
            ...resource,
            resourceName: connection.name,
            severity: past ? 'error' : 'warning',
            title: past
              ? `OAuth grant of ${connection.name} has expired`
              : `OAuth grant of ${connection.name} expires within ${durationText(thresholds.authExpiryMs)}`,
            summary: 'The authorization server issued no refresh token, so the gateway cannot renew this grant itself.',
            facts: { expiresAt: iso(grant.expiresAt), refreshable: false },
            nextStep: {
              description: `Re-authorize with POST ${connectionRoute(connection.id)}/oauth/start and open the returned URL`,
              method: 'POST',
              path: `${connectionRoute(connection.id)}/oauth/start`,
              tool: null,
            },
            related: byConnection(connection.id),
            logSearch: { connectionId: connection.id },
          });
        }
        if (stale + expired > 0) {
          signals.auth = ownerSignal('failing', 'A credential was rejected or has expired', now, stale + expired);
        } else if (expiring > 0) {
          signals.auth = ownerSignal(
            'degraded',
            `A grant that cannot renew itself expires within ${durationText(thresholds.authExpiryMs)}`,
            now,
            expiring,
          );
        } else if (unreadable > 0) {
          signals.auth = ownerSignal('unknown', 'A stored grant could not be read', now, unreadable);
        } else signals.auth = ownerSignal('healthy', 'No credential is rejected or about to expire', now, 0);
        sources.auth = { state: 'observed', findings: authFindings, unobserved };
      }
    }
  }

  // Schema drift: tools whose definition changed since you approved them wait in quarantine.
  const drift = await attempt(async () => {
    const { results } = await db
      .prepare(
        "SELECT connection_id, COUNT(*) AS n FROM catalog_tools WHERE owner = ? AND state = 'quarantined' GROUP BY connection_id",
      )
      .bind(owner)
      .all<{ connection_id: string; n: number }>();
    return results;
  });
  if (drift === null) {
    signals.catalog = unknownSignal(UNREADABLE);
    sources.catalog = { state: 'unknown', findings: [] };
  } else {
    const quarantined = drift.reduce((total, row) => total + row.n, 0);
    signals.catalog =
      quarantined > 0
        ? ownerSignal('degraded', 'Changed tools are quarantined until you review them', now, quarantined)
        : list !== null && list.length === 0
          ? ownerSignal('disabled', 'You have no upstream connections', null, 0)
          : ownerSignal('healthy', 'No tool is quarantined for a changed definition', now, 0);
    sources.catalog = {
      state: 'observed',
      findings: drift.map((row) => ({
        rule: 'schema_drift',
        severity: 'warning',
        resourceType: 'connection',
        resourceId: row.connection_id,
        resourceName: names.get(row.connection_id) ?? null,
        title: `Tools of ${names.get(row.connection_id) ?? 'a connection'} changed and are quarantined`,
        summary:
          'Their definitions differ from the ones you approved, so agents cannot call them until you review the change.',
        facts: { quarantinedTools: row.n },
        samples: row.n,
        nextStep: {
          description: `Review the changed tools with GET ${connectionRoute(row.connection_id)}/tools, then approve each fingerprint you reviewed with PATCH ${connectionRoute(row.connection_id)}/tools/{name}`,
          method: 'GET',
          path: `${connectionRoute(row.connection_id)}/tools`,
          tool: null,
        },
        related: byConnection(row.connection_id),
        logSearch: { connectionId: row.connection_id, errorCode: 'schema_drift' },
      })),
    };
  }

  // Approvals waiting for a person.
  const approvals = await attempt(() =>
    db
      .prepare(
        `SELECT COUNT(*) AS pending, COALESCE(SUM(CASE WHEN created_at <= ? THEN 1 ELSE 0 END), 0) AS waiting,
                MIN(created_at) AS oldest
           FROM approvals WHERE owner = ? AND status = 'pending' AND expires_at > ?`,
      )
      .bind(now - thresholds.approvalWaitMs, owner, now)
      .first<{ pending: number; waiting: number; oldest: number | null }>(),
  );
  if (approvals === null) {
    signals.approvals = unknownSignal(UNREADABLE);
    sources.approvals = { state: 'unknown', findings: [] };
  } else {
    const waiting = approvals?.waiting ?? 0;
    signals.approvals =
      waiting > 0
        ? ownerSignal(
            'degraded',
            `An approval request has waited more than ${durationText(thresholds.approvalWaitMs)}`,
            now,
            waiting,
          )
        : ownerSignal('healthy', 'No approval request is waiting long', now, 0);
    sources.approvals = {
      state: 'observed',
      findings:
        waiting > 0
          ? [
              {
                rule: 'approval_waiting',
                severity: 'warning',
                resourceType: 'approvals',
                resourceId: 'pending',
                resourceName: null,
                title: 'Approval requests are waiting for you',
                summary: `An agent asked for approval more than ${durationText(thresholds.approvalWaitMs)} ago; the request expires if nobody decides it.`,
                facts: { waiting, pending: approvals?.pending ?? 0, oldestAt: isoOrNull(approvals?.oldest) },
                samples: waiting,
                nextStep: {
                  description:
                    'List them with GET /api/v1/approvals?status=pending and decide each with POST /api/v1/approvals/{id}/decision from a client other than the one that asked',
                  method: 'GET',
                  path: '/api/v1/approvals?status=pending',
                  tool: null,
                },
                related: () => false,
                logSearch: { outcome: 'approval_required' },
              },
            ]
          : [],
    };
  }

  // Background jobs: a working job whose lease lapsed a whole lease ago (or that never started)
  // is stuck; failed ones of the lookback window are reported once, as a group.
  const stuck = `status = 'working' AND ((lease_until IS NOT NULL AND lease_until <= ?) OR (lease_until IS NULL AND created_at <= ?))`;
  const failed = `status = 'failed' AND updated_at >= ?`;
  const jobs = await attempt(() => {
    const stuckParams = [now - JOB_LEASE_MS, now - JOB_START_GRACE_MS - JOB_LEASE_MS];
    const since = now - FAILURE_LOOKBACK_MS;
    return db
      .prepare(
        `SELECT COALESCE(SUM(CASE WHEN ${stuck} THEN 1 ELSE 0 END), 0) AS stuck,
                MAX(CASE WHEN ${stuck} THEN id END) AS stuck_id,
                COALESCE(SUM(CASE WHEN ${failed} THEN 1 ELSE 0 END), 0) AS failed,
                MAX(CASE WHEN ${failed} THEN id END) AS failed_id
           FROM jobs WHERE owner = ? AND status IN ('working', 'failed')`,
      )
      .bind(...stuckParams, ...stuckParams, since, since, owner)
      .first<{ stuck: number; stuck_id: string | null; failed: number; failed_id: string | null }>();
  });
  if (jobs === null) {
    signals.jobs = unknownSignal(UNREADABLE);
    sources.jobs = { state: 'unknown', findings: [] };
  } else {
    const stuckCount = jobs?.stuck ?? 0;
    const failedCount = jobs?.failed ?? 0;
    signals.jobs =
      stuckCount > 0
        ? ownerSignal('failing', 'A background job stopped making progress', now, stuckCount)
        : failedCount > 0
          ? ownerSignal('degraded', 'A background job failed in the last 24 hours', now, failedCount)
          : ownerSignal('healthy', 'No background job is stuck or failed in the last 24 hours', now, 0);
    const jobFindings: Finding[] = [];
    const jobStep = (id: string): NextStep => ({
      description: `Inspect it with GET /api/v1/jobs/${id}; cancel a job that should not run with POST /api/v1/jobs/${id}/cancel`,
      method: 'GET',
      path: `/api/v1/jobs/${id}`,
      tool: null,
    });
    if (stuckCount > 0 && jobs?.stuck_id) {
      const sample = jobs.stuck_id;
      jobFindings.push({
        rule: 'job_stuck',
        severity: 'error',
        resourceType: 'jobs',
        resourceId: 'stuck',
        resourceName: null,
        title: 'A background job is stuck',
        summary: 'A job has held no live lease for longer than one lease; no runtime is working on it.',
        facts: { stuck: stuckCount, sampleJobId: sample },
        samples: stuckCount,
        nextStep: jobStep(sample),
        related: (record) => record.correlation.jobId === sample,
        logSearch: { action: 'gateway.job.*' },
      });
    }
    if (failedCount > 0 && jobs?.failed_id) {
      const sample = jobs.failed_id;
      jobFindings.push({
        rule: 'job_failed',
        severity: 'warning',
        resourceType: 'jobs',
        resourceId: 'failed',
        resourceName: null,
        title: 'Background jobs failed',
        summary: 'At least one background job failed in the last 24 hours.',
        facts: { failed: failedCount, sampleJobId: sample },
        samples: failedCount,
        nextStep: jobStep(sample),
        related: (record) => record.correlation.jobId === sample,
        logSearch: { action: 'gateway.job.*', severity: 'error' },
      });
    }
    sources.jobs = { state: 'observed', findings: jobFindings };
  }

  // MCP Events deliveries, through the owner's subscriptions (at most MAX_SUBSCRIPTIONS_PER_OWNER).
  if (!deps.eventsEnabled) {
    signals.events = ownerSignal('disabled', 'MCP Events are not enabled on this instance', null);
    sources.events = { state: 'disabled', findings: [] };
  } else {
    const deliveries = await attempt(async () => {
      const { results } = await db
        .prepare(
          `SELECT d.subscription_id AS id,
                  SUM(CASE WHEN d.status = 'dead' THEN 1 ELSE 0 END) AS dead,
                  SUM(CASE WHEN d.status = 'pending' THEN 1 ELSE 0 END) AS retrying,
                  MAX(d.last_error_code) AS code
             FROM event_subscriptions s JOIN event_deliveries d ON d.subscription_id = s.id
            WHERE s.owner = ? AND d.owner = ?
              AND ((d.status = 'dead' AND d.updated_at >= ?) OR (d.status = 'pending' AND d.attempts > 0))
            GROUP BY d.subscription_id`,
        )
        .bind(owner, owner, now - FAILURE_LOOKBACK_MS)
        .all<{ id: string; dead: number; retrying: number; code: string | null }>();
      return results;
    });
    if (deliveries === null) {
      signals.events = unknownSignal(UNREADABLE);
      sources.events = { state: 'unknown', findings: [] };
    } else {
      const dead = deliveries.filter((row) => row.dead > 0).length;
      signals.events =
        dead > 0
          ? ownerSignal('failing', 'Event deliveries were given up after their last attempt', now, dead)
          : deliveries.length > 0
            ? ownerSignal('degraded', 'Event deliveries are failing and being retried', now, deliveries.length)
            : ownerSignal('healthy', 'No event delivery is failing', now, 0);
      sources.events = {
        state: 'observed',
        findings: deliveries.map((row) => ({
          rule: 'event_delivery_failure',
          severity: row.dead > 0 ? 'error' : 'warning',
          resourceType: 'subscription',
          resourceId: row.id,
          resourceName: null,
          title: row.dead > 0 ? 'Event deliveries were dead-lettered' : 'Event deliveries are failing',
          summary:
            row.dead > 0
              ? 'Deliveries to this subscription failed every attempt and were given up in the last 24 hours.'
              : 'Deliveries to this subscription are failing and will be retried with backoff.',
          facts: { dead: row.dead, retrying: row.retrying, lastErrorCode: row.code },
          samples: row.dead + row.retrying,
          nextStep: {
            description: `Read the delivery diagnostics with GET /api/v1/events/subscriptions/${row.id}/deliveries, then check that the endpoint answers`,
            method: 'GET',
            path: `/api/v1/events/subscriptions/${row.id}/deliveries?status=${row.dead > 0 ? 'dead' : 'pending'}`,
            tool: null,
          },
          related: (record) => record.target === row.id,
          logSearch: { action: 'gateway.events.*' },
        })),
      };
    }
  }

  // Artifact storage quota.
  if (!deps.artifacts) {
    signals.artifacts = ownerSignal('disabled', 'Artifact storage is not served on this instance', null);
    sources.artifacts = { state: 'disabled', findings: [] };
  } else {
    const artifacts = deps.artifacts;
    const usage = await attempt(() => artifacts.usage(ownerScope(owner)));
    if (usage === null) {
      signals.artifacts = unknownSignal(UNREADABLE);
      sources.artifacts = { state: 'unknown', findings: [] };
    } else {
      const ratio = Math.max(usage.count / MAX_ARTIFACTS_PER_OWNER, usage.bytes / MAX_ARTIFACT_BYTES_PER_OWNER);
      const full = ratio >= 1;
      const near = ratio >= thresholds.artifactQuotaRatio;
      signals.artifacts = full
        ? ownerSignal('failing', 'Your artifact storage is full; new artifacts are refused', now, usage.count)
        : near
          ? ownerSignal('degraded', 'Your artifact storage is nearly full', now, usage.count)
          : ownerSignal('healthy', 'Your artifact storage has room', now, 0);
      sources.artifacts = {
        state: 'observed',
        findings: near
          ? [
              {
                rule: 'artifact_quota',
                severity: full ? 'error' : 'warning',
                resourceType: 'artifacts',
                resourceId: 'storage',
                resourceName: null,
                title: full ? 'Artifact storage is full' : 'Artifact storage is nearly full',
                summary: `You use ${Math.round(ratio * 100)}% of the artifact count or size you may store.`,
                facts: {
                  count: usage.count,
                  maxCount: MAX_ARTIFACTS_PER_OWNER,
                  bytes: usage.bytes,
                  maxBytes: MAX_ARTIFACT_BYTES_PER_OWNER,
                },
                nextStep: {
                  description:
                    'List them with GET /api/v1/artifacts and delete the ones you no longer need with DELETE /api/v1/artifacts/{id}; they also expire on their own',
                  method: 'GET',
                  path: '/api/v1/artifacts',
                  tool: null,
                },
                related: (record) => record.action.startsWith('gateway.artifact.'),
                logSearch: { action: 'gateway.artifact.*', severity: 'warning' },
              },
            ]
          : [],
      };
    }
  }

  // Rate limits refusing the owner in a window that has not ended yet.
  const limited = await attempt(async () => {
    const { results } = await db
      .prepare(
        `SELECT bucket, SUM(refused) AS refused, MAX(window_start + window_ms) AS resets_at
           FROM rate_limit_counters WHERE owner = ? AND refused > 0 AND window_start + window_ms > ?
          GROUP BY bucket`,
      )
      .bind(owner, now)
      .all<{ bucket: string; refused: number; resets_at: number }>();
    return results;
  });
  if (limited === null) {
    signals.rateLimits = unknownSignal(UNREADABLE);
    sources.rateLimits = { state: 'unknown', findings: [] };
  } else {
    signals.rateLimits =
      limited.length > 0
        ? ownerSignal('degraded', 'A rate limit is refusing your requests until its window ends', now, limited.length)
        : ownerSignal('healthy', 'No rate limit is refusing your requests', now, 0);
    sources.rateLimits = {
      state: 'observed',
      findings: limited.map((row) => ({
        rule: 'rate_limited',
        severity: 'warning',
        resourceType: 'rate_limit',
        resourceId: row.bucket,
        resourceName: row.bucket,
        title: `Rate limit ${row.bucket} is refusing requests`,
        summary: `Requests counted against ${row.bucket} are refused until ${iso(row.resets_at)}.`,
        facts: { bucket: row.bucket, refused: row.refused, resetsAt: iso(row.resets_at) },
        samples: row.refused,
        nextStep: {
          description: `Wait until ${iso(row.resets_at)} before retrying, and slow down the client that sends these requests`,
          method: 'GET',
          path: '/api/v1/observability/audit?errorCode=rate_limited',
          tool: 'observability_search_audit',
        },
        related: (record) => record.detail.bucket === row.bucket,
        logSearch: { errorCode: 'rate_limited' },
      })),
    };
  }

  sources.exporter = exporterSource(deps, now);

  // Breaking upstream changes (connection monitoring): one incident per connection covers its
  // quarantined drift too, so the connection's `schema_drift` is neither raised nor recovered while
  // a `breaking_change` holds for it.
  sources.monitoring = await monitoringSource(db, deps.monitoring, owner, list, now);
  if (sources.monitoring.findings.length > 0 && sources.catalog.state === 'observed') {
    const breaking = new Set(sources.monitoring.findings.map((finding) => finding.resourceId));
    const drift = (id: string) => fingerprintOf({ rule: 'schema_drift', resourceType: 'connection', resourceId: id });
    sources.catalog = {
      ...sources.catalog,
      findings: sources.catalog.findings.filter((finding) => !breaking.has(finding.resourceId)),
      unobserved: [...(sources.catalog.unobserved ?? []), ...[...breaking].map(drift)],
    };
  }

  // API Vault error rate and latency (ADR 0046): the owner's REST call history of the last hour.
  sources.apiVault = await apiVaultSource(db, deps.apiVault === true, owner, list, now, thresholds);

  // Evidence: the owner's latest failures of the lookback window, matched to findings in memory.
  const failures =
    (await attempt(async () => {
      const { results } = await db
        .prepare(
          `SELECT ${AUDIT_COLUMNS} FROM audit_events
            WHERE subject = ? AND at >= ? AND outcome IN ('error', 'denied')
            ORDER BY at DESC, id DESC LIMIT 200`,
        )
        .bind(owner, now - FAILURE_LOOKBACK_MS)
        .all<AuditRow>();
      return results.map(auditRecord);
    })) ?? [];

  const enabledById = list === null ? null : new Map(list.map((connection) => [connection.id, connection.enabled]));
  const retired = ({ resourceType, resourceId }: { resourceType: string; resourceId: string }) => {
    if (enabledById === null || resourceType !== 'connection') return null;
    const enabled = enabledById.get(resourceId);
    if (enabled === undefined) return 'resource_removed';
    return enabled ? null : 'disabled';
  };
  return { signals, sources, failures, retired };
}

/** The state of one exported signal in this process, or null when it has observed nothing yet. */
export function exporterSignalState(state: SignalHealth): 'failing' | 'degraded' | 'healthy' | null {
  if (state.dropping) return 'failing';
  if (state.lastFailureAt !== null && (state.lastSuccessAt === null || state.lastFailureAt > state.lastSuccessAt)) {
    return 'degraded';
  }
  return state.lastSuccessAt !== null ? 'healthy' : null;
}

/**
 * Export failures: the exporter is gateway-wide and kept in memory per process, so only a process
 * whose own latest export outcome is at most {@link EXPORTER_OBSERVATION_FRESH_MS} old opens, keeps
 * or recovers its incident; one that has exported nothing lately leaves it as it is. Each finding
 * and clear outcome carries its time, so a process holding an older outcome than the incident
 * records neither re-opens nor recovers it.
 */
function exporterSource(deps: SignalReadDeps, now: number): SourceResult {
  if (!deps.exporterConfigured) return { state: 'disabled', findings: [] };
  if (!deps.exporter) return { state: 'unknown', findings: [] };
  const health = deps.exporter.health();
  const findings: Finding[] = [];
  const unobserved: string[] = [];
  const clearedAt: Record<string, number> = {};
  for (const signal of OTLP_SIGNALS) {
    const state = health[signal];
    if (!state.enabled) continue;
    const resource = { rule: 'exporter_failure' as const, resourceType: 'exporter' as const, resourceId: signal };
    const status = exporterSignalState(state);
    const latest = max([state.lastSuccessAt, state.lastFailureAt, state.lastDropAt]);
    if (status === null || latest === null || now - latest > EXPORTER_OBSERVATION_FRESH_MS) {
      unobserved.push(fingerprintOf(resource));
      continue;
    }
    if (status === 'healthy') {
      clearedAt[fingerprintOf(resource)] = state.lastSuccessAt ?? latest;
      continue;
    }
    findings.push({
      ...resource,
      resourceName: signal,
      severity: status === 'failing' ? 'error' : 'warning',
      title: status === 'failing' ? `OTLP ${signal} export is losing data` : `OTLP ${signal} export is failing`,
      summary:
        'The collector did not accept the latest export. Local diagnostics keep working; export resumes on its own once the collector answers.',
      facts: { signal, failureClass: state.lastFailureClass, dropping: state.dropping },
      nextStep: {
        description:
          'Read the exporter status, then check the collector endpoint and its headers (OTEL_EXPORTER_OTLP_*) with the instance operator',
        method: 'GET',
        path: '/api/v1/observability/telemetry',
        tool: 'observability_get_telemetry_status',
      },
      related: () => false,
      logSearch: {},
      observedAt: max([state.lastFailureAt, status === 'failing' ? state.lastDropAt : null]) ?? latest,
    });
  }
  return { state: 'observed', findings, unobserved, clearedAt };
}
