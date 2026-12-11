import { createMcpHandler, Server, type Tool } from '@modelcontextprotocol/server';

/**
 * Fixture upstream MCP server for staging smoke tests of the gateway's MCP-over-MCP path. It holds
 * no data: `echo` and `add` are read-only, `send_note` is a write tool that only echoes, so the
 * gateway's approval flow has something to gate. `add` links a small MCP Apps view
 * ({@link SUM_VIEW_URI}) that shows the sum a host relays to it, for checking upstream Apps
 * federation (ADR 0026); the view is left out of `resources/list`, as the specification allows.
 * Every call needs the `X-Api-Key` header to match the `FIXTURE_API_KEY` secret, which exercises
 * encrypted upstream credentials.
 */
export interface Env {
  FIXTURE_API_KEY?: string;
}

export const API_KEY_HEADER = 'X-Api-Key';
export const SUM_VIEW_URI = 'ui://fixture/sum';
const APP_MIME_TYPE = 'text/html;profile=mcp-app';

/**
 * The sum view: a static document whose one inline script answers the MCP Apps handshake
 * (`ui/initialize`, then `ui/notifications/initialized`) and shows the `sum` of the tool result the
 * host relays (`ui/notifications/tool-result`). It calls no tool and loads nothing.
 */
export const SUM_VIEW_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Sum</title></head>
<body>
<p>Sum: <output id="sum">waiting for a result</output></p>
<script>
const out = document.getElementById('sum');
const post = (message) => window.parent.postMessage({ jsonrpc: '2.0', ...message }, '*');
window.addEventListener('message', (event) => {
  if (event.source !== window.parent) return;
  const message = event.data || {};
  if (message.id === 1 && message.result) post({ method: 'ui/notifications/initialized', params: {} });
  if (message.method === 'ui/notifications/tool-result') {
    const sum = message.params && message.params.structuredContent && message.params.structuredContent.sum;
    out.textContent = typeof sum === 'number' ? String(sum) : 'no sum in the result';
  }
});
post({
  id: 1,
  method: 'ui/initialize',
  params: { protocolVersion: '2026-01-26', appInfo: { name: 'fixture-sum', version: '1.0.0' }, appCapabilities: {} },
});
</script>
</body>
</html>
`;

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
    _meta: { ui: { resourceUri: SUM_VIEW_URI } },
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
    {
      capabilities: { tools: {}, resources: {} },
      instructions: 'Synthetic upstream for AgentKit MCP staging smoke tests.',
    },
  );
  server.setRequestHandler('tools/list', async () => ({ tools: TOOLS }));
  server.setRequestHandler('resources/list', async () => ({ resources: [] }));
  server.setRequestHandler('resources/templates/list', async () => ({ resourceTemplates: [] }));
  server.setRequestHandler('resources/read', async (request) => {
    if (request.params.uri !== SUM_VIEW_URI) throw new Error(`Unknown resource ${request.params.uri}`);
    return {
      contents: [
        {
          uri: SUM_VIEW_URI,
          mimeType: APP_MIME_TYPE,
          text: SUM_VIEW_HTML,
          _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] }, prefersBorder: true } },
        },
      ],
    };
  });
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
