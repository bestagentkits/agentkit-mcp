import type { SqlDatabase, SqlValue } from '../store/sql.js';
import type { CursorCodec, TraceCursorFilters, TracePageCursor } from './cursor.js';
import { AUDIT_COLUMNS, type AuditRow, auditRecord, DIAGNOSTICS_SCHEMA, neutralizeText } from './envelope.js';
import { ObservabilityQueryError, resolveWindow } from './query-service.js';
import { type StoredSpan, storableAttributes, storableText } from './trace-store.js';
import {
  DEFAULT_TRACE_SAMPLING,
  MAX_TRACE_AUDIT_RECORDS,
  MAX_TRACE_REQUESTS,
  MAX_TRACE_VIEW_SPANS,
  SPAN_KINDS,
  SPAN_STATUSES,
  TRACE_KEPT_REASONS,
  TRACE_VIEW_PARTIAL_REASONS,
  type TraceKeptReason,
  type TracePage,
  type TraceSampling,
  type TraceSearchQuery,
  type TraceSpan,
  type TraceSummary,
  type TraceView,
} from './trace-views.js';
import { DEFAULT_PAGE_SIZE } from './views.js';

const DAY_MS = 86_400_000;
const HEX16 = /^[0-9a-f]{16}$/;
const HEX32 = /^[0-9a-f]{32}$/;
/** Ids a stored connection list may hold; anything else is dropped on read. */
const ID = /^[A-Za-z0-9._:/-]{1,128}$/;
/** Invocations whose audit records one trace lookup gathers. */
const MAX_RELATED_INVOCATIONS = 8;

export interface TraceQueryServiceOptions {
  db: SqlDatabase;
  now: () => number;
  /** Seals the Trace Explorer's page cursors, bound to the owner. */
  cursors: CursorCodec<TracePageCursor>;
  /** The settings the store runs with; reported in every answer. */
  sampling?: TraceSampling;
}

/**
 * Read-only queries over the owner's stored traces (`trace_summaries`). Every statement binds the
 * owner (the caller's token subject) and the retention horizon, so no input reaches another owner's
 * rows or a row past retention, whatever trace id a caller names: a trace id is only a filter, never
 * a grant, and a trace several owners' requests share shows each owner only their own requests.
 */
export interface TraceQueryService {
  /** The owner's stored requests by window and allowlisted filters, newest first, in pages. */
  searchTraces(owner: string, input: TraceSearchQuery): Promise<TracePage>;
  /** One trace as a waterfall of the owner's requests in it, or null when the owner has none. */
  getTrace(owner: string, traceId: string): Promise<TraceView | null>;
  /**
   * Up to `limit` of the owner's stored request summaries matching Trace Explorer filters over one
   * window, newest first, in one statement; `more` when more matched. The export and share surfaces
   * build on it. Span lists are never read.
   */
  exportTraces(owner: string, input: TraceFilterInput, limit: number): Promise<TraceExport>;
}

/** The window and Trace Explorer filters of a query, without paging. */
export type TraceFilterInput = Omit<TraceSearchQuery, 'limit' | 'cursor'>;

/** What {@link TraceQueryService.exportTraces} read. */
export interface TraceExport {
  window: { since: number; until: number };
  /** The window starts before the trace retention horizon. */
  beforeRetention: boolean;
  traces: TraceSummary[];
  more: boolean;
}

/** A `trace_summaries` row as these queries select it (without the span list). */
interface SummaryRow {
  span_id: string;
  trace_id: string;
  name: string;
  started_at: number;
  duration_ms: number;
  status: string;
  outcome: string | null;
  error: number;
  kept: string;
  invocation_id: string | null;
  connection_ids: string;
  span_count: number;
  dropped_spans: number;
  partial: number;
  upstream_ms: number;
  wait_ms: number;
  overhead_ms: number;
}

const SUMMARY_COLUMNS =
  'span_id, trace_id, name, started_at, duration_ms, status, outcome, error, kept, invocation_id, connection_ids, span_count, dropped_spans, partial, upstream_ms, wait_ms, overhead_ms';

const iso = (ms: number) => new Date(ms).toISOString();
const nonNegative = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
const oneOf = <T extends string>(values: readonly T[], value: unknown, fallback: T): T =>
  (values as readonly unknown[]).includes(value) ? (value as T) : fallback;

