import { redactDetail, scrubAuditText } from '../audit/audit.js';
import type { SqlDatabase } from '../store/sql.js';
import {
  type AttributeValue,
  type FinishedTrace,
  MAX_ATTRIBUTE_LENGTH,
  MAX_SPANS_PER_TRACE,
  type SpanRecord,
  type TraceRecorder,
} from '../telemetry/tracer.js';
import { logFailure } from './log-line.js';
import {
  MAX_STORED_TRACE_BYTES,
  MAX_TRACES_PER_OWNER,
  SLOW_TRACE_MS,
  SUCCESS_TRACE_SAMPLE_RATIO,
  TRACE_RETENTION_DAYS,
  type TraceKeptReason,
} from './trace-views.js';

/**
 * Bounded local storage of request traces, so a person can investigate a request without an external
 * collector. One row per request (its root span id), stored under the owner the verified token named
 * and never under anything a caller sent. What is kept, in priority order: a failed request, then a
 * refused or slow one, then a sample of the rest ({@link SUCCESS_TRACE_SAMPLE_RATIO}, drawn per
 * request independently of its outcome). Each write also enforces the owner's cap (lowest priority,
 * then oldest, go first) and the retention, and sweeps a few expired rows of any owner, all in one
 * batch, so storage stays bounded without any work on the scheduled path. Span names and string
 * attributes pass the audit scrubber before they are stored. A write is best effort: a failure is
 * counted and logged at most once a minute, and never reaches the request.
 */

/**
 * Set on the root span of a request that a page repeats about every second while somebody looks. Only
 * its failures are stored, or its successes and refusals would push out every other trace of the owner.
 */
export const POLLED_ATTRIBUTE = 'gateway.request.polled';

/** Request outcomes stored as failures. */
export const ERROR_OUTCOMES: ReadonlySet<string> = new Set(['error', 'outcome_unknown', 'tool_error', 'jsonrpc_error']);
/** Request outcomes stored as refusals: a decision, not a failure. */
export const REFUSAL_OUTCOMES: ReadonlySet<string> = new Set([
  'policy_denied',
  'approval_required',
  'refused',
  'rate_limited',
]);

const PRIORITY: Record<TraceKeptReason, number> = { error: 2, refusal: 1, slow: 1, sample: 0 };
/** Expired rows of any owner one write removes. */
export const TRACE_SWEEP_BATCH = 25;
const DAY_MS = 86_400_000;
/** A failing store is logged at most once per this interval per runtime. */
const FAILURE_LOG_INTERVAL_MS = 60_000;
/** Attribute keys a stored span keeps: the dotted lowercase shape the gateway writes. */
const ATTRIBUTE_KEY = /^[a-z][a-z0-9_.]{0,63}$/;
const HEX16 = /^[0-9a-f]{16}$/;
const HEX32 = /^[0-9a-f]{32}$/;

export interface TraceStoreOptions {
  db: SqlDatabase;
  now?: () => number;
  /** Uniform random number in [0, 1) used for the success sample (tests). */
  random?: () => number;
  successSampleRatio?: number;
  slowThresholdMs?: number;
  maxTracesPerOwner?: number;
  retentionDays?: number;
}

/** What one runtime's recorder did since it started; per process, not durable. */
export interface TraceStoreStats {
  /** When this runtime's recorder started counting, Unix milliseconds. */
  since: number;
  stored: number;
  sampledOut: number;
  skipped: number;
  failed: number;
  /** When the last write failed, Unix milliseconds; null when none has. */
  lastFailureAt: number | null;
}

export interface TraceStore extends TraceRecorder {
  stats(): TraceStoreStats;
}

/** One stored span, in the compact shape of the `spans` column. */
export interface StoredSpan {
  /** Span id. */
  i: string;
  /** Parent span id. */
  p?: string;
  /** Name. */
  n: string;
  /** Kind. */
  k: SpanRecord['kind'];
  /** Start, Unix milliseconds. */
  s: number;
  /** Duration in milliseconds. */
  d: number;
  /** Status. */
  st: SpanRecord['status'];
  /** Attributes. */
  a: Record<string, AttributeValue>;
  /** Links as `[traceId, spanId]`. */
  l?: [string, string][];
}

/** A stored string: bounded before the scrub (bounded work), scrubbed, then cut to the span limit. */
export function storableText(value: string): string {
  const scrubbed = scrubAuditText(value.slice(0, MAX_ATTRIBUTE_LENGTH * 4));
  return scrubbed.length > MAX_ATTRIBUTE_LENGTH ? scrubbed.slice(0, MAX_ATTRIBUTE_LENGTH) : scrubbed;
}

