import type { AttributeValue, SpanExporter, SpanKind, SpanRecord } from './tracer.js';

/**
 * A hand-rolled OTLP/HTTP JSON trace exporter (OTLP 1.x, `POST <endpoint>/v1/traces`,
 * `application/json`). The OpenTelemetry JS SDK would add its context manager, processors, protobuf
 * and resource detectors to every Worker bundle and isolate start; the gateway needs one POST of a
 * small JSON document per request, so this file is the whole exporter.
 */

/** One export waits at most this long; a slow collector never holds a Worker invocation open. */
export const OTLP_EXPORT_TIMEOUT_MS = 5_000;
/** A failing collector is logged at most once per this interval per runtime. */
const FAILURE_LOG_INTERVAL_MS = 60_000;

export interface OtlpExporterOptions {
  /** Full traces URL (`<OTEL_EXPORTER_OTLP_ENDPOINT>/v1/traces`). */
  url: string;
  /** Extra request headers (`OTEL_EXPORTER_OTLP_HEADERS`), for example a collector API key. */
  headers?: Readonly<Record<string, string>>;
  /** Resource attributes: service name, version, deployment environment. */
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
              status: { code: STATUS[span.status] },
            })),
          },
        ],
      },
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
      try {
        const response = await send(options.url, {
          method: 'POST',
          headers: { ...options.headers, 'content-type': 'application/json' },
          body: JSON.stringify(encodeOtlpTraces(spans, options.resource)),
          signal: AbortSignal.timeout(timeoutMs),
        });
        await response.body?.cancel().catch(() => undefined);
        if (!response.ok) report(`HTTP ${response.status}`);
      } catch (error) {
        report(error instanceof Error ? error.name : 'unknown error');
      }
    },
  };
}
