import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { describe, expect, it } from 'vitest';
import * as z from 'zod/v4';
import { CALL_MAX_REDIRECTS, CALL_MAX_REQUESTS, requestBudget } from '../../src/modules/gateway/upstream-ops.js';
import { UPSTREAM_PROTOCOL_VERSIONS } from '../../src/protocol/eras.js';
import {
  callTool,
  listAllTools,
  testConnection,
  type UpstreamCredential,
  UpstreamError,
  type UpstreamTarget,
} from '../../src/upstream/index.js';
import { isReservedMetaKey } from '../../src/upstream/upstream-client.js';
import { isOutcomeUnknown } from '../../src/upstream/upstream-error.js';
import {
  API_KEY,
  API_KEY_HEADER,
  createFakeUpstream,
  type FakeUpstreamOptions,
  UPSTREAM_URL,
} from './fake-upstream.js';

const apiKey: UpstreamCredential = { type: 'api_key', headers: { [API_KEY_HEADER]: API_KEY } };
const MODERN = '2026-07-28';
const LEGACY = '2025-11-25';

function setup(options: FakeUpstreamOptions, protocolVersion?: string | null) {
  const upstream = createFakeUpstream({ requiredKey: API_KEY, ...options });
  const target: UpstreamTarget = { url: UPSTREAM_URL, credential: apiKey, fetch: upstream.fetch, protocolVersion };
  return { upstream, target };
}

/** Call options that record the era hooks the upstream client fires. */
function eraHooks() {
  const seen = { refused: 0, changed: [] as string[] };
  return {
    seen,
    options: {
      onEraRefused: () => {
        seen.refused += 1;
      },
      onEraChanged: (version: string) => {
        seen.changed.push(version);
      },
    },
  };
}

/** The revision each request declared in its MCP-Protocol-Version header (null for the handshake). */
const declaredVersions = (requests: Headers[]) => requests.map((headers) => headers.get('mcp-protocol-version'));

async function failure(promise: Promise<unknown>): Promise<UpstreamError> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(UpstreamError);
  return error as UpstreamError;
}

