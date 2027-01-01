import {
  classifyInboundRequest,
  DEFAULT_MAX_REQUEST_BODY_SIZE,
  type InboundClassificationOutcome,
  isJsonContentType,
  readRequestBody,
} from '@modelcontextprotocol/server';
import { calledToolName } from './tools/own-tools.js';

/**
 * The largest MCP request body the endpoint reads, in bytes: the SDK transport's default (4 MiB),
 * passed to the handler explicitly so the pre-read here and the SDK's own read agree. A larger body
 * is answered `413` by the SDK.
 */
export const MCP_MAX_REQUEST_BYTES = DEFAULT_MAX_REQUEST_BODY_SIZE;

/** JSON-RPC `HeaderMismatch` (MCP 2026-07-28, Streamable HTTP "Server Validation"). */
export const HEADER_MISMATCH = -32020;

/**
 * Where the `Mcp-Name` header's value comes from, per method (SEP-2243). Methods not listed carry
 * no `Mcp-Name`; a stray one is ignored, as the SDK ignores it on 2026-era requests.
 */
const NAME_SOURCE: Readonly<Record<string, 'name' | 'uri'>> = {
  'tools/call': 'name',
  'prompts/get': 'name',
  'resources/read': 'uri',
};

const SENTINEL = /^=\?base64\?([A-Za-z0-9+/]*={0,2})\?=$/;
const utf8 = new TextDecoder('utf-8', { fatal: true });

/** RFC 9110 optional whitespace (space and tab) removed from both ends, as the SDK does. */
function stripOws(value: string): string {
  return value.replace(/^[ \t]+|[ \t]+$/g, '');
}

/** A header value with the SEP-2243 Base64 sentinel (`=?base64?...?=`) decoded; undefined when malformed. */
export function decodeHeaderValue(value: string): string | undefined {
  const match = SENTINEL.exec(value);
  if (!match) return value.startsWith('=?base64?') ? undefined : value;
  try {
    const binary = atob(match[1] ?? '');
    return utf8.decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
  } catch {
    return undefined;
  }
}

/** Trace context a request carries: `_meta` keys of a single request first, else the HTTP headers. */
export interface InboundTraceContext {
  traceparent?: string;
  tracestate?: string;
}

/** What the endpoint learned from an MCP request body it read and validated. */
export interface McpRequestFacts {
  /** The parsed body, handed to the SDK so it is not read twice; absent when it could not be parsed. */
  parsedBody?: unknown;
  /** The SDK's classification of the request (2026 era, legacy, or a refusal the SDK will answer). */
  route?: InboundClassificationOutcome['kind'];
  /** The method of a single JSON-RPC request or notification, taken from the body, never a header. */
  method?: string;
  /** The tool a `tools/call` ends at, from the body: see {@link calledToolName}. */
  toolName?: string;
  /** The revision the body envelope claims (2026 era) or the legacy era's requested revision. */
  protocolVersion?: string;
  trace: InboundTraceContext;
}

export type InspectedMcpRequest = { facts: McpRequestFacts } | { refusal: Response };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const stringAt = (record: Record<string, unknown> | undefined, key: string): string | undefined => {
  const value = record?.[key];
  return typeof value === 'string' ? value : undefined;
};

function headerMismatch(id: unknown, header: string): Response {
  // The message names the header only: body values (a resource URI, a tool name) may be private.
  return Response.json(
    {
      jsonrpc: '2.0',
      id: typeof id === 'string' || typeof id === 'number' ? id : null,
      error: {
        code: HEADER_MISMATCH,
        message: `Header mismatch: the ${header} header does not match the request body`,
      },
    },
    { status: 400 },
  );
}

/**
 * Checks `Mcp-Method` and `Mcp-Name` on a request the SDK serves through its legacy (2025-era)
 * path, where the SDK itself does not compare them with the body. A 2025-era client has no reason to
 * send either header, so one that is present must agree with the body exactly as it must on a
 * 2026-era request; otherwise a proxy routing or rate limiting on the header could disagree with what
 * the gateway executes. A batch cannot match a single method, so a header on a batch is refused.
 */
