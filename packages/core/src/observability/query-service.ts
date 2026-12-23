import { droppedAuditRecords } from '../audit/audit.js';
import { type OtlpConfig, otlpUrl } from '../config.js';
import type { SqlDatabase, SqlValue } from '../store/sql.js';
import type { OtlpSignal, SignalHealth } from '../telemetry/otlp-exporter.js';
import type { AuditCursorCodecs, AuditCursorFilters, CursorCodec, CursorQuery } from './cursor.js';
import {
  AUDIT_COLUMNS,
  type AuditRow,
  auditRecord,
  componentOf,
  DIAGNOSTICS_SCHEMA,
  type DiagnosticRecord,
  detailFieldSql,
  ERROR_CODE_SQL,
  neutralizeText,
} from './envelope.js';
import type { TraceStoreStats } from './trace-store.js';
import { DEFAULT_TRACE_SAMPLING, type TraceSampling } from './trace-views.js';
import {
  AUDIT_POLL_BACKLOG_SECONDS,
  AUDIT_POLL_INTERVAL_SECONDS,
  AUDIT_POLL_SETTLE_MS,
  type AuditPage,
  type AuditSearchQuery,
  type ConnectionHealthItem,
  DEFAULT_ERROR_GROUPS,
  DEFAULT_PAGE_SIZE,
  DEFAULT_WINDOW_HOURS,
  type ErrorGroupList,
  type ErrorsQuery,
  type InvocationView,
  type LogPage,
  type LogSearchQuery,
  MAX_INVOCATION_RECORDS,
  MAX_LINKED_APPROVALS,
  MAX_WINDOW_DAYS,
  type ObservabilityHealth,
  type ObservabilityOverview,
  OVERVIEW_ATTENTION,
  OVERVIEW_RECENT_ERRORS,
  type PartialReason,
  type TelemetryStatus,
  type WindowQuery,
} from './views.js';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** Slack after an approval's last transition within which the records about it are looked up. */
const APPROVAL_LINK_SLACK_MS = 60_000;

/** A refused query: `invalid_request` and `invalid_cursor` answer 400, `not_found` 404. */
export class ObservabilityQueryError extends Error {
  override name = 'ObservabilityQueryError';
  constructor(
    readonly code: 'invalid_request' | 'invalid_cursor' | 'not_found',
    message: string,
  ) {
    super(message);
  }
}

export interface ObservabilityServiceOptions {
  db: SqlDatabase;
  now: () => number;
  cursors: CursorCodec;
  /** Seals the Audit Explorer's page and poll cursors. */
  auditCursors: AuditCursorCodecs;
  /** Days the audit purge keeps records; reported, and used to flag windows reaching past it. */
  retentionDays: number;
  /** Days diagnostic records are kept; reported. Defaults to 7, never more than `retentionDays`. */
  diagnosticRetentionDays?: number;
  /** The OTLP exporter configuration, when export is on. Only its host is ever reported. */
  telemetry: OtlpConfig | undefined;
  /** The running exporter, whose per-process health (never volume) the status reports. */
  exporter?: { health(): Record<OtlpSignal, SignalHealth> } | undefined;
  /** Whether MCP Events are on, so the overview reports their deliveries. */
  eventsEnabled: boolean;
  /** The local request trace store (the Trace Explorer), whose counts the status reports; off when absent. */
  localTraces?: { stats(): TraceStoreStats } | undefined;
  /** The trace sampling, retention and quota in force; defaults to {@link DEFAULT_TRACE_SAMPLING}. */
  traceSampling?: TraceSampling | undefined;
}

/**
 * Read-only diagnostics over the tables the gateway already writes: `audit_events`, `approvals`,
 * `jobs`, `upstream_connections` with `catalog_refresh_state`, and `event_deliveries`. Every method
 * takes the owner (the caller's token subject) and filters every statement by it, so no input can
 * reach another owner's rows; there is no user or "view as" parameter. The tenant and operator views
 * pass an {@link AuditScope} the gateway builds from the caller's verified entitlement, never from
 * request input. Windows are capped at
 * {@link MAX_WINDOW_DAYS} days and pages at 100 records. It never writes and never reads recorded
 * payloads.
 */