/** A stored JSON array of ids, defensively parsed. */
function idList(raw: string | null): string[] {
  if (raw === null) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string' && ID.test(id)) : [];
  } catch {
    return [];
  }
}

/** Stored text made safe to return: scrubbed again (rules may have changed since) and neutralized. */
const safeText = (value: string) => neutralizeText(storableText(value));

function summary(row: SummaryRow): TraceSummary {
  return {
    traceId: row.trace_id,
    spanId: row.span_id,
    name: safeText(row.name),
    startTime: iso(row.started_at),
    durationMs: nonNegative(row.duration_ms),
    status: oneOf(SPAN_STATUSES, row.status, 'unset'),
    outcome: row.outcome === null ? null : safeText(row.outcome),
    error: row.error === 1,
    kept: oneOf<TraceKeptReason>(TRACE_KEPT_REASONS, row.kept, 'sample'),
    invocationId: row.invocation_id !== null && ID.test(row.invocation_id) ? row.invocation_id : null,
    connectionIds: idList(row.connection_ids),
    spanCount: nonNegative(row.span_count),
    droppedSpans: nonNegative(row.dropped_spans),
    partial: row.partial === 1,
    timing: {
      upstreamMs: nonNegative(row.upstream_ms),
      waitMs: nonNegative(row.wait_ms),
      overheadMs: nonNegative(row.overhead_ms),
    },
  };
}

/** One stored span, validated; null for an entry that does not have the stored shape. */
function readSpan(value: unknown): StoredSpan | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const span = value as Record<string, unknown>;
  if (typeof span.i !== 'string' || !HEX16.test(span.i)) return null;
  if (span.p !== undefined && (typeof span.p !== 'string' || !HEX16.test(span.p))) return null;
  if (typeof span.n !== 'string' || typeof span.s !== 'number' || !Number.isFinite(span.s)) return null;
  const attributes =
    span.a !== null && typeof span.a === 'object' && !Array.isArray(span.a)
      ? storableAttributes(span.a as Record<string, unknown>)
      : {};
  const links = Array.isArray(span.l)
    ? span.l.filter(
        (link): link is [string, string] =>
          Array.isArray(link) &&
          link.length === 2 &&
          typeof link[0] === 'string' &&
          HEX32.test(link[0]) &&
          typeof link[1] === 'string' &&
          HEX16.test(link[1]),
      )
    : [];
  return {
    i: span.i,
    ...(typeof span.p === 'string' ? { p: span.p } : {}),
    n: span.n,
    k: oneOf(SPAN_KINDS, span.k, 'internal'),
    s: Math.trunc(span.s),
    d: nonNegative(span.d),
    st: oneOf(SPAN_STATUSES, span.st, 'unset'),
    a: attributes,
    ...(links.length > 0 ? { l: links } : {}),
  };
}

/** The stored span list of one request, defensively parsed: a malformed list yields no spans. */
function readSpans(raw: string): StoredSpan[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.map(readSpan).filter((span): span is StoredSpan => span !== null);
  } catch {
    return [];
  }
}

/**
 * The waterfall: request roots in start order, each followed depth first by its descendants in start
 * order. A span whose parent is not among the returned spans (a request root under a caller span,
 * which is never stored) starts a tree. A span seen twice (the same id in two rows) is kept once.
 */
function waterfall(rows: { requestSpanId: string; spans: StoredSpan[] }[]): { spans: TraceSpan[]; capped: boolean } {
  const byId = new Map<string, { span: StoredSpan; requestSpanId: string }>();
  for (const row of rows) {
    for (const span of row.spans) if (!byId.has(span.i)) byId.set(span.i, { span, requestSpanId: row.requestSpanId });
  }
  const children = new Map<string, StoredSpan[]>();
  const roots: StoredSpan[] = [];
  for (const { span } of byId.values()) {
    if (span.p !== undefined && span.p !== span.i && byId.has(span.p)) {
      const siblings = children.get(span.p) ?? [];
      siblings.push(span);
      children.set(span.p, siblings);
    } else roots.push(span);
  }
  const byStart = (a: StoredSpan, b: StoredSpan) => a.s - b.s || (a.i < b.i ? -1 : a.i > b.i ? 1 : 0);
  const earliest = Math.min(...[...byId.values()].map(({ span }) => span.s));
  const out: TraceSpan[] = [];
  const visited = new Set<string>();
  let capped = false;
  const visit = (span: StoredSpan, depth: number) => {
    if (visited.has(span.i)) return;
    if (out.length >= MAX_TRACE_VIEW_SPANS) {
      capped = true;
      return;
    }
    visited.add(span.i);
    out.push({
      spanId: span.i,
      parentSpanId: span.p ?? null,
      requestSpanId: byId.get(span.i)?.requestSpanId ?? span.i,
      depth,
      name: safeText(span.n),
      kind: span.k,
      startTime: iso(span.s),
      offsetMs: Math.max(0, span.s - earliest),
      durationMs: span.d,
      status: span.st,
      attributes: Object.fromEntries(
        Object.entries(span.a).map(([key, value]) => [key, typeof value === 'string' ? neutralizeText(value) : value]),
      ),
      links: (span.l ?? []).map(([traceId, spanId]) => ({ traceId, spanId })),
    });
    for (const child of (children.get(span.i) ?? []).sort(byStart)) visit(child, depth + 1);
  };
  for (const root of roots.sort(byStart)) visit(root, 0);
  return { spans: out, capped };
}

