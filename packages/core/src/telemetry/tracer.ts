/**
 * A minimal tracer: one trace per gateway request (an MCP request or a management API request),
 * its spans buffered in memory and exported once, in a single OTLP/HTTP request, when the request
 * ends. It deliberately has no context propagation or processors: callers pass the trace explicitly
 * and attributes are set only by gateway code from an allowlist of safe values
 * (method, route, status, hashed identifiers, tool names, outcome codes, byte counts). Arguments,
 * results, tokens, credentials and client addresses are never recorded. A trace is exported only
 * once its request resolved a principal, when its root span ended as an error (a server failure),
 * or when it falls in the configured sample of the other requests, so anonymous traffic cannot
 * drive collector volume.
 */

export type AttributeValue = string | number | boolean;
export type SpanKind = 'server' | 'client' | 'internal';

/** Most spans one trace exports; later spans are counted on the root span and dropped. */
export const MAX_SPANS_PER_TRACE = 64;
/** Longest string attribute value; longer values are cut. */
export const MAX_ATTRIBUTE_LENGTH = 256;

export interface Span {
  setAttribute(key: string, value: AttributeValue): void;
  /** Replace the span name, for example once the matched route is known. */
  rename(name: string): void;
  /** Ends the span once; later calls are ignored. `error` marks the span status as an error. */
  end(status?: 'ok' | 'error'): void;
}

/** A finished span as the exporter receives it. */
export interface SpanRecord {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: SpanKind;
  startMs: number;
  endMs: number;
  status: 'unset' | 'ok' | 'error';
  attributes: Record<string, AttributeValue>;
}

export interface SpanExporter {
  /** Sends one batch. Must never reject; failures are the exporter's to log. */
  export(spans: readonly SpanRecord[]): Promise<void>;
}

export interface Trace {
  readonly root: Span;
  startSpan(name: string, kind: SpanKind, attributes?: Record<string, AttributeValue>): Span;
  /** Work whose result completes a span attribute (for example a hash); awaited before export. */
  defer(work: Promise<unknown>): void;
  /** Record that the request resolved a principal, which makes the trace exportable. */
  markAuthenticated(): void;
  /**
   * Ends every open span (marked `gateway.span.unfinished`) and exports the trace once, unless it is
   * an unauthenticated trace outside the sample whose root span did not end as an error. Idempotent
   * and never rejects, so callers can hand it to `waitUntil` or drop it.
   */
  finish(): Promise<void>;
}

export interface Tracer {
  startTrace(name: string, attributes?: Record<string, AttributeValue>): Trace;
}

export interface TracerOptions {
  exporter: SpanExporter;
  now?: () => number;
  maxSpans?: number;
  /**
   * Fraction (0 to 1) of traces whose request never resolved a principal (anonymous, unmatched,
   * refused with 401 or 403) that are still exported. The gateway default is 0: none.
   */
  unauthenticatedSampleRatio: number;
  /** Uniform random number in [0, 1) used for that sample (tests). */
  random?: () => number;
}

function randomHex(bytes: number): string {
  const buffer = new Uint8Array(bytes);
  crypto.getRandomValues(buffer);
  return Array.from(buffer, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function clean(value: AttributeValue): AttributeValue {
  if (typeof value === 'string')
    return value.length > MAX_ATTRIBUTE_LENGTH ? value.slice(0, MAX_ATTRIBUTE_LENGTH) : value;
  if (typeof value === 'number' && !Number.isFinite(value)) return 0;
  return value;
}

export function createTracer(options: TracerOptions): Tracer {
  const now = options.now ?? Date.now;
  const maxSpans = options.maxSpans ?? MAX_SPANS_PER_TRACE;
  if (!Number.isSafeInteger(maxSpans) || maxSpans < 1) throw new RangeError('maxSpans must be a positive integer');
  const ratio = options.unauthenticatedSampleRatio;
  if (!(ratio >= 0 && ratio <= 1)) throw new RangeError('unauthenticatedSampleRatio must be between 0 and 1');
  const random = options.random ?? Math.random;
  return {
    startTrace(name, attributes = {}) {
      const traceId = randomHex(16);
      const records: SpanRecord[] = [];
      const open = new Set<SpanRecord>();
      const deferred: Promise<unknown>[] = [];
      let dropped = 0;
      let finishing: Promise<void> | undefined;
      /** Set once the batch is handed to the exporter; deferred attributes land before that. */
      let sealed = false;
      let authenticated = false;
      // Decided up front, so the sample is a fraction of requests, not of export attempts.
      const sampled = ratio > 0 && random() < ratio;

      const makeSpan = (record: SpanRecord | null): Span => ({
        setAttribute(key, value) {
          if (record && !sealed) record.attributes[key] = clean(value);
        },
        rename(name) {
          if (record && !sealed) record.name = clean(name) as string;
        },
        end(status) {
          if (!record || !open.has(record)) return;
          open.delete(record);
          record.endMs = now();
          if (status) record.status = status;
        },
      });

      const begin = (spanName: string, kind: SpanKind, attrs: Record<string, AttributeValue>, parent?: string) => {
        if (finishing || records.length >= maxSpans) {
          dropped += 1;
          return null;
        }
        const startMs = now();
        const record: SpanRecord = {
          traceId,
          spanId: randomHex(8),
          ...(parent ? { parentSpanId: parent } : {}),
          name: spanName,
          kind,
          startMs,
          endMs: startMs,
          status: 'unset',
          attributes: Object.fromEntries(Object.entries(attrs).map(([key, value]) => [key, clean(value)])),
        };
        records.push(record);
        open.add(record);
        return record;
      };

      const rootRecord = begin(name, 'server', attributes) as SpanRecord;
      return {
        root: makeSpan(rootRecord),
        startSpan(spanName, kind, attrs = {}) {
          return makeSpan(begin(spanName, kind, attrs, rootRecord.spanId));
        },
        defer(work) {
          deferred.push(work.catch(() => undefined));
        },
        markAuthenticated() {
          authenticated = true;
        },
        finish() {
          finishing ??= (async () => {
            await Promise.all(deferred);
            const endMs = now();
            for (const record of open) {
              record.endMs = endMs;
              record.attributes['gateway.span.unfinished'] = true;
            }
            open.clear();
            if (dropped > 0) rootRecord.attributes['gateway.telemetry.dropped_spans'] = dropped;
            sealed = true;
            // A failed answer (the root span ended as an error: a 5xx or a thrown handler) is always
            // exported: the instance, not an anonymous caller, decides when that happens.
            if (!authenticated && !sampled && rootRecord.status !== 'error') return;
            try {
              await options.exporter.export(records);
            } catch {
              // Exporters must not reject; a broken one still never fails a request.
            }
          })();
          return finishing;
        },
      };
    },
  };
}

/** Traces bound to the objects a request carries, so code deeper in the request can find its trace. */
const bound = new WeakMap<object, Trace>();

/**
 * Bind a trace to request-scoped objects: the HTTP `Request` the management API handlers see and the
 * verified `AuthInfo` the MCP SDK hands to tool callbacks (the SDK passes a copy of the Request but
 * the same AuthInfo object).
 */
export function bindTrace(trace: Trace, ...keys: (object | undefined)[]): void {
  for (const key of keys) if (key) bound.set(key, trace);
}

/** The trace bound to a request-scoped object, if telemetry is on and one was bound. */
export function traceOf(key: object | undefined): Trace | undefined {
  return key ? bound.get(key) : undefined;
}
