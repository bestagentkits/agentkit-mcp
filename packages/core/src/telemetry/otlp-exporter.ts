import { scrubAuditText } from '../audit/audit.js';
import { assertPublicDestination, type DestinationPolicy } from '../net/destination-policy.js';
import { SafeFetchError } from '../net/errors.js';
import type { LogLine, LogSeverity } from '../observability/log-line.js';
import type { AttributeValue, SpanExporter, SpanKind, SpanRecord } from './tracer.js';

/**
 * A hand-rolled OTLP/HTTP JSON exporter (OTLP 1.x, `application/json`) for the three signals:
 * request traces (`/v1/traces`), MCP operation duration metrics derived from the same spans
 * (`/v1/metrics`) and the gateway's `log/v1` lines (`/v1/logs`). The OpenTelemetry JS SDK would add
 * its context manager, processors, protobuf and resource detectors to every Worker bundle and isolate
 * start; the gateway needs a few small JSON POSTs, so this file is the whole exporter.
 *
 * Each signal is on only when the operator configures it, and has its own bounded queue: items past
 * the queue's item or byte bound are dropped and counted, never buffered without limit. A flush sends
 * at most {@link OtlpLimits.maxBatchesPerFlush} batches of bounded items and bytes, each POST bounded
 * by a timeout, so a flush has a time bound too. A retryable failure (network, timeout, 429, 5xx)
 * keeps its batch for a capped number of attempts and backs the signal off exponentially; anything
 * else drops the batch. Every request passes the egress guard's destination check, and redirects are
 * never followed. Nothing here throws into a request: callers hand flushes to the runtime's
 * background (Workers `waitUntil`, the Node adapter's tracker).
 */

/** One export waits at most this long; a slow collector never holds a Worker invocation open. */
export const OTLP_EXPORT_TIMEOUT_MS = 5_000;
/** A failing collector is logged at most once per this interval per runtime. */
const FAILURE_LOG_INTERVAL_MS = 60_000;

export const OTLP_SIGNALS = ['traces', 'metrics', 'logs'] as const;
export type OtlpSignal = (typeof OTLP_SIGNALS)[number];

/** Why an export failed: a fixed class, never a message, a URL or a header. */
export const EXPORT_FAILURE_CLASSES = [
  'timeout',
  'network',
  'http_429',
  'http_4xx',
  'http_5xx',
  'redirect',
  'blocked_destination',
] as const;
export type ExportFailureClass = (typeof EXPORT_FAILURE_CLASSES)[number];

/** Bounds of each signal's queue and of one flush. */
export interface OtlpLimits {
  /** Items (a request's spans, a request's metric points, a log line) a signal queues. */
  maxQueueItems: number;
  /** Bytes of JSON a signal queues. */
  maxQueueBytes: number;
  /** Items one POST carries. */
  maxBatchItems: number;
  /** Bytes of JSON one POST carries, before the envelope; a larger single item is dropped. */
  maxBatchBytes: number;
  /** POSTs one flush of a signal sends, so a flush takes at most this many timeouts. */
  maxBatchesPerFlush: number;
  /** Attempts per batch, the first included, before a retryable failure drops it. */
  maxAttempts: number;
  /** First backoff after a failure; doubled per consecutive failure. */
  baseBackoffMs: number;
  /** Longest backoff. */
  maxBackoffMs: number;
}

export const OTLP_LIMITS: Readonly<OtlpLimits> = Object.freeze({
  maxQueueItems: 512,
  maxQueueBytes: 1024 * 1024,
  maxBatchItems: 64,
  maxBatchBytes: 256 * 1024,
  // One POST per signal per flush: a Worker invocation spends at most one subrequest per enabled
  // signal on export, and a backlog drains one full batch per request.
  maxBatchesPerFlush: 1,
  maxAttempts: 3,
  baseBackoffMs: 1_000,
  maxBackoffMs: 60_000,
});

/**
 * One signal's exporter health, per process or isolate. Deliberately no sent or queued volume: the
 * instance's traffic is every owner's, so a reader learns only whether export works.
 */