describe('upstream protocol era selection', () => {
  it('keeps the legacy handshake for an upstream with no stored era, whatever it also supports', async () => {
    for (const era of ['dual', 'legacy'] as const) {
      const { upstream, target } = setup({ era });
      const result = await testConnection(target);
      expect(result.negotiatedVersion).toBe(LEGACY);
      // The handshake, its notification, the standalone stream GET and one tools/list page.
      expect(declaredVersions(upstream.requests)).toEqual([null, LEGACY, LEGACY, LEGACY]);
    }
  });

  it('pins the modern revision when an upstream refuses the legacy handshake naming it', async () => {
    const { upstream, target } = setup({ era: 'modern' });
    const hooks = eraHooks();
    const result = await testConnection(target, hooks.options);
    expect(result.negotiatedVersion).toBe(MODERN);
    expect(result.tools.length).toBeGreaterThan(0);
    // The refused handshake, then server/discover and tools/list in the modern era.
    expect(declaredVersions(upstream.requests)).toEqual([null, MODERN, MODERN]);
    // The refusal was one direct answer, so it is refundable, and the working era is reported.
    expect(hooks.seen).toEqual({ refused: 1, changed: [MODERN] });
  });

  it('tries the modern era once when the legacy handshake is refused without naming revisions', async () => {
    for (const initializeRefusal of ['unnamed', 'not-found', 'rpc-error'] as const) {
      const { upstream, target } = setup({ era: 'modern', initializeRefusal });
      const hooks = eraHooks();
      const result = await testConnection(target, hooks.options);
      expect(result.negotiatedVersion, initializeRefusal).toBe(MODERN);
      expect(declaredVersions(upstream.requests)).toEqual([null, MODERN, MODERN]);
      expect(hooks.seen).toEqual({ refused: 1, changed: [MODERN] });
    }
  });

  it('never treats a server error or a refusal without a JSON-RPC error as an era mismatch', async () => {
    for (const initializeRefusal of ['server-error', 'plain'] as const) {
      const { upstream, target } = setup({ era: 'modern', initializeRefusal });
      const hooks = eraHooks();
      const error = await failure(testConnection(target, hooks.options));
      expect(error.code, initializeRefusal).not.toBe('budget_exceeded');
      expect(upstream.requests).toHaveLength(1);
      expect(hooks.seen).toEqual({ refused: 0, changed: [] });
    }
  });

  it('reports the first refusal when the other era is refused as well', async () => {
    const answered: string[] = [];
    const refuseBoth = async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const handshake = request.headers.get('mcp-protocol-version') === null;
      answered.push(handshake ? 'handshake' : 'discover');
      const error = handshake ? { code: -32601, message: 'Not found' } : { code: -32600, message: 'Invalid request' };
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: null, error }), {
        status: handshake ? 404 : 400,
        headers: { 'content-type': 'application/json' },
      });
    };
    const error = await failure(testConnection({ url: UPSTREAM_URL, credential: apiKey, fetch: refuseBoth }));
    expect(answered).toEqual(['handshake', 'discover']);
    expect(error.status).toBe(404);
  });

  it('does not refund a refusal that came through a redirect', async () => {
    const upstream = createFakeUpstream({ requiredKey: API_KEY, era: 'modern' });
    let first = true;
    const redirected = async (input: string | URL | Request, init?: RequestInit) => {
      const response = await upstream.fetch(input, init);
      if (first) Object.defineProperty(response, 'redirected', { value: true });
      first = false;
      return response;
    };
    const hooks = eraHooks();
    const result = await testConnection({ url: UPSTREAM_URL, credential: apiKey, fetch: redirected }, hooks.options);
    expect(result.negotiatedVersion).toBe(MODERN);
    expect(hooks.seen).toEqual({ refused: 0, changed: [MODERN] });
  });

  it('opens a connection that last negotiated the modern revision in that era, with fewer requests', async () => {
    for (const era of ['modern', 'dual'] as const) {
      const { upstream, target } = setup({ era }, MODERN);
      const hooks = eraHooks();
      const result = await callTool(target, { name: 'echo', arguments: { text: 'hi' } }, hooks.options);
      expect(result.content).toEqual([{ type: 'text', text: 'hi' }]);
      expect(declaredVersions(upstream.requests)).toEqual([MODERN, MODERN]);
      expect(hooks.seen).toEqual({ refused: 0, changed: [] });
    }
  });

  it('calls a modern-only upstream with no stored era in three requests', async () => {
    const { upstream, target } = setup({ era: 'modern' });
    const result = await callTool(target, { name: 'echo', arguments: { text: 'hi' } });
    expect(result.content).toEqual([{ type: 'text', text: 'hi' }]);
    expect(upstream.requests).toHaveLength(3);
  });

  it('falls back to the legacy handshake when a stored modern era no longer answers', async () => {
    const { upstream, target } = setup({ era: 'legacy' }, MODERN);
    const listed = await listAllTools(target);
    expect(listed.negotiatedVersion).toBe(LEGACY);
    expect(listed.tools).toHaveLength(5);
    expect(declaredVersions(upstream.requests)[0]).toBe(MODERN);
  });

  it('costs one refundable discovery when a stored modern era is stale, and no standalone stream', async () => {
    const { upstream, target } = setup({ era: 'legacy' }, MODERN);
    const hooks = eraHooks();
    const result = await callTool(target, { name: 'echo', arguments: { text: 'x' } }, hooks.options);
    expect(result.content).toEqual([{ type: 'text', text: 'x' }]);
    // discover (refused), initialize, initialized and the call: the fallback sends no stream GET.
    expect(declaredVersions(upstream.requests)).toEqual([MODERN, null, LEGACY, LEGACY]);
    expect(hooks.seen).toEqual({ refused: 1, changed: [LEGACY] });
  });

  it('fits a stale era into the call allowance in every direction', async () => {
    const headerHandler = createMcpHandler(
      () => {
        const server = new McpServer({ name: 'headers', version: '1' });
        server.registerTool(
          'region',
          { inputSchema: z.object({ region: z.string().meta({ 'x-mcp-header': 'Region' }) }) },
          async ({ region }) => ({ content: [{ type: 'text', text: region }] }),
        );
        return server;
      },
      { legacy: 'reject' },
    );
    const legacyOnly = createFakeUpstream({ requiredKey: API_KEY, era: 'legacy' });
    const cases = [
      // A legacy upstream stored as modern: the refused discovery, then the legacy call.
      { fetch: legacyOnly.fetch, stored: MODERN, call: { name: 'echo', arguments: { text: 'ok' } }, used: 4 },
      // A modern-only upstream stored as legacy whose tool needs an Mcp-Param header: the refused
      // handshake, discovery, the refused call, the re-list and the repeated call.
      {
        fetch: (input: string | URL | Request, init?: RequestInit) => headerHandler.fetch(new Request(input, init)),
        stored: LEGACY,
        call: { name: 'region', arguments: { region: 'ok' } },
        used: 5,
      },
    ];
    for (const { fetch, stored, call, used } of cases) {
      const budget = requestBudget(CALL_MAX_REQUESTS, { maxRedirects: CALL_MAX_REDIRECTS });
      const target: UpstreamTarget = {
        url: UPSTREAM_URL,
        credential: apiKey,
        fetch: budget.wrap(fetch as typeof globalThis.fetch),
        protocolVersion: stored,
      };
      const result = await callTool(target, call, { onEraRefused: () => budget.allow(1) });
      expect(result.content).toEqual([{ type: 'text', text: 'ok' }]);
      expect(budget.used()).toBe(used);
    }
  });

  it('fits a stale modern era into the scheduled refresh allowance without a refund', async () => {
    const { upstream } = setup({ era: 'legacy', pageSize: 10 });
    const budget = requestBudget(4);
    const target: UpstreamTarget = {
      url: UPSTREAM_URL,
      credential: apiKey,
      fetch: budget.wrap(upstream.fetch as typeof globalThis.fetch),
      protocolVersion: MODERN,
    };
    const listed = await listAllTools(target);
    expect(listed.negotiatedVersion).toBe(LEGACY);
    // discover (refused), initialize, initialized and one tools/list page: no standalone stream GET.
    expect(budget.used()).toBe(4);
  });

  it('refuses an upstream that shares no revision, naming what it offered', async () => {
    const { target } = setup({ era: { only: ['2099-01-01', `${'x'.repeat(40)}`, '<script>'] } });
    const error = await failure(testConnection(target));
    expect(error.code).toBe('protocol_error');
    expect(error.status).toBe(-32022);
    expect(error.message).toContain('2099-01-01');
    expect(error.message).toContain(UPSTREAM_PROTOCOL_VERSIONS.join(', '));
    // Only short revision tokens from the untrusted refusal reach the message.
    expect(error.message).not.toContain('xxxxxxxxxx');
    expect(error.message).not.toContain('<script>');
  });

  it('negotiates an older legacy revision the SDK client still speaks', async () => {
    const upstream = createFakeUpstream({ requiredKey: API_KEY, era: 'legacy' });
    // A 2025-06-18 server answers the handshake with its own revision.
    const older = async (input: string | URL | Request, init?: RequestInit) => {
      const response = await upstream.fetch(input, init);
      const text = await response.text();
      const headers = new Headers(response.headers);
      headers.delete('content-length');
      return new Response(text.replace(`"protocolVersion":"${LEGACY}"`, '"protocolVersion":"2025-06-18"'), {
        status: response.status,
        headers,
      });
    };
    const result = await testConnection({ url: UPSTREAM_URL, credential: apiKey, fetch: older });
    expect(result.negotiatedVersion).toBe('2025-06-18');
    expect(UPSTREAM_PROTOCOL_VERSIONS).toContain('2025-06-18');
  });

  it('classifies a failure after a fallback session opened as it is, never as a version mismatch', async () => {
    // A stored modern era whose discovery is refused naming an older legacy revision, or only a
    // revision nobody speaks: the legacy handshake still opens a session, so the refusal is past.
    for (const offered of [['2025-06-18'], ['2099-01-01']]) {
      const { target } = setup({ era: 'legacy', modernRefusal: offered }, MODERN);
      const echoed = await callTool(target, { name: 'echo', arguments: { text: 'ok' } });
      expect(echoed.content).toEqual([{ type: 'text', text: 'ok' }]);
      const timedOut = await failure(callTool(target, { name: 'hang' }, { timeoutMs: 800 }));
      expect(timedOut.code).toBe('timeout');
      // The call was sent, so a write that timed out may have run.
      expect(isOutcomeUnknown(timedOut)).toBe(true);
    }

    const upstream = createFakeUpstream({ requiredKey: API_KEY, era: 'legacy', modernRefusal: ['2025-06-18'] });
    const deniedCall = async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      const body = request.method === 'POST' ? await request.clone().text() : '';
      if (body.includes('"tools/call"')) {
        return new Response('denied', { status: 401, headers: { 'WWW-Authenticate': 'Bearer realm="upstream"' } });
      }
      return upstream.fetch(request);
    };
    const denied = await failure(
      callTool(
        { url: UPSTREAM_URL, credential: apiKey, fetch: deniedCall, protocolVersion: MODERN },
        { name: 'echo', arguments: { text: 'x' } },
      ),
    );
    expect(denied.code).toBe('auth_required');
  });

  it('does not call a refusal naming only older legacy revisions a missing shared version', async () => {
    // The legacy handshake refused naming a revision the SDK client still speaks.
    const { target } = setup({ era: { only: ['2025-06-18'] } });
    const refused = await failure(testConnection(target));
    expect(refused.message).not.toContain('supports MCP protocol versions');
    expect(refused.status).not.toBe(-32022);

    // A stored modern era refused the same way, then a legacy handshake that fails on its own.
    const upstream = createFakeUpstream({ requiredKey: API_KEY, era: 'legacy', modernRefusal: ['2025-06-18'] });
    const brokenHandshake = async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.headers.get('mcp-protocol-version') === null) return new Response('down', { status: 503 });
      return upstream.fetch(request);
    };
    const failed = await failure(
      testConnection({ url: UPSTREAM_URL, credential: apiKey, fetch: brokenHandshake, protocolVersion: MODERN }),
    );
    expect(failed.message).not.toContain('supports MCP protocol versions');
    expect(failed.code).not.toBe('protocol_error');
  });

  it('reads at most 16 KiB of a refusal body, cutting a chunk that crosses the limit', async () => {
    const limit = 16 * 1024;
    /** A valid -32022 refusal naming an unknown revision, padded to `size` bytes. */
    const refusalBody = (size: number) => {
      const head =
        '{"jsonrpc":"2.0","id":null,"error":{"code":-32022,"message":"Unsupported","data":{"supported":["2099-01-01"]}},"pad":"';
      const tail = '"}';
      return head + 'x'.repeat(size - head.length - tail.length) + tail;
    };
    const answering = (body: string, chunkSize: number) => async () => {
      const bytes = new TextEncoder().encode(body);
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (let offset = 0; offset < bytes.length; offset += chunkSize) {
            controller.enqueue(bytes.subarray(offset, offset + chunkSize));
          }
          controller.close();
        },
      });
      return new Response(stream, { status: 400, headers: { 'content-type': 'application/json' } });
    };
    for (const chunkSize of [1 << 20, 1000]) {
      // Within the limit the refusal is read and its revisions named.
      const within = await failure(
        testConnection({ url: UPSTREAM_URL, credential: apiKey, fetch: answering(refusalBody(limit), chunkSize) }),
      );
      expect(within.code, `${chunkSize}`).toBe('protocol_error');
      expect(within.message).toContain('2099-01-01');
      // One byte past it the copy is cut, the JSON never completes, and nothing past it is parsed.
      const past = await failure(
        testConnection({ url: UPSTREAM_URL, credential: apiKey, fetch: answering(refusalBody(limit + 1), chunkSize) }),
      );
      expect(past.message, `${chunkSize}`).not.toContain('2099-01-01');
      expect(past.status).not.toBe(-32022);
    }
  });

  it('does not treat an authentication refusal as an era mismatch', async () => {
    const upstream = createFakeUpstream({ requiredKey: 'another-key', era: 'modern' });
    const target: UpstreamTarget = { url: UPSTREAM_URL, credential: apiKey, fetch: upstream.fetch };
    const error = await failure(testConnection(target));
    expect(error.code).toBe('auth_required');
    expect(upstream.requests).toHaveLength(1);
  });
});

