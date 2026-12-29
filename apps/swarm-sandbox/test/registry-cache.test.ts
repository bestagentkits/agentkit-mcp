import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { registryRead } from '../src/registry-cache.js';

const url = 'https://registry.npmjs.org/test-fixture/-/test-fixture-1.2.3.tgz';
const pin = 'sha512-' + createHash('sha512').update('valid').digest('base64');
const id = 'a'.repeat(64);
function fixture() {
  const data = new Map<string, Response>();
  const store = async () => ({
    match: async (key: Request) => data.get(key.url)?.clone(),
    put: async (key: Request, v: Response) => {
      data.set(key.url, v);
    },
  });
  const download = vi.fn(async (_req: Request) => new Response('valid', { headers: { 'content-length': '5' } }));
  return { data, store, download };
}
it('only reuses bytes fetched by the broker inside one immutable scope', async () => {
  const { data, store, download } = fixture();
  const req = new Request(url, { headers: { authorization: 'private' } });
  expect(await (await registryRead(req, id, download, store, pin)).text()).toBe('valid');
  expect(download.mock.calls[0]?.[0].headers.has('authorization')).toBe(false);
  expect(await (await registryRead(req, id, download, store, pin)).text()).toBe('valid');
  expect(download).toHaveBeenCalledTimes(1);
  await registryRead(req, 'b'.repeat(64), download, store, pin);
  expect(data.size).toBe(2);
  expect(download).toHaveBeenCalledTimes(2);
});
it('does not cache metadata, redirects, mutable results, partial requests, credentials or unknown partitions', async () => {
  const { data, store, download } = fixture();
  for (const address of [url + '?q=private', 'https://registry.npmjs.org/pkg', 'https://example.com/-/pkg.tgz'])
    await registryRead(new Request(address), id, download, store, pin);
  await registryRead(new Request(url), undefined, download, store, pin);
  await registryRead(new Request(url, { headers: { range: 'bytes=0-1' } }), id, download, store, pin);
  for (const res of [
    Response.redirect('https://example.org/'),
    new Response('private', { headers: { 'content-length': '7', 'cache-control': 'private' } }),
    new Response('redirect', { headers: { 'content-length': '8', 'set-cookie': 'a=b' } }),
    new Response('unknown'),
  ]) {
    await registryRead(new Request(url), id, async () => res, store, pin);
  }
  expect(data.size).toBe(0);
});

it('drops corrupt cache entries, avoids caching on rollback and rejects oversized or unpinned data', async () => {
  const { data, store, download } = fixture();
  const req = new Request(url);
  await registryRead(req, id, download, store, pin);
  const [key] = data.keys();
  if (!key) throw new Error('Cache did not store a verified entry');
  data.set(key, new Response('bogus', { headers: { 'content-length': '5' } }));
  expect(await (await registryRead(req, id, download, store, pin)).text()).toBe('valid');
  expect(download).toHaveBeenCalledTimes(2);
  await registryRead(req, undefined, download, store, pin);
  await registryRead(req, id, download, store);
  expect(download).toHaveBeenCalledTimes(4);
  for (const size of [3, 5, 9, 3_000_000]) {
    const result = await registryRead(
      req,
      undefined,
      async () => new Response('bogus', { headers: { 'content-length': String(size) } }),
      store,
      pin,
    );
    expect(result.status).toBe(403);
  }
  expect(data.size).toBe(1);
});
