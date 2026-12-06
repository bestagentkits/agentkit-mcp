import { type AuditSink, droppedAuditRecords, recordWithChange } from '../../audit/audit.js';
import type { Principal } from '../../auth/verifier.js';
import {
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
  MAX_INCIDENT_WRITES,
  MAX_RESOLVED_INCIDENTS,
  OWNER_SIGNALS,
  type OwnerSignal,
  type OwnerSignalName,
  RESOLVED_INCIDENT_RETENTION_DAYS,
  RESOURCE_TYPES,
  type SignalStatus,
} from '../../observability/attention-views.js';
import type { CursorCodec, IncidentCursorFilters, IncidentPageCursor } from '../../observability/cursor.js';
import { DIAGNOSTICS_SCHEMA } from '../../observability/envelope.js';
import { logFailure } from '../../observability/log-line.js';
import { ObservabilityQueryError } from '../../observability/query-service.js';
import type { TraceStoreStats } from '../../observability/trace-store.js';
import { DEFAULT_PAGE_SIZE } from '../../observability/views.js';
import { batchRows, type SqlDatabase, type SqlStatement, type SqlValue } from '../../store/sql.js';
import { OTLP_SIGNALS } from '../../telemetry/otlp-exporter.js';
import {
  type CollectedSignals,
  collectSignals,
  type Evidence,
  exporterSignalState,
  type Fact,
  type Finding,
  fingerprintOf,
  minuteIso,
  type NextStep,
  RULE_SOURCE,
  type SignalReadDeps,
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

interface Plan {
  statements: SqlStatement[];
  /** The rows as they will be once the statements commit. */
  after: IncidentRow[];
  truncated: boolean;
}

/** The writes that bring the stored incidents in line with what was observed, bounded. */
function planWrites(
  db: SqlDatabase,
  owner: string,
  rows: IncidentRow[],
  collected: CollectedSignals,
  now: number,
  ids: Map<string, string>,
): Plan {
  const byFingerprint = new Map(rows.map((row) => [row.fingerprint, row]));
  const desired = new Map<string, Finding>();
  for (const source of Object.values(collected.sources)) {
    for (const finding of source.findings) desired.set(fingerprintOf(finding), finding);
  }
  const unobserved = new Set(Object.values(collected.sources).flatMap((source) => source.unobserved ?? []));
  const after = new Map(rows.map((row) => [row.id, { ...row }]));
  const ops: { rank: number; statement: SqlStatement; apply: () => void }[] = [];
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
    // The active count is not lowered here: a recovery the write cap defers must not make room.
    ops.push({
      rank: 0,
      statement: db
        .prepare(
          `UPDATE attention_incidents SET status = 'resolved', resolution = ?, resolved_at = ?, updated_at = ?
            WHERE owner = ? AND id = ? AND status IN ('open', 'acknowledged')`,
        )
        .bind(resolution, now, now, owner, row.id),
      apply: () => Object.assign(after.get(row.id) ?? {}, { status: 'resolved', resolution, resolved_at: now }),
    });
  }

  // Conditions that hold, most severe first, so the active cap keeps the ones that matter most.
  let truncated = false;
  const holding = [...desired.entries()].sort(
    ([, a], [, b]) => (SEVERITY_RANK[a.severity] ?? 3) - (SEVERITY_RANK[b.severity] ?? 3),
  );
  for (const [fingerprint, finding] of holding) {
    const row = byFingerprint.get(fingerprint);
    // An observation older than what the incident already records changes nothing.
    if (row && finding.observedAt !== undefined) {
      const recorded = row.status === 'resolved' ? row.resolved_at : parseDetail(row.detail).observedAt;
      if (typeof recorded === 'number' && finding.observedAt <= recorded) continue;
    }
    const detail = JSON.stringify(detailOf(finding, collected.failures));
    if (!row || row.status === 'resolved') {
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
  const statements = chosen.map((op) => op.statement);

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
  return { statements, after: [...after.values()], truncated };
}

export interface AttentionInboxOptions extends SignalReadDeps {
  now: () => number;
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

  async function evaluate(owner: string, now: number): Promise<Evaluation> {
    let rows: IncidentRow[];
    try {
      rows = await readRows(owner);
    } catch (error) {
      logFailure('gateway.attention', 'read_failed', error);
      return { ready: false, collected: null, rows: [], truncated: false, unevaluated: [...INCIDENT_RULES] };
    }
    const collected = await collectSignals(options, owner, now);
    const unevaluated = INCIDENT_RULES.filter((rule) => collected.sources[RULE_SOURCE[rule]].state === 'unknown');
    const stored = new Set(rows.map((row) => row.fingerprint));
    const fresh = Object.values(collected.sources)
      .flatMap((source) => source.findings.map(fingerprintOf))
      .filter((fingerprint) => !stored.has(fingerprint));
    const ids = new Map(
      await Promise.all(
        fresh.map(async (fingerprint) => [fingerprint, await incidentIdFor(owner, fingerprint)] as const),
      ),
    );
    const plan = planWrites(db, owner, rows, collected, now, ids);
    if (plan.statements.length === 0) return { ready: true, collected, rows, truncated: plan.truncated, unevaluated };
    try {
      await db.batch(plan.statements);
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
