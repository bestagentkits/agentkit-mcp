import { scrubAuditText } from '../audit/audit.js';
import type { SqlDatabase, SqlValue } from '../store/sql.js';
import type { CursorCodec, UsageToolsCursor } from './cursor.js';
import { detailFieldSql, ERROR_CODE_SQL, neutralizeText } from './envelope.js';
import {
  PRODUCT_ANALYTICS_FIELDS,
  PRODUCT_ANALYTICS_NEVER,
  PRODUCT_ANALYTICS_SCHEMA,
  PRODUCT_ANALYTICS_SETTING,
  type ProductAnalyticsPayload,
  type ProductAnalyticsState,
} from './product-analytics.js';
import { ObservabilityQueryError } from './query-service.js';
import { TRACE_RETENTION_DAYS } from './trace-views.js';
import {
  estimateInfrastructureCost,
  type PricedFigure,
  RATEABLE_MEASURES,
  type RateableMeasure,
  type UsageRateCard,
} from './usage-cost.js';
import {
  minSampleFor,
  USAGE_AVAILABILITY,
  USAGE_COVERAGE_KINDS,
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

/** The product analytics control the usage service reports: the opt-in state and its preview. */
export interface ProductAnalyticsControl extends ProductAnalyticsState {
  preview: ProductAnalyticsPayload;
}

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
  /** Days a stored trace is kept; defaults to {@link TRACE_RETENTION_DAYS}. */
  traceRetentionDays?: number;
  /** The operator's infrastructure rate card; without one, cost stays unknown. */
  rateCard?: UsageRateCard | undefined;
  /** The product analytics opt-in and its payload preview. */
  productAnalytics: () => ProductAnalyticsControl;
  /** Each retention and quota setting of the local diagnostics, with the value in force and its bounds. */
  diagnosticSettings: TelemetryControls['localDiagnostics']['settings'];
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

/** Headline counts of one window, from one aggregate audit read. */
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
  /** Every audit record of the window, of any action. */
  records: number;
}

/**
 * The columns of one audit record that the summary counts read, each computed from `detail` only for
 * the actions it applies to. {@link SUMMARY_COUNTS} is written over these names.
 */
const SUMMARY_COLUMNS_SQL = `action, outcome,
  CASE WHEN action = '${INVOKE}' THEN ${DIRECT_SQL} ELSE 0 END AS direct,
  CASE WHEN action = '${INVOKE}' THEN ${flagSql('$.upstreamError')} ELSE 0 END AS upstream_error,
  CASE WHEN action = '${INVOKE}' THEN ${flagSql('$.outcomeUnknown')} ELSE 0 END AS unknown,
  CASE WHEN action = 'gateway.approval.decide' THEN ${detailFieldSql('$.decision')} END AS decision`;

/** Each headline count and the condition, over {@link SUMMARY_COLUMNS_SQL}, of the records it counts. */
const SUMMARY_COUNTS: readonly [keyof Summary, string][] = [
  ['attempted', `action = '${INVOKE}'`],
  ['direct', `action = '${INVOKE}' AND direct = 1`],
  ['succeeded', `action = '${INVOKE}' AND outcome = 'success'`],
  ['toolError', `action = '${INVOKE}' AND outcome = 'error' AND upstream_error = 1`],
  ['failed', `action = '${INVOKE}' AND outcome = 'error' AND upstream_error = 0`],
  ['unknown', `action = '${INVOKE}' AND outcome = 'error' AND upstream_error = 0 AND unknown = 1`],
  ['denied', `action = '${INVOKE}' AND outcome = 'denied'`],
  ['approvalRequired', `action = '${INVOKE}' AND outcome = 'approval_required'`],
  ['approved', `action = 'gateway.approval.decide' AND outcome = 'success' AND decision = 'approved'`],
  ['approvalsDenied', `action = 'gateway.approval.decide' AND outcome = 'success' AND decision = 'denied'`],
  ['approvalsExecuted', `action = 'gateway.approval.consume' AND outcome = 'success'`],
  ['skillChanges', `substr(action, 1, 14) = 'gateway.skill.' AND outcome = 'success'`],
  ['errors', `outcome = 'error'`],
  ['denials', `outcome = 'denied'`],
  ['records', '1'],
];