describe('upstream bridging', () => {
  it('drops protocol-reserved result _meta of the upstream hop and keeps vendor keys, in both eras', async () => {
    for (const protocolVersion of [null, MODERN]) {
      const { target } = setup({ era: 'dual' }, protocolVersion);
      const result = await callTool(target, { name: 'hop_meta' });
      expect(result._meta).toEqual({ 'com.example/kept': 'vendor value' });
    }
  });

  it('recognizes reserved _meta keys by the second prefix label, as the specification defines them', () => {
    for (const key of ['io.modelcontextprotocol/serverInfo', 'dev.mcp/x', 'org.modelcontextprotocol.api/y']) {
      expect(isReservedMetaKey(key)).toBe(true);
    }
    for (const key of ['progressToken', 'traceparent', 'tracestate', 'baggage'])
      expect(isReservedMetaKey(key)).toBe(true);
    for (const key of ['com.example.mcp/z', 'best.agentkit/server', 'plain', 'mcp/x']) {
      expect(isReservedMetaKey(key)).toBe(false);
    }
  });

  it('declares no client capabilities or extensions upstream, in either era', async () => {
    for (const protocolVersion of [null, MODERN]) {
      const clientCapabilities: unknown[] = [];
      const callMeta: Array<Record<string, unknown> | undefined> = [];
      const { target } = setup({ era: 'dual', clientCapabilities, callMeta }, protocolVersion);
      await callTool(target, { name: 'echo', arguments: { text: 'x' } });
      expect(clientCapabilities.length).toBeGreaterThan(0);
      for (const declared of clientCapabilities) expect(declared).toEqual({});
      // A call carries nothing but the protocol's own per-request fields.
      for (const meta of callMeta) {
        for (const key of Object.keys(meta ?? {})) expect(isReservedMetaKey(key)).toBe(true);
      }
    }
  });

  it('refuses a 2026 input_required answer instead of asking the gateway for input', async () => {
    const { target } = setup({ era: 'modern' }, MODERN);
    const error = await failure(callTool(target, { name: 'needs_input' }, { timeoutMs: 5000 }));
    expect(['tool_error', 'protocol_error']).toContain(error.code);
  });

  it('mirrors Mcp-Param headers to a 2026 upstream that requires them, within four requests', async () => {
    const seen: Array<string | null> = [];
    const handler = createMcpHandler(
      () => {
        const server = new McpServer({ name: 'headers', version: '1' });
        server.registerTool(
          'region',
          { inputSchema: z.object({ region: z.string().meta({ 'x-mcp-header': 'Region' }) }) },
          async ({ region }) => ({ content: [{ type: 'text', text: region }] }),
        );
        return server;
      },
      { legacy: 'reject' },
    );
    const fetch = async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      seen.push(request.headers.get('mcp-method'));
      return handler.fetch(request);
    };
    const target: UpstreamTarget = { url: UPSTREAM_URL, credential: { type: 'none' }, fetch, protocolVersion: MODERN };
    const result = await callTool(target, { name: 'region', arguments: { region: 'eu' } });
    expect(result.content).toEqual([{ type: 'text', text: 'eu' }]);
    expect(seen.length).toBeLessThanOrEqual(4);
  });
});
