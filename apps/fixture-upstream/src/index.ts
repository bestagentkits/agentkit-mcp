import { createMcpHandler, Server, type Tool } from '@modelcontextprotocol/server';

/**
 * Fixture upstream MCP server for staging smoke tests of the gateway's MCP-over-MCP path. It holds
 * no data: `echo` and `add` are read-only, `send_note` is a write tool that only echoes, so the
 * gateway's approval flow has something to gate. Every call needs the `X-Api-Key` header to match
 * the `FIXTURE_API_KEY` secret, which exercises encrypted upstream credentials.
 */
export interface Env {
  FIXTURE_API_KEY?: string;
}

export const API_KEY_HEADER = 'X-Api-Key';

const TOOLS: Tool[] = [
  {
    name: 'echo',
    description: 'Return the given text unchanged.',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'add',
    description: 'Add two numbers.',
    inputSchema: {
      type: 'object',
      properties: { a: { type: 'number' }, b: { type: 'number' } },
      required: ['a', 'b'],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'send_note',
    description: 'Pretend to send a note. Declared as a write tool; nothing is stored or sent.',
    inputSchema: { type: 'object', properties: { note: { type: 'string' } }, required: ['note'] },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
];

function buildServer(): Server {
  const server = new Server(
    { name: 'agentkit-mcp-fixture', version: '1.0.0' },
    { capabilities: { tools: {} }, instructions: 'Synthetic upstream for AgentKit MCP staging smoke tests.' },
  );
  server.setRequestHandler('tools/list', async () => ({ tools: TOOLS }));
  server.setRequestHandler('tools/call', async (request) => {
    const { name, arguments: args = {} } = request.params;
    if (name === 'echo') return { content: [{ type: 'text', text: String(args.text ?? '') }] };
    if (name === 'add') {
      const sum = Number(args.a) + Number(args.b);
      return { content: [{ type: 'text', text: String(sum) }], structuredContent: { sum } };
    }
    if (name === 'send_note')
      return { content: [{ type: 'text', text: `note accepted (${String(args.note ?? '').length} chars)` }] };
    return { content: [{ type: 'text', text: `Unknown tool ${name}` }], isError: true };
  });
  return server;
}

const handler = createMcpHandler(buildServer, { legacy: 'stateless' });

/** Constant-time comparison of two strings of possibly different length. */
function sameSecret(a: string, b: string): boolean {
  const left = new TextEncoder().encode(a);
  const right = new TextEncoder().encode(b);
  let diff = left.length ^ right.length;
  for (let i = 0; i < Math.max(left.length, right.length); i++) diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
  return diff === 0;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/healthz') return Response.json({ ok: true });
    if (url.pathname !== '/mcp') return new Response('Not found', { status: 404 });
    const expected = env.FIXTURE_API_KEY;
    if (!expected) return Response.json({ error: 'fixture not configured' }, { status: 503 });
    if (!sameSecret(request.headers.get(API_KEY_HEADER) ?? '', expected)) {
      return Response.json({ error: 'unauthorized' }, { status: 401 });
    }
    return handler.fetch(request);
  },
};
