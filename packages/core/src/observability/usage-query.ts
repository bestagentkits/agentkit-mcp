import { scrubAuditText } from '../audit/audit.js';
import type { SqlDatabase, SqlValue } from '../store/sql.js';
import type { CursorCodec, UsageToolsCursor } from './cursor.js';
import { detailFieldSql, ERROR_CODE_SQL, neutralizeText } from './envelope.js';
import { ObservabilityQueryError } from './query-service.js';
import { TRACE_RETENTION_DAYS } from './trace-views.js';
import {
  minSampleFor,
  USAGE_AVAILABILITY,
  USAGE_COVERAGE_REASONS,
  USAGE_DICTIONARY_VERSION,
  USAGE_EVENTS,
  USAGE_MEASURES,
  USAGE_NEVER_READ,
  USAGE_PERCENTILES,
  USAGE_SCHEMA,
  USAGE_UNITS,
  type UsageAvailability,
  type UsageCoverageReason,
  type UsageFreshness,
  type UsageProvenance,
} from './usage-dictionary.js';
import { toCsv } from './usage-export.js';
import {
  DEFAULT_USAGE_WINDOW_DAYS,
  MAX_USAGE_DRILLDOWN_TOOLS,
  MAX_USAGE_WINDOW_DAYS,
  type TelemetryControls,
  USAGE_PARTIAL_REASONS,
  USAGE_REPORT_UNITS_PER_WEEK,
  USAGE_TOP_ERROR_CODES,
  USAGE_TOP_TOOLS,
  type UsageDictionaryView,
  type UsageExport,
  type UsageExportQuery,
  type UsageFigure,
  type UsageQuery,
  type UsageReport,
  type UsageToolPage,
  type UsageToolRow,
  type UsageToolsQuery,
} from './usage-views.js';
import { DEFAULT_PAGE_SIZE, type TelemetryStatus } from './views.js';

const DAY_MS = 86_400_000;
/** Longest tool name or connection id an answer carries, after scrubbing. */
const MAX_NAME_LENGTH = 128;

export interface UsageServiceOptions {
  db: SqlDatabase;
  now: () => number;
  /** Seals the tool drilldown's page cursors. */
  cursors: CursorCodec<UsageToolsCursor>;
  /** Days the audit purge keeps security records. */
  retentionDays: number;
  /** Days the audit purge keeps diagnostic records (some errors and refusals are diagnostic). */
  diagnosticRetentionDays: number;
  /** Whether MCP Events are on, so deliveries are counted. */
  eventsEnabled: boolean;
  /** Whether request traces are stored locally, so the sampled request figures exist. */
  localTraces: boolean;
  /** The telemetry status the controls view reuses (process-level exporter health, never volume). */
  telemetryStatus: () => TelemetryStatus;
}

/**
 * Usage analytics of one owner, computed on read from the operational records the gateway already
 * writes for that owner: `audit_events` (tool calls, approvals, skill changes, errors and refusals),
 * `trace_summaries` (sampled requests), `jobs`, `event_deliveries` and `artifacts`. Every statement
 * binds the owner and the window (at most {@link MAX_USAGE_WINDOW_DAYS} days), breakdowns are capped
 * with an `other` bucket, nothing is stored, nothing runs on the scheduled path, and no figure is
 * instance-wide. A figure the gateway does not record is `null` with `unavailable`, never 0.
 */
export interface UsageService {
  report(owner: string, input: UsageQuery): Promise<UsageReport>;
  tools(owner: string, input: UsageToolsQuery): Promise<UsageToolPage>;
  exportReport(owner: string, input: UsageExportQuery): Promise<UsageExport>;
  dictionary(): UsageDictionaryView;
  controls(): TelemetryControls;
}

interface Window {
  since: number;
  until: number;
}

const iso = (ms: number) => new Date(ms).toISOString();
const day = (ms: number) => iso(ms).slice(0, 10);

/** The window a usage input names: `until` defaults to now and never passes it; `since` to 7 days before. */
export function resolveUsageWindow(
  input: { since?: string | undefined; until?: string | undefined },
  now: number,
): Window {
  const until = Math.min(input.until === undefined ? now : Date.parse(input.until), now);
  const since = input.since === undefined ? until - DEFAULT_USAGE_WINDOW_DAYS * DAY_MS : Date.parse(input.since);
  if (!Number.isFinite(since) || !Number.isFinite(until)) {
    throw new ObservabilityQueryError('invalid_request', 'since and until must be RFC 3339 date-times');
  }
  if (since >= until) {
    throw new ObservabilityQueryError(
      'invalid_request',
      'since must be earlier than until, and until not in the future',
    );
  }
  if (until - since > MAX_USAGE_WINDOW_DAYS * DAY_MS) {
    throw new ObservabilityQueryError(
      'invalid_request',
      `A usage window may span at most ${MAX_USAGE_WINDOW_DAYS} days; narrow since and until`,
    );
  }
  return { since, until };
}

