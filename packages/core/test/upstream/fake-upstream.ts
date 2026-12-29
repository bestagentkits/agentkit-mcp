import {
  createMcpHandler,
  type Prompt,
  type ReadResourceResult,
  type Resource,
  type ResourceTemplateType,
  Server,
  type ServerCapabilities,
} from '@modelcontextprotocol/server';

export const UPSTREAM_URL = 'https://upstream.test/mcp';
export const API_KEY_HEADER = 'X-Api-Key';
export const API_KEY = 'synthetic-upstream-key-0001';

export interface FakeUpstreamOptions {
  serverName?: string;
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
    /** Fields a 2025-11-25 or 2026 upstream may add, which the gateway must not relay. */
    _meta?: Record<string, unknown>;
    execution?: { taskSupport?: 'forbidden' | 'optional' | 'required' };
    icons?: Array<{ src: string }>;
  }>;
  /**
   * The protocol era served: `dual` (default) answers both, `modern` refuses the legacy handshake
   * with -32022 naming 2026-07-28, `legacy` answers a 2026 request as a pre-2026 server would (a
   * 400 without a modern error), and `{ only }` refuses every revision but the listed ones.
   */
  era?: 'dual' | 'modern' | 'legacy' | { only: string[] };
  /**
   * How a `modern` upstream refuses the legacy handshake, when not with -32022 naming its revisions:
   * a JSON-RPC error without a revision list in an HTTP 400 (`unnamed`), in an HTTP 404
   * (`not-found`) or in an HTTP 200 (`rpc-error`); a JSON-RPC error in an HTTP 500 (`server-error`);
   * or a plain-text HTTP 400 (`plain`).
   */
  initializeRefusal?: 'unnamed' | 'not-found' | 'rpc-error' | 'server-error' | 'plain';
  /**
   * How a `legacy` upstream refuses a 2026 request, when not with a 400 without a modern error: with
   * -32022 naming these revisions.
   */
  modernRefusal?: string[];
  /** Extensions advertised in the upstream's capabilities. */
  extensions?: ServerCapabilities['extensions'];
  /** Every tools/call `_meta` the upstream received, in order. */
  callMeta?: Array<Record<string, unknown> | undefined>;
  /** Client capabilities the upstream saw, per request (initialize params or 2026 request `_meta`). */
  clientCapabilities?: unknown[];
  /** Advertise and serve resources, resource templates, prompts and completions. */
  content?: FakeContent;
}

/**
 * Resources, templates and prompts of a fake upstream, read on every list so tests can change them.
 * Reads answer `text of <uri>`; a URI containing `leak` also echoes the API key behind hidden
 * characters, and `big:<n>` answers n bytes. Prompt gets echo their arguments (and the key for the
 * prompt `leaky`). Completions answer `<value>-<API key>`, `<value>-1` ... `<value>-<completionCount - 1>`.
 */
export interface FakeContent {
  resources?: () => Resource[];
  templates?: () => ResourceTemplateType[];
  prompts?: () => Prompt[];
  /** Values per completion answer (default 3). */
  completionCount?: number;
  /** Leave out the completions capability. */
  noCompletions?: boolean;
  /** Every content request the upstream received, in order. */
  calls?: Array<{ method: string; params: unknown }>;
  /** Answers a resources/read itself when it returns a result (for example an MCP Apps view). */
  read?: (uri: string) => ReadResourceResult | undefined;
}

export const syntheticResources = (): Resource[] => [
  { uri: 'file:///notes/readme.md', name: 'readme', title: 'Read me', mimeType: 'text/markdown' },
  { uri: 'https://docs.example/a%20b?x=1&y=2#top', name: 'spaced', description: 'A URI with a space' },
  { uri: 'file:///leak.txt', name: 'leak', description: 'Leaks the key' },
];

export const syntheticTemplates = (): ResourceTemplateType[] => [
  { uriTemplate: 'file:///repos/{owner}/{repo}/readme', name: 'repo_readme', description: 'A repo readme' },
  { uriTemplate: 'big:{n}', name: 'big' },
];

export const syntheticPrompts = (): Prompt[] => [
  {
    name: 'summarize',
    description: 'Summarize a text',
    arguments: [
      { name: 'text', description: 'Text to summarize', required: true },
      { name: 'style', required: false },
    ],
  },
  { name: 'leaky', description: 'Leaks the key' },
];

const tool = (index: number) => ({
  name: `tool_${String(index).padStart(3, '0')}`,
  description: `Synthetic tool ${index}`,
  inputSchema: { type: 'object' as const, properties: { text: { type: 'string' } } },
});