export interface ObservabilityService {
  overview(owner: string, input: WindowQuery): Promise<ObservabilityOverview>;
  /** Error groups of the owner, or of the rows an {@link AuditScope} selects. */
  errors(owner: string | AuditScope, input: ErrorsQuery): Promise<ErrorGroupList>;
  searchLogs(owner: string, input: LogSearchQuery): Promise<LogPage>;
  /**
   * The Audit Explorer: the owner's audit records (or those an {@link AuditScope} selects) by
   * allowlisted filters, newest first in pages, or, with `after`, only the records newer than an
   * earlier answer, oldest first, in a capped batch. Cursors are bound to the scope's cursor owner.
   */
  searchAudit(owner: string | AuditScope, input: AuditSearchQuery): Promise<AuditPage>;
  /**
   * Audit outcomes and the latest `recentErrors` failures and refusals of the rows `scope` selects
   * in one window: the summary the tenant and operator views share with the person's overview.
   */
  summarize(scope: AuditScope, input: WindowQuery, recentErrors: number): Promise<AuditSummary>;
  /**
   * Up to `limit` of the owner's audit records matching Audit Explorer filters over one window,
   * newest first, read in pages of at most `pageSize` records (one statement each); `more` when more
   * matched. The export and share surfaces build on it.
   */
  exportAudit(owner: string, input: AuditFilterInput, page: { limit: number; pageSize: number }): Promise<AuditExport>;
  /** One record, or null when the owner has none with this id. */
  getLog(owner: string, id: string): Promise<DiagnosticRecord | null>;
  /** The records of one tool invocation and those linked to it, or null when the owner has none. */
  getInvocation(owner: string, invocationId: string): Promise<InvocationView | null>;
  health(owner: string): Promise<ObservabilityHealth>;
  telemetryStatus(): TelemetryStatus;
}

interface Window {
  since: number;
  until: number;
}

/**
 * Which audit rows a query may read, for the views that read more than one owner. `where` is a SQL
 * condition over `audit_events` whose every value is in `params` (a constant number of them, never
 * a list of owners, so a statement stays far below D1's 100 bound parameters); `cursorOwner` is what
 * page and poll cursors are sealed to, so a cursor of one view or tenant never opens in another.
 * The person's own view is {@link ownerScope}.
 */
export interface AuditScope {
  where: string;
  params: SqlValue[];
  cursorOwner: string;
}

/** The rows of one owner: the person's own view. */
export function ownerScope(owner: string): AuditScope {
  return { where: 'subject = ?', params: [owner], cursorOwner: `observability-person:${owner}` };
}

/** Audit records in a window by outcome. */
export interface OutcomeCounts {
  total: number;
  success: number;
  allowed: number;
  approval_required: number;
  denied: number;
  error: number;
}

/** What {@link ObservabilityService.summarize} answers. */
export interface AuditSummary {
  meta: {
    schema: typeof DIAGNOSTICS_SCHEMA;
    window: { since: string; until: string };
    retentionDays: number;
    partial: boolean;
    partialReasons: PartialReason[];
  };
  outcomes: OutcomeCounts;
  recentErrors: DiagnosticRecord[];
}

const scopeOf = (owner: string | AuditScope): AuditScope => (typeof owner === 'string' ? ownerScope(owner) : owner);

/** The window and Audit Explorer filters of a query, without paging. */
export type AuditFilterInput = Omit<AuditSearchQuery, 'limit' | 'cursor' | 'after'>;

/** What {@link ObservabilityService.exportAudit} read. */
export interface AuditExport {
  window: Window;
  /** The window starts before the audit retention horizon. */
  beforeRetention: boolean;
  records: DiagnosticRecord[];
  more: boolean;
}

const iso = (ms: number) => new Date(ms).toISOString();
/** Oldest first, ties broken by id, as the record queries order. */
const byTime = (a: AuditRow, b: AuditRow) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const isoOrNull = (ms: number | null) => (ms === null ? null : iso(ms));

/** Rounds a time down to the minute. */
const floorToMinute = (at: number) => at - (at % 60_000);
const floorToHour = (at: number) => at - (at % 3_600_000);

/** Rounds a count down to 0 or a power of ten (1, 10, 100, ...), a lower bound. */
export function coarseCount(n: number): number {
  return n <= 0 ? 0 : 10 ** Math.floor(Math.log10(n));
}

/**
 * The trace recorder's per-process health as the telemetry status reports it; null when off. Only
 * write failures are shown: the volume counts include other owners' requests and would reveal the
 * instance's traffic to any `observability:read` caller.
 */
function localTraceRecording(store: { stats(): TraceStoreStats } | undefined) {
  if (!store) return null;
  const stats = store.stats();
  return {
    scope: 'process' as const,
    // The store starts with an isolate's first request, so the exact time is another owner's request.
    since: iso(floorToHour(stats.since)),
    // Coarse on purpose: the exact count and time track every owner's request rate and activity.
    failed: coarseCount(stats.failed),
    lastFailureAt: stats.lastFailureAt === null ? null : iso(floorToMinute(stats.lastFailureAt)),
  };
}

const CLOCK_SLACK_MS = 5 * 60_000;

