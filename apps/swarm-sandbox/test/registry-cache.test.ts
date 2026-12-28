import { expect, it, vi } from 'vitest';
import { registryRead } from '../src/registry-cache.js';

const url = 'https://registry.npmjs.org/test-fixture/-/test-fixture-1.2.3.tgz';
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
  expect(await (await registryRead(req, id, download, store)).text()).toBe('valid');
  expect(download.mock.calls[0]?.[0].headers.has('authorization')).toBe(false);
  expect(await (await registryRead(req, id, download, store)).text()).toBe('valid');
  expect(download).toHaveBeenCalledTimes(1);
  await registryRead(req, 'b'.repeat(64), download, store);
  expect(data.size).toBe(2);
  expect(download).toHaveBeenCalledTimes(2);
});
it('does not cache metadata, redirects, mutable results, partial requests, credentials or unknown partitions', async () => {
  const { data, store, download } = fixture();
  for (const address of [url + '?q=private', 'https://registry.npmjs.org/pkg', 'https://example.com/-/pkg.tgz'])
    await registryRead(new Request(address), id, download, store);
  await registryRead(new Request(url), undefined, download, store);
  await registryRead(new Request(url, { headers: { range: 'bytes=0-1' } }), id, download, store);
  for (const res of [
    Response.redirect('https://example.org/'),
    new Response('private', { headers: { 'content-length': '7', 'cache-control': 'private' } }),
    new Response('redirect', { headers: { 'content-length': '8', 'set-cookie': 'a=b' } }),
    new Response('unknown'),
  ]) {
    await registryRead(new Request(url), id, async () => res, store);
  }
  expect(data.size).toBe(0);
});