const FILTER_NAMES = ['traceId', 'spanId', 'invocationId', 'connectionId', 'error', 'minDurationMs'] as const;

function traceFilters(input: TraceFilterInput): TraceCursorFilters {
  return {
    traceId: input.traceId ?? null,
    spanId: input.spanId ?? null,
    invocationId: input.invocationId ?? null,
    connectionId: input.connectionId ?? null,
    error: input.error ?? null,
    minDurationMs: input.minDurationMs ?? null,
  };
}

/** The WHERE clauses (after the owner and window) for Trace Explorer filters. Every value is bound. */
function filterSql(filters: TraceCursorFilters): { sql: string; params: SqlValue[] } {
  const clauses: string[] = [];
  const params: SqlValue[] = [];
  if (filters.traceId !== null) {
    clauses.push('trace_id = ?');
    params.push(filters.traceId);
  }
  if (filters.spanId !== null) {
    clauses.push('span_id = ?');
    params.push(filters.spanId);
  }
  if (filters.invocationId !== null) {
    clauses.push('invocation_id = ?');
    params.push(filters.invocationId);
  }
  if (filters.connectionId !== null) {
    clauses.push(
      'json_valid(connection_ids) AND EXISTS (SELECT 1 FROM json_each(trace_summaries.connection_ids) WHERE value = ?)',
    );
    params.push(filters.connectionId);
  }
  if (filters.error !== null) {
    clauses.push('error = ?');
    params.push(filters.error ? 1 : 0);
  }
  if (filters.minDurationMs !== null) {
    clauses.push('duration_ms >= ?');
    params.push(filters.minDurationMs);
  }
  return { sql: clauses.map((clause) => ` AND ${clause}`).join(''), params };
}

