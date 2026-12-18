import type { Principal } from '../auth/principal.js';
import { collectorPolicyOf, type GatewayConfig } from '../config.js';
import type { InboundTraceContext, McpRequestFacts } from '../mcp-request.js';
import {
  connectionPseudonym,
  createOtlpExporter,
  type OtlpExporter,
  type OtlpExporterOptions,
} from './otlp-exporter.js';
import {
  type AttributeValue,
  createTracer,
  type Span,
  type SpanContext,
  type SpanExporter,
  type Trace,
  type TraceRecorder,
  type Tracer,
} from './tracer.js';

/**
 * `service.instance.id`: random once per process or isolate, so a collector tells the delta metric
 * points of concurrent runtime instances apart. It names nothing about a caller or the host.
 * Generated on first use, never at module load: Workers refuses random values in global scope.
 */
let serviceInstanceId: string | undefined;

function instanceId(): string {
  serviceInstanceId ??= crypto.randomUUID();
  return serviceInstanceId;
}

/** Exporter tuning the app accepts (tests): queue bounds, timeout and clock. */
export type TelemetryTuning = Pick<OtlpExporterOptions, 'limits' | 'timeoutMs' | 'now' | 'warn'>;

/**
 * The OTLP exporter for this instance, when the operator configured at least one signal
 * (`OTEL_EXPORTER_OTLP_ENDPOINT` with `OTEL_TRACES_EXPORTER`, `OTEL_METRICS_EXPORTER` or
 * `OTEL_LOGS_EXPORTER`); undefined otherwise, so nothing is ever sent. Every export passes this
 * instance's egress policy. `background` keeps a log flush alive past its call where the runtime
 * allows it (the Node adapter's tracker).
 */
export function createTelemetryExporter(
  config: GatewayConfig,
  options: { fetch?: typeof fetch; background?: (work: Promise<unknown>) => void; tuning?: TelemetryTuning } = {},
): OtlpExporter | undefined {
  const { otlp } = config;
  if (!otlp) return undefined;
  return createOtlpExporter({
    ...(otlp.tracesUrl ? { url: otlp.tracesUrl } : {}),
    ...(otlp.metricsUrl ? { metricsUrl: otlp.metricsUrl } : {}),
    ...(otlp.logsUrl ? { logsUrl: otlp.logsUrl } : {}),
    headers: otlp.headers,
    resource: {
      'service.name': 'agentkit-mcp',
      'service.version': config.version,
      'service.instance.id': instanceId(),
      'deployment.environment.name': config.environment,
    },
    destinationPolicy: collectorPolicyOf(config),
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.background ? { background: options.background } : {}),
    ...options.tuning,
  });
}

/**
 * The tracer for this instance: it hands finished traces to `exporter` (OTLP traces and metrics,
 * when configured) and to `recorder` (local trace storage, on with `OBSERVABILITY_ENABLED`). The
 * exporter sends traces only when traces export is on, and counts every request in its metrics
 * whatever trace sampling decides. Undefined when neither is given (the default), so tracing then
 * costs nothing.
 */
export function createGatewayTracer(
  config: GatewayConfig,
  exporter?: SpanExporter,
  recorder?: TraceRecorder,
): Tracer | undefined {
  if (!exporter && !recorder) return undefined;
  return createTracer({
    ...(exporter ? { exporter } : {}),
    ...(recorder ? { recorder } : {}),
    unauthenticatedSampleRatio: config.otlp?.unauthenticatedSampleRatio ?? 0,
  });
}

/**
 * The owner a principal's traces are stored under locally: its token subject. A service principal's
 * subject is its own client tenant, which no person reads (`observability:read` is person only), so
 * its traces are not stored.
 */
export function traceOwner(principal: Principal | undefined): string | undefined {
  if (!principal || principal.kind === 'service') return undefined;
  return principal.subject;
}

const MCP_METHOD = /^[a-z][a-zA-Z_]*(?:\/[a-zA-Z_]+){0,3}$/;
const PROTOCOL_VERSION = /^\d{4}-\d{2}-\d{2}$/;
const TOOL_NAME = /^[A-Za-z0-9_.\-/]{1,128}$/;

/**
 * Label an MCP request's root span from what its body says, never from a client-chosen header: the
 * JSON-RPC method, the tool a `tools/call` names, and the protocol revision the request was served
 * under. Each value is kept only when it has the plain shape of a method, tool name or revision
 * date, so a span never carries free text from a request.
 */