/**
 * The summary as one JSON object, aggregated over rows of {@link SUMMARY_COLUMNS_SQL}: each row
 * counts `weight` times (1 for an audit record, `n` for a pre-grouped row). Never null, so an empty
 * window counts 0.
 */
const summaryJsonSql = (weight: string) =>
  `json_object(${SUMMARY_COUNTS.map(([key, when]) => `'${key}', COALESCE(SUM(CASE WHEN ${when} THEN ${weight} ELSE 0 END), 0)`).join(', ')})`;

function parseSummary(json: unknown): Summary {
  const parsed = JSON.parse(String(json)) as Record<string, unknown>;
  return Object.fromEntries(SUMMARY_COUNTS.map(([key]) => [key, Number(parsed[key] ?? 0)])) as unknown as Summary;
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
  conn_name?: unknown;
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

/**
 * One row of the figures pass: `s` the summary (as JSON), `d` a day, `t` a top tool, `c` a top error
 * code, or `p` a latency value at one or more percentile ranks (bit i of `ranks` set for the i-th of
 * {@link USAGE_PERCENTILES}).
 */
interface PassRow {
  kind: 's' | 'd' | 't' | 'c' | 'p';
  summary: string | null;
  conn: unknown;
  tool: unknown;
  code: string | null;
  d: number | null;
  v: number | null;
  n: number;
  direct: number | null;
  succeeded: number | null;
  tool_error: number | null;
  failed: number | null;
  denied: number | null;
  approval_required: number | null;
  errors: number | null;
  denials: number | null;
  groups: number | null;
  rk: number | null;
  ranks: number | null;
}

/** A sum of `n` over the pre-grouped rows that match `when`. */
const sumN = (when: string) => `SUM(CASE WHEN ${when} THEN n ELSE 0 END)`;

/**
 * The current name of a ranked connection, read with its row so no reader has to show the internal id:
 * the owner's own connection, else the share a member calls while they are still in its workspace.
 * Takes the owner twice.
 */
const connectionNameSql = (conn: string) => `COALESCE(
  (SELECT name FROM upstream_connections WHERE owner = ? AND id = ${conn}),
  (SELECT s.name FROM api_workspace_shares s
     JOIN api_workspace_members m ON m.workspace_id = s.workspace_id AND m.subject = ?
    WHERE s.connection_id = ${conn} LIMIT 1))`;

const toolRow = (row: ToolGroupRow): UsageToolRow => ({
  connectionId: safeName(row.conn),
  ...(row.conn_name ? { connectionName: safeName(row.conn_name) ?? undefined } : {}),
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
  const traceRetentionDays = options.traceRetentionDays ?? TRACE_RETENTION_DAYS;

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
      freshness: availability === 'unavailable' ? 'not_applicable' : (fields.freshness ?? definition.freshness),
      coverage: { complete: reasons.length === 0 && availability === 'measured', reasons },
      denominator: definition.denominator,
      sampleSize: fields.sampleSize ?? null,
    };
  }

  /**
   * The cost of a report from its figures: an estimate priced with the operator rate card, when one
   * is configured and something it prices was measured; otherwise unknown. Provider cost is always
   * unknown, since no authoritative token or billing record reaches the gateway.
   */
  function costOf(figures: readonly UsageFigure[]): {
    estimate: ReturnType<typeof estimateInfrastructureCost> | null;
    view: UsageReport['cost'];
  } {
    const providerUsage = {
      status: 'unknown' as const,
      reason:
        'No upstream result or gateway record carries authoritative token counts, model or billed amount, and the gateway makes no model call, so provider cost is unknown, never inferred',
    };
    const card = options.rateCard;
    if (!card) {
      return {
        estimate: null,
        view: {
          status: 'unknown',
          amount: null,
          currency: null,
          basis: null,
          rateVersion: null,
          complete: false,
          lines: [],
          providerUsage,
          reason:
            'No infrastructure rate card is configured (USAGE_RATE_CARD) and no provider usage reaches the gateway, so cost is unknown, not zero',
        },
      };
    }
    const priced = (measure: RateableMeasure): PricedFigure => {
      const found = figures.find((entry) => entry.measure === measure);
      if (!found) throw new Error(`no figure for rated measure ${measure}`);
      return { value: found.value, freshness: found.freshness, reasons: found.coverage.reasons };
    };
    const estimate = estimateInfrastructureCost(card, priced);
    const known = estimate.amount !== null;
    return {
      estimate,
      view: {
        status: known ? 'estimate' : 'unknown',
        amount: estimate.amount,
        currency: known ? card.currency : null,
        basis: known ? 'estimate' : null,
        rateVersion: known ? card.version : null,
        complete: known && estimate.reasons.length === 0,
        lines: estimate.lines,
        providerUsage,
        reason: known
          ? `Estimated from the operator rate card ${card.version} and the measured figures it prices; an estimate, never a bill, and without provider or model cost`
          : 'Every figure the rate card prices is unavailable on this instance (its feature is off), so cost is unknown, not zero',
      },
    };
  }

  /** The headline summary of one window: one pass over the owner's audit records, without a sort. */
  async function summary(owner: string, window: Window): Promise<Summary> {
    const row = await db
      .prepare(
        `SELECT ${summaryJsonSql('1')} AS summary
           FROM (SELECT ${SUMMARY_COLUMNS_SQL} FROM audit_events WHERE subject = ? AND at >= ? AND at < ?)`,
      )
      .bind(owner, window.since, window.until)
      .first<{ summary: string }>();
    return parseSummary(row?.summary ?? '{}');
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
                COUNT(*) OVER () AS groups,
                ${connectionNameSql('conn')} AS conn_name
           FROM (SELECT outcome, ${detailFieldSql('$.connectionId')} AS conn, ${detailFieldSql('$.tool')} AS tool,
                        ${DIRECT_SQL} AS direct, ${flagSql('$.upstreamError')} AS upstream_error
                   FROM audit_events
                  WHERE subject = ? AND at >= ? AND at < ? AND action = '${INVOKE}')
           ${where}
          GROUP BY conn, tool
          ORDER BY attempted DESC, conn, tool
          LIMIT ? OFFSET ?`,
      )
      .bind(owner, owner, owner, window.since, window.until, ...params, limit, offset)
      .all<ToolGroupRow>();
    return { rows: results.map(toolRow), groups: results[0]?.groups ?? 0 };
  }

  /**
   * The headline summary, the daily counts, the top tools, the top error codes and the latency
   * percentiles of one window, in one statement that reads the owner's audit records twice. The first
   * read parses each record once and groups the records, in one sort, by every column a count needs
   * (summary columns, connection, tool, error code and day); the groups are materialized and each
   * count is a rollup of them, so the rows read grow with the records once plus the groups, not with
   * the records once per answer. The second read groups the executed calls by duration, and the
   * percentiles walk those duration counts in ascending order instead of numbering every call. Each
   * answers exactly what {@link summary}, {@link toolGroups} (unfiltered, first page of
   * {@link USAGE_TOP_TOOLS}), a daily grouping of the tool calls, a grouping of the failures by error
   * code and a nearest-rank percentile over the ordered durations would.
   */
  async function figuresPass(
    owner: string,
    window: Window,
  ): Promise<{
    summary: Summary;
    top: { rows: UsageToolRow[]; groups: number };
    days: DayRow[];
    codes: { code: string; errors: number; denials: number }[];
    latency: { n: number; values: Map<number, number> };
  }> {
    // Nearest rank, ceil(q * n), in integer arithmetic over the duration counts in ascending order.
    const rankHits = USAGE_PERCENTILES.map((q, i) => {
      const rank = `(total * ${Math.round(q * 100)} + 99) / 100`;
      return `(CASE WHEN cum >= ${rank} AND cum - c < ${rank} THEN ${2 ** i} ELSE 0 END)`;
    }).join(' + ');
    const nulls = (count: number) => Array.from({ length: count }, () => 'NULL').join(', ');
    const { results } = await db
      .prepare(
        `WITH g AS MATERIALIZED (
           SELECT action, outcome, direct, upstream_error, unknown, decision, conn, tool, code, d, COUNT(*) AS n
             FROM (SELECT ${SUMMARY_COLUMNS_SQL},
                          CASE WHEN action = '${INVOKE}' THEN ${detailFieldSql('$.connectionId')} END AS conn,
                          CASE WHEN action = '${INVOKE}' THEN ${detailFieldSql('$.tool')} END AS tool,
                          CASE WHEN outcome IN ('error', 'denied') THEN ${ERROR_CODE_SQL} END AS code,
                          CASE WHEN action = '${INVOKE}' THEN at / ${DAY_MS} END AS d
                     FROM audit_events
                    WHERE subject = ? AND at >= ? AND at < ?)
            GROUP BY action, outcome, direct, upstream_error, unknown, decision, conn, tool, code, d),
         a AS MATERIALIZED (
           SELECT action, outcome, direct, upstream_error, unknown, decision, conn, tool, code, SUM(n) AS n FROM g
            GROUP BY action, outcome, direct, upstream_error, unknown, decision, conn, tool, code),
         h AS (
           SELECT CAST(json_extract(detail, '$.durationMs') AS REAL) AS v, COUNT(*) AS c FROM audit_events
            WHERE subject = ? AND at >= ? AND at < ? AND action = '${INVOKE}' AND outcome IN ('success', 'error')
              AND CASE WHEN json_valid(detail) THEN json_type(detail, '$.durationMs') IN ('integer', 'real') ELSE 0 END
            GROUP BY v)
         SELECT 's' AS kind, ${summaryJsonSql('n')} AS summary, NULL AS conn, NULL AS tool, NULL AS code, NULL AS d,
                NULL AS v, NULL AS n, NULL AS direct, NULL AS succeeded, NULL AS tool_error, NULL AS failed,
                NULL AS denied, NULL AS approval_required, NULL AS errors, NULL AS denials, NULL AS groups,
                NULL AS rk, NULL AS ranks
           FROM a
         UNION ALL
         SELECT 'd', NULL, NULL, NULL, NULL, d, NULL, SUM(n), NULL, ${sumN("outcome = 'success'")},
                ${sumN("outcome = 'error' AND upstream_error = 1")}, ${sumN("outcome = 'error' AND upstream_error = 0")},
                ${sumN("outcome = 'denied'")}, ${nulls(6)}
           FROM g WHERE action = '${INVOKE}' GROUP BY d
         UNION ALL
         SELECT * FROM (
           SELECT 't', NULL, conn, tool, ${connectionNameSql('a.conn')}, NULL, NULL, SUM(n), SUM(n * direct), ${sumN("outcome = 'success'")},
                  ${sumN("outcome = 'error' AND upstream_error = 1")}, ${sumN("outcome = 'error' AND upstream_error = 0")},
                  ${sumN("outcome = 'denied'")}, ${sumN("outcome = 'approval_required'")}, NULL, NULL,
                  COUNT(*) OVER (), ROW_NUMBER() OVER (ORDER BY SUM(n) DESC, conn, tool), NULL
             FROM a WHERE action = '${INVOKE}'
            GROUP BY conn, tool
            ORDER BY SUM(n) DESC, conn, tool
            LIMIT ?)
         UNION ALL
         SELECT * FROM (
           SELECT 'c', NULL, NULL, NULL, code, NULL, NULL, SUM(n), ${nulls(6)}, ${sumN("outcome = 'error'")},
                  ${sumN("outcome = 'denied'")}, NULL, ROW_NUMBER() OVER (ORDER BY SUM(n) DESC, code), NULL
             FROM a WHERE code IS NOT NULL
            GROUP BY code
            ORDER BY SUM(n) DESC, code
            LIMIT ?)
         UNION ALL
         SELECT 'p', NULL, NULL, NULL, NULL, NULL, v, total, ${nulls(10)}, ${rankHits}
           FROM (SELECT v, c, SUM(c) OVER (ORDER BY v ROWS UNBOUNDED PRECEDING) AS cum, SUM(c) OVER () AS total
                   FROM h)
          WHERE ${rankHits} > 0`,
      )
      .bind(
        owner,
        window.since,
        window.until,
        owner,
        window.since,
        window.until,
        owner,
        owner,
        USAGE_TOP_TOOLS,
        USAGE_TOP_ERROR_CODES,
      )
      .all<PassRow>();
    let parsedSummary: Summary = parseSummary('{}');
    const tools: PassRow[] = [];
    const codeRows: PassRow[] = [];
    const days: DayRow[] = [];
    const values = new Map<number, number>();
    let executed = 0;
    for (const row of results) {
      if (row.kind === 's') parsedSummary = parseSummary(row.summary ?? '{}');
      else if (row.kind === 'd') {
        days.push({
          d: Number(row.d),
          attempted: row.n,
          succeeded: row.succeeded ?? 0,
          tool_error: row.tool_error ?? 0,
          failed: row.failed ?? 0,
          denied: row.denied ?? 0,
        });
      } else if (row.kind === 't') tools.push(row);
      else if (row.kind === 'c') codeRows.push(row);
      else {
        executed = row.n;
        USAGE_PERCENTILES.forEach((q, i) => {
          if (((row.ranks ?? 0) & (2 ** i)) !== 0 && typeof row.v === 'number') values.set(q, row.v);
        });
      }
    }
    tools.sort((a, b) => (a.rk ?? 0) - (b.rk ?? 0));
    codeRows.sort((a, b) => (a.rk ?? 0) - (b.rk ?? 0));
    days.sort((a, b) => a.d - b.d);
    return {
      summary: parsedSummary,
      top: {
        rows: tools.map((row) =>
          toolRow({
            conn: row.conn,
            conn_name: row.code,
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
      codes: codeRows.map((row) => ({ code: String(row.code), errors: row.errors ?? 0, denials: row.denials ?? 0 })),
      latency: { n: executed, values },
    };
  }

  async function report(owner: string, input: UsageQuery): Promise<UsageReport> {
    const now = options.now();
    const window = resolveUsageWindow(input, now);
    const auditReasons: UsageCoverageReason[] = pastRetention(window, retentionDays) ? ['retention'] : [];
    const errorReasons: UsageCoverageReason[] = pastRetention(window, diagnosticRetentionDays) ? ['retention'] : [];

    const { summary: s, top, days: dayRows, codes: codeRows, latency } = await figuresPass(owner, window);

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

    const listed = (key: keyof Omit<UsageToolRow, 'connectionId' | 'connectionName' | 'tool'>) =>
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

    let traces: { total: number; search: number; inspect: number; bytes: number } | null = null;
    if (options.localTraces) {
      const toolNameSql = `CASE WHEN json_valid(spans) THEN CASE WHEN json_extract(spans, '$[0].a."mcp.method.name"') = 'tools/call' THEN json_extract(spans, '$[0].a."gen_ai.tool.name"') END END`;
      const row = await db
        .prepare(
          `SELECT COUNT(*) AS total, SUM(t = 'mcp_search_tools') AS search, SUM(t = 'mcp_get_tool') AS inspect,
                  COALESCE(SUM(b), 0) AS bytes
             FROM (SELECT ${toolNameSql} AS t, length(CAST(spans AS BLOB)) AS b
                     FROM trace_summaries WHERE owner = ? AND started_at >= ? AND started_at < ?)`,
        )
        // Count only traces still inside their retention: an expired trace is deleted on the next
        // trace write, so on a quiet instance it can linger past the horizon.
        .bind(owner, Math.max(window.since, options.now() - traceRetentionDays * DAY_MS), window.until)
        .first<{ total: number; search: number | null; inspect: number | null; bytes: number }>();
      traces = {
        total: row?.total ?? 0,
        search: row?.search ?? 0,
        inspect: row?.inspect ?? 0,
        bytes: row?.bytes ?? 0,
      };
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
      ? ['sampled', ...(pastRetention(window, traceRetentionDays) ? (['retention'] as const) : [])]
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
      figure('overhead.audit_records', s.records, { reasons: errorReasons }),
      figure('overhead.stored_trace_bytes', traces ? traces.bytes : null, {
        reasons: traces
          ? ['expires', ...(pastRetention(window, traceRetentionDays) ? (['retention'] as const) : [])]
          : ['feature_off'],
      }),
      figure('overhead.instrumentation_ms', null, { reasons: ['not_recorded'] }),
      figure('overhead.otlp_export', null, { reasons: ['not_recorded'] }),
      ...[
        'tokens.input',
        'tokens.output',
        'tokens.cache',
        'tokens.reasoning',
        'routing.decisions',
        'routing.fallbacks',
      ].map((measure) => figure(measure, null, { reasons: ['not_recorded'] })),
      figure('cost.attributed', null, { reasons: ['not_recorded'] }),
    ];
    const cost = costOf(figures);
    figures.push(
      figure('cost.infrastructure_estimate', cost.estimate?.amount ?? null, {
        freshness: cost.estimate?.freshness ?? 'live',
        reasons: cost.estimate ? cost.estimate.reasons : ['not_configured'],
      }),
      figure('cost.per_accepted_task', null, { reasons: ['not_recorded'] }),
    );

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
      cost: cost.view,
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
      coverageKinds: [...USAGE_COVERAGE_KINDS],
      percentiles: USAGE_PERCENTILES.map((q) => ({ percentile: q, minSampleSize: minSampleFor(q) })),
      measures: USAGE_MEASURES.map((measure) => ({ ...measure, caveats: [...measure.caveats] })),
      events: USAGE_EVENTS.map((event) => ({ ...event, fields: [...event.fields], measures: [...event.measures] })),
      neverRead: [...USAGE_NEVER_READ],
      rateableMeasures: [...RATEABLE_MEASURES],
      productAnalytics: {
        schema: PRODUCT_ANALYTICS_SCHEMA,
        fields: PRODUCT_ANALYTICS_FIELDS.map((field) => ({ ...field })),
        never: [...PRODUCT_ANALYTICS_NEVER],
      },
    };
  }

  function controls(): TelemetryControls {
    const status = options.telemetryStatus();
    const analytics = options.productAnalytics();
    const card = options.rateCard;
    return {
      schema: USAGE_SCHEMA,
      localDiagnostics: {
        enabled: true,
        auditRetentionDays: retentionDays,
        diagnosticRetentionDays,
        localTraces: status.localTraces,
        configuredBy: 'operator_env',
        settings: options.diagnosticSettings.map((setting) => ({ ...setting })),
      },
      otlpExport: {
        collector: status.collector,
        traces: status.traces,
        metrics: status.metrics,
        logs: status.logs,
        enabled: status.traces.exporting || status.metrics.exporting || status.logs.exporting,
        configuredBy: 'operator_env',
      },
      productAnalytics: {
        enabled: false,
        optedIn: analytics.optedIn,
        receiver: null,
        outboundCalls: false,
        configurable: true,
        setting: PRODUCT_ANALYTICS_SETTING,
        reason: analytics.reason,
        preview: analytics.preview,
        description: analytics.optedIn
          ? 'The operator opted this deployment in, but no first-party product analytics receiver exists, so nothing is collected, queued or sent. The preview shows the aggregate-only contribution it would make; a receiver can only be added by a reviewed code change after a privacy review'
          : 'Off: this deployment is not opted in (PRODUCT_ANALYTICS_OPT_IN), the default on fresh installs, upgrades and self-hosted instances alike. Nothing is collected or sent, and no receiver exists. Turning OTLP export or product analytics off never affects local diagnostics or audit',
      },
      costAttribution: {
        setting: 'USAGE_RATE_CARD',
        rateCard: card
          ? { currency: card.currency, version: card.version, rates: card.rates.map((rate) => ({ ...rate })) }
          : null,
        providerUsage: 'unknown',
      },
      changes: {
        api: null,
        description:
          'Retention, trace quota, OTLP export, the rate card and the product analytics opt-in are set by the operator in the environment (AUDIT_RETENTION_DAYS, DIAGNOSTIC_RETENTION_DAYS, LOCAL_TRACE_RETENTION_DAYS, LOCAL_TRACE_MAX_PER_OWNER, OTEL_* variables, USAGE_RATE_CARD, PRODUCT_ANALYTICS_OPT_IN) or gateway module options and take effect on restart or redeploy; no route or tool changes them',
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