/**
 * What a usage report or export costs in `observability_query` units: {@link USAGE_REPORT_UNITS_PER_WEEK}
 * per started 7 days of the window, plus one per started 7 days of the comparison window (one more
 * pass). A window the report will refuse costs one unit, like any refused query.
 */
export function usageReportUnits(
  input: { since?: string | undefined; until?: string | undefined; compare?: string | undefined },
  now: number,
): number {
  let window: Window;
  try {
    window = resolveUsageWindow(input, now);
  } catch {
    return 1;
  }
  const weeks = Math.ceil((window.until - window.since) / (7 * DAY_MS));
  return weeks * USAGE_REPORT_UNITS_PER_WEEK + (input.compare === 'previous' ? weeks : 0);
}

/** 1 when a boolean detail field is `true`, else 0; a malformed detail is 0, never an error. */
const flagSql = (path: string) =>
  `CASE WHEN json_valid(detail) THEN CASE WHEN json_type(detail, '${path}') = 'true' THEN 1 ELSE 0 END ELSE 0 END`;
const DIRECT_SQL = `CASE WHEN ${detailFieldSql('$.via')} = 'direct' THEN 1 ELSE 0 END`;
const INVOKE = 'gateway.tool.invoke';

/** A detail value as text made safe to return: scrubbed over a bounded prefix, capped, neutralized. */
function safeName(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const text = typeof value === 'string' ? value : String(value);
  return neutralizeText(scrubAuditText(text.slice(0, MAX_NAME_LENGTH * 4)).slice(0, MAX_NAME_LENGTH));
}

interface SummaryRow {
  action: string;
  outcome: string;
  direct: number;
  upstream_error: number;
  unknown: number;
  decision: string | null;
  n: number;
}

/** Headline counts of one window, from one grouped audit read. */
interface Summary {
  attempted: number;
  direct: number;
  succeeded: number;
  toolError: number;
  failed: number;
  unknown: number;
  denied: number;
  approvalRequired: number;
  approved: number;
  approvalsDenied: number;
  approvalsExecuted: number;
  skillChanges: number;
  errors: number;
  denials: number;
}

function summarize(rows: readonly SummaryRow[]): Summary {
  const s: Summary = {
    attempted: 0,
    direct: 0,
    succeeded: 0,
    toolError: 0,
    failed: 0,
    unknown: 0,
    denied: 0,
    approvalRequired: 0,
    approved: 0,
    approvalsDenied: 0,
    approvalsExecuted: 0,
    skillChanges: 0,
    errors: 0,
    denials: 0,
  };
  for (const row of rows) {
    if (row.outcome === 'error') s.errors += row.n;
    if (row.outcome === 'denied') s.denials += row.n;
    if (row.action === INVOKE) {
      s.attempted += row.n;
      if (row.direct === 1) s.direct += row.n;
      if (row.outcome === 'success') s.succeeded += row.n;
      else if (row.outcome === 'error' && row.upstream_error === 1) s.toolError += row.n;
      else if (row.outcome === 'error') {
        s.failed += row.n;
        if (row.unknown === 1) s.unknown += row.n;
      } else if (row.outcome === 'denied') s.denied += row.n;
      else if (row.outcome === 'approval_required') s.approvalRequired += row.n;
    } else if (row.action === 'gateway.approval.decide' && row.outcome === 'success') {
      if (row.decision === 'approved') s.approved += row.n;
      else if (row.decision === 'denied') s.approvalsDenied += row.n;
    } else if (row.action === 'gateway.approval.consume' && row.outcome === 'success') {
      s.approvalsExecuted += row.n;
    } else if (row.action.startsWith('gateway.skill.') && row.outcome === 'success') {
      s.skillChanges += row.n;
    }
  }
  return s;
}

interface ToolGroupRow {
  conn: unknown;
  tool: unknown;
  attempted: number;
  direct: number;
  succeeded: number;
  tool_error: number;
  failed: number;
  denied: number;
  approval_required: number;
  groups: number;
}

/** One daily count of tool calls. */
interface DayRow {
  d: number;
  attempted: number;
  succeeded: number;
  tool_error: number;
  failed: number;
  denied: number;
}