export function labelMcpRequest(trace: Trace, facts: McpRequestFacts): void {
  const { method, toolName, protocolVersion } = facts;
  if (method !== undefined && method.length <= 64 && MCP_METHOD.test(method)) {
    trace.root.setAttribute('mcp.method.name', method);
  }
  if (toolName !== undefined && TOOL_NAME.test(toolName)) trace.root.setAttribute('gen_ai.tool.name', toolName);
  if (protocolVersion !== undefined && PROTOCOL_VERSION.test(protocolVersion)) {
    trace.root.setAttribute('mcp.protocol.version', protocolVersion);
  }
}

/** Wrap a body so `onDone` runs once when it is fully read, fails or is cancelled. */
/**
 * Joins the trace a request carried (its `_meta` or HTTP `traceparent`), so the gateway's spans sit
 * under the caller's. A malformed value is ignored. `tracestate` and `baggage` are not used: the
 * gateway records nothing from them and forwards neither, so caller-supplied key-value data never
 * reaches the collector or an upstream.
 */
export function continueInboundTrace(trace: Trace, context: InboundTraceContext): void {
  if (context.traceparent !== undefined) trace.continueFrom(context.traceparent);
}

/** How a request's bearer token check ended. */
export type AuthorizationOutcome = 'authenticated' | 'refused' | 'unavailable' | 'anonymous';

/** An `authorize` span around the bearer token check; the outcome is a fixed label, never the token. */
export async function traceAuthorization<T>(
  trace: Trace | undefined,
  run: () => Promise<T>,
  outcomeOf: (result: T) => AuthorizationOutcome,
): Promise<T> {
  if (!trace) return run();
  const span = trace.startSpan('authorize', 'internal');
  try {
    const result = await run();
    const outcome = outcomeOf(result);
    span.setAttribute('gateway.auth.outcome', outcome);
    span.end(outcome === 'unavailable' ? 'error' : 'ok');
    return result;
  } catch (error) {
    span.setAttribute('error.type', error instanceof Error ? error.name : 'unknown');
    span.end('error');
    throw error;
  }
}

/** A policy decision as the evaluator returns it: fixed effect and reason labels. */
export interface TracedDecision {
  effect: string;
  reason: string;
}

/** A `policy <action>` span around one policy evaluation, labelled with its effect and reason codes. */
export async function tracePolicyDecision<T extends TracedDecision>(
  trace: Trace | undefined,
  action: 'discover' | 'invoke',
  run: () => Promise<T>,
): Promise<T> {
  if (!trace) return run();
  const span = trace.startSpan(`policy ${action}`, 'internal', { 'gateway.policy.action': action });
  try {
    const decision = await run();
    span.setAttribute('gateway.policy.effect', decision.effect);
    span.setAttribute('gateway.policy.reason', decision.reason);
    span.end('ok');
    return decision;
  } catch (error) {
    span.setAttribute('error.type', error instanceof Error ? error.name : 'unknown');
    span.end('error');
    throw error;
  }
}

/** One change-counter read of an open listen stream, as a zero-length span. */
export function recordListenPoll(trace: Trace | undefined, outcome: 'unchanged' | 'changed' | 'error'): void {
  if (!trace) return;
  const span = trace.startSpan('listen poll', 'internal', { 'gateway.listen.outcome': outcome });
  span.end(outcome === 'error' ? 'error' : 'ok');
}

/** How a traced step ended, as {@link traceStep} records it. */
export interface StepLabel {
  /** A fixed outcome code, recorded as `gateway.step.outcome`. */
  outcome: string;
  /** Marks the span an error. */
  error?: boolean;
  attributes?: Record<string, AttributeValue>;
}

export interface StepOptions<T> {
  /** The span the step runs under; the root span when absent. */
  parent?: Span | undefined;
  attributes?: Record<string, AttributeValue>;
  /**
   * Time spent waiting on something outside the gateway that is not an upstream call (a person's
   * approval), so the local trace summary counts it apart from gateway overhead.
   */
  wait?: boolean;
  /** The outcome of a step that returned; `ok` when absent. */
  label?: (result: T) => StepLabel;
}

/**
 * An internal span around one gateway step (a catalog lookup, an approval wait, a credential
 * renewal, a token exchange). Its outcome is a fixed label; a thrown step records the error class
 * only, never its message. Without a trace it only runs the step.
 */
