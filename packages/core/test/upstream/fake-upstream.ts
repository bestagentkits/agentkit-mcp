import { createMcpHandler, Server } from '@modelcontextprotocol/server';

export const UPSTREAM_URL = 'https://upstream.test/mcp';
export const API_KEY_HEADER = 'X-Api-Key';
export const API_KEY = 'synthetic-upstream-key-0001';

export interface FakeUpstreamOptions {
  toolCount?: number;
  pageSize?: number;
  /** Header value the upstream requires; undefined accepts anonymous calls. */
  requiredKey?: string;
  /** Answer 403 with a WWW-Authenticate challenge instead of 401. */
  forbidWithChallenge?: boolean;
  /** Make every tools/list page return the same cursor. */
  loopCursor?: boolean;
  /** Milliseconds to stall before answering tools/call `slow`. */
  slowMs?: number;
  /** Called when tools/call `hang` sees its request signal abort (cancellation reached the upstream). */
  onHangAborted?: () => void;
  /** Called when tools/call `hang` starts waiting, so a test can cancel only once the call is upstream. */
  onHangStarted?: () => void;
  /** Replace the synthetic tool list; read on every tools/list so tests can simulate drift. */
  tools?: () => Array<{
    name: string;
    description?: string;
    inputSchema: { type: 'object'; [k: string]: unknown };
    annotations?: Record<string, unknown>;
  }>;
}

const tool = (index: number) => ({
  name: `tool_${String(index).padStart(3, '0')}`,
  description: `Synthetic tool ${index}`,
  inputSchema: { type: 'object' as const, properties: { text: { type: 'string' } } },
});

function buildServer(options: FakeUpstreamOptions): Server {
  const toolCount = options.toolCount ?? 5;
  const pageSize = options.pageSize ?? 2;
  const server = new Server(
    { name: 'fake-upstream', version: '9.9.9' },
    { capabilities: { tools: { listChanged: true } }, instructions: 'Synthetic upstream for tests.' },
  );
  server.setRequestHandler('tools/list', async (request) => {
    if (options.tools) return { tools: options.tools() };
    const start = options.loopCursor ? 0 : Number(request.params?.cursor ?? 0);
    const end = Math.min(start + pageSize, toolCount);
    const tools = Array.from({ length: end - start }, (_, i) => tool(start + i));
    return end < toolCount ? { tools, nextCursor: options.loopCursor ? 'same' : String(end) } : { tools };
  });
  server.setRequestHandler('tools/call', async (request, ctx) => {
    const { name, arguments: args } = request.params;
    if (name === 'big') return { content: [{ type: 'text', text: 'x'.repeat(Number(args?.bytes ?? 0)) }] };
    if (name === 'progress') {
      const progressToken = ctx.mcpReq._meta?.progressToken;
      if (progressToken !== undefined) {
        // Increasing updates, one stale repeat that must be dropped, and a last message leaking the
        // key behind hidden characters (last, so a throttled relay still delivers it).
        for (const [progress, message] of [
          [1, 'starting'],
          [1, 'repeat'],
          [2, 'working'],
          [3, `using ${API_KEY}\u202e\u200b\nnow`],
        ] as const) {
          await ctx.mcpReq.notify({
            method: 'notifications/progress',
            params: { progressToken, progress, total: 3, message },
          });
        }
      }
      return { content: [{ type: 'text', text: 'progressed' }] };
    }
    if (name === 'progress_custom') {
      // Arbitrary updates from the arguments: [progress, total?] pairs, sent back to back.
      const progressToken = ctx.mcpReq._meta?.progressToken;
      const updates = (args?.updates ?? []) as Array<[number, number | null]>;
      if (progressToken !== undefined) {
        for (const [progress, total] of updates) {
          await ctx.mcpReq.notify({
            method: 'notifications/progress',
            params: { progressToken, progress, ...(total === null ? {} : { total }) },
          });
        }
      }
      return { content: [{ type: 'text', text: 'progressed' }] };
    }
    if (name === 'hang') {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 5000);
        ctx.mcpReq.signal.addEventListener('abort', () => {
          clearTimeout(timer);
          options.onHangAborted?.();
          resolve();
        });
        options.onHangStarted?.();
      });
      return { content: [{ type: 'text', text: 'hung' }] };
    }
    if (name === 'announce') {
      // Tells the caller its tool list changed, on the call's own response stream.
      await ctx.mcpReq.notify({ method: 'notifications/tools/list_changed' });
      return { content: [{ type: 'text', text: 'announced' }] };
    }
    if (name === 'echo') return { content: [{ type: 'text', text: String(args?.text ?? '') }] };
    if (name === 'fails') return { content: [{ type: 'text', text: 'tool failed' }], isError: true };
    if (name === 'leaky') throw new Error(`upstream saw header ${API_KEY}`);
    if (name === 'slow') {
      await new Promise((resolve) => setTimeout(resolve, options.slowMs ?? 1000));
      return { content: [{ type: 'text', text: 'late' }] };
    }
    throw new Error(`Unknown tool ${name}`);
  });
  return server;
}

/** An in-process upstream MCP server and a fetch that routes to it, recording request headers. */
export function createFakeUpstream(options: FakeUpstreamOptions = {}) {
  const handler = createMcpHandler(() => buildServer(options), { legacy: 'stateless' });
  const requests: Headers[] = [];
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    requests.push(new Headers(request.headers));
    if (options.requiredKey !== undefined && request.headers.get(API_KEY_HEADER) !== options.requiredKey) {
      const status = options.forbidWithChallenge ? 403 : 401;
      return new Response(`denied; you sent ${request.headers.get(API_KEY_HEADER) ?? 'nothing'}`, {
        status,
        headers: { 'WWW-Authenticate': 'Bearer realm="upstream"' },
      });
    }
    return handler.fetch(request);
  };
  return { fetch, requests };
}