/** The window an input names: `until` defaults to now and never passes it; `since` to 24 hours before. */
export function resolveWindow(input: WindowQuery, now: number): Window {
  const until = Math.min(input.until === undefined ? now : Date.parse(input.until), now);
  const asked = input.since === undefined ? until - DEFAULT_WINDOW_HOURS * HOUR_MS : Date.parse(input.since);
  // "The last 7 days" by the caller's clock is a little more than 7 days once the request arrives.
  const earliest = until - MAX_WINDOW_DAYS * DAY_MS;
  const since = asked < earliest && asked >= earliest - CLOCK_SLACK_MS ? earliest : asked;
  if (!Number.isFinite(since) || !Number.isFinite(until)) {
    throw new ObservabilityQueryError('invalid_request', 'since and until must be RFC 3339 date-times');
  }
  if (since >= until) {
    throw new ObservabilityQueryError(
      'invalid_request',
      'since must be earlier than until, and until not in the future',
    );
  }
  if (until - since > MAX_WINDOW_DAYS * DAY_MS) {
    throw new ObservabilityQueryError(
      'invalid_request',
      `The window may span at most ${MAX_WINDOW_DAYS} days; narrow since and until, or page through several windows`,
    );
  }
  return { since, until };
}

/** SQL for an action filter: an exact action, or a `prefix.*` range that can use an index. */
function actionClause(action: string | undefined | null): { sql: string; params: SqlValue[] } {
  if (!action) return { sql: '', params: [] };
  if (action.endsWith('.*')) {
    const prefix = action.slice(0, -1);
    // Every action under `prefix` sorts between `prefix` and `prefix` with its final `.` raised to `/`.
    return { sql: ' AND action >= ? AND action < ?', params: [prefix, `${prefix.slice(0, -1)}/`] };
  }
  return { sql: ' AND action = ?', params: [action] };
}

interface ConnectionRow {
  id: string;
  name: string;
  status: string;
  enabled: number;
  last_success_at: number | null;
  last_error_at: number | null;
  last_error_code: string | null;
  last_refreshed_at: number | null;
  stale_since: number | null;
  failures: number | null;
}

function healthItem(row: ConnectionRow): ConnectionHealthItem {
  const enabled = row.enabled === 1;
  const failures = row.failures ?? 0;
  return {
    id: row.id,
    name: row.name,
    status: row.status,
    enabled,
    healthy: enabled && row.status === 'connected' && failures === 0,
    lastSuccessAt: isoOrNull(row.last_success_at),
    lastErrorAt: isoOrNull(row.last_error_at),
    lastErrorCode: row.last_error_code,
    lastRefreshedAt: isoOrNull(row.last_refreshed_at),
    staleSince: isoOrNull(row.stale_since),
    refreshFailures: failures,
  };
}

function healthCounts(items: readonly ConnectionHealthItem[]) {
  const disabled = items.filter((item) => !item.enabled).length;
  const healthy = items.filter((item) => item.healthy).length;
  return { total: items.length, healthy, unhealthy: items.length - healthy - disabled, disabled };
}

const FILTER_NAMES = [
  'action',
  'outcome',
  'severity',
  'errorCode',
  'clientId',
  'actor',
  'connectionId',
  'tool',
] as const;

/** The filters of an Audit Explorer query; absent ones are null. */
function auditFilters(input: AuditFilterInput): AuditCursorFilters {
  return {
    action: input.action ?? null,
    outcome: input.outcome ?? null,
    severity: input.severity ?? null,
    errorCode: input.errorCode ?? null,
    clientId: input.clientId ?? null,
    actor: input.actor ?? null,
    connectionId: input.connectionId ?? null,
    tool: input.tool ?? null,
  };
}

type Filters = AuditCursorFilters;

/** Whether a later request changed a filter its cursor carries; leaving one out is not a change. */
function filtersChanged(input: AuditSearchQuery, carried: Filters): boolean {
  return FILTER_NAMES.some((name) => input[name] !== undefined && input[name] !== carried[name]);
}

/** The WHERE clauses (after the owner and time) for Audit Explorer filters. Every value is bound. */
function auditFilterSql(filters: Filters): { sql: string; params: SqlValue[] } {
  const action = actionClause(filters.action);
  const clauses: string[] = [];
  const params: SqlValue[] = [...action.params];
  if (filters.outcome !== null) {
    clauses.push('outcome = ?');
    params.push(filters.outcome);
  }
  if (filters.severity === 'error') clauses.push("outcome = 'error'");
  else if (filters.severity === 'warning') clauses.push("outcome = 'denied'");
  else if (filters.severity === 'info') clauses.push("outcome NOT IN ('error', 'denied')");
  if (filters.errorCode !== null) {
    clauses.push(`outcome IN ('error', 'denied') AND ${ERROR_CODE_SQL} = ?`);
    params.push(filters.errorCode);
  }
  if (filters.clientId !== null) {
    clauses.push('client_id = ?');
    params.push(filters.clientId);
  }
  if (filters.actor !== null) {
    clauses.push(
      'actor_chain IS NOT NULL AND json_valid(actor_chain) AND EXISTS (SELECT 1 FROM json_each(actor_chain) WHERE value = ?)',
    );
    params.push(filters.actor);
  }
  if (filters.connectionId !== null) {
    clauses.push(`(${detailFieldSql('$.connectionId')} = ? OR target = ?)`);
    params.push(filters.connectionId, filters.connectionId);
  }
  if (filters.tool !== null) {
    clauses.push(`${detailFieldSql('$.tool')} = ?`);
    params.push(filters.tool);
  }
  return { sql: action.sql + clauses.map((clause) => ` AND ${clause}`).join(''), params };
}