export async function traceStep<T>(
  trace: Trace | undefined,
  name: string,
  run: () => Promise<T>,
  options: StepOptions<T> = {},
): Promise<T> {
  if (!trace) return run();
  const span = trace.startSpan(
    name,
    'internal',
    { ...options.attributes, ...(options.wait ? { 'gateway.wait': true } : {}) },
    options.parent,
  );
  try {
    const result = await run();
    const label = options.label?.(result) ?? { outcome: 'ok' };
    for (const [key, value] of Object.entries(label.attributes ?? {})) span.setAttribute(key, value);
    span.setAttribute('gateway.step.outcome', label.outcome);
    span.end(label.error ? 'error' : 'ok');
    return result;
  } catch (error) {
    span.setAttribute('gateway.step.outcome', 'error');
    span.setAttribute('error.type', error instanceof Error ? error.name : 'unknown');
    span.end('error');
    throw error;
  }
}

/**
 * A `token exchange` span around one delegated token exchange, labelled with how the delegated token
 * cache answered (`gateway.cache.result`: `hit`, `shared` or `miss`). It never records a token.
 */
export function traceTokenExchange<T>(
  trace: Trace | undefined,
  exchange: (onCache: (result: 'hit' | 'shared' | 'miss') => void) => Promise<T>,
): Promise<T> {
  let cache: 'hit' | 'shared' | 'miss' | undefined;
  return traceStep(
    trace,
    'token exchange',
    () =>
      exchange((result) => {
        cache = result;
      }),
    {
      label: (): StepLabel => {
        const attributes: Record<string, AttributeValue> = {};
        if (cache) attributes['gateway.cache.result'] = cache;
        return { outcome: 'ok', attributes };
      },
    },
  );
}

function observeBody(body: ReadableStream<Uint8Array>, onDone: () => void): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let settled = false;
  const settle = () => {
    if (settled) return;
    settled = true;
    onDone();
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          settle();
        } else controller.enqueue(value);
      } catch (error) {
        controller.error(error);
        settle();
      }
    },
    async cancel(reason) {
      settle();
      await reader.cancel(reason).catch(() => undefined);
    },
  });
}

/**
 * Finishes the trace of a streamed body the runtime dropped without reading or cancelling it: once
 * the wrapper stream is garbage, nobody can read it any more. The held value never references the
 * stream, so registering does not keep it alive.
 */
const droppedBodies =
  typeof FinalizationRegistry === 'function' ? new FinalizationRegistry<() => void>((finish) => finish()) : undefined;

const isEventStream = (response: Response) =>
  response.headers.get('content-type')?.toLowerCase().startsWith('text/event-stream') === true;

/**
 * Record the response on the root span and export the trace once the request's work is over. A
 * buffered response (JSON, an error, no body) is complete when its handler returns, so its trace
 * finishes at once, whether or not anyone reads the body. A streamed tool call (`text/event-stream`)
 * ends with its body instead: when it is fully sent, fails or is cancelled, or is dropped unread and
 * collected. The export is handed to `background` when the runtime offers one (Workers `waitUntil`,
 * the Node adapter's shutdown drain) and otherwise left to run; either way it never delays or fails
 * the response.
 */
export function finishTraceWithResponse(
  trace: Trace,
  response: Response,
  background: ((work: Promise<unknown>) => void) | undefined,
): Response {
  trace.root.setAttribute('http.response.status_code', response.status);
  if (response.status >= 500) trace.root.setAttribute('error.type', String(response.status));
  const status = response.status >= 500 ? 'error' : undefined;
  trace.defer(classifyResponse(trace, response));
  let finished: () => void = () => undefined;
  const done = new Promise<void>((resolve) => {
    finished = resolve;
  });
  exportInBackground(
    done.then(() => {
      trace.root.end(status);
      return trace.finish();
    }),
    background,
  );
  if (!response.body || !isEventStream(response)) {
    finished();
    return response;
  }
  const body = observeBody(response.body, finished);
  droppedBodies?.register(body, finished);
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/** Longest buffered JSON answer read to tell a JSON-RPC error or a tool error result apart. */
export const MAX_CLASSIFIED_BODY_BYTES = 64 * 1024;

/** The request outcome a JSON-RPC answer states, or undefined when it states none of these. */
export function jsonRpcOutcome(text: string): 'jsonrpc_error' | 'tool_error' | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  const messages = Array.isArray(parsed) ? parsed : [parsed];
  const field = (value: unknown, key: string) =>
    typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;
  if (messages.some((message) => field(message, 'error') !== undefined)) return 'jsonrpc_error';
  if (messages.some((message) => field(field(message, 'result'), 'isError') === true)) return 'tool_error';
  return undefined;
}

/**
 * Sets the request's default outcome from its answer: `error` for a 5xx, `refused` for another 4xx,
 * and for a buffered JSON answer (HTTP 200 carrying a JSON-RPC error or a tool error result) what
 * the JSON-RPC body says, read from a copy of at most {@link MAX_CLASSIFIED_BODY_BYTES}. A streamed
 * answer is not read; a step that knows better (a tool call) has already set its own outcome.
 */