/** Span attributes as stored: allowlisted key shapes, sensitive keys redacted, strings scrubbed. */
export function storableAttributes(attributes: Readonly<Record<string, unknown>>): Record<string, AttributeValue> {
  const kept: Record<string, string | number | boolean | null> = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (!ATTRIBUTE_KEY.test(key)) continue;
    if (typeof value === 'string') kept[key] = storableText(value);
    else if (typeof value === 'boolean') kept[key] = value;
    else if (typeof value === 'number' && Number.isFinite(value)) kept[key] = value;
  }
  const out: Record<string, AttributeValue> = {};
  for (const [key, value] of Object.entries(redactDetail(kept) ?? {})) if (value !== null) out[key] = value;
  return out;
}

function storedSpan(record: SpanRecord): StoredSpan {
  const links = (record.links ?? [])
    .filter((link) => HEX32.test(link.traceId) && HEX16.test(link.spanId))
    .map((link): [string, string] => [link.traceId, link.spanId]);
  return {
    i: record.spanId,
    ...(record.parentSpanId ? { p: record.parentSpanId } : {}),
    n: storableText(record.name),
    k: record.kind,
    s: Math.trunc(record.startMs),
    d: Math.max(0, Math.trunc(record.endMs - record.startMs)),
    st: record.status,
    a: storableAttributes(record.attributes),
    ...(links.length > 0 ? { l: links } : {}),
  };
}

/** Total length of the union of intervals, clipped to `[from, to]`. */
function unionLength(intervals: readonly [number, number][], from: number, to: number): number {
  const clipped = intervals
    .map(([start, end]): [number, number] => [Math.max(start, from), Math.min(end, to)])
    .filter(([start, end]) => end > start)
    .sort((a, b) => a[0] - b[0]);
  let total = 0;
  let current: [number, number] | undefined;
  for (const interval of clipped) {
    if (current && interval[0] <= current[1]) current[1] = Math.max(current[1], interval[1]);
    else {
      if (current) total += current[1] - current[0];
      current = [interval[0], interval[1]];
    }
  }
  if (current) total += current[1] - current[0];
  return total;
}

/** How a request's time divides: upstream calls, waits for a person, and the gateway itself. */
export function traceTiming(spans: readonly SpanRecord[]): { upstreamMs: number; waitMs: number; overheadMs: number } {
  const root = spans[0];
  if (!root) return { upstreamMs: 0, waitMs: 0, overheadMs: 0 };
  const interval = (span: SpanRecord): [number, number] => [span.startMs, span.endMs];
  const upstream = spans.filter((span) => span !== root && span.kind === 'client').map(interval);
  const waits = spans.filter((span) => span.attributes['gateway.wait'] === true).map(interval);
  const total = Math.max(0, root.endMs - root.startMs);
  const outside = unionLength([...upstream, ...waits], root.startMs, root.endMs);
  return {
    upstreamMs: Math.round(unionLength(upstream, root.startMs, root.endMs)),
    waitMs: Math.round(unionLength(waits, root.startMs, root.endMs)),
    overheadMs: Math.round(Math.max(0, total - outside)),
  };
}

/**
 * Why a finished trace would be stored, before the sample; null when only the sample can keep it. A
 * failure is read from the request outcome when one is set, else from any span that ended as an error.
 */
export function priorityReason(trace: FinishedTrace, slowThresholdMs: number): TraceKeptReason | null {
  const root = trace.spans[0];
  if (!root) return null;
  // The outcome the gateway set decides: a request that succeeded after a failed upstream attempt
  // (a retried 5xx) is not a failure. Span status decides only when no step set an outcome.
  const failed =
    trace.outcome !== undefined
      ? ERROR_OUTCOMES.has(trace.outcome)
      : trace.spans.some((span) => span.status === 'error');
  if (failed) return 'error';
  if (trace.outcome !== undefined && REFUSAL_OUTCOMES.has(trace.outcome)) return 'refusal';
  if (root.endMs - root.startMs >= slowThresholdMs) return 'slow';
  return null;
}