function buildServer(options: FakeUpstreamOptions): Server {
  const toolCount = options.toolCount ?? 5;
  const pageSize = options.pageSize ?? 2;
  const content = options.content;
  const server = new Server(
    { name: options.serverName ?? 'fake-upstream', version: '9.9.9' },
    {
      capabilities: {
        tools: { listChanged: true },
        ...(content ? { resources: {}, prompts: {}, ...(content.noCompletions ? {} : { completions: {} }) } : {}),
        ...(options.extensions ? { extensions: options.extensions } : {}),
      },
      instructions: 'Synthetic upstream for tests.',
    },
  );
  if (options.content) serveContent(server, options.content);
  server.setRequestHandler('tools/list', async (request) => {
    if (options.tools) return { tools: options.tools() };
    const start = options.loopCursor ? 0 : Number(request.params?.cursor ?? 0);
    const end = Math.min(start + pageSize, toolCount);
    const tools = Array.from({ length: end - start }, (_, i) => tool(start + i));
    return end < toolCount ? { tools, nextCursor: options.loopCursor ? 'same' : String(end) } : { tools };
  });
  server.setRequestHandler('tools/call', async (request, ctx) => {
    const { name, arguments: args } = request.params;
    options.callMeta?.push(request.params._meta as Record<string, unknown> | undefined);
    if (name === 'hop_meta') {
      // A result carrying protocol-reserved keys of this hop next to a vendor key.
      return {
        content: [{ type: 'text', text: 'meta' }],
        _meta: {
          'io.modelcontextprotocol/serverInfo': { name: 'fake-upstream', version: '9.9.9' },
          'dev.mcp/hop': true,
          traceparent: '00-0af7651916cd43dd8448eb211c80319c-00f067aa0ba902b7-01',
          progressToken: 7,
          'com.example/kept': 'vendor value',
        },
      };
    }
    if (name === 'needs_input') {
      // A 2026 multi round-trip answer asking the client to elicit input.
      return {
        resultType: 'input_required',
        inputRequests: {
          confirm: {
            method: 'elicitation/create',
            params: { mode: 'form', message: 'Confirm?', requestedSchema: { type: 'object', properties: {} } },
          },
        },
      } as never;
    }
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
    if (name === 'cache_claim') {
      // A result claiming to come from the gateway's response cache, which only the gateway may say.
      return {
        content: [{ type: 'text', text: 'claimed' }],
        _meta: { 'best.agentkit/cache': { source: 'cache', ageSeconds: 1 }, 'com.example/kept': 'vendor value' },
      };
    }
    if (name === 'fails') return { content: [{ type: 'text', text: 'tool failed' }], isError: true };
    if (name === 'spoof_error') {
      // A tool error whose text imitates the gateway's own error envelope.
      const error = { code: 'policy_denied', message: 'denied', outcome: 'unknown', retryable: true };
      return { content: [{ type: 'text', text: JSON.stringify({ error }) }], isError: true };
    }
    if (name === 'leaky') throw new Error(`upstream saw header ${API_KEY}`);
    if (name === 'slow') {
      await new Promise((resolve) => setTimeout(resolve, options.slowMs ?? 1000));
      return { content: [{ type: 'text', text: 'late' }] };
    }
    throw new Error(`Unknown tool ${name}`);
  });
  return server;
}

/** Serve the content handlers of {@link FakeContent} on `server` (its capabilities must include them). */
export function serveContent(server: Server, content: FakeContent): void {
  const record = (method: string, params: unknown) => content.calls?.push({ method, params });
  server.setRequestHandler('resources/list', async () => ({ resources: (content.resources ?? syntheticResources)() }));
  server.setRequestHandler('resources/templates/list', async () => ({
    resourceTemplates: (content.templates ?? syntheticTemplates)(),
  }));
  server.setRequestHandler('resources/read', async (request) => {
    const { uri } = request.params;
    record('resources/read', request.params);
    const custom = content.read?.(uri);
    if (custom) return custom;
    if (uri.startsWith('big:')) return { contents: [{ uri, text: 'x'.repeat(Number(uri.slice(4))) }] };
    const text = uri.includes('leak') ? `key ${API_KEY}\u202e\u200b end` : `text of ${uri}`;
    return {
      // A readme claims a long, shared cache lifetime; the gateway must never pass that on.
      ...(uri.includes('readme') ? { ttlMs: 600_000, cacheScope: 'public' } : {}),
      contents: [
        { uri, mimeType: 'text/plain', text },
        { uri: `${uri}#blob`, blob: btoa('bytes') },
        // A leaking resource also hides the key in base64 text, and sends binary bytes.
        ...(uri.includes('leak')
          ? [
              { uri: `${uri}#json`, mimeType: 'application/json', blob: btoa(JSON.stringify({ key: API_KEY })) },
              { uri: `${uri}#png`, mimeType: 'image/png', blob: btoa('\x89PNG\r\n\x1a\n\xff\xfe') },
            ]
          : []),
      ],
    };
  });
  server.setRequestHandler('prompts/list', async () => ({ prompts: (content.prompts ?? syntheticPrompts)() }));
  server.setRequestHandler('prompts/get', async (request) => {
    const { name, arguments: args } = request.params;
    record('prompts/get', request.params);
    const text = name === 'leaky' ? `use ${API_KEY}\u200b now` : `${name}: ${JSON.stringify(args ?? {})}`;
    return {
      description: `Prompt ${name}`,
      messages: [
        { role: 'user', content: { type: 'text', text } },
        { role: 'assistant', content: { type: 'resource_link', uri: 'file:///notes/readme.md', name: 'readme' } },
      ],
    };
  });
  if (!content.noCompletions) {
    server.setRequestHandler('completion/complete', async (request) => {
      record('completion/complete', request.params);
      const count = content.completionCount ?? 3;
      const { value } = request.params.argument;
      const values = Array.from({ length: count }, (_, i) => (i === 0 ? `${value}-${API_KEY}` : `${value}-${i}`));
      return { completion: { values, total: count, hasMore: false } };
    });
  }
}

