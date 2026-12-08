import * as z from 'zod/v4';
import { MAX_SPANS_PER_TRACE } from '../telemetry/tracer.js';
import { DIAGNOSTICS_SCHEMA, DiagnosticRecordSchema } from './envelope.js';
import { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE, RecordId, windowFields } from './views.js';

/**
 * The Trace Explorer's inputs and answers, shared by the REST routes, the MCP tools and the OpenAPI
 * contract. Traces are stored locally, owner-bound and sampled (`trace-store.ts`); these settings are
 * reported in every answer so a reader knows what may be missing.
 */

/** Days a stored trace is kept and served. */
export const TRACE_RETENTION_DAYS = 7;
/** Most traces (one per request) stored per owner; past it the lowest priority, then oldest, go first. */
export const MAX_TRACES_PER_OWNER = 250;
/** Share of successful, fast, unrefused requests whose trace is stored. */
export const SUCCESS_TRACE_SAMPLE_RATIO = 0.1;
/** A request at least this long is stored as slow, ahead of the sample. */
export const SLOW_TRACE_MS = 2_000;
/** Largest stored span list of one request, in bytes of JSON; later spans are left out. */
export const MAX_STORED_TRACE_BYTES = 32 * 1024;
/** Requests (stored traces) one trace lookup returns; a caller's trace id can span many. */
export const MAX_TRACE_REQUESTS = 20;
/** Spans one trace lookup returns across its requests. */
export const MAX_TRACE_VIEW_SPANS = 500;
/** Related audit records one trace lookup returns. */
export const MAX_TRACE_AUDIT_RECORDS = 50;
/** Longest request a duration filter accepts, in milliseconds (one day). */
export const MAX_DURATION_FILTER_MS = 86_400_000;

/** Why a trace was stored: an error first, then a refusal or a slow request, then the sample. */
export const TRACE_KEPT_REASONS = ['error', 'refusal', 'slow', 'sample'] as const;
export type TraceKeptReason = (typeof TRACE_KEPT_REASONS)[number];

export const SPAN_KINDS = ['server', 'client', 'internal'] as const;
export const SPAN_STATUSES = ['unset', 'ok', 'error'] as const;

/** A W3C trace id: 32 lowercase hex characters. */
export const TraceId = z
  .string()
  .regex(/^[0-9a-f]{32}$/)
  .describe('W3C trace id (32 lowercase hex characters)');
/** A span id: 16 lowercase hex characters. */
export const SpanId = z
  .string()
  .regex(/^[0-9a-f]{16}$/)
  .describe('Span id (16 lowercase hex characters)');

export const TraceSearchQuery = z
  .object({
    ...windowFields,
    traceId: TraceId.optional().describe('Only requests of this trace id'),
    spanId: SpanId.optional().describe(
      'Only the request whose root span has this id (the `correlation.spanId` of its audit records)',
    ),
    invocationId: RecordId.optional().describe('Only the request of this tool invocation (`correlation.invocationId`)'),
    connectionId: RecordId.optional().describe('Only requests that called this connection'),
    error: z
      .boolean()
      .optional()
      .describe('`true`: only requests that failed (an error, a tool error, a JSON-RPC error or an unknown outcome)'),
    minDurationMs: z
      .number()
      .int()
      .min(0)
      .max(MAX_DURATION_FILTER_MS)
      .optional()
      .describe('Only requests that took at least this many milliseconds'),
    limit: z.number().int().min(1).max(MAX_PAGE_SIZE).optional().describe(`Page size (default ${DEFAULT_PAGE_SIZE})`),
    cursor: z
      .string()
      .min(1)
      .max(2048)
      .optional()
      .describe(
        'nextCursor of the previous page; it carries the window and filters, which may be repeated exactly or left out, never changed',
      ),
  })
  .strict();
export type TraceSearchQuery = z.infer<typeof TraceSearchQuery>;

const Schema = z.literal(DIAGNOSTICS_SCHEMA);

export const TraceSampling = z
  .object({
    successSampleRatio: z.number().describe('Share of successful, fast, unrefused requests whose trace is stored'),
    slowThresholdMs: z.number().int().describe('Requests at least this long are stored as slow, ahead of the sample'),
    maxTracesPerOwner: z
      .number()
      .int()
      .describe('Stored traces per owner; past it errors are kept first, then refusals and slow requests, then newest'),
    retentionDays: z.number().int().describe('Days a stored trace is kept'),
    maxSpansPerTrace: z.number().int().describe('Spans one request records; later spans are counted and dropped'),
    maxStoredBytesPerTrace: z.number().int().describe('Largest stored span list of one request, in bytes'),
  })
  .describe(
    'Local trace storage is sampled and capped: only requests a verified token made are stored, and no trace, error ones included, is guaranteed to survive the per-owner cap',
  );
export type TraceSampling = z.infer<typeof TraceSampling>;

export const TraceTiming = z
  .object({
    upstreamMs: z.number().int().describe('Time inside upstream calls (overlaps merged)'),
    waitMs: z.number().int().describe('Time waiting for a person, such as an approval decision'),
    overheadMs: z.number().int().describe('The rest of the request: the gateway itself'),
  })
  .describe('How the request time divides; derived from the stored spans');