function checkLegacyHeaders(request: Request, body: unknown): Response | undefined {
  const methodHeader = request.headers.get('mcp-method');
  const nameHeader = request.headers.get('mcp-name');
  if (methodHeader === null && nameHeader === null) return undefined;
  const message = isRecord(body) ? body : undefined;
  const id = message?.id;
  const method = stringAt(message, 'method');
  if (methodHeader !== null && (method === undefined || stripOws(methodHeader) !== method)) {
    return headerMismatch(id, 'Mcp-Method');
  }
  if (nameHeader === null) return undefined;
  if (method === undefined) return headerMismatch(id, 'Mcp-Name');
  const field = NAME_SOURCE[method];
  if (field === undefined) return undefined;
  const params = isRecord(message?.params) ? message.params : undefined;
  const bodyValue = stringAt(params, field);
  const decoded = decodeHeaderValue(stripOws(nameHeader));
  if (decoded === undefined || bodyValue === undefined || decoded !== bodyValue) return headerMismatch(id, 'Mcp-Name');
  return undefined;
}

function traceContextOf(request: Request, body: unknown): InboundTraceContext {
  const params = isRecord(body) && isRecord(body.params) ? body.params : undefined;
  const meta = isRecord(params?._meta) ? params._meta : undefined;
  const traceparent = stringAt(meta, 'traceparent') ?? request.headers.get('traceparent') ?? undefined;
  // tracestate belongs to the traceparent it travelled with, so it is never mixed across the two carriers.
  const tracestate =
    stringAt(meta, 'traceparent') !== undefined
      ? stringAt(meta, 'tracestate')
      : (request.headers.get('tracestate') ?? undefined);
  return { ...(traceparent ? { traceparent } : {}), ...(tracestate ? { tracestate } : {}) };
}

/**
 * Reads an MCP POST body once (up to {@link MCP_MAX_REQUEST_BYTES}, from a clone, so the request
 * stays readable and keeps its abort signal), classifies it the way the SDK will, validates the
 * routing headers of a legacy-era request against it, and returns the facts the gateway labels its
 * telemetry with. A body that is too large, unreadable or not JSON is left to the SDK, which answers
 * it (`413`, parse error); so is every 2026-era request, whose headers the SDK validates itself.
 * Headers are never trusted for anything but this comparison: authorization comes from the bearer
 * token alone.
 */
export async function inspectMcpRequest(request: Request): Promise<InspectedMcpRequest> {
  const trace: InboundTraceContext = traceContextOf(request, undefined);
  if (request.method.toUpperCase() !== 'POST' || !isJsonContentType(request.headers.get('content-type'))) {
    return { facts: { trace } };
  }
  let text: string;
  try {
    const read = await readRequestBody(request.clone(), MCP_MAX_REQUEST_BYTES);
    if (read.tooLarge) return { facts: { trace } };
    text = read.text;
  } catch {
    return { facts: { trace } };
  }
  let body: unknown;
  try {
    body = text.length === 0 ? undefined : JSON.parse(text);
  } catch {
    return { facts: { trace } };
  }
  if (body === undefined || body === null || typeof body !== 'object') return { facts: { trace } };
  const outcome = classifyInboundRequest({
    httpMethod: request.method,
    body,
    ...headerValue(request, 'mcp-protocol-version', 'protocolVersionHeader'),
    ...headerValue(request, 'mcp-method', 'mcpMethodHeader'),
    ...headerValue(request, 'mcp-name', 'mcpNameHeader'),
  });
  if (outcome.kind === 'legacy') {
    const refusal = checkLegacyHeaders(request, body);
    if (refusal) return { refusal };
  }
  const message = isRecord(body) ? body : undefined;
  const method = stringAt(message, 'method');
  const params = isRecord(message?.params) ? message.params : undefined;
  const toolName = method === 'tools/call' ? calledToolName(params) : undefined;
  const protocolVersion =
    outcome.kind === 'modern'
      ? outcome.classification.revision
      : outcome.kind === 'legacy'
        ? (outcome.requestedVersion ?? undefined)
        : undefined;
  return {
    facts: {
      parsedBody: body,
      route: outcome.kind,
      ...(method !== undefined ? { method } : {}),
      ...(toolName !== undefined ? { toolName } : {}),
      ...(protocolVersion !== undefined ? { protocolVersion } : {}),
      trace: traceContextOf(request, body),
    },
  };
}

function headerValue<K extends string>(request: Request, name: string, key: K): Partial<Record<K, string>> {
  const value = request.headers.get(name);
  return value === null ? {} : ({ [key]: value } as Record<K, string>);
}
