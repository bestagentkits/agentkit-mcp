import { RESOURCE, rpc } from '../helpers.js';

export const TASKS_ID = 'io.modelcontextprotocol/tasks';
/** The capabilities of a client that declares the Tasks extension. */
export const DECLARES = { extensions: { [TASKS_ID]: {} } };

type Fetcher = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
// biome-ignore lint/suspicious/noExplicitAny: test helper reading arbitrary JSON-RPC payloads.
export type Json = Record<string, any>;

/** A raw 2026-07-28 JSON-RPC request; `capabilities` is the per-request client capabilities. */
export async function modern(
  fetchApp: Fetcher,
  token: string,
  method: string,
  params: Record<string, unknown>,
  capabilities: Record<string, unknown> = DECLARES,
): Promise<{ status: number; body: Json }> {
  const request = rpc(method, {
    ...params,
    _meta: {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientCapabilities': capabilities,
    },
  });
  const name = method === 'tools/call' ? params.name : method.startsWith('tasks/') ? params.taskId : undefined;
  const res = await fetchApp(RESOURCE, {
    ...request,
    headers: {
      ...request.headers,
      authorization: `Bearer ${token}`,
      'mcp-protocol-version': '2026-07-28',
      'mcp-method': method,
      ...(typeof name === 'string' ? { 'mcp-name': name } : {}),
    },
  });
  const text = await res.text();
  const json = res.headers.get('content-type')?.includes('text/event-stream')
    ? text
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5))
        .at(-1)
    : text;
  return { status: res.status, body: JSON.parse(json ?? '{}') as Json };
}
