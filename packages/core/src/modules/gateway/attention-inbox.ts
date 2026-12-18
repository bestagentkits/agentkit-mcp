import { type AuditSink, droppedAuditRecords, recordWithChange } from '../../audit/audit.js';
import type { Principal } from '../../auth/verifier.js';
import { DEFAULT_EVENT_TTL_MS, deriveEventId, type EventWrite, eventStatements } from '../../events/index.js';
import type { OutboxEvent } from '../../events/outbox.js';
import {
  ALERT_NOTIFICATION_WINDOW_MS,
  type HealthSignal,
  type HealthSnapshot,
  INCIDENT_RESOLUTIONS,
  INCIDENT_RULES,
  INCIDENT_SEEN_REFRESH_MS,
  INCIDENT_SEVERITIES,
  type Incident,
  type IncidentPage,
  type IncidentQuery,
  type IncidentResolution,
  type IncidentRule,
  type IncidentStatus,
  type InstanceSignalName,
  MAX_ACTIVE_INCIDENTS,
  MAX_ALERT_NOTIFICATIONS_PER_HOUR,
  MAX_INCIDENT_WRITES,
  MAX_RESOLVED_INCIDENTS,
  OWNER_SIGNALS,
  type OwnerSignal,
  type OwnerSignalName,
  RESOLVED_INCIDENT_RETENTION_DAYS,
  RESOURCE_TYPES,
  SAMPLED_RULES,
  type SignalStatus,
} from '../../observability/attention-views.js';
import type { CursorCodec, IncidentCursorFilters, IncidentPageCursor } from '../../observability/cursor.js';
import { DIAGNOSTICS_SCHEMA } from '../../observability/envelope.js';
import { logFailure } from '../../observability/log-line.js';
import { ObservabilityQueryError } from '../../observability/query-service.js';
import type { TraceStoreStats } from '../../observability/trace-store.js';
import { DEFAULT_PAGE_SIZE } from '../../observability/views.js';
import { type BatchExtension, batchRows, type SqlDatabase, type SqlStatement, type SqlValue } from '../../store/sql.js';
import { OTLP_SIGNALS } from '../../telemetry/otlp-exporter.js';
import { type RuleSettings, readRuleSettingRows, ruleSettingsOf } from './attention-settings.js';
import {
  type CollectedSignals,
  collectSignals,
  DEFAULT_THRESHOLDS,
  type Evidence,
  exporterSignalState,
  type Fact,
  type Finding,
  fingerprintOf,
  minuteIso,
  type NextStep,
  RULE_SOURCE,
  type SignalReadDeps,
  type SignalThresholds,
} from './attention-signals.js';

/**
 * The Attention Inbox: owner-bound incidents raised from the passive signals of
 * {@link collectSignals}. The inbox is evaluated when its owner reads it or the health snapshot,
 * never on the scheduled path: a condition that holds opens (or re-opens) its one incident, a
 * condition that cleared resolves it as `recovered` (as `disabled` or `resource_removed` when the
 * owner disabled or deleted its connection), and nothing is retried, revealed or changed
 * beyond these rows. Each evaluation writes at most {@link MAX_INCIDENT_WRITES} rows, keeps at most
 * {@link MAX_ACTIVE_INCIDENTS} active and {@link MAX_RESOLVED_INCIDENTS} resolved incidents per
 * owner, and prunes resolved ones after {@link RESOLVED_INCIDENT_RETENTION_DAYS} days.
 */

const DAY_MS = 86_400_000;
/** Related audit records an incident links to. */
const EVIDENCE_RECORDS = 5;
/**
 * Fingerprints one pending-cleanup statement binds, with the owner: well within D1's 100 bound
 * parameters per statement, which a single statement over every stale row could exceed.
 */
const PENDING_DELETE_CHUNK = 49;
/** Rows one evaluation reads: every row the bounds allow, plus one evaluation's inserts. */
const ROWS_READ = MAX_ACTIVE_INCIDENTS + MAX_RESOLVED_INCIDENTS + MAX_INCIDENT_WRITES;
/** A trace store write failure this recent marks local trace recording degraded. */
const TRACE_FAILURE_WINDOW_MS = 60 * 60_000;

export interface IncidentRow {
  id: string;
  owner: string;
  fingerprint: string;
  rule: string;
  severity: string;
  resource_type: string;
  resource_id: string;
  status: string;
  detail: string;
  first_seen_at: number;
  last_seen_at: number;
  acknowledged_at: number | null;
  resolved_at: number | null;
  resolution: string | null;
  reopen_count: number;
  updated_at: number;
}

const COLUMNS =
  'id, owner, fingerprint, rule, severity, resource_type, resource_id, status, detail, first_seen_at, last_seen_at, acknowledged_at, resolved_at, resolution, reopen_count, updated_at';

