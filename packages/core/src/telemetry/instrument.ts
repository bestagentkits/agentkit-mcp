import type { GatewayConfig } from '../config.js';
import type { InboundTraceContext, McpRequestFacts } from '../mcp-request.js';
import { createOtlpExporter } from './otlp-exporter.js';
import { type AttributeValue, createTracer, type Span, type Trace, type Tracer } from './tracer.js';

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

/** The tracer for this instance, or undefined when `OTEL_EXPORTER_OTLP_ENDPOINT` is unset (the default). */
export function createGatewayTracer(config: GatewayConfig, exportFetch?: typeof fetch): Tracer | undefined {
  if (!config.otlp) return undefined;
  const exporter = createOtlpExporter({
    url: config.otlp.tracesUrl,
    ...(config.otlp.metricsUrl ? { metricsUrl: config.otlp.metricsUrl } : {}),
    headers: config.otlp.headers,
    resource: {
      'service.name': 'agentkit-mcp',
      'service.version': config.version,
      'service.instance.id': instanceId(),
      'deployment.environment.name': config.environment,
    },
    ...(exportFetch ? { fetch: exportFetch } : {}),
  });
  return createTracer({ exporter, unauthenticatedSampleRatio: config.otlp.unauthenticatedSampleRatio });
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

/** End a trace whose handler threw and export it the same way as a normal response. */
export function finishTraceWithError(
  trace: Trace,
  error: unknown,
  background: ((work: Promise<unknown>) => void) | undefined,
): void {
  trace.root.setAttribute('error.type', error instanceof Error ? error.name : 'unknown');
  trace.root.end('error');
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
}

export interface UpstreamSpan {
  /**
   * Wrap the upstream fetch: each request carries a W3C `traceparent` naming this span (never the
   * caller's `tracestate` or `baggage`), and the bytes of every response body are counted.
   */
  instrumentFetch(inner: UpstreamFetch): UpstreamFetch;
  /** End with `success`, `tool_error` or a gateway failure code (which marks the span an error). */
  end(outcome: string): void;
}

/** The upstream MCP client's fetch shape. */
export type UpstreamFetch = (url: string | URL, init?: RequestInit) => Promise<Response>;

const NOOP_UPSTREAM_SPAN: UpstreamSpan = { instrumentFetch: (inner) => inner, end: () => undefined };
const MCP_METHOD_OF: Record<UpstreamSpanInfo['operation'], string> = {
  call_tool: 'tools/call',
  test: 'initialize',
  refresh: 'tools/list',
  read_resource: 'resources/read',
  get_prompt: 'prompts/get',
  complete: 'completion/complete',
};

/** Hex SHA-256 prefix: a stable pseudonym for a connection id that does not reveal it. */
async function hashId(id: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`connection\n${id}`)));
  return Array.from(digest.slice(0, 8), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * A client span for one upstream operation (a tool call, a health check, a catalog refresh, or a
 * federated resource read, prompt get or completion). It
 * records the hashed connection id, the tool name when it has a plain shape, the outcome and the
 * response bytes; duration is the span's own. Without a trace it costs nothing.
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
  trace.defer(hashId(info.connectionId).then((hash) => span.setAttribute('gateway.connection.hash', hash)));
  let bytes = 0;
  return {
    instrumentFetch(inner) {
      return async (url, init) => {
        const traceparent = span.traceparent();
        let outgoing = init;
        if (traceparent) {
          const headers = new Headers(init?.headers);
          headers.set('traceparent', traceparent);
          headers.delete('tracestate');
          headers.delete('baggage');
          outgoing = { ...init, headers };
        }
        const response = await inner(url, outgoing);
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
