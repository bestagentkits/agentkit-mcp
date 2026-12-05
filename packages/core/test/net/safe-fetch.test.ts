import { StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSafeFetch, SafeFetchError, type SafeFetchErrorCode } from '../../src/net/index.js';

type Handler = (url: string, init: RequestInit) => Response | Promise<Response>;

let handler: Handler;
const upstream = vi.fn((input: RequestInfo | URL, init?: RequestInit) => handler(String(input), init ?? {}));

beforeEach(() => {
  handler = () => {
    throw new Error('no handler');
  };
  upstream.mockClear();
  vi.stubGlobal('fetch', upstream);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function redirect(location: string, status = 302) {
  return new Response(null, { status, headers: { location } });
}

async function failure(promise: Promise<unknown>): Promise<SafeFetchError> {
  const error = await promise.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(SafeFetchError);
  return error as SafeFetchError;
}

async function expectCode(promise: Promise<unknown>, code: SafeFetchErrorCode) {
  expect((await failure(promise)).code).toBe(code);
}

function chunks(parts: string[], { close = true } = {}) {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const part of parts) controller.enqueue(encoder.encode(part));
      if (close) controller.close();
    },
  });
}

describe('createSafeFetch destination checks', () => {
  it('validates before any network call and uses manual redirects', async () => {
    const safeFetch = createSafeFetch();
    await expectCode(safeFetch('https://169.254.169.254/latest/meta-data/'), 'blocked_destination');
    await expectCode(safeFetch('http://example.com/'), 'insecure_scheme');
    expect(upstream).not.toHaveBeenCalled();

    handler = () => new Response('ok');
    const res = await safeFetch(new URL('https://example.com/mcp'), { method: 'POST', body: '{}' });
    expect(await res.text()).toBe('ok');
    expect(upstream.mock.calls[0]?.[1]).toMatchObject({ method: 'POST', redirect: 'manual' });
  });

  it('accepts a Request input and preserves method, headers and body', async () => {
    handler = async (_url, init) => {
      expect(new Headers(init.headers).get('x-test')).toBe('1');
      return new Response(await new Response(init.body).text());
    };
    const req = new Request('https://example.com/echo', { method: 'PUT', headers: { 'x-test': '1' }, body: 'hi' });
    expect(await (await createSafeFetch()(req)).text()).toBe('hi');
  });

  it('runs the DNS check through the configured resolver', async () => {
    const safeFetch = createSafeFetch({ resolver: async () => ['127.0.0.1'] });
    await expectCode(safeFetch('https://rebind.example/'), 'blocked_destination');
    expect(upstream).not.toHaveBeenCalled();
  });
});

