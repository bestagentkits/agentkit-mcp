import { type CsvCell, csvDocument } from './csv.js';
import { DIAGNOSTICS_SCHEMA, type DiagnosticRecord } from './envelope.js';
import type { AuditExport } from './query-service.js';
import {
  type DiagnosticsSnapshot,
  EXPORT_UNITS_PER_DAY,
  type ExportFormat,
  type ExportPartialReason,
  type ExportSource,
} from './sharing-views.js';
import type { TraceExport } from './trace-query.js';
import type { TraceSummary } from './trace-views.js';

/**
 * Serialization of diagnostics exports and share snapshots. The records come from the explorers'
 * queries, already scrubbed and neutralized; nothing here reads a payload or adds a field the
 * explorers do not serve. CSV goes through the shared spreadsheet-safe writer.
 */

const DAY_MS = 86_400_000;

export const AUDIT_EXPORT_COLUMNS = [
  'id',
  'eventTime',
  'severity',
  'component',
  'action',
  'outcome',
  'errorCode',
  'target',
  'principalKind',
  'clientId',
  'actorChain',
  'serviceOwner',
  'enterprise',
  'requestId',
  'traceId',
  'spanId',
  'invocationId',
  'connectionId',
  'approvalId',
  'jobId',
  'eventId',
  'artifactId',
  'detail',
] as const;

export const TRACE_EXPORT_COLUMNS = [
  'traceId',
  'spanId',
  'name',
  'startTime',
  'durationMs',
  'status',
  'outcome',
  'error',
  'kept',
  'invocationId',
  'connectionIds',
  'spanCount',
  'droppedSpans',
  'partial',
  'upstreamMs',
  'waitMs',
  'overheadMs',
] as const;

function auditRow(record: DiagnosticRecord): CsvCell[] {
  const { principal, correlation } = record;
  const detail = Object.keys(record.detail).length > 0 ? JSON.stringify(record.detail) : null;
  return [
    record.id,
    record.eventTime,
    record.severity,
    record.component,
    record.action,
    record.outcome,
    record.errorCode,
    record.target,
    principal.kind,
    principal.clientId,
    principal.actorChain?.join(' ') ?? null,
    principal.serviceOwner,
    principal.enterprise,
    correlation.requestId,
    correlation.traceId,
    correlation.spanId,
    correlation.invocationId,
    correlation.connectionId,
    correlation.approvalId,
    correlation.jobId,
    correlation.eventId,
    correlation.artifactId,
    detail,
  ];
}

function traceRow(trace: TraceSummary): CsvCell[] {
  return [
    trace.traceId,
    trace.spanId,
    trace.name,
    trace.startTime,
    trace.durationMs,
    trace.status,
    trace.outcome,
    trace.error,
    trace.kept,
    trace.invocationId,
    trace.connectionIds.join(' '),
    trace.spanCount,
    trace.droppedSpans,
    trace.partial,
    trace.timing.upstreamMs,
    trace.timing.waitMs,
    trace.timing.overheadMs,
  ];
}

/** The applied filters of an export, without the window and without absent ones. */
export function appliedFilters(filters: object | undefined): Record<string, string | number | boolean> {
  const applied: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(filters ?? {})) {
    if (key === 'since' || key === 'until') continue;
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') applied[key] = value;
  }
  return applied;
}

/** What an export read, whichever its source. */
export type ExportRead = { source: 'audit'; read: AuditExport } | { source: 'traces'; read: TraceExport };

/** The snapshot document of what an export read, holding at most `limit` records. */
export function toSnapshot(
  read: ExportRead,
  filters: Record<string, string | number | boolean>,
  limit: number,
  generatedAt: number,
): DiagnosticsSnapshot {
  const { window, beforeRetention, more } = read.read;
  const records = read.source === 'audit' ? read.read.records.slice(0, limit) : [];
  const traces = read.source === 'traces' ? read.read.traces.slice(0, limit) : [];
  const count = records.length + traces.length;
  const total = read.source === 'audit' ? read.read.records.length : read.read.traces.length;
  const reasons: ExportPartialReason[] = [];
  if (beforeRetention) reasons.push('retention');
  if (more || total > limit) reasons.push('record_limit');
  return {
    schema: DIAGNOSTICS_SCHEMA,
    kind: 'diagnostics_export',
    source: read.source,
    window: { since: new Date(window.since).toISOString(), until: new Date(window.until).toISOString() },
    filters,
    generatedAt: new Date(generatedAt).toISOString(),
    recordCount: count,
    partial: reasons.length > 0,
    partialReasons: reasons,
    records,
    traces,
  };
}

/** The snapshot as the bytes of an export in `format`. */
export function serializeSnapshot(snapshot: DiagnosticsSnapshot, format: ExportFormat): string {
  if (format === 'json') return JSON.stringify(snapshot);
  return snapshot.source === 'audit'
    ? csvDocument(AUDIT_EXPORT_COLUMNS, snapshot.records.map(auditRow))
    : csvDocument(TRACE_EXPORT_COLUMNS, snapshot.traces.map(traceRow));
}

/**
 * The snapshot serialized in `format` within `maxBytes`: records are dropped from the oldest end
 * (and `size_limit` added) until the bytes fit. Returns the snapshot as serialized.
 */
export function fitSnapshot(
  snapshot: DiagnosticsSnapshot,
  format: ExportFormat,
  maxBytes: number,
): { snapshot: DiagnosticsSnapshot; bytes: Uint8Array } {
  let current = snapshot;
  let bytes = new TextEncoder().encode(serializeSnapshot(current, format));
  while (bytes.byteLength > maxBytes && current.recordCount > 0) {
    // Shrink in proportion to the overshoot, at least one record per step.
    const keep = Math.min(
      current.recordCount - 1,
      Math.floor((current.recordCount * maxBytes * 0.95) / bytes.byteLength),
    );
    const reasons: ExportPartialReason[] = current.partialReasons.includes('size_limit')
      ? current.partialReasons
      : [...current.partialReasons, 'size_limit'];
    current = {
      ...current,
      records: current.records.slice(0, keep),
      traces: current.traces.slice(0, keep),
      recordCount: Math.max(0, keep),
      partial: true,
      partialReasons: reasons,
    };
    bytes = new TextEncoder().encode(serializeSnapshot(current, format));
  }
  return { snapshot: current, bytes };
}

export function exportMediaType(format: ExportFormat): 'application/json' | 'text/csv' {
  return format === 'csv' ? 'text/csv' : 'application/json';
}

/** A download name such as `diagnostics-audit-2026-12-05-2026-12-06.csv`. */
export function exportFilename(snapshot: Pick<DiagnosticsSnapshot, 'source' | 'window'>, format: ExportFormat): string {
  return `diagnostics-${snapshot.source}-${snapshot.window.since.slice(0, 10)}-${snapshot.window.until.slice(0, 10)}.${format}`;
}

/**
 * What an export or share costs in `observability_query` units: {@link EXPORT_UNITS_PER_DAY} per
 * started day of an audit window (a 7-day window costs 14), and that of one day for traces, whose
 * per-owner cap bounds every read. A window that cannot be resolved costs one unit; the query then
 * refuses it.
 */
export function exportUnits(source: ExportSource, window: { since: number; until: number } | null): number {
  if (source === 'traces') return EXPORT_UNITS_PER_DAY;
  if (window === null) return 1;
  return Math.max(1, Math.ceil((window.until - window.since) / DAY_MS)) * EXPORT_UNITS_PER_DAY;
}