export function createTraceQueryService(options: TraceQueryServiceOptions): TraceQueryService {
  const { db, cursors } = options;
  const sampling = options.sampling ?? DEFAULT_TRACE_SAMPLING;
  const retentionMs = sampling.retentionDays * DAY_MS;

  return {
    async searchTraces(owner, input) {
      const limit = input.limit ?? DEFAULT_PAGE_SIZE;
      const now = options.now();
      let window: { since: number; until: number };
      let requestedUntil: number | null;
      let filters: TraceCursorFilters;
      let after: { at: number; id: string } | null = null;
      if (input.cursor !== undefined) {
        const cursor = await cursors.open(owner, input.cursor);
        if (!cursor) {
          throw new ObservabilityQueryError('invalid_cursor', 'The cursor is invalid; start again without cursor');
        }
        filters = cursor.filters;
        const mismatch =
          (input.since !== undefined && Date.parse(input.since) !== cursor.since) ||
          (input.until !== undefined && Date.parse(input.until) !== cursor.requestedUntil) ||
          FILTER_NAMES.some((name) => input[name] !== undefined && input[name] !== filters[name]);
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
        filters = traceFilters(input);
      }
      const horizon = now - retentionMs;
      const where = filterSql(filters);
      const position = after ? ' AND (started_at < ? OR (started_at = ? AND span_id < ?))' : '';
      const { results } = await db
        .prepare(
          `SELECT ${SUMMARY_COLUMNS} FROM trace_summaries
            WHERE owner = ? AND started_at >= ? AND started_at < ? AND started_at >= ?${where.sql}${position}
            ORDER BY started_at DESC, span_id DESC LIMIT ?`,
        )
        .bind(
          owner,
          window.since,
          window.until,
          horizon,
          ...where.params,
          ...(after ? [after.at, after.at, after.id] : []),
          limit + 1,
        )
        .all<SummaryRow>();
      const items = results.slice(0, limit);
      const last = items.at(-1);
      const nextCursor =
        results.length > limit && last
          ? await cursors.seal(owner, {
              at: last.started_at,
              id: last.span_id,
              since: window.since,
              until: window.until,
              requestedUntil,
              filters,
            })
          : null;
      const reasons: 'retention'[] = window.since < horizon ? ['retention'] : [];
      return {
        schema: DIAGNOSTICS_SCHEMA,
        window: { since: iso(window.since), until: iso(window.until) },
        retentionDays: sampling.retentionDays,
        partial: reasons.length > 0,
        partialReasons: reasons,
        sampling,
        items: items.map(summary),
        nextCursor,
      };
    },

    async exportTraces(owner, input, limit) {
      const now = options.now();
      const window = resolveWindow(input, now);
      const horizon = now - retentionMs;
      const where = filterSql(traceFilters(input));
      const { results } = await db
        .prepare(
          `SELECT ${SUMMARY_COLUMNS} FROM trace_summaries
            WHERE owner = ? AND started_at >= ? AND started_at < ? AND started_at >= ?${where.sql}
            ORDER BY started_at DESC, span_id DESC LIMIT ?`,
        )
        .bind(owner, window.since, window.until, horizon, ...where.params, limit + 1)
        .all<SummaryRow>();
      return {
        window,
        beforeRetention: window.since < horizon,
        traces: results.slice(0, limit).map(summary),
        more: results.length > limit,
      };
    },

    async getTrace(owner, traceId) {
      if (!HEX32.test(traceId)) return null;
      const { results } = await db
        .prepare(
          `SELECT ${SUMMARY_COLUMNS}, spans FROM trace_summaries
            WHERE owner = ? AND trace_id = ? AND started_at >= ?
            ORDER BY started_at, span_id LIMIT ?`,
        )
        .bind(owner, traceId, options.now() - retentionMs, MAX_TRACE_REQUESTS + 1)
        .all<SummaryRow & { spans: string }>();
      if (results.length === 0) return null;
      const reasons = new Set<(typeof TRACE_VIEW_PARTIAL_REASONS)[number]>();
      if (results.length > MAX_TRACE_REQUESTS) reasons.add('record_limit');
      const rows = results.slice(0, MAX_TRACE_REQUESTS);
      const requests = rows.map(summary);
      const tree = waterfall(rows.map((row) => ({ requestSpanId: row.span_id, spans: readSpans(row.spans) })));
      if (tree.capped || requests.some((request) => request.droppedSpans > 0)) reasons.add('span_limit');
      if (tree.spans.some((span) => span.attributes['gateway.span.unfinished'] === true)) reasons.add('unfinished');
      const invocationIds = [
        ...new Set(requests.map((request) => request.invocationId).filter((id): id is string => id !== null)),
      ].slice(0, MAX_RELATED_INVOCATIONS);
      const connectionIds = [...new Set(requests.flatMap((request) => request.connectionIds))];
      let audit: AuditRow[] = [];
      if (invocationIds.length > 0) {
        // Served by the partial index on (subject, invocation_id); bound to the owner like every read.
        const { results: found } = await db
          .prepare(
            `SELECT ${AUDIT_COLUMNS} FROM audit_events
              WHERE subject = ? AND invocation_id IN (${invocationIds.map(() => '?').join(', ')}) LIMIT ?`,
          )
          .bind(owner, ...invocationIds, MAX_TRACE_AUDIT_RECORDS + 1)
          .all<AuditRow>();
        if (found.length > MAX_TRACE_AUDIT_RECORDS) reasons.add('record_limit');
        audit = found
          .sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
          .slice(0, MAX_TRACE_AUDIT_RECORDS);
      }
      const partialReasons = TRACE_VIEW_PARTIAL_REASONS.filter((reason) => reasons.has(reason));
      return {
        schema: DIAGNOSTICS_SCHEMA,
        traceId,
        requests,
        spans: tree.spans,
        related: { audit: audit.map(auditRecord), invocationIds, connectionIds },
        sampling,
        partial: partialReasons.length > 0,
        partialReasons,
      };
    },
  };
}