/** What an incident row stores as JSON: gateway-written text, evidence and the next step. */
interface IncidentDetail {
  resourceName: string | null;
  title: string;
  summary: string;
  facts: Record<string, Fact>;
  evidence: Evidence;
  nextStep: NextStep;
  /** When the condition was last observed, for a source whose findings carry it; never shown. */
  observedAt?: number | null;
  /**
   * When the clear that resolved the incident was observed, for a source whose clear outcomes carry
   * it; a later finding re-opens the incident only when it is newer than this. Never shown.
   */
  clearedAt?: number | null;
}

const iso = (ms: number) => new Date(ms).toISOString();
const isoOrNull = (ms: number | null) => (ms === null ? null : iso(ms));
const isActive = (status: string) => status === 'open' || status === 'acknowledged';
const oneOf = <T extends string>(values: readonly T[], value: string, fallback: T): T =>
  (values as readonly string[]).includes(value) ? (value as T) : fallback;

function parseDetail(text: string): IncidentDetail {
  const empty: IncidentDetail = {
    resourceName: null,
    title: 'Incident',
    summary: '',
    facts: {},
    evidence: { auditIds: [], traceId: null, logSearch: {} },
    nextStep: { description: 'Read the health snapshot', method: 'GET', path: null, tool: null },
  };
  try {
    const parsed = JSON.parse(text) as Partial<IncidentDetail>;
    return { ...empty, ...parsed };
  } catch {
    return empty;
  }
}

/** One stored incident as the inbox answers it. */
export function incidentView(row: IncidentRow): Incident {
  const detail = parseDetail(row.detail);
  return {
    id: row.id,
    fingerprint: row.fingerprint,
    rule: oneOf(INCIDENT_RULES, row.rule, 'connection_failure'),
    severity: oneOf(INCIDENT_SEVERITIES, row.severity, 'warning'),
    status: oneOf(['open', 'acknowledged', 'resolved'] as const, row.status, 'open'),
    resource: {
      type: oneOf(RESOURCE_TYPES, row.resource_type, 'connection'),
      id: row.resource_id,
      name: detail.resourceName,
    },
    title: detail.title,
    summary: detail.summary,
    facts: detail.facts,
    evidence: detail.evidence,
    nextStep: detail.nextStep,
    firstSeenAt: iso(row.first_seen_at),
    lastSeenAt: iso(row.last_seen_at),
    acknowledgedAt: isoOrNull(row.acknowledged_at),
    resolvedAt: isoOrNull(row.resolved_at),
    resolution: row.resolution === null ? null : oneOf(INCIDENT_RESOLUTIONS, row.resolution, 'recovered'),
    reopenCount: row.reopen_count,
  };
}

/**
 * The id of the owner's incident for a fingerprint: derived, so two evaluations that insert the same
 * new incident concurrently agree on it, whichever insert wins. Formatted as a UUID (version 8).
 */
export async function incidentIdFor(owner: string, fingerprint: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(`attention-incident\n${owner}\n${fingerprint}`),
  );
  const bytes = new Uint8Array(digest).slice(0, 16);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x80;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function detailOf(finding: Finding, failures: CollectedSignals['failures']): IncidentDetail {
  const related = failures.filter(finding.related);
  return {
    ...(finding.observedAt === undefined ? {} : { observedAt: finding.observedAt }),
    resourceName: finding.resourceName,
    title: finding.title,
    summary: finding.summary,
    facts: finding.facts,
    evidence: {
      auditIds: related.slice(0, EVIDENCE_RECORDS).map((record) => record.id),
      traceId: related.map((record) => record.correlation.traceId).find((id) => id !== null) ?? null,
      logSearch: finding.logSearch,
    },
    nextStep: finding.nextStep,
  };
}

/** Whether a persisting condition changed in a way the owner should see now (evidence waits for the refresh). */
function changed(row: IncidentRow, finding: Finding): boolean {
  if (row.severity !== finding.severity) return true;
  const stored = parseDetail(row.detail);
  return (
    stored.title !== finding.title ||
    stored.resourceName !== finding.resourceName ||
    JSON.stringify(stored.facts) !== JSON.stringify(finding.facts)
  );
}

const SEVERITY_RANK: Record<string, number> = { error: 0, warning: 1, info: 2 };

/** An incident that opens or re-opens in this evaluation, for its `attention.incident.opened` event. */
interface Notice {
  incidentId: string;
  rule: IncidentRule;
  severity: string;
  resourceType: string;
  resourceId: string;
  reopenCount: number;
  /**
   * When the incident row was first seen: its generation. A pruned incident that returns keeps its
   * derived id but starts a new generation, so its event id never repeats an earlier one.
   */
  firstSeenAt: number;
}

interface Plan {
  statements: SqlStatement[];
  /** The rows as they will be once the statements commit. */
  after: IncidentRow[];
  truncated: boolean;
  /** Incidents this plan opens or re-opens whose rule notifies. */
  notices: Notice[];
}

/** What the owner's rule settings add to an evaluation. */
interface PlanContext {
  settings: RuleSettings;
  /** Since when each condition of a rule with a sustained window has held; null when unreadable. */
  pending: Map<string, number> | null;
}

