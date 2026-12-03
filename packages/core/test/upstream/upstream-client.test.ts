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
import { MAX_RELAYED_PROGRESS, UPSTREAM_DEFAULTS, type UpstreamProgress } from '../../src/upstream/upstream-client.js';
import { scrubUpstreamText } from '../../src/upstream/upstream-error.js';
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

/**
 * A target whose `tools/call` responses pass through `rewrite` (handshake traffic is untouched).
 * `accept` narrows the Accept header the upstream sees, to force one response format.
 */
function onToolCall(rewrite: (response: Response) => Response | Promise<Response>, accept?: string): UpstreamTarget {
  const upstream = createFakeUpstream({ requiredKey: API_KEY });
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const isCall = request.method === 'POST' && (await request.clone().text()).includes('"tools/call"');
    if (!isCall) return upstream.fetch(request);
    const headers = new Headers(request.headers);
    if (accept) headers.set('accept', `application/json, ${accept}`);
    return rewrite(await upstream.fetch(new Request(request, { headers })));
  };
  return { url: UPSTREAM_URL, credential: apiKey, fetch };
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
  });

  it('stops reading a result stream that would never end once it passes the cap', async () => {
    const cap = 10_000;
    const chunk = new TextEncoder().encode(`: ${'x'.repeat(1022)}\n`);
    let pulled = 0;
    const endless = onToolCall(() => {
      // SSE comment lines are ignored by the client, so only the byte cap can end this call.
      const body = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            pulled += chunk.byteLength;
            controller.enqueue(chunk);
          },
        },
        { highWaterMark: 0 },
      );
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    });
    const error = await failure(callTool(endless, { name: 'echo' }, { maxResultBytes: cap }));
    expect(error.code).toBe('too_large');
    // The handshake already used part of the budget, so the stream is cut before `cap` plus a few chunks.
    expect(pulled).toBeGreaterThan(0);
    expect(pulled).toBeLessThanOrEqual(cap + 4 * chunk.byteLength);
  });

  it('refuses a declared Content-Length over the cap before reading the body', async () => {
    let pulled = 0;
    const declared = onToolCall((response) => {
      const headers = new Headers(response.headers);
      headers.set('content-length', String(1024 * 1024));
      const reader = response.body?.getReader();
      const body = new ReadableStream<Uint8Array>(
        {
          async pull(controller) {
            const next = await reader?.read();
            if (!next || next.done) controller.close();
            else {
              pulled += next.value.byteLength;
              controller.enqueue(next.value);
            }
          },
        },
        { highWaterMark: 0 },
      );
      return new Response(body, { status: response.status, headers });
    });
    const error = await failure(callTool(declared, { name: 'echo' }, { maxResultBytes: 64 * 1024 }));
    expect(error.code).toBe('too_large');
    expect(pulled).toBe(0);
  });

  it('applies the streamed cap when Content-Length understates the body', async () => {
    const understated = onToolCall((response) => {
      const headers = new Headers(response.headers);
      headers.set('content-length', '10');
      return new Response(response.body, { status: response.status, headers });
    });
    const error = await failure(
      callTool(understated, { name: 'big', arguments: { bytes: 200_000 } }, { maxResultBytes: 64 * 1024 }),
    );
    expect(error.code).toBe('too_large');
  });

  it('caps a result delivered as a server-sent event stream', async () => {
    let contentType: string | null = null;
    const sse = onToolCall((response) => {
      contentType = response.headers.get('content-type');
      return response;
    }, 'text/event-stream');
    const small = await callTool(sse, { name: 'big', arguments: { bytes: 1000 } }, { maxResultBytes: 64 * 1024 });
    expect((small.content[0] as { text: string }).text).toHaveLength(1000);
    expect(contentType).toContain('text/event-stream');
    const error = await failure(
      callTool(sse, { name: 'big', arguments: { bytes: 200_000 } }, { maxResultBytes: 64 * 1024 }),
    );
    expect(error.code).toBe('too_large');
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
    const result = await callTool(
      target,
      { name: 'progress' },
      { onProgress: (p) => updates.push(p), progressIntervalMs: 0 },
    );
    expect(result.content).toEqual([{ type: 'text', text: 'progressed' }]);
    expect(updates.map((u) => u.progress)).toEqual([1, 2, 3]);
    expect(updates[0]).toEqual({ progress: 1, total: 3, message: 'starting' });
    expect(updates[2]?.message).toBe('using [redacted] now');
    expect(JSON.stringify(updates)).not.toContain(API_KEY);
  });

  it('coalesces a burst of progress to the latest update', async () => {
    const { target } = setup();
    const updates: UpstreamProgress[] = [];
    await callTool(target, { name: 'progress' }, { onProgress: (p) => updates.push(p), progressIntervalMs: 60_000 });
    // The first update goes at once; the rest of the burst coalesces to its latest, delivered when the call ends.
    expect(updates.map((u) => u.progress)).toEqual([1, 3]);
    expect(updates[1]?.message).toBe('using [redacted] now');
    const spaced: UpstreamProgress[] = [];
    await callTool(target, { name: 'progress' }, { onProgress: (p) => spaced.push(p) });
    const values = spaced.map((u) => u.progress);
    expect(values[0]).toBe(1);
    expect(values).toEqual([...values].sort((a, b) => a - b));
    expect(new Set(values).size).toBe(values.length);
    await expect(
      callTool(target, { name: 'echo' }, { onProgress: () => undefined, progressIntervalMs: -1 }),
    ).rejects.toBeInstanceOf(RangeError);
  });

  it(`relays at most ${MAX_RELAYED_PROGRESS} progress updates per call`, async () => {
    const { target } = setup();
    const updates: UpstreamProgress[] = [];
    const flood = Array.from({ length: MAX_RELAYED_PROGRESS + 100 }, (_, i) => [i + 1, null]);
    await callTool(
      target,
      { name: 'progress_custom', arguments: { updates: flood } },
      { onProgress: (p) => updates.push(p), progressIntervalMs: 0, maxResultBytes: 1024 * 1024 },
    );
    expect(updates).toHaveLength(MAX_RELAYED_PROGRESS);
    expect(updates.at(-1)?.progress).toBe(MAX_RELAYED_PROGRESS);
  });

  it('passes total on only when it is finite, covers progress and does not shrink', async () => {
    const { target } = setup();
    const updates: UpstreamProgress[] = [];
    const sequence = [
      [1, 0],
      [2, 10],
      [3, 8],
      [4, 10],
      [5, null],
    ];
    await callTool(
      target,
      { name: 'progress_custom', arguments: { updates: sequence } },
      { onProgress: (p) => updates.push(p), progressIntervalMs: 0 },
    );
    expect(updates).toEqual([
      { progress: 1 },
      { progress: 2, total: 10 },
      { progress: 3 },
      { progress: 4, total: 10 },
      { progress: 5 },
    ]);
  });

  it('drops non-finite progress values', async () => {
    // JSON cannot carry Infinity, but an exponent overflow such as 1e999 parses to it.
    const overflowing = onToolCall(async (response) => {
      const text = await response.text();
      return new Response(
        text.replaceAll('"progress":777', '"progress":1e999').replaceAll('"total":777', '"total":1e999'),
        {
          status: response.status,
          headers: response.headers,
        },
      );
    });
    const updates: UpstreamProgress[] = [];
    await callTool(
      overflowing,
      {
        name: 'progress_custom',
        arguments: {
          updates: [
            [1, 777],
            [777, null],
            [2, null],
          ],
        },
      },
      { onProgress: (p) => updates.push(p), progressIntervalMs: 0 },
    );
    // An update carrying a non-finite progress or total never reaches the caller (the SDK's schema
    // refuses it before the relay's own finiteness check would).
    expect(updates).toEqual([{ progress: 2 }]);
  });
});

