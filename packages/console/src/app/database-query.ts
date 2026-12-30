import type { ConnectionView, ToolDetail } from '@agentkit-mcp/core/console-api';
import { canRun, objectOf, strings } from './databases.js';

type Data = Record<string, unknown>;
type Fetch = (path: string, options: RequestInit) => Promise<Response>;
type Request = {
  connection: ConnectionView;
  tool: ToolDetail;
  args: Data;
  token: string;
  subject: string;
  approvalId?: string;
  signal: AbortSignal;
};
type Result = { kind: 'read'; data: Data } | { kind: 'approval'; id: string } | { kind: 'error'; message: string };
export type DatabaseResult = Result & { invocation?: string; trace?: string };

const protocol = '2026-07-28';
class ReadError extends Error {}

/** An explicit one-shot MCP request. Never send the dashboard cookie, follow a redirect or retry. */
async function call(send: Fetch, request: Request, name: 'server_info' | 'mcp_call_tool', args: Data) {
  const response = await send('/mcp', {
    method: 'POST',
    mode: 'same-origin',
    credentials: 'omit',
    redirect: 'error',
    cache: 'no-store',
    signal: request.signal,
    headers: {
      authorization: `Bearer ${request.token}`,
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      'mcp-protocol-version': protocol,
      'mcp-method': 'tools/call',
      'mcp-name': name,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name,
        arguments: args,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': protocol,
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    }),
  });
  if (response.status === 401 || response.status === 403)
    throw new ReadError('Access refused. Check the token, scopes and tool permissions.');
  if (response.status === 429) throw new ReadError('Request limit reached. Wait before running another read.');
  if (!response.ok) throw new ReadError('The gateway could not complete this request. Check Activity & Traces.');
  const text = await response.text();
  const raw = response.headers.get('content-type')?.includes('text/event-stream')
    ? text
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .at(-1)
        ?.slice(5)
    : text;
  const reply = objectOf(JSON.parse(raw ?? '{}'));
  if (reply.jsonrpc !== '2.0' || reply.id !== 1 || !reply.result || reply.error) {
    throw new ReadError('MCP rejected the request. Check the token and its access to this tool.');
  }
  const result = objectOf(reply.result);
  const meta = objectOf(result._meta);
  const content = Array.isArray(result.content) ? objectOf(result.content[0]).text : null;
  const data = objectOf(
    result.structuredContent ?? (typeof content === 'string' && !result.isError ? JSON.parse(content) : null),
  );
  return { data, meta, error: result.isError === true };
}

/** Use a separate grant for the same owner. The gateway enforces profile, policy and fingerprint. */
export async function runDatabaseRead(request: Request, send: Fetch = fetch): Promise<DatabaseResult> {
  const { connection, tool, token, subject, signal, approvalId } = request;
  if (connection.kind !== 'database' || !connection.enabled || connection.id !== tool.connectionId || !canRun(tool)) {
    return { kind: 'error', message: 'Review and enable this database tool before running it.' };
  }
  if (!subject || !token || /\s/.test(token))
    return { kind: 'error', message: 'Enter an MCP access token for this account.' };
  try {
    const info = await call(send, request, 'server_info', {});
    const principal = objectOf(info.data.principal);
    const scopes = strings(principal.scopes);
    if (
      info.error ||
      principal.subject !== subject ||
      !scopes.includes('mcp:discover') ||
      !scopes.includes('mcp:invoke')
    ) {
      throw new ReadError('Use a token for this account with both mcp:discover and mcp:invoke.');
    }
    signal.throwIfAborted();
    const { data, meta, error } = await call(send, request, 'mcp_call_tool', {
      server: connection.name,
      tool: tool.name,
      arguments: request.args,
      fingerprint: tool.fingerprint,
      ...(approvalId ? { approvalId } : {}),
    });
    const ids = {
      ...(typeof meta.invocationId === 'string' && /^[\w-]{1,128}$/.test(meta.invocationId)
        ? { invocation: meta.invocationId }
        : {}),
      ...(typeof meta.traceId === 'string' && /^[0-9a-f]{32}$/i.test(meta.traceId) ? { trace: meta.traceId } : {}),
    };
    if (
      data.status === 'approval_required' &&
      typeof data.approvalId === 'string' &&
      /^[\w-]{1,128}$/.test(data.approvalId)
    ) {
      return { kind: 'approval', id: data.approvalId };
    }
    if (error || !(Array.isArray(data.rows) || Array.isArray(data.objects) || typeof data.object === 'string')) {
      return {
        kind: 'error',
        message: 'No result. Check the arguments, approval and tool access in Activity & Traces.',
        ...ids,
      };
    }
    return { kind: 'read', data, ...ids };
  } catch (error) {
    // Do not show raw network/JSON errors or untrusted upstream error bodies.
    return {
      kind: 'error',
      message: signal.aborted
        ? 'Read stopped.'
        : error instanceof ReadError
          ? error.message
          : 'Unable to read the MCP response. Check Activity & Traces.',
    };
  }
}

export function equalityFilters(text: string): Data | null {
  if (!text.trim()) return {};
  try {
    const value = JSON.parse(text);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const filters = objectOf(value);
    const names = Object.keys(filters);
    if (
      names.length > 32 ||
      names.some((name) => !name || Object.hasOwn(Object.prototype, name) || name === 'prototype')
    )
      return null;
    return Object.values(filters).every(
      (v) =>
        typeof v === 'boolean' ||
        (typeof v === 'number' && Number.isFinite(v)) ||
        (typeof v === 'string' && v.length <= 4096),
    )
      ? filters
      : null;
  } catch {
    return null;
  }
}