/** The writes that bring the stored incidents in line with what was observed, bounded. */
function planWrites(
  db: SqlDatabase,
  owner: string,
  rows: IncidentRow[],
  collected: CollectedSignals,
  now: number,
  ids: Map<string, string>,
  context: PlanContext,
): Plan {
  const { settings, pending } = context;
  const byFingerprint = new Map(rows.map((row) => [row.fingerprint, row]));
  const desired = new Map<string, Finding>();
  for (const source of Object.values(collected.sources)) {
    for (const finding of source.findings) desired.set(fingerprintOf(finding), finding);
  }
  const unobserved = new Set(Object.values(collected.sources).flatMap((source) => source.unobserved ?? []));
  const after = new Map(rows.map((row) => [row.id, { ...row }]));
  const ops: { rank: number; statement: SqlStatement; extra?: SqlStatement[]; notice?: Notice; apply: () => void }[] =
    [];
  const pendingDone = new Set<string>();
  /** Whether a condition that holds may open (or re-open) its incident now, under the rule's settings. */
  const mayOpen = (fingerprint: string, finding: Finding, row: IncidentRow | undefined): boolean => {
    const rule = settings[finding.rule];
    if (rule.snoozedUntil !== null && rule.snoozedUntil > now) return false;
    if (row?.resolved_at != null && rule.cooldownMs > 0 && now - row.resolved_at < rule.cooldownMs) return false;
    if (rule.sustainMs === 0) return true;
    if (pending === null) return false;
    const since = pending.get(fingerprint);
    if (since === undefined) {
      pendingDone.add(fingerprint);
      ops.push({
        rank: 2,
        statement: db
          .prepare('INSERT INTO attention_pending (owner, fingerprint, since) VALUES (?, ?, ?) ON CONFLICT DO NOTHING')
          .bind(owner, fingerprint, now),
        apply: () => undefined,
      });
      return false;
    }
    pendingDone.add(fingerprint);
    return now - since >= rule.sustainMs;
  };
  const clearPending = (fingerprint: string): SqlStatement[] =>
    pending?.has(fingerprint)
      ? [db.prepare('DELETE FROM attention_pending WHERE owner = ? AND fingerprint = ?').bind(owner, fingerprint)]
      : [];
  const noticeOf = (id: string, finding: Finding, reopenCount: number, firstSeenAt: number): Notice | undefined =>
    settings[finding.rule].notify
      ? {
          incidentId: id,
          rule: finding.rule,
          severity: finding.severity,
          resourceType: finding.resourceType,
          resourceId: finding.resourceId,
          reopenCount,
          firstSeenAt,
        }
      : undefined;
  let active = rows.filter((row) => isActive(row.status)).length;

  // Conditions that cleared: only for rules whose source was read this time.
  for (const row of rows) {
    if (!isActive(row.status) || desired.has(row.fingerprint) || unobserved.has(row.fingerprint)) continue;
    const rule = (INCIDENT_RULES as readonly string[]).includes(row.rule) ? (row.rule as IncidentRule) : null;
    if (rule === null) continue;
    const source = collected.sources[RULE_SOURCE[rule]];
    if (source.state === 'unknown') continue;
    // A condition recorded with its time recovers only on a clear observation newer than it.
    const recorded = parseDetail(row.detail).observedAt;
    if (typeof recorded === 'number' && !((source.clearedAt?.[row.fingerprint] ?? -1) > recorded)) continue;
    const resolution: IncidentResolution =
      source.state === 'disabled'
        ? 'disabled'
        : (collected.retired({ resourceType: row.resource_type, resourceId: row.resource_id }) ?? 'recovered');
    // The time the clear was observed, kept so a later re-open compares with it, not with now.
    const clearedAt = source.clearedAt?.[row.fingerprint];
    const detail = clearedAt === undefined ? row.detail : JSON.stringify({ ...parseDetail(row.detail), clearedAt });
    // The active count is not lowered here: a recovery the write cap defers must not make room.
    ops.push({
      rank: 0,
      statement: db
        .prepare(
          `UPDATE attention_incidents SET status = 'resolved', resolution = ?, resolved_at = ?, detail = ?, updated_at = ?
            WHERE owner = ? AND id = ? AND status IN ('open', 'acknowledged')`,
        )
        .bind(resolution, now, detail, now, owner, row.id),
      apply: () => Object.assign(after.get(row.id) ?? {}, { status: 'resolved', resolution, resolved_at: now, detail }),
    });
  }

  // Conditions that hold, most severe first, so the active cap keeps the ones that matter most.
  let truncated = false;
  const holding = [...desired.entries()].sort(
    ([, a], [, b]) => (SEVERITY_RANK[a.severity] ?? 3) - (SEVERITY_RANK[b.severity] ?? 3),
  );
  for (const [fingerprint, finding] of holding) {
    const row = byFingerprint.get(fingerprint);
    // An observation older than what the incident already records (the condition, or the clear
    // that resolved it) changes nothing.
    if (row && finding.observedAt !== undefined) {
      const stored = parseDetail(row.detail);
      const recorded = row.status === 'resolved' ? (stored.clearedAt ?? row.resolved_at) : stored.observedAt;
      if (typeof recorded === 'number' && finding.observedAt <= recorded) continue;
    }
    const detail = JSON.stringify(detailOf(finding, collected.failures));
    if (!row || row.status === 'resolved') {
      if (!mayOpen(fingerprint, finding, row)) continue;
      if (active >= MAX_ACTIVE_INCIDENTS) {
        truncated = true;
        continue;
      }
      active += 1;
      if (!row) {
        const id = ids.get(fingerprint);
        if (id === undefined) continue;
        const inserted: IncidentRow = {
          id,
          owner,
          fingerprint,
          rule: finding.rule,
          severity: finding.severity,
          resource_type: finding.resourceType,
          resource_id: finding.resourceId,
          status: 'open',
          detail,
          first_seen_at: now,
          last_seen_at: now,
          acknowledged_at: null,
          resolved_at: null,
          resolution: null,
          reopen_count: 0,
          updated_at: now,
        };
        ops.push({
          rank: 2,
          statement: db
            .prepare(
              `INSERT INTO attention_incidents (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, NULL, NULL, NULL, 0, ?)
               ON CONFLICT (owner, fingerprint) DO NOTHING`,
            )
            .bind(
              id,
              owner,
              fingerprint,
              finding.rule,
              finding.severity,
              finding.resourceType,
              finding.resourceId,
              detail,
              now,
              now,
              now,
            ),
          extra: clearPending(fingerprint),
          ...withNotice(noticeOf(id, finding, 0, now)),
          apply: () => after.set(id, inserted),
        });
      } else {
        ops.push({
          rank: 1,
          statement: db
            .prepare(
              `UPDATE attention_incidents SET status = 'open', severity = ?, detail = ?, last_seen_at = ?,
                      acknowledged_at = NULL, resolved_at = NULL, resolution = NULL,
                      reopen_count = reopen_count + 1, updated_at = ?
                WHERE owner = ? AND id = ? AND status = 'resolved'`,
            )
            .bind(finding.severity, detail, now, now, owner, row.id),
          extra: clearPending(fingerprint),
          ...withNotice(noticeOf(row.id, finding, row.reopen_count + 1, row.first_seen_at)),
          apply: () =>
            Object.assign(after.get(row.id) ?? {}, {
              status: 'open',
              severity: finding.severity,
              detail,
              last_seen_at: now,
              acknowledged_at: null,
              resolved_at: null,
              resolution: null,
              reopen_count: row.reopen_count + 1,
            }),
        });
      }
      continue;
    }
    if (changed(row, finding) || now - row.last_seen_at >= INCIDENT_SEEN_REFRESH_MS) {
      ops.push({
        rank: 3,
        statement: db
          .prepare(
            `UPDATE attention_incidents SET severity = ?, detail = ?, last_seen_at = ?, updated_at = ?
              WHERE owner = ? AND id = ? AND status IN ('open', 'acknowledged')`,
          )
          .bind(finding.severity, detail, now, now, owner, row.id),
        apply: () => Object.assign(after.get(row.id) ?? {}, { severity: finding.severity, detail, last_seen_at: now }),
      });
    }
  }

  // Bounded: recoveries first, then re-opened and new incidents, then refreshes; the rest wait.
  const chosen = ops.sort((a, b) => a.rank - b.rank).slice(0, MAX_INCIDENT_WRITES);
  for (const op of chosen) op.apply();
  const statements = chosen.flatMap((op) => [op.statement, ...(op.extra ?? [])]);
  const notices = chosen.flatMap((op) => (op.notice ? [op.notice] : []));

  // Pending conditions that cleared (their source read this time) or whose rule no longer waits.
  if (pending !== null) {
    const stale = [...pending.keys()].filter((fingerprint) => {
      if (pendingDone.has(fingerprint) || unobserved.has(fingerprint)) return false;
      const finding = desired.get(fingerprint);
      if (finding)
        return settings[finding.rule].sustainMs === 0 || isActive(byFingerprint.get(fingerprint)?.status ?? '');
      const rule = INCIDENT_RULES.find((name) => fingerprint.startsWith(`${name}/`));
      return rule === undefined || collected.sources[RULE_SOURCE[rule]].state !== 'unknown';
    });
    for (let start = 0; start < stale.length; start += PENDING_DELETE_CHUNK) {
      const chunk = stale.slice(start, start + PENDING_DELETE_CHUNK);
      statements.push(
        db
          .prepare(
            `DELETE FROM attention_pending WHERE owner = ? AND fingerprint IN (${chunk.map(() => '?').join(', ')})`,
          )
          .bind(owner, ...chunk),
      );
    }
  }

  const resolved = [...after.values()].filter((row) => row.status === 'resolved');
  const cutoff = now - RESOLVED_INCIDENT_RETENTION_DAYS * DAY_MS;
  if (resolved.length > MAX_RESOLVED_INCIDENTS || resolved.some((row) => (row.resolved_at ?? now) < cutoff)) {
    statements.push(
      db
        .prepare(
          `DELETE FROM attention_incidents WHERE owner = ? AND status = 'resolved' AND (resolved_at < ? OR id NOT IN (
             SELECT id FROM attention_incidents WHERE owner = ? AND status = 'resolved'
              ORDER BY resolved_at DESC, id DESC LIMIT ?))`,
        )
        .bind(owner, cutoff, owner, MAX_RESOLVED_INCIDENTS),
    );
    const kept = new Set(
      resolved
        .filter((row) => (row.resolved_at ?? now) >= cutoff)
        .sort((a, b) => (b.resolved_at ?? 0) - (a.resolved_at ?? 0) || (a.id < b.id ? 1 : -1))
        .slice(0, MAX_RESOLVED_INCIDENTS)
        .map((row) => row.id),
    );
    for (const row of resolved) if (!kept.has(row.id)) after.delete(row.id);
  }
  return { statements, after: [...after.values()], truncated, notices };
}