describe('createSafeFetch redirects', () => {
  it('follows same-origin and uncredentialed cross-origin redirects, re-validating each hop', async () => {
    handler = (url) => {
      if (url === 'https://a.example/1') return redirect('/2');
      if (url === 'https://a.example/2') return redirect('https://b.example/3', 307);
      return new Response(`final ${url}`);
    };
    const res = await createSafeFetch()('https://a.example/1', {
      headers: { accept: 'application/json', 'mcp-protocol-version': '2026-07-28', 'content-type': 'application/json' },
    });
    expect(await res.text()).toBe('final https://b.example/3');
    expect(res.url).toBe('https://b.example/3');
    expect(res.redirected).toBe(true);
  });

  it('reports a direct answer as not redirected, with or without a body', async () => {
    for (const body of ['ok', null]) {
      handler = () => new Response(body, { status: body === null ? 204 : 200 });
      expect((await createSafeFetch()('https://a.example/')).redirected).toBe(false);
    }
    handler = (url) => (url === 'https://a.example/1' ? redirect('/2') : new Response(null, { status: 204 }));
    expect((await createSafeFetch()('https://a.example/1')).redirected).toBe(true);
  });

  it('refuses a redirect to a blocked or insecure destination', async () => {
    handler = () => redirect('https://169.254.169.254/latest/meta-data/');
    await expectCode(createSafeFetch()('https://a.example/'), 'blocked_destination');
    handler = () => redirect('http://a.example/');
    await expectCode(createSafeFetch()('https://a.example/'), 'insecure_scheme');
    handler = () => redirect('https://mcp.agentkit.best/mcp');
    await expectCode(createSafeFetch()('https://a.example/'), 'blocked_destination');
  });

  it('re-runs DNS on each hop', async () => {
    const resolver = vi.fn(async (host: string) => (host === 'evil.example' ? ['10.0.0.1'] : ['93.184.215.14']));
    handler = () => redirect('https://evil.example/');
    await expectCode(createSafeFetch({ resolver })('https://a.example/'), 'blocked_destination');
    expect(resolver).toHaveBeenCalledTimes(2);
  });

  it('enforces the redirect limit', async () => {
    let n = 0;
    handler = () => redirect(`/hop${++n}`);
    await expectCode(createSafeFetch()('https://a.example/'), 'too_many_redirects');
    expect(upstream).toHaveBeenCalledTimes(4);
    await expectCode(createSafeFetch({ maxRedirects: 0 })('https://a.example/'), 'too_many_redirects');
  });

  it.each([
    ['Authorization', { authorization: 'Bearer secret-token' }, {}],
    ['Cookie', { cookie: 'sid=1' }, {}],
    ['a policy credential header', { 'x-api-key': 'k' }, { credentialHeaders: ['X-API-Key'] }],
    ['an unlisted custom header', { 'x-api-key': 'k' }, {}],
    ['an Mcp-Session-Id', { 'mcp-session-id': 's' }, {}],
    [
      'an allowlisted header the policy marks as a credential',
      { 'user-agent': 'k' },
      { credentialHeaders: ['User-Agent'] },
    ],
  ])('refuses a cross-origin redirect when the request carries %s', async (_label, headers, policy) => {
    handler = () => redirect('https://b.example/steal?token=abc');
    const error = await failure(createSafeFetch(policy)('https://a.example/', { headers }));
    expect(error.code).toBe('cross_origin_redirect');
    expect(error.message).not.toMatch(/secret-token|token=|abc|steal/);
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it('keeps credentials on same-origin redirects', async () => {
    handler = (url, init) => {
      if (url.endsWith('/start')) return redirect('/next', 308);
      return new Response(new Headers(init.headers).get('authorization'));
    };
    const res = await createSafeFetch()('https://a.example/start', { headers: { authorization: 'Bearer t' } });
    expect(await res.text()).toBe('Bearer t');
  });

  it('turns POST into GET without a body on 303 and resends the body on 307', async () => {
    const seen: [string, string | undefined, string | null][] = [];
    handler = async (url, init) => {
      seen.push([url, init.method, init.body ? await new Response(init.body).text() : null]);
      if (url.endsWith('/a')) return redirect('/b', 307);
      if (url.endsWith('/b')) return redirect('/c', 303);
      return new Response('done');
    };
    await createSafeFetch()('https://x.example/a', { method: 'POST', body: 'payload' });
    expect(seen).toEqual([
      ['https://x.example/a', 'POST', 'payload'],
      ['https://x.example/b', 'POST', 'payload'],
      ['https://x.example/c', 'GET', null],
    ]);
  });

  it('returns a 3xx without Location as-is', async () => {
    handler = () => new Response(null, { status: 302 });
    expect((await createSafeFetch()('https://a.example/')).status).toBe(302);
  });
});

describe('createSafeFetch response size', () => {
  it('rejects an oversized Content-Length up front', async () => {
    handler = () => new Response('x', { headers: { 'content-length': '1000' } });
    await expectCode(createSafeFetch({ maxResponseBytes: 100 })('https://a.example/'), 'response_too_large');
  });

  it('errors the stream once the counted bytes pass the cap', async () => {
    handler = () => new Response(chunks(['12345', '67890', 'abcde']));
    const res = await createSafeFetch({ maxResponseBytes: 12 })('https://a.example/');
    await expectCode(res.text(), 'response_too_large');
  });

  it('allows a body exactly at the cap', async () => {
    handler = () => new Response(chunks(['12345', '67890']));
    expect(await (await createSafeFetch({ maxResponseBytes: 10 })('https://a.example/')).text()).toBe('1234567890');
  });

  it('streams SSE chunks before the upstream body ends', async () => {
    let push: ((s: string) => void) | undefined;
    const encoder = new TextEncoder();
    handler = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            push = (s) => controller.enqueue(encoder.encode(s));
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      );
    const res = await createSafeFetch()('https://a.example/sse');
    expect(res.headers.get('content-type')).toBe('text/event-stream');
    const reader = res.body?.getReader();
    push?.('data: one\n\n');
    expect(new TextDecoder().decode((await reader?.read())?.value)).toBe('data: one\n\n');
    push?.('data: two\n\n');
    expect(new TextDecoder().decode((await reader?.read())?.value)).toBe('data: two\n\n');
    await reader?.cancel();
  });
});

describe('createSafeFetch timeouts and abort', () => {
  function hangUntilAbort(_url: string, init: RequestInit) {
    return new Promise<Response>((_resolve, reject) => {
      if (init.signal?.aborted) reject(new DOMException('aborted', 'AbortError'));
      init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    });
  }

  it('times out a hanging request', async () => {
    handler = hangUntilAbort;
    await expectCode(createSafeFetch({ timeoutMs: 20 })('https://a.example/'), 'timeout');
  });

  it('times out a stalled body after headers arrived', async () => {
    handler = () => new Response(chunks(['data: a\n\n'], { close: false }));
    const res = await createSafeFetch({ timeoutMs: 30 })('https://a.example/');
    await expectCode(res.text(), 'timeout');
  });

  it('propagates a caller abort as the caller reason, not a timeout', async () => {
    handler = hangUntilAbort;
    const controller = new AbortController();
    const pending = createSafeFetch({ timeoutMs: 5000 })('https://a.example/', { signal: controller.signal });
    controller.abort();
    const error = await pending.catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(SafeFetchError);
    expect((error as Error).name).toBe('AbortError');
  });

  it('validates limits at construction', () => {
    expect(() => createSafeFetch({ timeoutMs: 0 })).toThrow(RangeError);
    expect(() => createSafeFetch({ maxResponseBytes: -1 })).toThrow(RangeError);
    expect(() => createSafeFetch({ maxRedirects: Number.NaN })).toThrow(RangeError);
  });
});

describe('MCP SDK compatibility', () => {
  it('is accepted as the fetch option of StreamableHTTPClientTransport and used for requests', async () => {
    handler = () => Response.json({ jsonrpc: '2.0', id: 1, result: {} }, { headers: { 'mcp-session-id': 's1' } });
    const transport = new StreamableHTTPClientTransport(new URL('https://upstream.example/mcp'), {
      fetch: createSafeFetch(),
    });
    const messages: unknown[] = [];
    transport.onmessage = (message) => messages.push(message);
    await transport.start();
    await transport.send({ jsonrpc: '2.0', id: 1, method: 'ping' });
    expect(upstream).toHaveBeenCalledTimes(1);
    expect(upstream.mock.calls[0]?.[1]).toMatchObject({ method: 'POST', redirect: 'manual' });
    expect(messages).toEqual([{ jsonrpc: '2.0', id: 1, result: {} }]);
    await transport.close();
  });

  it('surfaces a blocked upstream URL through the transport', async () => {
    const transport = new StreamableHTTPClientTransport(new URL('https://127.0.0.1/mcp'), { fetch: createSafeFetch() });
    transport.onerror = () => undefined;
    await transport.start();
    await expect(transport.send({ jsonrpc: '2.0', id: 1, method: 'ping' })).rejects.toBeDefined();
    expect(upstream).not.toHaveBeenCalled();
    await transport.close();
  });
});