async function classifyResponse(trace: Trace, response: Response): Promise<void> {
  if (!trace.recorded) return;
  if (response.status >= 500) return trace.setOutcome('error', 'default');
  if (response.status >= 400) return trace.setOutcome('refused', 'default');
  const type = response.headers.get('content-type')?.toLowerCase() ?? '';
  if (!response.body || !type.startsWith('application/json') || isEventStream(response)) return;
  let copy: Response;
  try {
    copy = response.clone();
  } catch {
    return;
  }
  const reader = copy.body?.getReader();
  if (!reader) return;
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_CLASSIFIED_BODY_BYTES) return;
      chunks.push(value);
    }
  } catch {
    return;
  } finally {
    reader.cancel().catch(() => undefined);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const outcome = jsonRpcOutcome(new TextDecoder().decode(bytes));
  if (outcome) trace.setOutcome(outcome, 'default');
}

/** End a trace whose handler threw and export it the same way as a normal response. */
export function finishTraceWithError(
  trace: Trace,
  error: unknown,
  background: ((work: Promise<unknown>) => void) | undefined,
): void {
  trace.root.setAttribute('error.type', error instanceof Error ? error.name : 'unknown');
  trace.root.end('error');
  trace.setOutcome('error', 'default');
  exportInBackground(trace.finish(), background);
}

function exportInBackground(work: Promise<void>, background: ((work: Promise<unknown>) => void) | undefined): void {
  if (!background) return;
  try {
    background(work);
  } catch {
    // The invocation already ended; the export still runs as far as the runtime allows.
  }
}

/** What an upstream span describes. */
export interface UpstreamSpanInfo {
  operation: 'call_tool' | 'test' | 'refresh' | 'read_resource' | 'get_prompt' | 'complete';
  connectionId: string;
  toolName?: string;
  /**
   * `rest` for an API Vault operation (ADR 0046): its request bodies are the caller's arguments, so
   * nothing is read from them; each request is labelled with its role instead.
   */
  protocol?: 'mcp' | 'rest';
}

/**
 * What one HTTP request of a REST call is for: the operation's own request, a later page of it, or
 * a protocol credential's token or login request (ADR 0044). A fixed label, never a URL.
 */
export type RestRequestRole = 'send' | 'page' | 'auth';
const REST_ROLES: readonly string[] = ['send', 'page', 'auth'];

export interface UpstreamSpan {
  /**
   * Wrap the upstream fetch: each request carries a W3C `traceparent` naming this span (never the
   * caller's `tracestate` or `baggage`), the bytes of every response body are counted, and each
   * HTTP request is an `upstream request` child span (a repeat of an earlier request's JSON-RPC
   * method is linked to that attempt).
   */
  instrumentFetch(inner: UpstreamFetch, role?: RestRequestRole): UpstreamFetch;
  /** End with `success`, `tool_error` or a gateway failure code (which marks the span an error). */
  end(outcome: string): void;
  /** The span itself, so a step inside the operation (a credential renewal) can nest under it. */
  readonly span: Span | undefined;
}

/** The upstream MCP client's fetch shape. */
export type UpstreamFetch = (url: string | URL, init?: RequestInit) => Promise<Response>;

const NOOP_UPSTREAM_SPAN: UpstreamSpan = { instrumentFetch: (inner) => inner, end: () => undefined, span: undefined };
const MCP_METHOD_OF: Record<UpstreamSpanInfo['operation'], string> = {
  call_tool: 'tools/call',
  test: 'initialize',
  refresh: 'tools/list',
  read_resource: 'resources/read',
  get_prompt: 'prompts/get',
  complete: 'completion/complete',
};

/** How far into a request body the JSON-RPC method is looked for; the SDK writes it near the start. */
const RPC_METHOD_SCAN_CHARS = 512;
const RPC_METHOD_IN_BODY = /"method"\s*:\s*"([^"]{1,64})"/;

/**
 * The JSON-RPC method of an outgoing request body, when it has the plain shape of an MCP method;
 * `(batch)` for a batch, `(none)` for no body or another shape. Never a parameter value.
 */
export function rpcMethodOf(body: BodyInit | null | undefined): string {
  if (typeof body !== 'string') return '(none)';
  const head = body.slice(0, RPC_METHOD_SCAN_CHARS);
  if (head.trimStart().startsWith('[')) return '(batch)';
  const method = RPC_METHOD_IN_BODY.exec(head)?.[1];
  return method !== undefined && MCP_METHOD.test(method) ? method : '(none)';
}