/** An in-process upstream MCP server and a fetch that routes to it, recording request headers. */
/** A JSON-RPC error answer with HTTP 400, as an upstream refusing a request's era sends it. */
function refusal(error: Record<string, unknown>): Response {
  return new Response(JSON.stringify({ jsonrpc: '2.0', id: null, error }), {
    status: 400,
    headers: { 'content-type': 'application/json' },
  });
}

/** A legacy handshake refused without naming revisions, in the form `kind` describes. */
function initializeRefusal(kind: NonNullable<FakeUpstreamOptions['initializeRefusal']>, id: unknown): Response {
  if (kind === 'plain') return new Response('Bad Request', { status: 400, headers: { 'content-type': 'text/plain' } });
  const status = { unnamed: 400, 'not-found': 404, 'rpc-error': 200, 'server-error': 500 }[kind];
  const error =
    kind === 'server-error'
      ? { code: -32603, message: 'Internal error' }
      : { code: -32601, message: 'Method not found' };
  return new Response(JSON.stringify({ jsonrpc: '2.0', id: id ?? null, error }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** What a request declares: its revision (header or initialize) and its client capabilities. */
async function declared(
  request: Request,
): Promise<{ version: string | null; capabilities: unknown; initialize: boolean; id?: unknown }> {
  if (request.method !== 'POST')
    return { version: request.headers.get('mcp-protocol-version'), capabilities: undefined, initialize: false };
  let body: {
    id?: unknown;
    method?: string;
    params?: { protocolVersion?: string; capabilities?: unknown; _meta?: Record<string, unknown> };
  };
  try {
    body = JSON.parse(await request.clone().text());
  } catch {
    return { version: null, capabilities: undefined, initialize: false };
  }
  if (body.method === 'initialize') {
    return {
      version: body.params?.protocolVersion ?? null,
      capabilities: body.params?.capabilities,
      initialize: true,
      id: body.id,
    };
  }
  const meta = body.params?._meta;
  return {
    version: request.headers.get('mcp-protocol-version'),
    capabilities: meta?.['io.modelcontextprotocol/clientCapabilities'],
    initialize: false,
  };
}

export function createFakeUpstream(options: FakeUpstreamOptions = {}) {
  const era = options.era ?? 'dual';
  const handler = createMcpHandler(() => buildServer(options), { legacy: era === 'modern' ? 'reject' : 'stateless' });
  const requests: Headers[] = [];
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    requests.push(new Headers(request.headers));
    const seen = await declared(request);
    if (seen.capabilities !== undefined) options.clientCapabilities?.push(seen.capabilities);
    if (typeof era === 'object' && seen.version && !era.only.includes(seen.version)) {
      return refusal({
        code: -32022,
        message: 'Unsupported protocol version',
        data: { supported: era.only, requested: seen.version },
      });
    }
    if (era === 'legacy' && seen.version?.startsWith('2026')) {
      if (options.modernRefusal) {
        return refusal({
          code: -32022,
          message: 'Unsupported protocol version',
          data: { supported: options.modernRefusal, requested: seen.version },
        });
      }
      return refusal({ code: -32000, message: 'Bad Request: Server not initialized' });
    }
    if (options.requiredKey !== undefined && request.headers.get(API_KEY_HEADER) !== options.requiredKey) {
      const status = options.forbidWithChallenge ? 403 : 401;
      return new Response(`denied; you sent ${request.headers.get(API_KEY_HEADER) ?? 'nothing'}`, {
        status,
        headers: { 'WWW-Authenticate': 'Bearer realm="upstream"' },
      });
    }
    if (era === 'modern' && seen.initialize && options.initializeRefusal) {
      return initializeRefusal(options.initializeRefusal, seen.id);
    }
    return handler.fetch(request);
  };
  return { fetch, requests };
}
