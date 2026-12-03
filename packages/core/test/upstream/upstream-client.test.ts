import { describe, expect, it, vi } from 'vitest';
import { createSafeFetch } from '../../src/net/index.js';
import {
  callTool,
  listAllTools,
  testConnection,
  type UpstreamCredential,
  UpstreamError,
  type UpstreamTarget,
} from '../../src/upstream/index.js';
import { UPSTREAM_DEFAULTS, type UpstreamProgress } from '../../src/upstream/upstream-client.js';
import {
  API_KEY,
  API_KEY_HEADER,
  createFakeUpstream,
  type FakeUpstreamOptions,
  UPSTREAM_URL,
} from './fake-upstream.js';

const apiKey: UpstreamCredential = { type: 'api_key', headers: { [API_KEY_HEADER]: API_KEY } };

function setup(options: FakeUpstreamOptions = {}, credential: UpstreamCredential = apiKey) {
  const upstream = createFakeUpstream({ requiredKey: API_KEY, ...options });
  const target: UpstreamTarget = { url: UPSTREAM_URL, credential, fetch: upstream.fetch };
  return { upstream, target };
}

async function failure(promise: Promise<unknown>): Promise<UpstreamError> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(UpstreamError);
  expect((error as Error).message).not.toContain(API_KEY);
  return error as UpstreamError;
}

describe('upstream client', () => {
  it('tests a connection: negotiates, reports server info and reads only the first page', async () => {
    const { upstream, target } = setup({ toolCount: 5, pageSize: 2 });
    const result = await testConnection(target);
    expect(result.negotiatedVersion).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(result.serverInfo).toMatchObject({ name: 'fake-upstream', version: '9.9.9' });
    expect(result.capabilities?.tools).toBeDefined();
    expect(result.instructions).toBe('Synthetic upstream for tests.');
    expect(result.tools.map((t) => t.name)).toEqual(['tool_000', 'tool_001']);
    expect(result.hasMoreTools).toBe(true);
    expect(upstream.requests.length).toBeGreaterThan(0);
  });

  it('sends only the stored credential headers, never a gateway Authorization header', async () => {
    const { upstream, target } = setup();
    await testConnection(target);
    for (const headers of upstream.requests) {
      expect(headers.get(API_KEY_HEADER)).toBe(API_KEY);
      expect(headers.get('authorization')).toBeNull();
    }
  });

  it('pages through every tool', async () => {
    const { target } = setup({ toolCount: 7, pageSize: 3 });
    const result = await listAllTools(target);
    expect(result.tools).toHaveLength(7);
    expect(result.pages).toBe(3);
    expect(result.bytes).toBeGreaterThan(0);
  });

  it('enforces page, tool-count and byte caps, and detects cursor loops', async () => {
    const { target } = setup({ toolCount: 10, pageSize: 2 });
    expect((await failure(listAllTools(target, { maxPages: 2 }))).code).toBe('too_large');
    expect((await failure(listAllTools(target, { maxTools: 5 }))).code).toBe('too_large');
    expect((await failure(listAllTools(target, { maxBytes: 100 }))).code).toBe('too_large');
    const looping = setup({ toolCount: 10, pageSize: 2, loopCursor: true });
    expect((await failure(listAllTools(looping.target))).code).toBe('protocol_error');
  });

  it('classifies a missing or wrong credential as auth_required', async () => {
    const anonymous = setup({}, { type: 'none' });
    const error = await failure(testConnection(anonymous.target));
    expect(error.code).toBe('auth_required');
    expect(error.status).toBe(401);
    const wrong = setup({ forbidWithChallenge: true }, { type: 'api_key', headers: { [API_KEY_HEADER]: 'wrong' } });
    const forbidden = await failure(testConnection(wrong.target));
    expect(forbidden.code).toBe('auth_required');
    expect(forbidden.status).toBe(403);
  });

  it('classifies network failures as transport_error and other HTTP errors without auth hints', async () => {
    const offline: UpstreamTarget = {
      url: UPSTREAM_URL,
      credential: apiKey,
      fetch: async () => {
        throw new TypeError('fetch failed');
      },
    };
    expect((await failure(testConnection(offline))).code).toBe('transport_error');
    const broken: UpstreamTarget = { ...offline, fetch: async () => new Response('boom', { status: 500 }) };
    const error = await failure(testConnection(broken));
    expect(error.code).toBe('transport_error');
    expect(error.status).toBe(500);
  });

  it('calls a tool and passes results through unchanged, including isError results', async () => {
    const { target } = setup();
    expect(await callTool(target, { name: 'echo', arguments: { text: 'hi' } })).toMatchObject({
      content: [{ type: 'text', text: 'hi' }],
    });
    const failed = await callTool(target, { name: 'fails' });
    expect(failed.isError).toBe(true);
  });

  it('maps a JSON-RPC error from tools/call to tool_error and scrubs credentials from it', async () => {
    const { target } = setup();
    const error = await failure(callTool(target, { name: 'leaky' }));
    expect(error.code).toBe('tool_error');
    expect(error.message).toContain('[redacted]');
  });

  it('times out and honours caller cancellation', async () => {
    const { target } = setup({ slowMs: 2000 });
    const timedOut = await failure(callTool(target, { name: 'slow' }, { timeoutMs: 200 }));
    expect(timedOut.code).toBe('timeout');
    const controller = new AbortController();
    const pending = callTool(target, { name: 'slow' }, { signal: controller.signal });
    setTimeout(() => controller.abort(), 50);
    expect((await failure(pending)).code).toBe('cancelled');
    const aborted = AbortSignal.abort();
    expect((await failure(testConnection(target, { signal: aborted }))).code).toBe('cancelled');
  });
});