/**
 * A client span for one upstream operation (a tool call, a health check, a catalog refresh, or a
 * federated resource read, prompt get or completion). It
 * records the hashed connection id, the tool name when it has a plain shape, the outcome and the
 * response bytes; duration is the span's own. Each HTTP request of the operation is a child
 * `upstream request` span ending when its response headers arrive (or it fails), labelled with the
 * HTTP method, its 1-based attempt number, the JSON-RPC method and the status; a repeat of an earlier
 * request's JSON-RPC method (a handshake retried in another protocol era, a resumed stream) links to
 * that earlier attempt. The raw connection id is noted for the local recorder only, never on a span.
 * Without a trace it costs nothing.
 */
export function startUpstreamSpan(trace: Trace | undefined, info: UpstreamSpanInfo): UpstreamSpan {
  if (!trace) return NOOP_UPSTREAM_SPAN;
  const attributes: Record<string, AttributeValue> = {
    'gateway.upstream.operation': info.operation,
    'mcp.method.name': MCP_METHOD_OF[info.operation],
  };
  if (info.toolName !== undefined) {
    attributes['gen_ai.tool.name'] = TOOL_NAME.test(info.toolName) ? info.toolName : '(unnamed)';
  }
  const span: Span = trace.startSpan(
    info.toolName === undefined
      ? `upstream ${info.operation}`
      : `upstream ${info.operation} ${attributes['gen_ai.tool.name']}`,
    'client',
    attributes,
  );
  trace.correlate('connection', info.connectionId);
  trace.defer(
    connectionPseudonym(info.connectionId).then((hash) => span.setAttribute('gateway.connection.hash', hash)),
  );
  let bytes = 0;
  let attempts = 0;
  /** The latest attempt of each JSON-RPC method, so a repeat links to it. */
  const lastAttempt = new Map<string, SpanContext | undefined>();
  return {
    span,
    instrumentFetch(inner, role) {
      // A REST adapter instruments each page (and its token requests) separately, so a repeat is a
      // retry only within the same instrumented fetch: the next page is a new request, not a retry.
      const repeats = info.protocol === 'rest' ? new Map<string, SpanContext | undefined>() : lastAttempt;
      return async (url, init) => {
        attempts += 1;
        // A REST body is the caller's arguments: never read, not even for a method name.
        const rest = info.protocol === 'rest';
        const restRole = role !== undefined && REST_ROLES.includes(role) ? role : 'send';
        const rpcMethod = rest ? restRole : rpcMethodOf(init?.body);
        const httpMethod = (init?.method ?? 'GET').toUpperCase();
        const attempt = trace.startSpan(
          'upstream request',
          'client',
          {
            'http.request.method': /^[A-Z]{1,10}$/.test(httpMethod) ? httpMethod : 'OTHER',
            'gateway.upstream.attempt': attempts,
            ...(rest ? { 'gateway.apivault.request': restRole } : { 'gateway.upstream.rpc_method': rpcMethod }),
          },
          span,
        );
        const key = `${httpMethod} ${rpcMethod}`;
        if (repeats.has(key)) {
          attempt.addLink(repeats.get(key));
          attempt.setAttribute('gateway.upstream.retry', true);
        }
        repeats.set(key, attempt.context());
        const traceparent = span.traceparent();
        let outgoing = init;
        if (traceparent) {
          const headers = new Headers(init?.headers);
          headers.set('traceparent', traceparent);
          headers.delete('tracestate');
          headers.delete('baggage');
          outgoing = { ...init, headers };
        }
        let response: Response;
        try {
          response = await inner(url, outgoing);
        } catch (error) {
          attempt.setAttribute('error.type', error instanceof Error ? error.name : 'unknown');
          attempt.end('error');
          throw error;
        }
        attempt.setAttribute('http.response.status_code', response.status);
        attempt.end(response.status >= 500 ? 'error' : 'ok');
        if (!response.body) return response;
        const counted = response.body.pipeThrough(
          new TransformStream<Uint8Array, Uint8Array>({
            transform(chunk, controller) {
              bytes += chunk.byteLength;
              controller.enqueue(chunk);
            },
          }),
        );
        const wrapped = new Response(counted, {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        });
        Object.defineProperty(wrapped, 'url', { value: response.url });
        return wrapped;
      };
    },
    end(outcome) {
      span.setAttribute('gateway.outcome', outcome);
      span.setAttribute('gateway.upstream.response_bytes', bytes);
      const failed = outcome !== 'success' && outcome !== 'tool_error';
      if (failed) span.setAttribute('error.type', outcome);
      span.end(failed ? 'error' : 'ok');
    },
  };
}