const withNotice = (notice: Notice | undefined) => (notice ? { notice } : {});

export interface AttentionInboxOptions extends SignalReadDeps {
  now: () => number;
  /**
   * Records an `attention.incident.opened` event in the evaluation's batch and attempts its
   * deliveries after it commits; absent with MCP Events off, so nothing is ever sent.
   */
  outbox?: ((write: EventWrite) => BatchExtension) | undefined;
  cursors: CursorCodec<IncidentPageCursor>;
  /** The local trace recorder, whose write failures (never its volume) the instance section reports. */
  localTraces: { stats(): TraceStoreStats } | undefined;
}

/** The health snapshot and the Attention Inbox of one owner; every method filters by the owner. */
export interface AttentionInbox {
  /** Evaluate the inbox, then report liveness, readiness, the instance aggregate and the owner's signals. */
  snapshot(owner: string): Promise<HealthSnapshot>;
  /** The owner's incidents, most recently seen first; the first page evaluates the inbox before reading. */
  listIncidents(owner: string, query: IncidentQuery): Promise<IncidentPage>;
  /** One incident, or null when the owner has none with this id. */
  getIncident(owner: string, id: string): Promise<Incident | null>;
}

interface Evaluation {
  ready: boolean;
  collected: CollectedSignals | null;
  rows: IncidentRow[];
  truncated: boolean;
  unevaluated: IncidentRule[];
}