export interface SignalHealth {
  enabled: boolean;
  lastSuccessAt: number | null;
  lastFailureAt: number | null;
  lastFailureClass: ExportFailureClass | null;
  /**
   * Items dropped since the process started: queue full, oversized, or a batch given up on. Exact,
   * so internal only: during an outage it tracks the instance's request rate.
   */
  dropped: number;
  /** When an item of this signal was last dropped, or null. */
  lastDropAt: number | null;
  /** Whether the last drop is no older than the last delivery: export is losing data now. */
  dropping: boolean;
  /** How full the queue is, 0 to 1, in tenths. */
  queuePressure: number;
}

export interface OtlpExporterOptions {
  /** Full traces URL (`<OTEL_EXPORTER_OTLP_ENDPOINT>/v1/traces`) when traces export is on. */
  url?: string;
  /** Full metrics URL (`<OTEL_EXPORTER_OTLP_ENDPOINT>/v1/metrics`) when metrics export is on. */
  metricsUrl?: string;
  /** Full logs URL (`<OTEL_EXPORTER_OTLP_ENDPOINT>/v1/logs`) when logs export is on. */
  logsUrl?: string;
  /** Extra request headers (`OTEL_EXPORTER_OTLP_HEADERS`), for example a collector API key. */
  headers?: Readonly<Record<string, string>>;
  /** Resource attributes: service name, version, instance id, deployment environment. */
  resource: Record<string, AttributeValue>;
  fetch?: typeof fetch;
  timeoutMs?: number;
  now?: () => number;
  /** Where export failures are reported (by class only); defaults to console.warn. */
  warn?: (message: string) => void;
  /** The egress guard's policy every export URL must pass; defaults to the guard's defaults. */
  destinationPolicy?: DestinationPolicy;
  /** Queue and flush bounds (tests); {@link OTLP_LIMITS} otherwise. */
  limits?: Partial<OtlpLimits>;
  /**
   * Runs a flush past the current call where the runtime keeps such work alive (the Node adapter's
   * tracker). Without it (Workers), queued log lines leave with the next request's flush.
   */
  background?: (work: Promise<unknown>) => void;
}

export interface OtlpExporter extends SpanExporter {
  /** Queue the metric points of a trace left out of export; never sends by itself. Never rejects. */
  measure(spans: readonly SpanRecord[]): Promise<void>;
  /** Queue one `log/v1` line (scrubbed) when logs export is on; never throws. */
  log(line: LogLine): void;
  /** Send what every signal has queued, within the flush bounds. Never rejects. */
  flush(): Promise<void>;
  health(): Record<OtlpSignal, SignalHealth>;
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
  // `cloud` or `device` for an API Vault call (ADR 0046): two values, never an id.
  'gateway.execution.runtime',
];

/** OTLP AggregationTemporality: AGGREGATION_TEMPORALITY_DELTA = 1. */
const DELTA = 1;

/** One request's duration data points, server and client, before they are batched. */
export interface MetricPoints {
  server: MetricPoint[];
  client: MetricPoint[];
}

type MetricPoint = ReturnType<typeof metricPoint>;

function metricPoint(span: SpanRecord) {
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
}

/**
 * One request's data points: the root server span as `mcp.server.operation.duration` and each
 * upstream client span as `mcp.client.operation.duration`, one delta point per MCP operation.
 * Undefined when no span describes an MCP operation (for example a management API request).
 */
export function metricPoints(spans: readonly SpanRecord[]): MetricPoints | undefined {
  const isOperation = (span: SpanRecord) => typeof span.attributes['mcp.method.name'] === 'string';
  const server = spans.filter((span) => span.kind === 'server' && isOperation(span)).map(metricPoint);
  const client = spans.filter((span) => span.kind === 'client' && isOperation(span)).map(metricPoint);
  return server.length + client.length > 0 ? { server, client } : undefined;
}