/** One row of the combined figures pass: `s` summary, `d` daily or `t` top-tool row. */
interface PassRow {
  kind: 's' | 'd' | 't';
  action: string | null;
  outcome: string | null;
  decision: string | null;
  conn: unknown;
  tool: unknown;
  d: number | null;
  direct: number | null;
  upstream_error: number | null;
  unknown: number | null;
  n: number;
  succeeded: number | null;
  tool_error: number | null;
  failed: number | null;
  denied: number | null;
  approval_required: number | null;
  groups: number | null;
  rk: number | null;
}

const toolRow = (row: ToolGroupRow): UsageToolRow => ({
  connectionId: safeName(row.conn),
  tool: safeName(row.tool),
  attempted: row.attempted,
  direct: row.direct,
  succeeded: row.succeeded,
  toolError: row.tool_error,
  failed: row.failed,
  denied: row.denied,
  approvalRequired: row.approval_required,
});

/** The measures the comparison reports, with the summary field each reads. */
const COMPARED: readonly [string, keyof Summary][] = [
  ['tools.invoke.attempted', 'attempted'],
  ['tools.invoke.succeeded', 'succeeded'],
  ['tools.invoke.tool_error', 'toolError'],
  ['tools.invoke.failed', 'failed'],
  ['tools.invoke.denied', 'denied'],
  ['tools.invoke.approval_required', 'approvalRequired'],
  ['approvals.approved', 'approved'],
  ['approvals.executed', 'approvalsExecuted'],
  ['audit.errors', 'errors'],
  ['audit.denials', 'denials'],
];

const MEASURES = new Map(USAGE_MEASURES.map((measure) => [measure.id, measure]));