const STATUS_RANK: Record<SignalStatus, number> = { failing: 0, degraded: 1, unknown: 2, healthy: 3, disabled: 4 };

/** The worst of the signals that are not disabled; disabled only when every signal is. */
function worst(statuses: SignalStatus[]): SignalStatus {
  const relevant = statuses.filter((status) => status !== 'disabled');
  if (relevant.length === 0) return 'disabled';
  return relevant.reduce((a, b) => (STATUS_RANK[a] <= STATUS_RANK[b] ? a : b));
}

/** The signal thresholds of the owner's settings. */
function thresholdsOf(settings: RuleSettings): SignalThresholds {
  return {
    approvalWaitMs: (settings.approval_waiting.threshold ?? DEFAULT_THRESHOLDS.approvalWaitMs / 60_000) * 60_000,
    authExpiryMs: (settings.auth_expiring.threshold ?? DEFAULT_THRESHOLDS.authExpiryMs / 3_600_000) * 3_600_000,
    artifactQuotaRatio: (settings.artifact_quota.threshold ?? DEFAULT_THRESHOLDS.artifactQuotaRatio * 100) / 100,
    apiErrorRatePercent: settings.api_error_rate.threshold ?? DEFAULT_THRESHOLDS.apiErrorRatePercent,
    apiLatencyP95Ms: settings.api_latency.threshold ?? DEFAULT_THRESHOLDS.apiLatencyP95Ms,
  };
}

/**
 * The owner's severity overrides and minimum samples applied to what was observed: a finding with
 * fewer items behind it than its rule requires is treated as unobserved (neither raised nor
 * recovered), and an overridden rule's findings take its severity.
 */
function applyRuleSettings(collected: CollectedSignals, settings: RuleSettings): CollectedSignals {
  const sources = Object.fromEntries(
    Object.entries(collected.sources).map(([name, source]) => {
      const unobserved = [...(source.unobserved ?? [])];
      const findings: Finding[] = [];
      for (const finding of source.findings) {
        const rule = settings[finding.rule];
        if (
          SAMPLED_RULES.includes(finding.rule) &&
          finding.samples !== undefined &&
          finding.samples < rule.minSamples
        ) {
          unobserved.push(fingerprintOf(finding));
          continue;
        }
        findings.push(rule.severity === null ? finding : { ...finding, severity: rule.severity });
      }
      return [name, { ...source, findings, unobserved }];
    }),
  ) as CollectedSignals['sources'];
  return { ...collected, sources };
}

