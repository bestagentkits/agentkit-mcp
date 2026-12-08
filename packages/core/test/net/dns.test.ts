import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDohResolver, SafeFetchError } from '../../src/net/index.js';

function dohAnswer(status: number, answers: { type: number; data: string }[] = []) {
  return Response.json({ Status: status, Answer: answers });
}

function stubDoh(byType: Record<string, () => Response | Promise<Response>>) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    expect(url.origin + url.pathname).toBe('https://cloudflare-dns.com/dns-query');
    expect(new Headers(init?.headers).get('accept')).toBe('application/dns-json');
    // Workers refuse `redirect: 'error'` without a compatibility flag; redirects are refused as non-ok answers.
    expect(init?.redirect).toBe('manual');
    const handler = byType[url.searchParams.get('type') ?? ''];
    if (!handler) throw new Error('unexpected type');
    return handler();
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('createDohResolver', () => {
  it('returns A and AAAA addresses and skips CNAME entries', async () => {
    const fetch = stubDoh({
      A: () =>
        dohAnswer(0, [
          { type: 5, data: 'alias.example.' },
          { type: 1, data: '93.184.215.14' },
        ]),
      AAAA: () => dohAnswer(0, [{ type: 28, data: '2606:2800:21f:cb07:6820:80da:af6b:8b2c' }]),
    });
    const resolve = createDohResolver({ fetch });
    await expect(resolve('example.com')).resolves.toEqual(['93.184.215.14', '2606:2800:21f:cb07:6820:80da:af6b:8b2c']);
    expect(new URL(String(fetch.mock.calls[0]?.[0])).searchParams.get('name')).toBe('example.com');
  });

  it('uses the global fetch by default', async () => {
    const fetch = stubDoh({ A: () => dohAnswer(0, [{ type: 1, data: '1.1.1.1' }]), AAAA: () => dohAnswer(0) });
    vi.stubGlobal('fetch', fetch);
    await expect(createDohResolver()('one.example')).resolves.toEqual(['1.1.1.1']);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('treats NXDOMAIN as no addresses', async () => {
    const resolve = createDohResolver({ fetch: stubDoh({ A: () => dohAnswer(3), AAAA: () => dohAnswer(3) }) });
    await expect(resolve('missing.example')).resolves.toEqual([]);
  });

  it.each([
    ['SERVFAIL', () => dohAnswer(2)],
    ['HTTP error', () => new Response('nope', { status: 502 })],
    ['redirect', () => new Response(null, { status: 302, headers: { location: 'https://elsewhere.example/' } })],
    // An opaque redirect (status 0, as browser-style runtimes answer `manual`) is not ok either.
    ['opaque redirect', () => Response.error()],
    ['non-JSON body', () => new Response('<html>')],
    ['malformed A record', () => dohAnswer(0, [{ type: 1, data: '999.1.1.1' }])],
    ['network error', () => Promise.reject(new TypeError('fetch failed'))],
  ])('fails with dns_failed on %s', async (_label, a) => {
    const resolve = createDohResolver({ fetch: stubDoh({ A: a, AAAA: () => dohAnswer(0) }) });
    const error = await resolve('x.example').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SafeFetchError);
    expect((error as SafeFetchError).code).toBe('dns_failed');
  });

  it('times out with dns_failed', async () => {
    const hang = vi.fn(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        }),
    );
    const resolve = createDohResolver({ fetch: hang, timeoutMs: 10 });
    await expect(resolve('slow.example')).rejects.toMatchObject({ code: 'dns_failed' });
  });

  it('rejects a non-positive timeout', () => {
    expect(() => createDohResolver({ timeoutMs: 0 })).toThrow(RangeError);
  });
});