/** The OTLP/HTTP JSON metrics body for a batch of requests' data points. */
export function encodeMetricPoints(batch: readonly MetricPoints[], resource: Record<string, AttributeValue>) {
  const server = batch.flatMap((points) => points.server);
  const client = batch.flatMap((points) => points.client);
  const histogram = (name: string, dataPoints: MetricPoint[]) => ({
    name,
    unit: 's',
    histogram: { aggregationTemporality: DELTA, dataPoints },
  });
  const metrics = [
    ...(server.length > 0 ? [histogram('mcp.server.operation.duration', server)] : []),
    ...(client.length > 0 ? [histogram('mcp.client.operation.duration', client)] : []),
  ];
  return {
    resourceMetrics: [
      { resource: { attributes: attributes(resource) }, scopeMetrics: [{ scope: { name: 'agentkit-mcp' }, metrics }] },
    ],
  };
}

/**
 * The OTLP/HTTP JSON metrics body for one request's spans, or undefined when none describes an MCP
 * operation. Every data point counts one operation, so a backend sums them.
 */
export function encodeOtlpMetrics(spans: readonly SpanRecord[], resource: Record<string, AttributeValue>) {
  const points = metricPoints(spans);
  return points ? encodeMetricPoints([points], resource) : undefined;
}

/** OTLP severity numbers: INFO = 9, WARN = 13, ERROR = 17. */
const SEVERITY_NUMBER: Record<LogSeverity, number> = { info: 9, warning: 13, error: 17 };