export function createUsageService(options: UsageServiceOptions): UsageService {
  const { db, retentionDays } = options;
  const diagnosticRetentionDays = Math.min(options.diagnosticRetentionDays, retentionDays);

  /** Whether a window starts before a source's retention horizon. */
  const pastRetention = (window: Window, days: number) => window.since < options.now() - days * DAY_MS;

  function figure(
    measure: string,
    value: number | null,
    fields: {
      availability?: UsageAvailability;
      provenance?: UsageProvenance;
      freshness?: UsageFreshness;
      reasons?: UsageCoverageReason[];
      sampleSize?: number | null;
    } = {},
  ): UsageFigure {
    const definition = MEASURES.get(measure);
    if (!definition) throw new Error(`unknown usage measure ${measure}`);
    const availability = value === null ? 'unavailable' : (fields.availability ?? definition.availability);
    const reasons = [...new Set(fields.reasons ?? [])];
    return {
      measure,
      value,
      unit: definition.unit,
      availability,
      provenance: fields.provenance ?? definition.provenance,
      freshness: availability === 'unavailable' ? 'not_applicable' : (fields.freshness ?? 'live'),
      coverage: { complete: reasons.length === 0 && availability === 'measured', reasons },
      denominator: definition.denominator,
      sampleSize: fields.sampleSize ?? null,
    };
  }

  async function summary(owner: string, window: Window): Promise<Summary> {
    const { results } = await db
      .prepare(
        `SELECT action, outcome,
                CASE WHEN action = '${INVOKE}' THEN ${DIRECT_SQL} ELSE 0 END AS direct,
                CASE WHEN action = '${INVOKE}' THEN ${flagSql('$.upstreamError')} ELSE 0 END AS upstream_error,
                CASE WHEN action = '${INVOKE}' THEN ${flagSql('$.outcomeUnknown')} ELSE 0 END AS unknown,
                CASE WHEN action = 'gateway.approval.decide' THEN ${detailFieldSql('$.decision')} END AS decision,
                COUNT(*) AS n
           FROM audit_events
          WHERE subject = ? AND at >= ? AND at < ?
          GROUP BY action, outcome, direct, upstream_error, unknown, decision`,
      )
      .bind(owner, window.since, window.until)
      .all<SummaryRow>();
    return summarize(results);
  }

  /**
   * One page of the owner's tool ranking in the window, most attempted first, with the number of
   * distinct (connection, tool) pairs. Every value is bound.
   */
  async function toolGroups(
    owner: string,
    window: Window,
    filters: { connectionId: string | null; via: string | null },
    limit: number,
    offset: number,
  ): Promise<{ rows: UsageToolRow[]; groups: number }> {
    const clauses: string[] = [];
    const params: SqlValue[] = [];
    if (filters.connectionId !== null) {
      clauses.push('conn = ?');
      params.push(filters.connectionId);
    }
    if (filters.via !== null) clauses.push(filters.via === 'direct' ? 'direct = 1' : 'direct = 0');
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const { results } = await db
      .prepare(
        `SELECT conn, tool, COUNT(*) AS attempted, SUM(direct) AS direct,
                SUM(outcome = 'success') AS succeeded,
                SUM(outcome = 'error' AND upstream_error = 1) AS tool_error,
                SUM(outcome = 'error' AND upstream_error = 0) AS failed,
                SUM(outcome = 'denied') AS denied,
                SUM(outcome = 'approval_required') AS approval_required,
                COUNT(*) OVER () AS groups
           FROM (SELECT outcome, ${detailFieldSql('$.connectionId')} AS conn, ${detailFieldSql('$.tool')} AS tool,
                        ${DIRECT_SQL} AS direct, ${flagSql('$.upstreamError')} AS upstream_error
                   FROM audit_events
                  WHERE subject = ? AND at >= ? AND at < ? AND action = '${INVOKE}')
           ${where}
          GROUP BY conn, tool
          ORDER BY attempted DESC, conn, tool
          LIMIT ? OFFSET ?`,
      )
      .bind(owner, window.since, window.until, ...params, limit, offset)
      .all<ToolGroupRow>();
    return { rows: results.map(toolRow), groups: results[0]?.groups ?? 0 };
  }

  /**
   * The headline summary, the top tools and the daily counts of one window from one pass over the
   * owner's audit records: each row's detail is parsed once, in a materialized CTE, and the three
   * groupings read it. Each answers exactly what {@link summary}, {@link toolGroups} (unfiltered, first
   * page of {@link USAGE_TOP_TOOLS}) and a daily grouping of the tool calls would.
   */
  async function figuresPass(
    owner: string,
    window: Window,
  ): Promise<{ summary: Summary; top: { rows: UsageToolRow[]; groups: number }; days: DayRow[] }> {
    const { results } = await db
      .prepare(
        `WITH e AS MATERIALIZED (
           SELECT action, outcome, at,
                  CASE WHEN action = '${INVOKE}' THEN ${DIRECT_SQL} ELSE 0 END AS direct,
                  CASE WHEN action = '${INVOKE}' THEN ${flagSql('$.upstreamError')} ELSE 0 END AS upstream_error,
                  CASE WHEN action = '${INVOKE}' THEN ${flagSql('$.outcomeUnknown')} ELSE 0 END AS unknown,
                  CASE WHEN action = 'gateway.approval.decide' THEN ${detailFieldSql('$.decision')} END AS decision,
                  CASE WHEN action = '${INVOKE}' THEN ${detailFieldSql('$.connectionId')} END AS conn,
                  CASE WHEN action = '${INVOKE}' THEN ${detailFieldSql('$.tool')} END AS tool
             FROM audit_events
            WHERE subject = ? AND at >= ? AND at < ?)
         SELECT 's' AS kind, action, outcome, decision, NULL AS conn, NULL AS tool, NULL AS d, direct,
                upstream_error, unknown, COUNT(*) AS n, NULL AS succeeded, NULL AS tool_error, NULL AS failed,
                NULL AS denied, NULL AS approval_required, NULL AS groups, NULL AS rk
           FROM e GROUP BY action, outcome, direct, upstream_error, unknown, decision
         UNION ALL
         SELECT 'd', NULL, NULL, NULL, NULL, NULL, at / ${DAY_MS}, NULL, NULL, NULL, COUNT(*),
                SUM(outcome = 'success'), SUM(outcome = 'error' AND upstream_error = 1),
                SUM(outcome = 'error' AND upstream_error = 0), SUM(outcome = 'denied'), NULL, NULL, NULL
           FROM e WHERE action = '${INVOKE}' GROUP BY at / ${DAY_MS}
         UNION ALL
         SELECT * FROM (
           SELECT 't', NULL, NULL, NULL, conn, tool, NULL, SUM(direct), NULL, NULL, COUNT(*),
                  SUM(outcome = 'success'), SUM(outcome = 'error' AND upstream_error = 1),
                  SUM(outcome = 'error' AND upstream_error = 0), SUM(outcome = 'denied'),
                  SUM(outcome = 'approval_required'), COUNT(*) OVER (),
                  ROW_NUMBER() OVER (ORDER BY COUNT(*) DESC, conn, tool)
             FROM e WHERE action = '${INVOKE}'
            GROUP BY conn, tool
            ORDER BY COUNT(*) DESC, conn, tool
            LIMIT ?)`,
      )
      .bind(owner, window.since, window.until, USAGE_TOP_TOOLS)
      .all<PassRow>();
    const summaryRows: SummaryRow[] = [];
    const tools: PassRow[] = [];
    const days: DayRow[] = [];
    for (const row of results) {
      if (row.kind === 's') {
        summaryRows.push({
          action: String(row.action),
          outcome: String(row.outcome),
          direct: Number(row.direct),
          upstream_error: Number(row.upstream_error),
          unknown: Number(row.unknown),
          decision: row.decision === null ? null : String(row.decision),
          n: row.n,
        });
      } else if (row.kind === 'd') {
        days.push({
          d: Number(row.d),
          attempted: row.n,
          succeeded: row.succeeded ?? 0,
          tool_error: row.tool_error ?? 0,
          failed: row.failed ?? 0,
          denied: row.denied ?? 0,
        });
      } else tools.push(row);
    }
    tools.sort((a, b) => (a.rk ?? 0) - (b.rk ?? 0));
    days.sort((a, b) => a.d - b.d);
    return {
      summary: summarize(summaryRows),
      top: {
        rows: tools.map((row) =>
          toolRow({
            conn: row.conn,
            tool: row.tool,
            attempted: row.n,
            direct: Number(row.direct),
            succeeded: row.succeeded ?? 0,
            tool_error: row.tool_error ?? 0,
            failed: row.failed ?? 0,
            denied: row.denied ?? 0,
            approval_required: row.approval_required ?? 0,
            groups: row.groups ?? 0,
          }),
        ),
        groups: tools[0]?.groups ?? 0,
      },
      days,
    };
  }

  async function percentiles(owner: string, window: Window): Promise<{ n: number; values: Map<number, number> }> {
    const ranks = USAGE_PERCENTILES.map((q) => {
      const per100 = Math.round(q * 100);
      return { q, sql: `(n * ${per100} + 99) / 100` };
    });
    // Nearest rank, ceil(q * n), in integer arithmetic; one ordered pass over the executed calls.
    const { results } = await db
      .prepare(
        `WITH d AS (
           SELECT CAST(json_extract(detail, '$.durationMs') AS REAL) AS v FROM audit_events
            WHERE subject = ? AND at >= ? AND at < ? AND action = '${INVOKE}' AND outcome IN ('success', 'error')
              AND CASE WHEN json_valid(detail) THEN json_type(detail, '$.durationMs') IN ('integer', 'real') ELSE 0 END),
         r AS (SELECT v, ROW_NUMBER() OVER (ORDER BY v) AS rn, COUNT(*) OVER () AS n FROM d)
         SELECT v, rn, n, ${ranks.map((rank, i) => `rn = ${rank.sql} AS r${i}`).join(', ')}
           FROM r WHERE ${ranks.map((rank) => `rn = ${rank.sql}`).join(' OR ')}`,
      )
      .bind(owner, window.since, window.until)
      .all<Record<string, number>>();
    const values = new Map<number, number>();
    let n = 0;
    for (const row of results) {
      n = row.n ?? 0;
      ranks.forEach((rank, i) => {
        if (row[`r${i}`] === 1 && typeof row.v === 'number') values.set(rank.q, row.v);
      });
    }
    return { n, values };
  }

  async function report(owner: string, input: UsageQuery): Promise<UsageReport> {
    const now = options.now();
    const window = resolveUsageWindow(input, now);
    const auditReasons: UsageCoverageReason[] = pastRetention(window, retentionDays) ? ['retention'] : [];
    const errorReasons: UsageCoverageReason[] = pastRetention(window, diagnosticRetentionDays) ? ['retention'] : [];

    const { summary: s, top, days: dayRows } = await figuresPass(owner, window);

    const { results: codeRows } = await db
      .prepare(
        `SELECT ${ERROR_CODE_SQL} AS code, SUM(outcome = 'error') AS errors, SUM(outcome = 'denied') AS denials,
                COUNT(*) AS n
           FROM audit_events
          WHERE subject = ? AND at >= ? AND at < ? AND outcome IN ('error', 'denied')
          GROUP BY code ORDER BY n DESC, code LIMIT ?`,
      )
      .bind(owner, window.since, window.until, USAGE_TOP_ERROR_CODES)
      .all<{ code: string; errors: number; denials: number }>();
    const codes = codeRows.map((row) => ({
      errorCode: neutralizeText(scrubAuditText(row.code)),
      errors: row.errors,
      denials: row.denials,
    }));
    const listedErrors = codes.reduce((sum, row) => sum + row.errors, 0);
    const listedDenials = codes.reduce((sum, row) => sum + row.denials, 0);
    const otherCodes =
      s.errors - listedErrors > 0 || s.denials - listedDenials > 0
        ? { errors: s.errors - listedErrors, denials: s.denials - listedDenials }
        : null;

    const listed = (key: keyof Omit<UsageToolRow, 'connectionId' | 'tool'>) =>
      top.rows.reduce((sum, row) => sum + row[key], 0);
    const otherTools =
      top.groups > top.rows.length
        ? {
            attempted: s.attempted - listed('attempted'),
            direct: s.direct - listed('direct'),
            succeeded: s.succeeded - listed('succeeded'),
            toolError: s.toolError - listed('toolError'),
            failed: s.failed - listed('failed'),
            denied: s.denied - listed('denied'),
            approvalRequired: s.approvalRequired - listed('approvalRequired'),
          }
        : null;

    const latency = await percentiles(owner, window);

    let traces: { total: number; search: number; inspect: number } | null = null;
    if (options.localTraces) {
      const toolNameSql = `CASE WHEN json_valid(spans) THEN CASE WHEN json_extract(spans, '$[0].a."mcp.method.name"') = 'tools/call' THEN json_extract(spans, '$[0].a."gen_ai.tool.name"') END END`;
      const row = await db
        .prepare(
          `SELECT COUNT(*) AS total, SUM(t = 'mcp_search_tools') AS search, SUM(t = 'mcp_get_tool') AS inspect
             FROM (SELECT ${toolNameSql} AS t FROM trace_summaries WHERE owner = ? AND started_at >= ? AND started_at < ?)`,
        )
        .bind(owner, window.since, window.until)
        .first<{ total: number; search: number | null; inspect: number | null }>();
      traces = { total: row?.total ?? 0, search: row?.search ?? 0, inspect: row?.inspect ?? 0 };
    }

    const { results: jobRows } = await db
      .prepare(
        'SELECT status, COUNT(*) AS n FROM jobs WHERE owner = ? AND created_at >= ? AND created_at < ? GROUP BY status',
      )
      .bind(owner, window.since, window.until)
      .all<{ status: string; n: number }>();
    const jobs = (status: string) => jobRows.find((row) => row.status === status)?.n ?? 0;

    let deliveries: Record<string, number> | null = null;
    if (options.eventsEnabled) {
      const { results } = await db
        .prepare(
          `SELECT d.status, COUNT(*) AS n
             FROM event_subscriptions s JOIN event_deliveries d ON d.subscription_id = s.id
            WHERE s.owner = ? AND d.owner = ? AND d.updated_at >= ? AND d.updated_at < ?
            GROUP BY d.status`,
        )
        .bind(owner, owner, window.since, window.until)
        .all<{ status: string; n: number }>();
      deliveries = Object.fromEntries(results.map((row) => [row.status, row.n]));
    }

    const artifacts = await db
      .prepare(
        'SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS bytes FROM artifacts WHERE owner = ? AND created_at >= ? AND created_at < ?',
      )
      .bind(owner, window.since, window.until)
      .first<{ n: number; bytes: number }>();

    const executed = s.succeeded + s.toolError + s.failed;
    const traceReasons: UsageCoverageReason[] = traces
      ? ['sampled', ...(pastRetention(window, TRACE_RETENTION_DAYS) ? (['retention'] as const) : [])]
      : ['feature_off'];
    const traceFigure = (measure: string, value: number | undefined) =>
      figure(measure, traces ? (value ?? 0) : null, { freshness: 'after_response', reasons: traceReasons });
    const audit = (measure: string, value: number) => figure(measure, value, { reasons: auditReasons });

    const figures: UsageFigure[] = [
      figure('requests.total', null, { reasons: ['not_recorded'] }),
      traceFigure('requests.stored_traces', traces?.total),
      traceFigure('tools.search.stored_traces', traces?.search),
      traceFigure('tools.inspect.stored_traces', traces?.inspect),
      audit('tools.invoke.attempted', s.attempted),
      audit('tools.invoke.attempted.meta', s.attempted - s.direct),
      audit('tools.invoke.attempted.direct', s.direct),
      audit('tools.invoke.executed', executed),
      audit('tools.invoke.succeeded', s.succeeded),
      audit('tools.invoke.tool_error', s.toolError),
      audit('tools.invoke.failed', s.failed),
      audit('tools.invoke.outcome_unknown', s.unknown),
      audit('tools.invoke.denied', s.denied),
      audit('tools.invoke.approval_required', s.approvalRequired),
      figure('tools.invoke.success_rate', executed === 0 ? null : s.succeeded / executed, { reasons: auditReasons }),
      ...USAGE_PERCENTILES.map((q) => {
        const enough = latency.n >= minSampleFor(q);
        return figure(
          `tools.invoke.upstream_ms.p${Math.round(q * 100)}`,
          enough ? (latency.values.get(q) ?? null) : null,
          {
            reasons: enough ? auditReasons : [...auditReasons, 'insufficient_sample'],
            sampleSize: latency.n,
          },
        );
      }),
      audit('approvals.approved', s.approved),
      audit('approvals.denied', s.approvalsDenied),
      audit('approvals.executed', s.approvalsExecuted),
      figure('tasks.accepted', null, { reasons: ['not_recorded'] }),
      figure('audit.errors', s.errors, { reasons: errorReasons }),
      figure('audit.denials', s.denials, { reasons: errorReasons }),
      audit('skills.library_changes', s.skillChanges),
      figure('cache.hits', null, { reasons: ['not_recorded'] }),
      ...(['created', 'completed', 'failed', 'cancelled'] as const).map((status) =>
        figure(`jobs.${status}`, status === 'created' ? jobRows.reduce((sum, row) => sum + row.n, 0) : jobs(status), {
          reasons: ['expires'],
        }),
      ),
      ...(['delivered', 'dead'] as const).map((status) =>
        figure(`events.deliveries.${status}`, deliveries ? (deliveries[status] ?? 0) : null, {
          reasons: deliveries ? ['expires'] : ['feature_off'],
        }),
      ),
      figure('artifacts.created', artifacts?.n ?? 0, { reasons: ['expires'] }),
      figure('artifacts.bytes', artifacts?.bytes ?? 0, { reasons: ['expires'] }),
      figure('cost.attributed', null, { reasons: ['not_recorded'] }),
    ];

    let comparison: UsageReport['comparison'] = null;
    if (input.compare === 'previous') {
      const length = window.until - window.since;
      const previousWindow = { since: window.since - length, until: window.since };
      const previous = await summary(owner, previousWindow);
      comparison = {
        window: { since: iso(previousWindow.since), until: iso(previousWindow.until) },
        partial: pastRetention(previousWindow, retentionDays),
        changes: COMPARED.map(([measure, key]) => ({
          measure,
          current: s[key],
          previous: previous[key],
          delta: s[key] - previous[key],
        })),
      };
    }

    const reasons = new Set<(typeof USAGE_PARTIAL_REASONS)[number]>();
    if (auditReasons.length > 0 || errorReasons.length > 0 || comparison?.partial) reasons.add('retention');
    if (otherTools !== null || otherCodes !== null) reasons.add('capped');
    if (traces) reasons.add('sampled');
    if (!traces || !deliveries) reasons.add('feature_off');
    const partialReasons = USAGE_PARTIAL_REASONS.filter((reason) => reasons.has(reason));

    return {
      schema: USAGE_SCHEMA,
      dictionaryVersion: USAGE_DICTIONARY_VERSION,
      window: { since: iso(window.since), until: iso(window.until) },
      computedAt: iso(now),
      retentionDays,
      figures,
      tools: { items: top.rows, distinctTools: top.groups, other: otherTools },
      errorCodes: { items: codes, other: otherCodes },
      daily: dayRows.map((row) => ({
        day: day(row.d * DAY_MS),
        attempted: row.attempted,
        succeeded: row.succeeded,
        toolError: row.tool_error,
        failed: row.failed,
        denied: row.denied,
      })),
      comparison,
      cost: {
        status: 'unknown',
        amount: null,
        currency: null,
        basis: null,
        rateVersion: null,
        reason:
          'No provider usage (tokens, model, billed amount) reaches the gateway and no infrastructure rate is documented, so cost is unknown, not zero',
      },
      partial: partialReasons.length > 0,
      partialReasons,
    };
  }

  async function tools(owner: string, input: UsageToolsQuery): Promise<UsageToolPage> {
    const limit = input.limit ?? DEFAULT_PAGE_SIZE;
    let window: Window;
    let requestedUntil: number | null;
    let offset = 0;
    let connectionId = input.connectionId ?? null;
    let via: string | null = input.via ?? null;
    if (input.cursor !== undefined) {
      const cursor = await options.cursors.open(owner, input.cursor);
      const invalid = () =>
        new ObservabilityQueryError(
          'invalid_cursor',
          'The cursor is not valid for this query: repeat it without cursor, or with the same window and filters',
        );
      if (!cursor) throw invalid();
      const sinceChanged = input.since !== undefined && Date.parse(input.since) !== cursor.since;
      const untilChanged = input.until !== undefined ? Date.parse(input.until) !== cursor.requestedUntil : false;
      if (
        sinceChanged ||
        untilChanged ||
        (input.connectionId !== undefined && input.connectionId !== cursor.connectionId) ||
        (input.via !== undefined && input.via !== cursor.via)
      ) {
        throw invalid();
      }
      window = { since: cursor.since, until: cursor.until };
      requestedUntil = cursor.requestedUntil;
      offset = cursor.offset;
      connectionId = cursor.connectionId;
      via = cursor.via;
    } else {
      window = resolveUsageWindow(input, options.now());
      requestedUntil = input.until === undefined ? null : Date.parse(input.until);
    }
    // Never past the drilldown cap: the ranking stops there and the answer says so.
    const take = Math.max(0, Math.min(limit, MAX_USAGE_DRILLDOWN_TOOLS - offset));
    const page =
      take > 0 ? await toolGroups(owner, window, { connectionId, via }, take, offset) : { rows: [], groups: 0 };
    const reached = offset + page.rows.length;
    const capped = page.groups > MAX_USAGE_DRILLDOWN_TOOLS;
    const more = page.rows.length === take && reached < Math.min(page.groups, MAX_USAGE_DRILLDOWN_TOOLS);
    const nextCursor = more
      ? await options.cursors.seal(owner, {
          offset: reached,
          since: window.since,
          until: window.until,
          requestedUntil,
          connectionId,
          via,
        })
      : null;
    const reasons: (typeof USAGE_PARTIAL_REASONS)[number][] = [];
    if (pastRetention(window, retentionDays)) reasons.push('retention');
    if (capped) reasons.push('capped');
    return {
      schema: USAGE_SCHEMA,
      dictionaryVersion: USAGE_DICTIONARY_VERSION,
      window: { since: iso(window.since), until: iso(window.until) },
      retentionDays,
      items: page.rows,
      nextCursor,
      partial: reasons.length > 0,
      partialReasons: reasons,
    };
  }

  function dictionary(): UsageDictionaryView {
    return {
      schema: USAGE_SCHEMA,
      dictionaryVersion: USAGE_DICTIONARY_VERSION,
      units: [...USAGE_UNITS],
      availability: [...USAGE_AVAILABILITY],
      coverageReasons: [...USAGE_COVERAGE_REASONS],
      percentiles: USAGE_PERCENTILES.map((q) => ({ percentile: q, minSampleSize: minSampleFor(q) })),
      measures: USAGE_MEASURES.map((measure) => ({ ...measure, caveats: [...measure.caveats] })),
      events: USAGE_EVENTS.map((event) => ({ ...event, fields: [...event.fields], measures: [...event.measures] })),
      neverRead: [...USAGE_NEVER_READ],
    };
  }

  function controls(): TelemetryControls {
    const status = options.telemetryStatus();
    return {
      schema: USAGE_SCHEMA,
      localDiagnostics: {
        enabled: true,
        auditRetentionDays: retentionDays,
        diagnosticRetentionDays,
        localTraces: status.localTraces,
        configuredBy: 'operator_env',
      },
      otlpExport: {
        collector: status.collector,
        traces: status.traces,
        metrics: status.metrics,
        logs: status.logs,
        configuredBy: 'operator_env',
      },
      productAnalytics: {
        enabled: false,
        receiver: null,
        outboundCalls: false,
        configurable: false,
        description:
          'This gateway has no product analytics: no receiver, no collection and no outbound call, on fresh installs, upgrades and self-hosted instances alike. Turning OTLP export off never affects local diagnostics or audit',
      },
      changes: {
        api: null,
        description:
          'Retention, local trace storage and OTLP export are set by the operator in the environment (OBSERVABILITY_ENABLED, OTEL_* variables, gateway module options) and take effect on restart or redeploy; no route or tool changes them',
      },
    };
  }

  return {
    report,
    tools,
    dictionary,
    controls,
    async exportReport(owner, input) {
      const { format, ...query } = input;
      const built = await report(owner, query);
      const name = `usage-${built.window.since.slice(0, 10)}-${built.window.until.slice(0, 10)}`;
      return format === 'csv'
        ? { schema: USAGE_SCHEMA, format, mediaType: 'text/csv', filename: `${name}.csv`, content: toCsv(built) }
        : {
            schema: USAGE_SCHEMA,
            format,
            mediaType: 'application/json',
            filename: `${name}.json`,
            content: JSON.stringify(built),
          };
    },
  };
}
