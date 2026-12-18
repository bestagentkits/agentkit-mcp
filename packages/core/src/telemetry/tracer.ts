/**
 * A minimal tracer: one trace per gateway request (an MCP request or a management API request),
 * its spans buffered in memory and exported once, in a single OTLP/HTTP request, when the request
 * ends. It has no context manager or processors: callers pass the trace explicitly. W3C trace context
 * is honoured at the edges only: an inbound `traceparent` can parent the request's root span
 * ({@link Trace.continueFrom}) and a client span can name itself as the parent of an outbound request
 * ({@link Span.traceparent}); `tracestate` and `baggage` are never recorded or forwarded. Attributes are set only by gateway code from an allowlist of safe values
 * (method, route, status, hashed identifiers, tool names, outcome codes, byte counts). Arguments,
 * results, tokens, credentials and client addresses are never recorded. A trace is exported only
 * once its request resolved a principal, when its root span ended as an error (a server failure),
 * or when it falls in the configured sample of the other requests, so anonymous traffic cannot
 * drive collector volume. Independently of that export rule, a {@link TraceRecorder} receives every
 * trace whose request a verified token resolved to an owner, for bounded local storage under that
 * owner; an inbound `traceparent` never names an owner or grants access to a stored trace.
 */

export type AttributeValue = string | number | boolean;
export type SpanKind = 'server' | 'client' | 'internal';

/** The ids naming one span, for a link or a child. */
export interface SpanContext {
  traceId: string;
  spanId: string;
}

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
  /**
   * The W3C `traceparent` naming this span as the parent of an outbound request, or undefined for a
   * span dropped by the per-trace cap. The sampled flag says whether the trace will be exported as
   * things stand (an authenticated or sampled request).
   */
  traceparent(): string | undefined;
  /** This span's ids, or undefined for a span dropped by the per-trace cap. */
  context(): SpanContext | undefined;
  /**
   * Link another span of the same request to this one, for example an earlier attempt this one
   * retries. At most {@link MAX_LINKS_PER_SPAN} links are kept.
   */
  addLink(link: SpanContext | undefined): void;
}

/** Most links one span keeps. */
export const MAX_LINKS_PER_SPAN = 4;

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
  /** Spans this one is linked to (retries of an earlier attempt); absent when none. */
  links?: SpanContext[];
}

export interface SpanExporter {
  /** Sends one batch. Must never reject; failures are the exporter's to log. */
  export(spans: readonly SpanRecord[]): Promise<void>;
  /**
   * Receives every finished trace the export rule leaves out (an unsampled anonymous request), so
   * operational metrics count every request whatever trace sampling decides. Should only queue,
   * never send, so such a request adds no collector request of its own. Must never reject.
   */
  measure?(spans: readonly SpanRecord[]): Promise<void>;
}

/**
 * A finished trace as the local recorder receives it: the same spans the exporter gets, plus the
 * facts only the gateway knows and never exports (the owner the verified token named and the
 * server-issued ids the request touched), so the recorder can store it under that owner.
 */
export interface FinishedTrace {
  spans: readonly SpanRecord[];
  /** The verified token subject the trace belongs to. */
  owner: string;
  /** The request outcome code the gateway set ({@link Trace.setOutcome}), if any. */
  outcome: string | undefined;
  invocationIds: readonly string[];
  connectionIds: readonly string[];
  /** Spans the per-trace cap dropped. */
  droppedSpans: number;
}

/** Stores finished traces locally. Must never reject; failures are the recorder's to count. */
export interface TraceRecorder {
  record(trace: FinishedTrace): Promise<void>;
}

/** Server-issued ids a trace may be correlated with. */
export type CorrelationKind = 'invocation' | 'connection';

/** Most ids of each kind one trace keeps. */
export const MAX_CORRELATION_IDS = 8;
/** The shape of a server-issued id the gateway correlates with (UUIDs and similar). */
const CORRELATION_ID = /^[A-Za-z0-9._:-]{1,128}$/;