export function createAttentionInbox(options: AttentionInboxOptions): AttentionInbox {
  const { db } = options;

  async function readRows(owner: string): Promise<IncidentRow[]> {
    const { results } = await db
      .prepare(
        `SELECT ${COLUMNS} FROM attention_incidents WHERE owner = ?
          ORDER BY CASE WHEN status = 'resolved' THEN 1 ELSE 0 END, last_seen_at DESC LIMIT ?`,
      )
      .bind(owner, ROWS_READ)
      .all<IncidentRow>();
    return results;
  }

  async function readPending(owner: string): Promise<Map<string, number>> {
    const { results } = await db
      .prepare('SELECT fingerprint, since FROM attention_pending WHERE owner = ? LIMIT ?')
      .bind(owner, ROWS_READ)
      .all<{ fingerprint: string; since: number }>();
    return new Map(results.map((row) => [row.fingerprint, row.since]));
  }

  /**
   * The `attention.incident.opened` events of the incidents an evaluation opens, each recorded only
   * when its incident committed open with the expected generation and reopen count and the owner's inbox recorded
   * fewer than {@link MAX_ALERT_NOTIFICATIONS_PER_HOUR} such events in the last hour. The id covers
   * the incident, the generation of its row (when it was first seen) and its reopen count, so
   * concurrent evaluations record one event, and an incident pruned and raised again never repeats
   * an earlier event id.
   */
  async function noticeExtensions(owner: string, notices: readonly Notice[], now: number): Promise<BatchExtension[]> {
    const outbox = options.outbox;
    if (!outbox || !options.eventsEnabled || notices.length === 0) return [];
    return Promise.all(
      notices.map(async ({ firstSeenAt, ...notice }) => {
        const event: OutboxEvent = {
          id: await deriveEventId(
            'attention.incident.opened',
            owner,
            notice.incidentId,
            String(firstSeenAt),
            String(notice.reopenCount),
          ),
          owner,
          type: 'attention.incident.opened',
          subject: `observability/incidents/${notice.incidentId}`,
          data: notice,
          occurredAt: now,
          expiresAt: now + DEFAULT_EVENT_TTL_MS,
        };
        return outbox({
          eventId: event.id,
          statements: eventStatements(db, event, {
            sql: `EXISTS (SELECT 1 FROM attention_incidents WHERE owner = ? AND id = ? AND status = 'open'
                AND first_seen_at = ? AND reopen_count = ?)
              AND (SELECT COUNT(*) FROM event_outbox WHERE owner = ? AND type = 'attention.incident.opened' AND occurred_at > ?) < ?`,
            values: [
              owner,
              notice.incidentId,
              firstSeenAt,
              notice.reopenCount,
              owner,
              now - ALERT_NOTIFICATION_WINDOW_MS,
              MAX_ALERT_NOTIFICATIONS_PER_HOUR,
            ],
          }),
        });
      }),
    );
  }

  async function evaluate(owner: string, now: number): Promise<Evaluation> {
    let rows: IncidentRow[];
    try {
      rows = await readRows(owner);
    } catch (error) {
      logFailure('gateway.attention', 'read_failed', error);
      return { ready: false, collected: null, rows: [], truncated: false, unevaluated: [...INCIDENT_RULES] };
    }
    let settings: RuleSettings;
    try {
      settings = ruleSettingsOf(await readRuleSettingRows(db, owner));
    } catch (error) {
      // Without the owner's settings an evaluation could open what they snoozed: report the
      // signals with the defaults, change nothing, and evaluate again on the next read.
      logFailure('gateway.attention', 'settings_read_failed', error);
      const collected = await collectSignals(options, owner, now);
      return { ready: true, collected, rows, truncated: false, unevaluated: [...INCIDENT_RULES] };
    }
    const collected = applyRuleSettings(await collectSignals(options, owner, now, thresholdsOf(settings)), settings);
    const unevaluated = INCIDENT_RULES.filter((rule) => collected.sources[RULE_SOURCE[rule]].state === 'unknown');
    let pending: Map<string, number> | null = new Map();
    if (INCIDENT_RULES.some((rule) => settings[rule].sustainMs > 0)) {
      try {
        pending = await readPending(owner);
      } catch (error) {
        logFailure('gateway.attention', 'pending_read_failed', error);
        pending = null;
      }
    }
    const stored = new Set(rows.map((row) => row.fingerprint));
    const fresh = Object.values(collected.sources)
      .flatMap((source) => source.findings.map(fingerprintOf))
      .filter((fingerprint) => !stored.has(fingerprint));
    const ids = new Map(
      await Promise.all(
        fresh.map(async (fingerprint) => [fingerprint, await incidentIdFor(owner, fingerprint)] as const),
      ),
    );
    const plan = planWrites(db, owner, rows, collected, now, ids, { settings, pending });
    if (plan.statements.length === 0) return { ready: true, collected, rows, truncated: plan.truncated, unevaluated };
    const extensions = await noticeExtensions(owner, plan.notices, now);
    const statements = [...plan.statements];
    const offsets = extensions.map((extension) => {
      const offset = statements.length;
      statements.push(...extension.statements);
      return offset;
    });
    try {
      const results = await db.batch(statements);
      extensions.forEach((extension, index) => {
        const offset = offsets[index] ?? 0;
        extension.afterCommit?.(results.slice(offset, offset + extension.statements.length));
      });
      return { ready: true, collected, rows: plan.after, truncated: plan.truncated, unevaluated };
    } catch (error) {
      // The answer then shows the incidents as stored; the next read evaluates again.
      logFailure('gateway.attention', 'write_failed', error);
      return { ready: true, collected, rows, truncated: plan.truncated, unevaluated };
    }
  }

  function instanceSignals(ready: boolean, now: number): Record<InstanceSignalName, HealthSignal> {
    const at = minuteIso(now);
    const signal = (status: SignalStatus, reason: string, observedAt: string | null = at): HealthSignal => ({
      status,
      observedAt,
      reason,
    });
    const dropped = droppedAuditRecords();
    let telemetryExporter: HealthSignal;
    if (!options.exporterConfigured) {
      telemetryExporter = signal(
        'disabled',
        'No OTLP exporter is configured; local diagnostics work without one',
        null,
      );
    } else if (!options.exporter) {
      telemetryExporter = signal('unknown', 'The exporter is configured but not running in this process', null);
    } else {
      const health = options.exporter.health();
      const enabled = OTLP_SIGNALS.map((name) => health[name]).filter((state) => state.enabled);
      const states = enabled.map(exporterSignalState);
      const latest = enabled
        .flatMap((state) => [state.lastSuccessAt, state.lastFailureAt])
        .reduce<number | null>(
          (best, value) => (value !== null && (best === null || value > best) ? value : best),
          null,
        );
      telemetryExporter = states.includes('failing')
        ? signal('failing', 'Export is losing data: the collector does not accept it', minuteIso(latest))
        : states.includes('degraded')
          ? signal('degraded', 'The latest export failed; it is retried', minuteIso(latest))
          : states.length > 0 && states.every((state) => state === 'healthy')
            ? signal('healthy', 'The collector accepts the exports of this process', minuteIso(latest))
            : signal('unknown', 'This process has not exported anything yet', minuteIso(latest));
    }
    let localTraces: HealthSignal;
    if (!options.localTraces) localTraces = signal('disabled', 'Local trace storage is off', null);
    else {
      const stats = options.localTraces.stats();
      localTraces =
        stats.lastFailureAt !== null && now - stats.lastFailureAt < TRACE_FAILURE_WINDOW_MS
          ? signal(
              'degraded',
              'Some trace writes of this process failed in the last hour',
              minuteIso(stats.lastFailureAt),
            )
          : signal('healthy', 'Trace writes of this process succeed');
    }
    return {
      database: ready ? signal('healthy', 'The database answered') : signal('failing', 'The database did not answer'),
      auditRecording:
        dropped.security + dropped.diagnostic > 0
          ? signal(
              'degraded',
              'This process could not store some best-effort audit records since it started; changes that need durable evidence are refused instead',
            )
          : signal('healthy', 'This process stored every audit record it wrote'),
      telemetryExporter,
      localTraces,
      scheduler: signal(
        'unknown',
        'The gateway keeps no record of scheduled runs; your catalogRefresh signal shows whether they keep your catalogs current',
        null,
      ),
    };
  }

  const unknownSignals = (reason: string) =>
    Object.fromEntries(
      OWNER_SIGNALS.map((name) => [name, { status: 'unknown', observedAt: null, reason, count: null }]),
    ) as Record<OwnerSignalName, OwnerSignal>;

  const filtersOf = (query: IncidentQuery): IncidentCursorFilters => ({
    status: query.status ?? 'active',
    severity: query.severity ?? null,
    rule: query.rule ?? null,
  });

  return {
    async snapshot(owner) {
      const now = options.now();
      const evaluation = await evaluate(owner, now);
      const signals = evaluation.collected?.signals ?? unknownSignals('The database did not answer');
      const at = minuteIso(now);
      return {
        schema: DIAGNOSTICS_SCHEMA,
        checkedAt: iso(now),
        liveness: { status: 'healthy', observedAt: at, reason: 'This process answered' },
        readiness: evaluation.ready
          ? { status: 'healthy', observedAt: at, reason: 'The database answered' }
          : { status: 'failing', observedAt: at, reason: 'The database did not answer' },
        instance: instanceSignals(evaluation.ready, now),
        functional: { status: worst(Object.values(signals).map((signal) => signal.status)), signals },
        attention: {
          open: evaluation.rows.filter((row) => row.status === 'open').length,
          acknowledged: evaluation.rows.filter((row) => row.status === 'acknowledged').length,
          truncated: evaluation.truncated,
          unevaluated: evaluation.unevaluated,
        },
      };
    },

    async listIncidents(owner, query) {
      const limit = query.limit ?? DEFAULT_PAGE_SIZE;
      let filters = filtersOf(query);
      let after: { at: number; id: string } | null = null;
      let truncated = false;
      if (query.cursor !== undefined) {
        const cursor = await options.cursors.open(owner, query.cursor);
        if (!cursor) {
          throw new ObservabilityQueryError('invalid_cursor', 'The cursor is invalid; start again without cursor');
        }
        const mismatch =
          (query.status !== undefined && query.status !== cursor.filters.status) ||
          (query.severity !== undefined && query.severity !== cursor.filters.severity) ||
          (query.rule !== undefined && query.rule !== cursor.filters.rule);
        if (mismatch) {
          throw new ObservabilityQueryError(
            'invalid_cursor',
            'The cursor belongs to different filters; repeat them unchanged or start again without cursor',
          );
        }
        filters = cursor.filters;
        after = { at: cursor.at, id: cursor.id };
      } else {
        truncated = (await evaluate(owner, options.now())).truncated;
      }
      const clauses: string[] = [];
      const params: SqlValue[] = [owner];
      if (filters.status === 'active') clauses.push("status IN ('open', 'acknowledged')");
      else if (filters.status !== 'all') {
        clauses.push('status = ?');
        params.push(filters.status);
      }
      if (filters.severity !== null) {
        clauses.push('severity = ?');
        params.push(filters.severity);
      }
      if (filters.rule !== null) {
        clauses.push('rule = ?');
        params.push(filters.rule);
      }
      if (after) {
        clauses.push('(last_seen_at < ? OR (last_seen_at = ? AND id < ?))');
        params.push(after.at, after.at, after.id);
      }
      const { results } = await db
        .prepare(
          `SELECT ${COLUMNS} FROM attention_incidents WHERE owner = ?${clauses.map((c) => ` AND ${c}`).join('')}
            ORDER BY last_seen_at DESC, id DESC LIMIT ?`,
        )
        .bind(...params, limit + 1)
        .all<IncidentRow>();
      const page = results.slice(0, limit);
      const last = page.at(-1);
      const nextCursor =
        results.length > limit && last
          ? await options.cursors.seal(owner, { at: last.last_seen_at, id: last.id, filters })
          : null;
      return { schema: DIAGNOSTICS_SCHEMA, items: page.map(incidentView), nextCursor, truncated };
    },

    async getIncident(owner, id) {
      const row = await readIncident(db, owner, id);
      return row ? incidentView(row) : null;
    },
  };
}