export const TraceSummary = z.object({
  traceId: z.string(),
  spanId: z.string().describe("The request's root span id; its audit records carry it as `correlation.spanId`"),
  name: z.string().describe('Root span name: HTTP method and route template'),
  startTime: z.string(),
  durationMs: z.number().int(),
  status: z.enum(SPAN_STATUSES),
  outcome: z
    .string()
    .nullable()
    .describe(
      'Request outcome code: `success`, `tool_error` (HTTP 200 with a tool error result), `jsonrpc_error`, `policy_denied`, `approval_required`, `refused`, `rate_limited`, `error`, `outcome_unknown` (the upstream may have run the call), or null when not classified',
    ),
  error: z.boolean(),
  kept: z.enum(TRACE_KEPT_REASONS).describe('Why the trace was stored'),
  invocationId: z.string().nullable(),
  connectionIds: z.array(z.string()),
  spanCount: z.number().int().describe('Spans stored for this request'),
  droppedSpans: z.number().int().describe('Spans the per-request caps left out'),
  partial: z.boolean().describe('Some spans were dropped or never finished'),
  timing: TraceTiming,
});
export type TraceSummary = z.infer<typeof TraceSummary>;

export const TracePage = z.object({
  schema: Schema,
  window: z.object({ since: z.string(), until: z.string() }),
  retentionDays: z.number().int().describe('Days stored traces are kept on this instance'),
  partial: z.boolean(),
  partialReasons: z
    .array(z.enum(['retention']))
    .describe('`retention`: the window starts before the trace retention horizon'),
  sampling: TraceSampling,
  items: z.array(TraceSummary).describe('Stored requests, newest first'),
  nextCursor: z.string().nullable(),
});
export type TracePage = z.infer<typeof TracePage>;

export const TraceSpan = z.object({
  spanId: z.string(),
  parentSpanId: z
    .string()
    .nullable()
    .describe('Parent span id; a request root continuing a caller span names that span, which is not stored'),
  requestSpanId: z.string().describe('Root span id of the request this span belongs to'),
  depth: z.number().int().describe('Depth in the waterfall: 0 for a request root'),
  name: z.string(),
  kind: z.enum(SPAN_KINDS),
  startTime: z.string(),
  offsetMs: z.number().int().describe('Milliseconds after the earliest returned span started'),
  durationMs: z.number().int(),
  status: z.enum(SPAN_STATUSES),
  attributes: z
    .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
    .describe('Gateway-written, scrubbed attributes; never arguments, results, tokens or client addresses'),
  links: z.array(z.object({ traceId: z.string(), spanId: z.string() })).describe('Earlier attempts this span retries'),
});
export type TraceSpan = z.infer<typeof TraceSpan>;

export const TRACE_VIEW_PARTIAL_REASONS = ['record_limit', 'span_limit', 'unfinished'] as const;

export const TraceView = z.object({
  schema: Schema,
  traceId: z.string(),
  requests: z.array(TraceSummary).describe('Your stored requests of this trace, oldest first'),
  spans: z.array(TraceSpan).describe('The waterfall: request roots in start order, each followed by its descendants'),
  related: z.object({
    audit: z
      .array(DiagnosticRecordSchema)
      .describe('Your audit records of the invocations in this trace, oldest first'),
    invocationIds: z.array(z.string()),
    connectionIds: z
      .array(z.string())
      .describe(
        '`log/v1` lines carry these ids as `correlation.invocationId` and `correlation.connectionId`; search your runtime logs for them',
      ),
  }),
  sampling: TraceSampling,
  partial: z.boolean(),
  partialReasons: z
    .array(z.enum(TRACE_VIEW_PARTIAL_REASONS))
    .describe(
      '`record_limit`: more requests or audit records matched than returned; `span_limit`: spans were dropped by a cap; `unfinished`: a span never ended',
    ),
});
export type TraceView = z.infer<typeof TraceView>;

/** The sampling and retention settings every trace answer reports. */
export const DEFAULT_TRACE_SAMPLING: TraceSampling = {
  successSampleRatio: SUCCESS_TRACE_SAMPLE_RATIO,
  slowThresholdMs: SLOW_TRACE_MS,
  maxTracesPerOwner: MAX_TRACES_PER_OWNER,
  retentionDays: TRACE_RETENTION_DAYS,
  maxSpansPerTrace: MAX_SPANS_PER_TRACE,
  maxStoredBytesPerTrace: MAX_STORED_TRACE_BYTES,
};

/**
 * The sampling and retention in force: the defaults, with the operator's `LOCAL_TRACE_RETENTION_DAYS`
 * and `LOCAL_TRACE_MAX_PER_OWNER` (each at most its default) in place of theirs.
 */
export function traceSamplingOf(settings: {
  localTraceRetentionDays?: number | undefined;
  localTraceMaxPerOwner?: number | undefined;
}): TraceSampling {
  return {
    ...DEFAULT_TRACE_SAMPLING,
    retentionDays: settings.localTraceRetentionDays ?? TRACE_RETENTION_DAYS,
    maxTracesPerOwner: settings.localTraceMaxPerOwner ?? MAX_TRACES_PER_OWNER,
  };
}