export interface Trace {
  readonly root: Span;
  /** Whether a local recorder receives this trace (once a verified token names its owner). */
  readonly recorded: boolean;
  /** A span under `parent` (or the root span when there is none, or it was dropped). */
  startSpan(name: string, kind: SpanKind, attributes?: Record<string, AttributeValue>, parent?: Span): Span;
  /** Work whose result completes a span attribute (for example a hash); awaited before export. */
  defer(work: Promise<unknown>): void;
  /**
   * Record that the request resolved a principal, which makes the trace exportable, and, when given,
   * the verified token subject it is recorded under locally. Only gateway code that verified the
   * token calls this; nothing a caller sends (a `traceparent`, `baggage`) names an owner.
   */
  markAuthenticated(owner?: string): void;
  /**
   * Note a server-issued id the request touched (an invocation or a connection), for the local
   * recorder only: it is never put on a span, so it never reaches a collector. Ids of another shape
   * and those past {@link MAX_CORRELATION_IDS} per kind are ignored.
   */
  correlate(kind: CorrelationKind, id: string): void;
  /**
   * Set the request's outcome code (for example `tool_error` or `policy_denied`), recorded locally.
   * `default` sets it only when none was set yet, so the step that knows best wins.
   */
  setOutcome(outcome: string, mode?: 'replace' | 'default'): void;
  /**
   * Join the trace an inbound W3C `traceparent` names: every span takes its trace id and the root
   * span its parent. Applies once, before export; a malformed or all-zero value is ignored (the trace
   * keeps its own random id) and false is returned. Its sampled flag never decides export.
   */
  continueFrom(traceparent: string): boolean;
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
  /** The OTLP exporter, when one is configured. */
  exporter?: SpanExporter;
  /** The local trace recorder, when local trace storage is on. */
  recorder?: TraceRecorder;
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

/** W3C Trace Context version 00 `traceparent`: lowercase hex, non-zero trace and parent ids. */
const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/;
const ZERO_TRACE_ID = '0'.repeat(32);
const ZERO_SPAN_ID = '0'.repeat(16);

/** The trace and parent span ids of a valid version 00 `traceparent`, else undefined. */
export function parseTraceparent(value: string): { traceId: string; spanId: string } | undefined {
  const match = TRACEPARENT.exec(value.trim());
  const traceId = match?.[1];
  const spanId = match?.[2];
  if (!traceId || !spanId || traceId === ZERO_TRACE_ID || spanId === ZERO_SPAN_ID) return undefined;
  return { traceId, spanId };
}

function clean(value: AttributeValue): AttributeValue {
  if (typeof value === 'string')
    return value.length > MAX_ATTRIBUTE_LENGTH ? value.slice(0, MAX_ATTRIBUTE_LENGTH) : value;
  if (typeof value === 'number' && !Number.isFinite(value)) return 0;
  return value;
}

/** Runs an exporter or recorder call; they must not reject, and a broken one never fails a request. */
async function settle(run: () => Promise<unknown>): Promise<void> {
  try {
    await run();
  } catch {
    // Swallowed on purpose: telemetry is best effort.
  }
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
      let traceId = randomHex(16);
      let continued = false;
      const records: SpanRecord[] = [];
      const open = new Set<SpanRecord>();
      const deferred: Promise<unknown>[] = [];
      let dropped = 0;
      let finishing: Promise<void> | undefined;
      /** Set once the batch is handed to the exporter; deferred attributes land before that. */
      let sealed = false;
      let authenticated = false;
      let owner: string | undefined;
      let outcome: string | undefined;
      const correlation: Record<CorrelationKind, string[]> = { invocation: [], connection: [] };
      /** The record behind each span handed out, so a child or link can name it. */
      const recordOf = new WeakMap<Span, SpanRecord>();
      // Decided up front, so the sample is a fraction of requests, not of export attempts.
      const sampled = ratio > 0 && random() < ratio;

      const makeSpan = (record: SpanRecord | null): Span => {
        const span: Span = {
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
          traceparent() {
            if (!record) return undefined;
            return `00-${traceId}-${record.spanId}-${authenticated || sampled ? '01' : '00'}`;
          },
          context() {
            return record ? { traceId, spanId: record.spanId } : undefined;
          },
          addLink(link) {
            if (!record || sealed || !link) return;
            record.links ??= [];
            if (record.links.length < MAX_LINKS_PER_SPAN) {
              record.links.push({ traceId: link.traceId, spanId: link.spanId });
            }
          },
        };
        if (record) recordOf.set(span, record);
        return span;
      };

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
        get recorded() {
          return options.recorder !== undefined && owner !== undefined;
        },
        startSpan(spanName, kind, attrs = {}, parent) {
          const parentRecord = (parent && recordOf.get(parent)) ?? rootRecord;
          return makeSpan(begin(spanName, kind, attrs, parentRecord.spanId));
        },
        defer(work) {
          deferred.push(work.catch(() => undefined));
        },
        markAuthenticated(subject) {
          authenticated = true;
          if (subject !== undefined && subject.length > 0 && !sealed) owner = subject;
        },
        correlate(kind, id) {
          const ids = correlation[kind];
          if (sealed || !CORRELATION_ID.test(id) || ids.includes(id) || ids.length >= MAX_CORRELATION_IDS) return;
          ids.push(id);
        },
        setOutcome(code, mode = 'replace') {
          if (sealed || (mode === 'default' && outcome !== undefined)) return;
          outcome = code;
        },
        continueFrom(traceparent) {
          if (continued || sealed) return false;
          const parent = parseTraceparent(traceparent);
          if (!parent) return false;
          continued = true;
          traceId = parent.traceId;
          for (const record of records) record.traceId = traceId;
          rootRecord.parentSpanId = parent.spanId;
          return true;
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
            const exportable = authenticated || sampled || rootRecord.status === 'error';
            const work: Promise<unknown>[] = [];
            const { exporter, recorder } = options;
            if (exportable && exporter) work.push(settle(() => exporter.export(records)));
            else if (exporter?.measure) {
              const measure = exporter.measure.bind(exporter);
              work.push(settle(() => measure(records)));
            }
            // Stored locally only under the owner a verified token named; anonymous traces never are.
            if (owner !== undefined && recorder) {
              const finished: FinishedTrace = {
                spans: records,
                owner,
                outcome,
                invocationIds: [...correlation.invocation],
                connectionIds: [...correlation.connection],
                droppedSpans: dropped,
              };
              work.push(settle(() => recorder.record(finished)));
            }
            await Promise.all(work);
          })();
          return finishing;
        },
      };
    },
  };
}

/**
 * A view of `trace` whose new spans nest under `parent` unless they name a parent of their own, so a
 * step deep in a call (a catalog lookup, a policy decision, an upstream request) lands under the span
 * of the call it belongs to. Everything else is the trace's own.
 */
export function traceUnder(trace: Trace, parent: Span): Trace {
  return {
    get root() {
      return trace.root;
    },
    get recorded() {
      return trace.recorded;
    },
    startSpan: (name, kind, attributes, own) => trace.startSpan(name, kind, attributes, own ?? parent),
    defer: (work) => trace.defer(work),
    markAuthenticated: (owner) => trace.markAuthenticated(owner),
    correlate: (kind, id) => trace.correlate(kind, id),
    setOutcome: (outcome, mode) => trace.setOutcome(outcome, mode),
    continueFrom: (traceparent) => trace.continueFrom(traceparent),
    finish: () => trace.finish(),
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
