import type { AttributeValue, SpanExporter, SpanKind, SpanRecord } from './tracer.js';

/**
 * A hand-rolled OTLP/HTTP JSON trace exporter (OTLP 1.x, `POST <endpoint>/v1/traces`,
 * `application/json`). The OpenTelemetry JS SDK would add its context manager, processors, protobuf
 * and resource detectors to every Worker bundle and isolate start; the gateway needs one POST of a
 * small JSON document per request, so this file is the whole exporter. With metrics on, the same
 * spans also yield the MCP operation duration histograms, posted next to them (`/v1/metrics`).
 */

/** One export waits at most this long; a slow collector never holds a Worker invocation open. */
export const OTLP_EXPORT_TIMEOUT_MS = 5_000;
/** A failing collector is logged at most once per this interval per runtime. */
const FAILURE_LOG_INTERVAL_MS = 60_000;

export interface OtlpExporterOptions {
  /** Full traces URL (`<OTEL_EXPORTER_OTLP_ENDPOINT>/v1/traces`). */
  url: string;
  /** Full metrics URL (`<OTEL_EXPORTER_OTLP_ENDPOINT>/v1/metrics`) when metrics export is on. */
  metricsUrl?: string;
  /** Extra request headers (`OTEL_EXPORTER_OTLP_HEADERS`), for example a collector API key. */
  headers?: Readonly<Record<string, string>>;
  /** Resource attributes: service name, version, instance id, deployment environment. */
  resource: Record<string, AttributeValue>;
  fetch?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
  /** Where export failures are reported (by status or error name only); defaults to console.warn. */
  warn?: (message: string) => void;
}

/** OTLP span kinds: SPAN_KIND_INTERNAL = 1, SERVER = 2, CLIENT = 3. */
const KIND: Record<SpanKind, number> = { internal: 1, server: 2, client: 3 };
/** OTLP status codes: STATUS_CODE_UNSET = 0, OK = 1, ERROR = 2. */
const STATUS = { unset: 0, ok: 1, error: 2 } as const;

function anyValue(value: AttributeValue) {
  if (typeof value === 'boolean') return { boolValue: value };
  if (typeof value === 'number') return Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value };
  return { stringValue: value };
}

const attributes = (record: Record<string, AttributeValue>) =>
  Object.entries(record).map(([key, value]) => ({ key, value: anyValue(value) }));

/** Unix milliseconds as the OTLP JSON uint64 nanosecond string. */
const nanos = (ms: number) => `${Math.max(0, Math.trunc(ms))}000000`;

/** The OTLP/HTTP JSON request body for one batch of spans. */
export function encodeOtlpTraces(spans: readonly SpanRecord[], resource: Record<string, AttributeValue>) {
  return {
    resourceSpans: [
      {
        resource: { attributes: attributes(resource) },
        scopeSpans: [
          {
            scope: { name: 'agentkit-mcp' },
            spans: spans.map((span) => ({
              traceId: span.traceId,
              spanId: span.spanId,
              ...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}),
              name: span.name,
              kind: KIND[span.kind],
              startTimeUnixNano: nanos(span.startMs),
              endTimeUnixNano: nanos(span.endMs),
              attributes: attributes(span.attributes),
              ...(span.links && span.links.length > 0
                ? { links: span.links.map((link) => ({ traceId: link.traceId, spanId: link.spanId })) }
                : {}),
              status: { code: STATUS[span.status] },
            })),
          },
        ],
      },
    ],
  };
}

/**
 * Bucket bounds, in seconds, of the MCP semantic conventions' operation duration histograms
 * (`mcp.server.operation.duration`, `mcp.client.operation.duration`).
 */
export const OPERATION_DURATION_BUCKETS = [0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 30, 60, 120, 300];

/**
 * Low-cardinality span attributes a duration data point keeps: never ids, hashes, byte counts or tool
 * names (each owner's upstreams name their own tools, so they would grow without bound).
 */
const METRIC_ATTRIBUTES = [
  'mcp.method.name',
  'mcp.protocol.version',
  'gateway.upstream.operation',
  'gateway.outcome',
  'error.type',
];