export function createTraceStore(options: TraceStoreOptions): TraceStore {
  const { db } = options;
  const now = options.now ?? Date.now;
  const random = options.random ?? Math.random;
  const ratio = options.successSampleRatio ?? SUCCESS_TRACE_SAMPLE_RATIO;
  if (!(ratio >= 0 && ratio <= 1)) throw new RangeError('successSampleRatio must be between 0 and 1');
  const slowMs = options.slowThresholdMs ?? SLOW_TRACE_MS;
  const quota = options.maxTracesPerOwner ?? MAX_TRACES_PER_OWNER;
  if (!Number.isSafeInteger(quota) || quota < 1) throw new RangeError('maxTracesPerOwner must be a positive integer');
  const retentionMs = (options.retentionDays ?? TRACE_RETENTION_DAYS) * DAY_MS;
  const stats: TraceStoreStats = { since: now(), stored: 0, sampledOut: 0, skipped: 0, failed: 0, lastFailureAt: null };
  let lastWarning = Number.NEGATIVE_INFINITY;

  async function record(trace: FinishedTrace): Promise<void> {
    const root = trace.spans[0];
    // A listen stream is long-lived and spends a fixed per-invocation query budget; it is not stored.
    if (!root || !HEX32.test(root.traceId) || root.attributes['mcp.method.name'] === 'subscriptions/listen') {
      stats.skipped += 1;
      return;
    }
    const polled = root.attributes[POLLED_ATTRIBUTE] === true;
    if (polled && priorityReason(trace, slowMs) !== 'error') {
      stats.skipped += 1;
      return;
    }
    const reason = priorityReason(trace, slowMs) ?? (random() < ratio ? 'sample' : null);
    if (reason === null) {
      stats.sampledOut += 1;
      return;
    }
    const stored: StoredSpan[] = [];
    let size = 2;
    let truncated = 0;
    for (const record of trace.spans.slice(0, MAX_SPANS_PER_TRACE)) {
      const span = storedSpan(record);
      const length = JSON.stringify(span).length + 1;
      // The root span is always kept; later spans only while the list fits.
      if (stored.length > 0 && size + length > MAX_STORED_TRACE_BYTES) {
        truncated += 1;
        continue;
      }
      size += length;
      stored.push(span);
    }
    const dropped = trace.droppedSpans + truncated + Math.max(0, trace.spans.length - MAX_SPANS_PER_TRACE);
    const unfinished = trace.spans.some((span) => span.attributes['gateway.span.unfinished'] === true);
    const timing = traceTiming(trace.spans);
    const at = now();
    const outcome = trace.outcome !== undefined ? storableText(trace.outcome).slice(0, 64) : null;
    await db.batch([
      db
        .prepare(
          `INSERT OR IGNORE INTO trace_summaries (owner, span_id, trace_id, name, started_at, duration_ms, status,
             outcome, error, kept, priority, invocation_id, connection_ids, span_count, dropped_spans, partial,
             upstream_ms, wait_ms, overhead_ms, stored_at, spans)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          trace.owner,
          root.spanId,
          root.traceId,
          storableText(root.name),
          Math.trunc(root.startMs),
          Math.max(0, Math.trunc(root.endMs - root.startMs)),
          root.status,
          outcome,
          reason === 'error' ? 1 : 0,
          reason,
          PRIORITY[reason],
          trace.invocationIds[0] ?? null,
          JSON.stringify(trace.connectionIds),
          stored.length,
          dropped,
          dropped > 0 || unfinished ? 1 : 0,
          timing.upstreamMs,
          timing.waitMs,
          timing.overheadMs,
          at,
          JSON.stringify(stored),
        ),
      // The owner's cap and retention: everything past the cap by priority, then newest, goes.
      db
        .prepare(
          `DELETE FROM trace_summaries WHERE owner = ? AND (started_at < ? OR span_id IN (
             SELECT span_id FROM trace_summaries WHERE owner = ?
              ORDER BY priority DESC, started_at DESC, span_id DESC LIMIT -1 OFFSET ?))`,
        )
        .bind(trace.owner, at - retentionMs, trace.owner, quota),
      // A few expired rows of any owner, so owners who stopped writing are reclaimed too.
      db
        .prepare(
          `DELETE FROM trace_summaries WHERE rowid IN (
             SELECT rowid FROM trace_summaries WHERE started_at < ? ORDER BY started_at LIMIT ?)`,
        )
        .bind(at - retentionMs, TRACE_SWEEP_BATCH),
    ]);
    stats.stored += 1;
  }

  return {
    async record(trace) {
      try {
        await record(trace);
      } catch (error) {
        stats.failed += 1;
        const at = now();
        stats.lastFailureAt = at;
        if (at - lastWarning >= FAILURE_LOG_INTERVAL_MS) {
          lastWarning = at;
          logFailure('gateway.observability', 'trace_write_failed', error);
        }
      }
    },
    stats: () => ({ ...stats }),
  };
}