interface Position {
  at: number;
  id: string;
}

/**
 * A poll position: every record before it (by time, then id) was delivered. `(at, '')` covers
 * everything before `at` (Unix ms) and nothing at it.
 */
const positionBefore = (at: number): Position => ({ at, id: '' });
const laterOf = (a: Position, b: Position): Position => (a.at > b.at || (a.at === b.at && a.id >= b.id) ? a : b);

export function createObservabilityService(options: ObservabilityServiceOptions): ObservabilityService {
  const { db, cursors, retentionDays } = options;
  const diagnosticRetentionDays = Math.min(options.diagnosticRetentionDays ?? 7, retentionDays);
  const traceSampling = options.traceSampling ?? DEFAULT_TRACE_SAMPLING;

  const meta = (window: Window, reasons: PartialReason[]) => {
    if (window.since < options.now() - retentionDays * DAY_MS) reasons.unshift('retention');
    return {
      schema: DIAGNOSTICS_SCHEMA,
      window: { since: iso(window.since), until: iso(window.until) },
      retentionDays,
      partial: reasons.length > 0,
      partialReasons: reasons,
    };
  };

  async function connectionHealth(owner: string): Promise<ConnectionHealthItem[]> {
    // Every connection of the owner (at most MAX_CONNECTIONS_PER_OWNER), never its free-text error,
    // which can quote the upstream; the code and timestamps are the gateway's own.
    const { results } = await db
      .prepare(
        `SELECT c.id, c.name, c.status, c.enabled, c.last_success_at, c.last_error_at, c.last_error_code,
                c.last_refreshed_at, r.stale_since, r.failures
           FROM upstream_connections c
           LEFT JOIN catalog_refresh_state r ON r.connection_id = c.id AND r.owner = c.owner
          WHERE c.owner = ?
          ORDER BY c.name`,
      )
      .bind(owner)
      .all<ConnectionRow>();
    return results.map(healthItem);
  }

  function telemetryStatus(): TelemetryStatus {
    const otlp = options.telemetry;
    const collector = otlp ? otlpUrl(otlp) : undefined;
    let endpointHost: string | null = null;
    if (collector) {
      try {
        endpointHost = new URL(collector).host;
      } catch {
        endpointHost = null;
      }
    }
    const health = options.exporter?.health();
    const signal = (name: OtlpSignal) => {
      const state = health?.[name];
      if (!state?.enabled) return null;
      // Rounded down to the minute: exact times on a quiet instance would show when any owner's
      // latest request happened.
      const iso = (at: number | null) => (at === null ? null : new Date(at - (at % 60_000)).toISOString());
      return {
        scope: 'process' as const,
        lastSuccessAt: iso(state.lastSuccessAt),
        lastFailureAt: iso(state.lastFailureAt),
        lastFailureClass: state.lastFailureClass,
        // A coarse signal only: the exact drop count tracks every owner's request rate during an outage.
        lastDropAt: iso(state.lastDropAt),
        dropping: state.dropping,
        queuePressure: state.queuePressure,
      };
    };
    return {
      schema: DIAGNOSTICS_SCHEMA,
      localDiagnostics: true,
      // Only whether headers exist: their values are a collector credential.
      collector:
        endpointHost !== null && otlp
          ? { endpointHost, headersConfigured: Object.keys(otlp.headers ?? {}).length > 0 }
          : null,
      traces: {
        exporting: otlp?.tracesUrl !== undefined,
        protocol: otlp ? 'otlp/http-json' : null,
        endpointHost,
        unauthenticatedSampleRatio: otlp ? otlp.unauthenticatedSampleRatio : null,
        health: signal('traces'),
      },
      metrics: { exporting: otlp?.metricsUrl !== undefined, health: signal('metrics') },
      logs: { exporting: otlp?.logsUrl !== undefined, health: signal('logs') },
      localTraces: {
        storing: options.localTraces !== undefined,
        recording: localTraceRecording(options.localTraces),
        successSampleRatio: traceSampling.successSampleRatio,
        slowThresholdMs: traceSampling.slowThresholdMs,
        maxTracesPerOwner: traceSampling.maxTracesPerOwner,
        retentionDays: traceSampling.retentionDays,
      },
    };
  }

  async function failures(scope: AuditScope, window: Window, limit: number): Promise<DiagnosticRecord[]> {
    if (limit < 1) return [];
    const { results } = await db
      .prepare(
        `SELECT ${AUDIT_COLUMNS} FROM audit_events
          WHERE ${scope.where} AND at >= ? AND at < ? AND outcome IN ('error', 'denied')
          ORDER BY at DESC, id DESC LIMIT ?`,
      )
      .bind(...scope.params, window.since, window.until, limit)
      .all<AuditRow>();
    return results.map(auditRecord);
  }

  async function outcomeCounts(scope: AuditScope, window: Window): Promise<OutcomeCounts> {
    const { results } = await db
      .prepare(
        `SELECT outcome, COUNT(*) AS n FROM audit_events WHERE ${scope.where} AND at >= ? AND at < ? GROUP BY outcome`,
      )
      .bind(...scope.params, window.since, window.until)
      .all<{ outcome: string; n: number }>();
    const outcomes: OutcomeCounts = { total: 0, success: 0, allowed: 0, approval_required: 0, denied: 0, error: 0 };
    for (const row of results) {
      outcomes.total += row.n;
      if (row.outcome in outcomes && row.outcome !== 'total') outcomes[row.outcome as keyof OutcomeCounts] += row.n;
    }
    return outcomes;
  }

  return {
    telemetryStatus,

    async summarize(scope, input, recentErrors) {
      const window = resolveWindow(input, options.now());
      return {
        meta: meta(window, []),
        outcomes: await outcomeCounts(scope, window),
        recentErrors: await failures(scope, window, recentErrors),
      };
    },

    async overview(owner, input) {
      const window = resolveWindow(input, options.now());
      const now = options.now();
      const outcomes = await outcomeCounts(ownerScope(owner), window);
      const connections = await connectionHealth(owner);
      const pending = await db
        .prepare("SELECT COUNT(*) AS n FROM approvals WHERE owner = ? AND status = 'pending' AND expires_at > ?")
        .bind(owner, now)
        .first<{ n: number }>();
      const failedJobs = await db
        .prepare(
          "SELECT COUNT(*) AS n FROM jobs WHERE owner = ? AND status = 'failed' AND updated_at >= ? AND updated_at < ?",
        )
        .bind(owner, window.since, window.until)
        .first<{ n: number }>();
      let eventDeliveries: Record<string, number> | null = null;
      if (options.eventsEnabled) {
        // Through the owner's subscriptions, so the per-subscription index bounds the read.
        const { results } = await db
          .prepare(
            `SELECT d.status, COUNT(*) AS n
               FROM event_subscriptions s JOIN event_deliveries d ON d.subscription_id = s.id
              WHERE s.owner = ? AND d.owner = ? AND d.updated_at >= ? AND d.updated_at < ?
              GROUP BY d.status`,
          )
          .bind(owner, owner, window.since, window.until)
          .all<{ status: string; n: number }>();
        eventDeliveries = Object.fromEntries(results.map((row) => [row.status, row.n]));
      }
      const recentErrors = await failures(ownerScope(owner), window, OVERVIEW_RECENT_ERRORS);
      const attention = connections.filter((item) => item.enabled && !item.healthy);
      return {
        ...meta(window, []),
        outcomes,
        connections: { ...healthCounts(connections), attention: attention.slice(0, OVERVIEW_ATTENTION) },
        approvals: { pending: pending?.n ?? 0 },
        jobs: { failed: failedJobs?.n ?? 0 },
        eventDeliveries,
        recentErrors,
        telemetry: telemetryStatus(),
      };
    },

    async errors(owner, input) {
      const scope = scopeOf(owner);
      const window = resolveWindow(input, options.now());
      const limit = input.limit ?? DEFAULT_ERROR_GROUPS;
      const action = actionClause(input.action);
      const outcomeSql = input.outcome ? ' AND outcome = ?' : " AND outcome IN ('error', 'denied')";
      // `id` is a bare column next to the single max(): SQLite takes it from the row holding the
      // latest `at`, so each group names its latest record.
      const { results } = await db
        .prepare(
          `SELECT action, outcome, ${ERROR_CODE_SQL} AS error_code, COUNT(*) AS n, MAX(at) AS last_at, id AS sample_id
             FROM audit_events
            WHERE ${scope.where} AND at >= ? AND at < ?${outcomeSql}${action.sql}
            GROUP BY action, outcome, error_code
            ORDER BY n DESC, last_at DESC, action, error_code
            LIMIT ?`,
        )
        .bind(
          ...scope.params,
          window.since,
          window.until,
          ...(input.outcome ? [input.outcome] : []),
          ...action.params,
          limit + 1,
        )
        .all<{
          action: string;
          outcome: 'error' | 'denied';
          error_code: string;
          n: number;
          last_at: number;
          sample_id: string;
        }>();
      const reasons: PartialReason[] = results.length > limit ? ['group_limit'] : [];
      return {
        ...meta(window, reasons),
        groups: results.slice(0, limit).map((row) => ({
          action: row.action,
          component: componentOf(row.action),
          outcome: row.outcome,
          // Rendered exactly as a record's errorCode, so a group names the same code as its sample.
          errorCode: neutralizeText(row.error_code),
          count: row.n,
          lastSeen: iso(row.last_at),
          sampleId: row.sample_id,
        })),
      };
    },

    async searchLogs(owner, input) {
      const limit = input.limit ?? DEFAULT_PAGE_SIZE;
      let query: CursorQuery;
      let after: { at: number; id: string } | null = null;
      if (input.cursor !== undefined) {
        const cursor = await cursors.open(owner, input.cursor);
        if (!cursor) {
          throw new ObservabilityQueryError('invalid_cursor', 'The cursor is invalid; start again without cursor');
        }
        query = cursor.query;
        // Every filter may be repeated exactly or left out, never changed; `until` is compared with
        // what the first page was sent (not the clamped window end), and naming one where the first
        // page named none is a change.
        const mismatch =
          (input.since !== undefined && Date.parse(input.since) !== query.since) ||
          (input.until !== undefined && Date.parse(input.until) !== query.requestedUntil) ||
          (input.action !== undefined && input.action !== query.action) ||
          (input.outcome !== undefined && input.outcome !== query.outcome) ||
          (input.target !== undefined && input.target !== query.target) ||
          (input.connectionId !== undefined && input.connectionId !== query.connectionId);
        if (mismatch) {
          throw new ObservabilityQueryError(
            'invalid_cursor',
            'The cursor belongs to a different query; repeat its filters unchanged or start again without cursor',
          );
        }
        after = { at: cursor.at, id: cursor.id };
      } else {
        const window = resolveWindow(input, options.now());
        query = {
          ...window,
          requestedUntil: input.until === undefined ? null : Date.parse(input.until),
          action: input.action ?? null,
          outcome: input.outcome ?? null,
          target: input.target ?? null,
          connectionId: input.connectionId ?? null,
        };
      }
      const action = actionClause(query.action);
      const clauses: string[] = [];
      const params: SqlValue[] = [owner, query.since, query.until, ...action.params];
      if (query.outcome !== null) {
        clauses.push('outcome = ?');
        params.push(query.outcome);
      }
      if (query.target !== null) {
        clauses.push('target = ?');
        params.push(query.target);
      }
      if (query.connectionId !== null) {
        clauses.push(`(${detailFieldSql('$.connectionId')} = ? OR target = ?)`);
        params.push(query.connectionId, query.connectionId);
      }
      if (after) {
        clauses.push('(at < ? OR (at = ? AND id < ?))');
        params.push(after.at, after.at, after.id);
      }
      const extra = clauses.map((clause) => ` AND ${clause}`).join('');
      const { results } = await db
        .prepare(
          `SELECT ${AUDIT_COLUMNS} FROM audit_events
            WHERE subject = ? AND at >= ? AND at < ?${action.sql}${extra}
            ORDER BY at DESC, id DESC LIMIT ?`,
        )
        .bind(...params, limit + 1)
        .all<AuditRow>();
      const page = results.slice(0, limit);
      const last = page.at(-1);
      const nextCursor =
        results.length > limit && last ? await cursors.seal(owner, { at: last.at, id: last.id, query }) : null;
      return {
        ...meta({ since: query.since, until: query.until }, []),
        items: page.map(auditRecord),
        nextCursor,
      };
    },

    async searchAudit(owner, input) {
      const scope = scopeOf(owner);
      const sealedTo = scope.cursorOwner;
      const limit = input.limit ?? DEFAULT_PAGE_SIZE;
      const now = options.now();
      // A poll never reads the last few seconds, which may still be being written.
      const horizon = now - AUDIT_POLL_SETTLE_MS;
      const select = (where: string, params: SqlValue[], order: 'ASC' | 'DESC') =>
        db
          .prepare(
            `SELECT ${AUDIT_COLUMNS} FROM audit_events WHERE ${scope.where} ${where}
              ORDER BY at ${order}, id ${order} LIMIT ?`,
          )
          .bind(...scope.params, ...params, limit + 1)
          .all<AuditRow>();
      const answer = async (
        mode: 'page' | 'poll',
        window: Window,
        items: AuditRow[],
        poll: Position,
        filters: Filters,
        more: boolean,
        nextCursor: string | null,
      ): Promise<AuditPage> => ({
        ...meta(window, []),
        diagnosticRetentionDays,
        mode,
        items: items.map(auditRecord),
        nextCursor,
        pollCursor: await options.auditCursors.poll.seal(sealedTo, { ...poll, filters }),
        more,
        pollIntervalSeconds: more ? AUDIT_POLL_BACKLOG_SECONDS : AUDIT_POLL_INTERVAL_SECONDS,
      });

      if (input.after !== undefined) {
        if (input.cursor !== undefined || input.since !== undefined || input.until !== undefined) {
          throw new ObservabilityQueryError(
            'invalid_request',
            'after polls for newer records and carries its own position; leave out cursor, since and until',
          );
        }
        const cursor = await options.auditCursors.poll.open(sealedTo, input.after);
        if (!cursor) {
          throw new ObservabilityQueryError('invalid_cursor', 'The poll cursor is invalid; start again without after');
        }
        const filters = cursor.filters;
        if (filtersChanged(input, filters)) {
          throw new ObservabilityQueryError(
            'invalid_cursor',
            'The poll cursor belongs to different filters; repeat them unchanged or start again without after',
          );
        }
        if (cursor.at < now - MAX_WINDOW_DAYS * DAY_MS) {
          throw new ObservabilityQueryError(
            'invalid_cursor',
            `The poll cursor is older than ${MAX_WINDOW_DAYS} days; start again without after`,
          );
        }
        const where = auditFilterSql(filters);
        // Bounded by the cursor (at most MAX_WINDOW_DAYS back) and the horizon, on the (subject, at) index.
        const { results } = await select(
          `AND (at > ? OR (at = ? AND id > ?)) AND at <= ?${where.sql}`,
          [cursor.at, cursor.at, cursor.id, horizon, ...where.params],
          'ASC',
        );
        const more = results.length > limit;
        const items = results.slice(0, limit);
        const last = items.at(-1);
        // A full batch continues after its last record; otherwise everything up to the horizon was
        // delivered, so the next poll starts there even when nothing new arrived.
        const position =
          more && last
            ? { at: last.at, id: last.id }
            : laterOf({ at: cursor.at, id: cursor.id }, positionBefore(horizon + 1));
        return answer(
          'poll',
          { since: cursor.at, until: Math.max(cursor.at + 1, horizon + 1) },
          items,
          position,
          filters,
          more,
          null,
        );
      }

      let window: Window;
      let requestedUntil: number | null;
      let filters: Filters;
      let after: Position | null = null;
      if (input.cursor !== undefined) {
        const cursor = await options.auditCursors.page.open(sealedTo, input.cursor);
        if (!cursor) {
          throw new ObservabilityQueryError('invalid_cursor', 'The cursor is invalid; start again without cursor');
        }
        filters = cursor.filters;
        const mismatch =
          (input.since !== undefined && Date.parse(input.since) !== cursor.since) ||
          (input.until !== undefined && Date.parse(input.until) !== cursor.requestedUntil) ||
          filtersChanged(input, filters);
        if (mismatch) {
          throw new ObservabilityQueryError(
            'invalid_cursor',
            'The cursor belongs to a different query; repeat its filters unchanged or start again without cursor',
          );
        }
        window = { since: cursor.since, until: cursor.until };
        requestedUntil = cursor.requestedUntil;
        after = { at: cursor.at, id: cursor.id };
      } else {
        window = resolveWindow(input, now);
        requestedUntil = input.until === undefined ? null : Date.parse(input.until);
        filters = auditFilters(input);
      }
      const where = auditFilterSql(filters);
      const position = after ? ' AND (at < ? OR (at = ? AND id < ?))' : '';
      const { results } = await select(
        `AND at >= ? AND at < ?${where.sql}${position}`,
        [window.since, window.until, ...where.params, ...(after ? [after.at, after.at, after.id] : [])],
        'DESC',
      );
      const items = results.slice(0, limit);
      const last = items.at(-1);
      const nextCursor =
        results.length > limit && last
          ? await options.auditCursors.page.seal(sealedTo, {
              at: last.at,
              id: last.id,
              since: window.since,
              until: window.until,
              requestedUntil,
              filters,
            })
          : null;
      // Polling continues after this page's window, from no later than the horizon; it may repeat
      // records of the last few seconds, which a reader deduplicates by id.
      const poll = positionBefore(Math.min(window.until, horizon + 1));
      return answer('page', window, items, poll, filters, false, nextCursor);
    },

    async exportAudit(owner, input, page) {
      const window = resolveWindow(input, options.now());
      const where = auditFilterSql(auditFilters(input));
      const records: DiagnosticRecord[] = [];
      let after: Position | null = null;
      let more = false;
      // Keyset pages over (subject, at): each statement reads at most pageSize + 1 rows.
      while (records.length <= page.limit) {
        const size = Math.min(page.pageSize, page.limit + 1 - records.length);
        const position: string = after ? ' AND (at < ? OR (at = ? AND id < ?))' : '';
        const { results }: { results: AuditRow[] } = await db
          .prepare(
            `SELECT ${AUDIT_COLUMNS} FROM audit_events
              WHERE subject = ? AND at >= ? AND at < ?${where.sql}${position}
              ORDER BY at DESC, id DESC LIMIT ?`,
          )
          .bind(
            owner,
            window.since,
            window.until,
            ...where.params,
            ...(after ? [after.at, after.at, after.id] : []),
            size,
          )
          .all<AuditRow>();
        records.push(...results.map(auditRecord));
        const last: AuditRow | undefined = results.at(-1);
        if (results.length < size || !last) break;
        after = { at: last.at, id: last.id };
      }
      if (records.length > page.limit) {
        more = true;
        records.length = page.limit;
      }
      return {
        window,
        beforeRetention: window.since < options.now() - retentionDays * DAY_MS,
        records,
        more,
      };
    },

    async getLog(owner, id) {
      const row = await db
        .prepare(`SELECT ${AUDIT_COLUMNS} FROM audit_events WHERE id = ? AND subject = ?`)
        .bind(id, owner)
        .first<AuditRow>();
      return row ? auditRecord(row) : null;
    },

    async getInvocation(owner, invocationId) {
      // Served by the partial index `audit_events_invocation` on (subject, invocation_id). The rows
      // (a few per invocation) are ordered here: an ORDER BY could steer the planner to (subject, at).
      const { results: found } = await db
        .prepare(`SELECT ${AUDIT_COLUMNS} FROM audit_events WHERE subject = ? AND invocation_id = ? LIMIT ?`)
        .bind(owner, invocationId, MAX_INVOCATION_RECORDS + 1)
        .all<AuditRow>();
      const results = found.sort(byTime);
      if (results.length === 0) return null;
      const reasons: PartialReason[] = results.length > MAX_INVOCATION_RECORDS ? ['record_limit'] : [];
      const records = results.slice(0, MAX_INVOCATION_RECORDS).map(auditRecord);
      const seen = new Set(records.map((record) => record.id));
      const approvalIds = [
        ...new Set(records.map((record) => record.correlation.approvalId).filter((id): id is string => id !== null)),
      ].slice(0, MAX_LINKED_APPROVALS);
      const linked: InvocationView['linked'] = [];
      for (const approvalId of approvalIds) {
        const approval = await db
          .prepare(
            'SELECT status, created_at, expires_at, decided_at, consumed_at FROM approvals WHERE id = ? AND owner = ?',
          )
          .bind(approvalId, owner)
          .first<{
            status: string;
            created_at: number;
            expires_at: number;
            decided_at: number | null;
            consumed_at: number | null;
          }>();
        if (!approval) {
          if (!reasons.includes('approval_unknown')) reasons.push('approval_unknown');
          linked.push({ relation: 'approval', approvalId, status: null, records: [] });
          continue;
        }
        // The records about an approval fall between its request and its last transition, so the
        // lookup reads one bounded slice of the owner's (subject, at) index.
        const end = Math.max(approval.expires_at, approval.decided_at ?? 0, approval.consumed_at ?? 0);
        const { results: rows } = await db
          .prepare(
            `SELECT ${AUDIT_COLUMNS} FROM audit_events
              WHERE subject = ? AND at >= ? AND at <= ?
                AND (target = ? OR ${detailFieldSql('$.approvalId')} = ?)
              ORDER BY at, id LIMIT ?`,
          )
          .bind(
            owner,
            approval.created_at,
            end + APPROVAL_LINK_SLACK_MS,
            approvalId,
            approvalId,
            MAX_INVOCATION_RECORDS + 1,
          )
          .all<AuditRow>();
        if (rows.length > MAX_INVOCATION_RECORDS && !reasons.includes('record_limit')) reasons.push('record_limit');
        linked.push({
          relation: 'approval',
          approvalId,
          status: approval.status,
          records: rows
            .slice(0, MAX_INVOCATION_RECORDS)
            .filter((row) => !seen.has(row.id))
            .map(auditRecord),
        });
      }
      const traceId = records.map((record) => record.correlation.traceId).find((id) => id !== null) ?? null;
      return {
        schema: DIAGNOSTICS_SCHEMA,
        invocationId,
        records,
        trace: {
          traceId,
          availability:
            traceId !== null
              ? 'recorded'
              : options.telemetry || options.localTraces !== undefined
                ? 'not_recorded'
                : 'telemetry_disabled',
        },
        linked,
        partial: reasons.length > 0,
        partialReasons: reasons,
      };
    },

    async health(owner) {
      const items = await connectionHealth(owner);
      return {
        schema: DIAGNOSTICS_SCHEMA,
        checkedAt: iso(options.now()),
        server: { status: 'ok' },
        recording: (() => {
          const dropped = droppedAuditRecords();
          return {
            scope: 'process' as const,
            // Exact process-wide counts and the process start belong to the operator view only.
            since: iso(floorToHour(Date.parse(dropped.since))),
            droppedSecurityRecords: coarseCount(dropped.security),
            droppedDiagnosticRecords: coarseCount(dropped.diagnostic),
            auditRetentionDays: retentionDays,
            diagnosticRetentionDays,
          };
        })(),
        connections: { ...healthCounts(items), items },
      };
    },
  };
}