/** OTLP AggregationTemporality: AGGREGATION_TEMPORALITY_DELTA = 1. */
const DELTA = 1;

/**
 * The OTLP/HTTP JSON metrics body for one request's spans: one delta histogram data point per MCP
 * operation, the root server span as `mcp.server.operation.duration` and each upstream client span
 * as `mcp.client.operation.duration`. Undefined when no span describes an MCP operation (for example
 * a management API request). Every data point counts one operation, so a backend sums them.
 */
export function encodeOtlpMetrics(spans: readonly SpanRecord[], resource: Record<string, AttributeValue>) {
  const point = (span: SpanRecord) => {
    const seconds = Math.max(0, span.endMs - span.startMs) / 1000;
    const index = OPERATION_DURATION_BUCKETS.findIndex((bound) => seconds <= bound);
    const bucketCounts = Array.from({ length: OPERATION_DURATION_BUCKETS.length + 1 }, (_, i) =>
      i === (index === -1 ? OPERATION_DURATION_BUCKETS.length : index) ? '1' : '0',
    );
    const kept = Object.fromEntries(
      METRIC_ATTRIBUTES.filter((key) => span.attributes[key] !== undefined).map((key) => [key, span.attributes[key]]),
    ) as Record<string, AttributeValue>;
    return {
      attributes: attributes(kept),
      startTimeUnixNano: nanos(span.startMs),
      timeUnixNano: nanos(span.endMs),
      count: '1',
      sum: seconds,
      min: seconds,
      max: seconds,
      bucketCounts,
      explicitBounds: OPERATION_DURATION_BUCKETS,
    };
  };
  const isOperation = (span: SpanRecord) => typeof span.attributes['mcp.method.name'] === 'string';
  const server = spans.filter((span) => span.kind === 'server' && isOperation(span)).map(point);
  const client = spans.filter((span) => span.kind === 'client' && isOperation(span)).map(point);
  const histogram = (name: string, dataPoints: ReturnType<typeof point>[]) => ({
    name,
    unit: 's',
    histogram: { aggregationTemporality: DELTA, dataPoints },
  });
  const metrics = [
    ...(server.length > 0 ? [histogram('mcp.server.operation.duration', server)] : []),
    ...(client.length > 0 ? [histogram('mcp.client.operation.duration', client)] : []),
  ];
  if (metrics.length === 0) return undefined;
  return {
    resourceMetrics: [
      { resource: { attributes: attributes(resource) }, scopeMetrics: [{ scope: { name: 'agentkit-mcp' }, metrics }] },
    ],
  };
}

export function createOtlpExporter(options: OtlpExporterOptions): SpanExporter {
  const send = options.fetch ?? ((input, init) => fetch(input, init));
  const now = options.now ?? Date.now;
  const warn = options.warn ?? ((message: string) => console.warn(message));
  const timeoutMs = options.timeoutMs ?? OTLP_EXPORT_TIMEOUT_MS;
  let lastWarning = Number.NEGATIVE_INFINITY;
  const report = (reason: string) => {
    const at = now();
    if (at - lastWarning < FAILURE_LOG_INTERVAL_MS) return;
    lastWarning = at;
    // The status or error name only: never the URL (it may embed a tenant) or the headers.
    warn(`telemetry export failed: ${reason}`);
  };
  return {
    async export(spans) {
      if (spans.length === 0) return;
      const post = async (url: string, body: unknown) => {
        try {
          const response = await send(url, {
            method: 'POST',
            headers: { ...options.headers, 'content-type': 'application/json' },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(timeoutMs),
          });
          await response.body?.cancel().catch(() => undefined);
          if (!response.ok) report(`HTTP ${response.status}`);
        } catch (error) {
          report(error instanceof Error ? error.name : 'unknown error');
        }
      };
      const metrics = options.metricsUrl ? encodeOtlpMetrics(spans, options.resource) : undefined;
      await Promise.all([
        post(options.url, encodeOtlpTraces(spans, options.resource)),
        ...(options.metricsUrl && metrics ? [post(options.metricsUrl, metrics)] : []),
      ]);
    },
  };
}