async function readIncident(db: SqlDatabase, owner: string, id: string): Promise<IncidentRow | null> {
  return db
    .prepare(`SELECT ${COLUMNS} FROM attention_incidents WHERE owner = ? AND id = ?`)
    .bind(owner, id)
    .first<IncidentRow>();
}

export type IncidentTransition = 'acknowledge' | 'resolve';

/** The statuses each transition starts from. */
const FROM: Record<IncidentTransition, readonly IncidentStatus[]> = {
  acknowledge: ['open'],
  resolve: ['open', 'acknowledged'],
};

export type TransitionResult =
  | { ok: true; incident: Incident }
  | { ok: false; error: 'not_found' }
  | { ok: false; error: 'invalid_transition'; status: string };

/**
 * Acknowledge or resolve one of the principal's incidents, committed with its durable audit
 * record ({@link recordWithChange}): the record goes first, guarded on the incident still being in
 * a status the transition starts from, so it is written exactly when the change applies, and a
 * change whose record cannot be stored is not applied (it throws {@link AuditWriteError}).
 * A manually resolved incident whose condition still holds re-opens at the next evaluation.
 */
export async function transitionIncident(
  db: SqlDatabase,
  audit: AuditSink,
  principal: Principal,
  id: string,
  kind: IncidentTransition,
  now: number,
): Promise<TransitionResult> {
  const owner = principal.subject;
  const row = await readIncident(db, owner, id);
  if (!row) return { ok: false, error: 'not_found' };
  const from = FROM[kind];
  if (!from.includes(row.status as IncidentStatus))
    return { ok: false, error: 'invalid_transition', status: row.status };
  // Guarded on the exact status read, so the audited `from` is the state the change left; a
  // concurrent transition that moved it first makes this one answer invalid_transition.
  const set =
    kind === 'acknowledge'
      ? "status = 'acknowledged', acknowledged_at = ?, updated_at = ?"
      : "status = 'resolved', resolution = 'manual', resolved_at = ?, updated_at = ?";
  const [result] = await recordWithChange(db, audit, principal, {
    statements: [
      db
        .prepare(`UPDATE attention_incidents SET ${set} WHERE owner = ? AND id = ? AND status = ? RETURNING ${COLUMNS}`)
        .bind(now, now, owner, id, row.status),
    ],
    event: {
      action: `gateway.observability.incident.${kind}`,
      outcome: 'success',
      target: id,
      detail: { rule: row.rule, from: row.status },
    },
    guard: {
      sql: 'EXISTS (SELECT 1 FROM attention_incidents WHERE owner = ? AND id = ? AND status = ?)',
      params: [owner, id, row.status],
    },
    before: true,
    applied: (results) => batchRows(results[0]).length > 0,
  });
  // The incident as written, read back by the update itself.
  const [updated] = batchRows<IncidentRow>(result);
  if (!updated) {
    const current = await readIncident(db, owner, id);
    return current
      ? { ok: false, error: 'invalid_transition', status: current.status }
      : { ok: false, error: 'not_found' };
  }
  return { ok: true, incident: incidentView(updated) };
}
