import {
  type CallToolResult,
  Client,
  type FetchLike,
  type Implementation,
  type ListToolsResult,
  type ServerCapabilities,
  StreamableHTTPClientTransport,
  type Tool,
} from '@modelcontextprotocol/client';
import { credentialSecrets, type UpstreamCredential } from './credential.js';
import { classifyUpstreamError, type ResponseObservation, UpstreamError } from './upstream-error.js';

/**
 * Client for one upstream Streamable HTTP MCP server. Each operation opens a fresh session,
 * negotiates the protocol independently of the downstream side, and always closes the client.
 * Only the stored upstream credential's headers are sent; the gateway's own access token never is.
 * All network access goes through the injected `fetch` (the SSRF-safe fetch in production).
 */
export interface UpstreamTarget {
  url: string;
  credential: UpstreamCredential;
  fetch: FetchLike;
  /** Identity announced to the upstream. */
  clientInfo?: Implementation;
}

export interface CallOptions {
  /** Overall deadline for connect plus the operation. */
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface ListLimits extends CallOptions {
  maxPages?: number;
  maxTools?: number;
  /** Cap on the serialized size of all tool definitions. */
  maxBytes?: number;
}

export interface UpstreamSession {
  negotiatedVersion: string | null;
  serverInfo: Implementation | null;
  capabilities: ServerCapabilities | null;
  instructions: string | null;
}

export interface TestConnectionResult extends UpstreamSession {
  /** First `tools/list` page only. */
  tools: Tool[];
  hasMoreTools: boolean;
}

export interface ListAllToolsResult extends UpstreamSession {
  tools: Tool[];
  pages: number;
  bytes: number;
}

export const UPSTREAM_DEFAULTS = {
  timeoutMs: 30_000,
  maxPages: 50,
  maxTools: 1000,
  maxBytes: 4 * 1024 * 1024,
} as const;

const DEFAULT_CLIENT_INFO: Implementation = { name: 'agentkit-mcp-gateway', version: '1.0.0' };

interface Operation {
  client: Client;
  signal: AbortSignal;
  remainingMs: () => number;
  /** Mark that the upstream tool itself is being invoked, for error classification. */
  enterToolCall: () => void;
}

async function withUpstream<T>(
  target: UpstreamTarget,
  options: CallOptions,
  run: (op: Operation) => Promise<T>,
): Promise<{ session: UpstreamSession; value: T }> {
  const timeoutMs = options.timeoutMs ?? UPSTREAM_DEFAULTS.timeoutMs;
  const startedAt = Date.now();
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  const observed: ResponseObservation = {};
  const upstreamFetch = target.fetch;
  const guardedFetch: FetchLike = async (input, init) => {
    const response = await upstreamFetch(input, {
      ...init,
      signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal,
    });
    observed.status = response.status;
    observed.challenged = response.headers.has('www-authenticate');
    return response;
  };
  const headers = { ...(target.credential.type === 'none' ? {} : (target.credential.headers ?? {})) };
  const transport = new StreamableHTTPClientTransport(new URL(target.url), {
    fetch: guardedFetch,
    requestInit: { headers },
    redirectPolicy: 'same-origin',
    onInsufficientScope: 'throw',
  });
  const client = new Client(target.clientInfo ?? DEFAULT_CLIENT_INFO, { capabilities: {} });
  let toolCall = false;
  const remainingMs = () => Math.max(1, timeoutMs - (Date.now() - startedAt));
  try {
    signal.throwIfAborted();
    await client.connect(transport, { signal, timeout: remainingMs() });
    const session: UpstreamSession = {
      negotiatedVersion: client.getNegotiatedProtocolVersion() ?? null,
      serverInfo: client.getServerVersion() ?? null,
      capabilities: client.getServerCapabilities() ?? null,
      instructions: client.getInstructions() ?? null,
    };
    const value = await run({ client, signal, remainingMs, enterToolCall: () => (toolCall = true) });
    return { session, value };
  } catch (error) {
    throw classifyUpstreamError(error, {
      toolCall,
      deadline,
      callerSignal: options.signal,
      observed,
      secrets: credentialSecrets(target.credential),
    });
  } finally {
    // Closing is best effort: the result (or classified error) is already determined.
    await client.close().catch(() => undefined);
  }
}

function listPage(op: Operation, cursor: string | undefined): Promise<ListToolsResult> {
  // `Client.listTools()` without a cursor walks every page; a raw request fetches exactly one.
  return op.client.request(
    { method: 'tools/list', params: cursor === undefined ? {} : { cursor } },
    { signal: op.signal, timeout: op.remainingMs() },
  );
}

/** Connect and read the first `tools/list` page. Never invokes a tool. */
export async function testConnection(target: UpstreamTarget, options: CallOptions = {}): Promise<TestConnectionResult> {
  const { session, value } = await withUpstream(
    target,
    options,
    async (op): Promise<ListToolsResult> =>
      op.client.getServerCapabilities()?.tools ? listPage(op, undefined) : { tools: [] },
  );
  return { ...session, tools: value.tools, hasMoreTools: Boolean(value.nextCursor) };
}

/** Read every `tools/list` page within page, count, byte and time limits; exceeding one is `too_large`. */
export async function listAllTools(target: UpstreamTarget, limits: ListLimits = {}): Promise<ListAllToolsResult> {
  const maxPages = limits.maxPages ?? UPSTREAM_DEFAULTS.maxPages;
  const maxTools = limits.maxTools ?? UPSTREAM_DEFAULTS.maxTools;
  const maxBytes = limits.maxBytes ?? UPSTREAM_DEFAULTS.maxBytes;
  const { session, value } = await withUpstream(target, limits, async (op) => {
    const tools: Tool[] = [];
    let bytes = 0;
    let pages = 0;
    if (!op.client.getServerCapabilities()?.tools) return { tools, pages, bytes };
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    do {
      if (pages >= maxPages) throw new UpstreamError('too_large', `Upstream tool list exceeds ${maxPages} pages`);
      const page = await listPage(op, cursor);
      pages += 1;
      bytes += new TextEncoder().encode(JSON.stringify(page.tools)).length;
      if (bytes > maxBytes) throw new UpstreamError('too_large', `Upstream tool list exceeds ${maxBytes} bytes`);
      tools.push(...page.tools);
      if (tools.length > maxTools) throw new UpstreamError('too_large', `Upstream lists more than ${maxTools} tools`);
      cursor = page.nextCursor || undefined;
      if (cursor !== undefined) {
        if (seenCursors.has(cursor)) throw new UpstreamError('protocol_error', 'Upstream repeated a pagination cursor');
        seenCursors.add(cursor);
      }
    } while (cursor !== undefined);
    return { tools, pages, bytes };
  });
  return { ...session, ...value };
}

/**
 * Invoke one upstream tool and return its raw result. A result with `isError: true` is returned,
 * not thrown; a JSON-RPC error from `tools/call` becomes `tool_error`.
 */
export async function callTool(
  target: UpstreamTarget,
  call: { name: string; arguments?: Record<string, unknown> },
  options: CallOptions = {},
): Promise<CallToolResult> {
  const { value } = await withUpstream(target, options, (op) => {
    op.enterToolCall();
    return op.client.callTool(
      { name: call.name, arguments: call.arguments ?? {} },
      { signal: op.signal, timeout: op.remainingMs() },
    );
  });
  return value;
}