/** Hex SHA-256 prefix: a stable pseudonym for a connection id that does not reveal it. */
export async function connectionPseudonym(id: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`connection\n${id}`)));
  return Array.from(digest.slice(0, 8), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * The OTLP log record of one `log/v1` line. The line holds only fixed vocabulary and server-issued
 * ids already; every string is scrubbed again, and the connection id is replaced by the same
 * pseudonym spans carry (`gateway.connection.hash`), so the collector never receives a raw one.
 */
async function logRecord(line: LogLine) {
  const kept: Record<string, AttributeValue> = {
    'log.schema': line.schema,
    'gateway.component': line.component,
    'gateway.event': line.event,
    'gateway.outcome': line.outcome,
  };
  if (line.errorCode !== null) kept['error.code'] = line.errorCode;
  if (line.errorClass !== null) kept['error.type'] = line.errorClass;
  const { requestId, invocationId, approvalId, connectionId, jobId } = line.correlation;
  if (requestId !== null) kept['gateway.request.id'] = requestId;
  if (invocationId !== null) kept['gateway.invocation.id'] = invocationId;
  if (approvalId !== null) kept['gateway.approval.id'] = approvalId;
  if (jobId !== null) kept['gateway.job.id'] = jobId;
  if (connectionId !== null) kept['gateway.connection.hash'] = await connectionPseudonym(connectionId);
  const scrubbed = Object.fromEntries(
    Object.entries(kept).map(([key, value]) => [key, typeof value === 'string' ? scrubAuditText(value) : value]),
  ) as Record<string, AttributeValue>;
  const at = (iso: string) => nanos(Date.parse(iso));
  return {
    timeUnixNano: at(line.eventTime),
    observedTimeUnixNano: at(line.ingestTime),
    severityNumber: SEVERITY_NUMBER[line.severity],
    severityText: line.severity.toUpperCase(),
    body: { stringValue: scrubAuditText(`${line.component} ${line.event}`) },
    attributes: attributes(scrubbed),
  };
}

/** The OTLP/HTTP JSON logs body for a batch of `log/v1` lines. */
export async function encodeOtlpLogs(lines: readonly LogLine[], resource: Record<string, AttributeValue>) {
  return {
    resourceLogs: [
      {
        resource: { attributes: attributes(resource) },
        scopeLogs: [{ scope: { name: 'agentkit-mcp' }, logRecords: await Promise.all(lines.map(logRecord)) }],
      },
    ],
  };
}

type SendResult = { ok: true } | { ok: false; failure: ExportFailureClass; retryable: boolean };

interface Batch<T> {
  items: T[];
  attempts: number;
}

/** One signal: its bounded queue, its flush and its health. */
function signalQueue<T>(options: {
  url: string | undefined;
  encode: (items: readonly T[]) => unknown;
  send: (url: string, body: string) => Promise<SendResult>;
  limits: OtlpLimits;
  now: () => number;
}) {
  const { url, limits, now } = options;
  const queue: { value: T; bytes: number }[] = [];
  let queuedBytes = 0;
  let retry: Batch<T> | undefined;
  let retryAt = Number.NEGATIVE_INFINITY;
  let failures = 0;
  let current: Promise<void> | undefined;
  let next: Promise<void> | undefined;
  const health = {
    lastSuccessAt: null as number | null,
    lastFailureAt: null as number | null,
    lastFailureClass: null as ExportFailureClass | null,
    dropped: 0,
    lastDropAt: null as number | null,
  };
  const drop = (items: number) => {
    health.dropped += items;
    health.lastDropAt = now();
  };

  function enqueue(value: T): void {
    if (url === undefined) return;
    let bytes: number;
    try {
      bytes = JSON.stringify(value).length;
    } catch {
      drop(1);
      return;
    }
    if (
      bytes > limits.maxBatchBytes ||
      queue.length >= limits.maxQueueItems ||
      queuedBytes + bytes > limits.maxQueueBytes
    ) {
      drop(1);
      return;
    }
    queue.push({ value, bytes });
    queuedBytes += bytes;
  }

  function take(): Batch<T> | undefined {
    if (retry) {
      const batch = retry;
      retry = undefined;
      return batch;
    }
    const items: T[] = [];
    let bytes = 0;
    for (let head = queue[0]; head !== undefined; head = queue[0]) {
      if (items.length >= limits.maxBatchItems || bytes + head.bytes > limits.maxBatchBytes) break;
      queue.shift();
      queuedBytes -= head.bytes;
      bytes += head.bytes;
      items.push(head.value);
    }
    return items.length > 0 ? { items, attempts: 0 } : undefined;
  }

  async function run(target: string): Promise<void> {
    for (let sent = 0; sent < limits.maxBatchesPerFlush; sent++) {
      // Backing off: what is queued waits, within the queue bounds, for a later flush.
      if (now() < retryAt) return;
      const batch = take();
      if (!batch) return;
      batch.attempts += 1;
      let body: string;
      try {
        body = JSON.stringify(await options.encode(batch.items));
      } catch {
        drop(batch.items.length);
        continue;
      }
      const result = await options.send(target, body);
      if (result.ok) {
        health.lastSuccessAt = now();
        failures = 0;
        retryAt = Number.NEGATIVE_INFINITY;
        continue;
      }
      health.lastFailureAt = now();
      health.lastFailureClass = result.failure;
      failures += 1;
      retryAt = now() + Math.min(limits.maxBackoffMs, limits.baseBackoffMs * 2 ** Math.min(failures - 1, 30));
      if (result.retryable && batch.attempts < limits.maxAttempts) retry = batch;
      else drop(batch.items.length);
      return;
    }
  }

  function flush(): Promise<void> {
    if (url === undefined) return Promise.resolve();
    if (!current) {
      current = run(url)
        .catch(() => undefined)
        .finally(() => {
          current = undefined;
        });
      return current;
    }
    // A flush is running: one more follows it, so items queued meanwhile are covered too.
    next ??= current.then(() => {
      next = undefined;
      return flush();
    });
    return next;
  }

  function snapshot(): SignalHealth {
    const pressure = Math.max(queue.length / limits.maxQueueItems, queuedBytes / limits.maxQueueBytes);
    return {
      enabled: url !== undefined,
      ...health,
      dropping:
        health.lastDropAt !== null && (health.lastSuccessAt === null || health.lastDropAt >= health.lastSuccessAt),
      queuePressure: Math.min(1, Math.ceil(pressure * 10) / 10),
    };
  }

  return { enqueue, flush, snapshot, enabled: url !== undefined };
}

/** The class and retry decision of a collector answer that was not a success. */
function classifyStatus(response: Response): SendResult {
  const { status } = response;
  if (response.type === 'opaqueredirect' || (status >= 300 && status < 400)) {
    return { ok: false, failure: 'redirect', retryable: false };
  }
  if (status === 429) return { ok: false, failure: 'http_429', retryable: true };
  if (status === 408) return { ok: false, failure: 'timeout', retryable: true };
  if (status >= 500) return { ok: false, failure: 'http_5xx', retryable: true };
  return { ok: false, failure: 'http_4xx', retryable: false };
}

export function createOtlpExporter(options: OtlpExporterOptions): OtlpExporter {
  const underlying = options.fetch ?? ((input, init) => fetch(input, init));
  const now = options.now ?? Date.now;
  const warn = options.warn ?? ((message: string) => console.warn(message));
  const timeoutMs = options.timeoutMs ?? OTLP_EXPORT_TIMEOUT_MS;
  const limits: OtlpLimits = { ...OTLP_LIMITS, ...options.limits };
  const policy = options.destinationPolicy ?? {};
  const { resource } = options;
  let lastWarning = Number.NEGATIVE_INFINITY;
  const report = (reason: string) => {
    const at = now();
    if (at - lastWarning < FAILURE_LOG_INTERVAL_MS) return;
    lastWarning = at;
    // The status or failure class only: never the URL (it may embed a tenant) or the headers.
    warn(`telemetry export failed: ${reason}`);
  };

  async function send(url: string, body: string): Promise<SendResult> {
    try {
      // The egress guard's destination rules: https, no credentials, no private, reserved or denied host.
      await assertPublicDestination(url, policy);
    } catch {
      report('blocked destination');
      return { ok: false, failure: 'blocked_destination', retryable: false };
    }
    try {
      const response = await underlying(url, {
        method: 'POST',
        headers: { ...options.headers, 'content-type': 'application/json' },
        body,
        signal: AbortSignal.timeout(timeoutMs),
        // Never followed: a collector that redirects could steer the export (and its headers) elsewhere.
        redirect: 'manual',
      });
      await response.body?.cancel().catch(() => undefined);
      if (response.ok) return { ok: true };
      report(`HTTP ${response.status}`);
      return classifyStatus(response);
    } catch (error) {
      // The Node adapter's pinned fetch refuses a name that resolves to a denied address.
      if (error instanceof SafeFetchError && error.code === 'blocked_destination') {
        report('blocked destination');
        return { ok: false, failure: 'blocked_destination', retryable: false };
      }
      const name = error instanceof Error ? error.name : 'unknown error';
      report(name);
      const timedOut = name === 'TimeoutError' || name === 'AbortError';
      return { ok: false, failure: timedOut ? 'timeout' : 'network', retryable: true };
    }
  }

  const traces = signalQueue<readonly SpanRecord[]>({
    url: options.url,
    encode: (items) => encodeOtlpTraces(items.flat(), resource),
    send,
    limits,
    now,
  });
  const metrics = signalQueue<MetricPoints>({
    url: options.metricsUrl,
    encode: (items) => encodeMetricPoints(items, resource),
    send,
    limits,
    now,
  });
  const logs = signalQueue<LogLine>({
    url: options.logsUrl,
    encode: (items) => encodeOtlpLogs(items, resource),
    send,
    limits,
    now,
  });

  const flush = async (): Promise<void> => {
    await Promise.all([traces.flush(), metrics.flush(), logs.flush()]);
  };
  const measure = (spans: readonly SpanRecord[]) => {
    if (!metrics.enabled) return;
    const points = metricPoints(spans);
    if (points) metrics.enqueue(points);
  };

  return {
    async export(spans) {
      if (spans.length > 0) {
        traces.enqueue(spans);
        measure(spans);
      }
      await flush();
    },
    // Only queues: a trace the export rule leaves out (anonymous traffic) never starts a POST or a
    // Worker subrequest of its own; its points leave with the next exported request's flush.
    async measure(spans) {
      measure(spans);
    },
    log(line) {
      if (!logs.enabled) return;
      logs.enqueue(line);
      if (options.background) {
        try {
          options.background(flush());
        } catch {
          // The runtime refused the work; the line leaves with a later flush.
        }
      }
    },
    flush,
    health: () => ({ traces: traces.snapshot(), metrics: metrics.snapshot(), logs: logs.snapshot() }),
  };
}