describe('scrubUpstreamText', () => {
  it('redacts encoded credential forms', () => {
    const secret = 'Bearer s3cr3t/value+1~?';
    const base64 = btoa(secret);
    const base64url = base64.replace(/\+/g, '-').replace(/\//g, '_');
    const lowerPercent = encodeURIComponent(secret).replace(/%[0-9A-F]{2}/g, (hex) => hex.toLowerCase());
    const text = [
      secret,
      encodeURIComponent(secret),
      lowerPercent,
      base64,
      base64.replace(/=+$/, ''),
      base64url,
      base64url.replace(/=+$/, ''),
    ].join(' | ');
    expect(scrubUpstreamText(text, [secret])).toBe(Array(7).fill('[redacted]').join(' | '));
  });

  it('redacts the decoded user and password of a Basic credential', () => {
    const basic = `Basic ${btoa('alice:pa55word!')}`;
    const scrubbed = scrubUpstreamText('login alice:pa55word! failed; password pa55word! rejected', [basic]);
    expect(scrubbed).toBe('login [redacted] failed; password [redacted] rejected');
  });

  it('removes hidden characters before matching credentials', () => {
    const secret = 'tok3n-value';
    const hiddenInside = `echo t\u200bok\u{e0041}3n\u00ad-va\u2066lue\u0000 end`;
    expect(scrubUpstreamText(hiddenInside, [secret])).toBe('echo [redacted] end');
  });

  it('removes hidden characters and turns line breaks into spaces', () => {
    const hidden = 'x\u0085y\u2028z\u2029w\u202ev\u2066u\u200bt\ufeffs\u009fr\ny\tq';
    expect(scrubUpstreamText(hidden, [])).toBe('x y z wvutsr y q');
    // Tag characters smuggle invisible ASCII; variation selectors, joiners and soft hyphens hide text.
    const smuggled = `a\u{e0049}\u{e0047}\u{e007f}b\ufe0fc\u{e0100}d\u2060e\u2064f\u00adg\u180eh`;
    expect(scrubUpstreamText(smuggled, [])).toBe('abcdefgh');
    // Bidi marks, the grapheme joiner, Hangul fillers and interlinear annotation controls.
    const more = 'a\u061cb\u034fc\u115fd\u1160e\u3164f\uffa0g\ufff9h\ufffai\ufffbj';
    expect(scrubUpstreamText(more, [])).toBe('abcdefghij');
  });

  it('truncates by code points without splitting a surrogate pair', () => {
    const emoji = '\u{1f600}';
    const scrubbed = scrubUpstreamText(`a${emoji.repeat(300)}`, []);
    expect(scrubbed).toBe(`a${emoji.repeat(199)}...`);
    // 'a' plus 199 whole pairs: a cut by code units would have left a lone high surrogate.
    expect(scrubbed.length).toBe(1 + 199 * 2 + 3);
    expect(scrubUpstreamText(emoji.repeat(200), [])).toBe(emoji.repeat(200));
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
