import type { GatewayConfig } from '../config.js';
import { createOtlpExporter } from './otlp-exporter.js';
import { type AttributeValue, createTracer, type Span, type Trace, type Tracer } from './tracer.js';

/** The tracer for this instance, or undefined when `OTEL_EXPORTER_OTLP_ENDPOINT` is unset (the default). */
export function createGatewayTracer(config: GatewayConfig, exportFetch?: typeof fetch): Tracer | undefined {
  if (!config.otlp) return undefined;
  const exporter = createOtlpExporter({
    url: config.otlp.tracesUrl,
    headers: config.otlp.headers,
    resource: {
      'service.name': 'agentkit-mcp',
      'service.version': config.version,
      'deployment.environment.name': config.environment,
    },
    ...(exportFetch ? { fetch: exportFetch } : {}),
  });
  return createTracer({ exporter, unauthenticatedSampleRatio: config.otlp.unauthenticatedSampleRatio });
}

const MCP_METHOD = /^[a-z][a-zA-Z_]*(?:\/[a-zA-Z_]+){0,3}$/;
const PROTOCOL_VERSION = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Attributes of an MCP request read from its headers only, never its body: the HTTP method, and
 * the `Mcp-Method` and `MCP-Protocol-Version` values when they have the shape of a method name and
 * a revision date. These headers are client-chosen and serve as labels only.
 */
export function mcpRequestAttributes(request: Request, route: string): Record<string, AttributeValue> {
  const attributes: Record<string, AttributeValue> = { 'http.request.method': request.method, 'http.route': route };
  const method = request.headers.get('mcp-method');
  if (method && method.length <= 64 && MCP_METHOD.test(method)) attributes['mcp.method.name'] = method;
  const version = request.headers.get('mcp-protocol-version');
  if (version && PROTOCOL_VERSION.test(version)) attributes['mcp.protocol.version'] = version;
  return attributes;
}

/** Wrap a body so `onDone` runs once when it is fully read, fails or is cancelled. */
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
  /** Count the bytes of every upstream response body read through the returned fetch. */
  countBytes<A extends unknown[]>(inner: (...args: A) => Promise<Response>): (...args: A) => Promise<Response>;
  /** End with `success`, `tool_error` or a gateway failure code (which marks the span an error). */
  end(outcome: string): void;
}

const NOOP_UPSTREAM_SPAN: UpstreamSpan = { countBytes: (inner) => inner, end: () => undefined };
const TOOL_NAME = /^[A-Za-z0-9_.\-/]{1,128}$/;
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
    countBytes(inner) {
      return async (...args) => {
        const response = await inner(...args);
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