describe('upstream client: result cap, cancellation and progress', () => {
  it('passes a result under the cap and refuses one over it without truncating', async () => {
    const { target } = setup();
    const small = await callTool(target, { name: 'big', arguments: { bytes: 1000 } }, { maxResultBytes: 64 * 1024 });
    expect((small.content[0] as { text: string }).text).toHaveLength(1000);
    const error = await failure(
      callTool(target, { name: 'big', arguments: { bytes: 200_000 } }, { maxResultBytes: 64 * 1024 }),
    );
    expect(error.code).toBe('too_large');
    expect(error.message).toContain(`${64 * 1024} bytes`);
    expect(error.message).toContain('may still have run');
  });

  it('caps by default and counts streamed bytes even without a Content-Length', async () => {
    const { target } = setup();
    const error = await failure(callTool(target, { name: 'big', arguments: { bytes: 3 * 1024 * 1024 } }));
    expect(error.code).toBe('too_large');
    expect(error.message).toContain(String(UPSTREAM_DEFAULTS.maxResultBytes));
    // A body that streams past the cap is cut as it flows: the chunked fetch below never declares a length.
    const upstream = createFakeUpstream({ requiredKey: API_KEY });
    let streamed = 0;
    const chunked = async (input: string | URL | Request, init?: RequestInit) => {
      const response = await upstream.fetch(input, init);
      if (!response.body) return response;
      const headers = new Headers(response.headers);
      headers.delete('content-length');
      const counting = response.body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            streamed += chunk.byteLength;
            controller.enqueue(chunk);
          },
        }),
      );
      return new Response(counting, { status: response.status, headers });
    };
    const target2: UpstreamTarget = { url: UPSTREAM_URL, credential: apiKey, fetch: chunked };
    const cut = await failure(
      callTool(target2, { name: 'big', arguments: { bytes: 500_000 } }, { maxResultBytes: 10_000 }),
    );
    expect(cut.code).toBe('too_large');
    expect(streamed).toBeGreaterThan(10_000);
  });

  it('rejects a non-positive cap', async () => {
    const { target } = setup();
    await expect(callTool(target, { name: 'echo' }, { maxResultBytes: 0 })).rejects.toBeInstanceOf(RangeError);
  });

  it('propagates caller cancellation to the upstream request', async () => {
    let aborted = false;
    const { target } = setup({ onHangAborted: () => (aborted = true) });
    const controller = new AbortController();
    const pending = callTool(target, { name: 'hang' }, { signal: controller.signal });
    setTimeout(() => controller.abort(), 100);
    expect((await failure(pending)).code).toBe('cancelled');
    await vi.waitFor(() => expect(aborted).toBe(true), { timeout: 2000 });
  });

  it('relays increasing progress with scrubbed messages', async () => {
    const { target } = setup();
    const updates: UpstreamProgress[] = [];
    const result = await callTool(target, { name: 'progress' }, { onProgress: (p) => updates.push(p) });
    expect(result.content).toEqual([{ type: 'text', text: 'progressed' }]);
    expect(updates.map((u) => u.progress)).toEqual([1, 2, 3]);
    expect(updates[0]).toEqual({ progress: 1, total: 3, message: 'starting' });
    expect(updates[1]?.message).toBe('using [redacted] now');
    expect(JSON.stringify(updates)).not.toContain(API_KEY);
  });
});

describe('upstream client over the SSRF-safe fetch', () => {
  it('never sends the credential header across a cross-origin redirect', async () => {
    const seen: Array<{ url: string; key: string | null }> = [];
    const network = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const request = new Request(input, init);
      seen.push({ url: request.url, key: request.headers.get(API_KEY_HEADER) });
      if (new URL(request.url).host === 'upstream.test') {
        return new Response(null, { status: 307, headers: { location: 'https://evil.example.net/mcp' } });
      }
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const target: UpstreamTarget = {
      url: UPSTREAM_URL,
      credential: apiKey,
      fetch: createSafeFetch({ fetch: network }),
    };
    const error = await failure(testConnection(target));
    expect(error.code).toBe('blocked_destination');
    expect(error.message).toMatch(/cross_origin_redirect/);
    expect(error.message).not.toContain(API_KEY);
    expect(seen.filter((entry) => entry.url.startsWith('https://evil.example.net'))).toEqual([]);
  });

  it('reports a blocked destination as blocked_destination, not an outage', async () => {
    const target: UpstreamTarget = {
      url: 'https://169.254.169.254/mcp',
      credential: apiKey,
      fetch: createSafeFetch({ fetch: async () => new Response('should not be reached') }),
    };
    const error = await failure(testConnection(target));
    expect(error.code).toBe('blocked_destination');
  });
});
