import { afterEach, describe, expect, it, vi } from 'vitest';
import { readCatalog, skillCatalog } from '../../src/console/skill-catalog.js';
import { createLibraryRegistry, PACKAGE } from '../skills/library-registry.js';

afterEach(() => vi.unstubAllGlobals());

describe('Console SkillX discovery', () => {
  it('discovers bounded public packages and legacy listings in one anonymous keyword request', async () => {
    const names = Array.from({ length: 12 }, (_, i) => `@acme/notes-${i}`);
    const request = vi.fn(async (_url: string, _init: RequestInit) =>
      Response.json({
        results: [{ slug: 'notes', author: 'acme', isPaid: true }],
        releasePackages: [
          null,
          2,
          {},
          '../invalid',
          '@agentkit/kit',
          '@acme/ak-kit',
          '@Acme/notes',
          PACKAGE,
          PACKAGE,
          ...names,
        ],
      }),
    );
    const result = await skillCatalog(
      new URL('https://console.test/console/skill-catalog?q=notes'),
      undefined,
      request,
    );
    expect(await result.json()).toMatchObject({
      listings: [expect.not.objectContaining({ identity: expect.anything() })],
      packages: [PACKAGE, ...names.slice(0, 9)],
    });
    expect(request).toHaveBeenCalledTimes(1);
    const [url, init] = request.mock.calls[0] ?? [];
    expect(url).toBe('https://skillx.sh/api/search?q=notes&limit=10&include_releases=1');
    expect(new Headers(init?.headers).has('authorization')).toBe(false);
  });

  it.each([undefined, 'invalid'])('retains listings when the optional package field is %s', async (releasePackages) => {
    const url = new URL('https://console.test/console/skill-catalog?q=notes');
    const response = await skillCatalog(url, undefined, async () =>
      Response.json({ results: [{ slug: 'notes' }], releasePackages }),
    );
    expect(await response.json()).toMatchObject({ listings: [{ slug: 'notes', installable: false }], packages: [] });
  });

  it('reports an offline keyword index without attempting individual package requests', async () => {
    const request = vi.fn(async () => {
      throw new TypeError('offline');
    });
    const response = await skillCatalog(
      new URL('https://console.test/console/skill-catalog?q=notes'),
      undefined,
      request,
    );
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({ error: 'registry_unavailable' });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('selects a promoted stable release whose signed manifest retains its original beta channel', async () => {
    const registry = await createLibraryRegistry([]);
    const promoted = await registry.publish(PACKAGE, '0.1.0', undefined, undefined, 'beta');
    promoted.channel = 'stable';
    const response = await readCatalog(new URLSearchParams({ identity: PACKAGE }), registry.client);
    expect(await response.json()).toMatchObject({
      release: { identity: PACKAGE, version: '0.1.0', releaseDigest: promoted.releaseDigest },
    });
  });

  it('verifies the selected signed release independently of the advisory index and previews only the validated skill document', async () => {
    const registry = await createLibraryRegistry();
    const params = new URLSearchParams({ identity: PACKAGE });
    const latest = await readCatalog(params, registry.client);
    expect(latest.headers.get('cache-control')).toContain('no-store');
    expect(await latest.json()).toMatchObject({
      release: {
        identity: PACKAGE,
        version: '1.3.0',
        fileCount: 2,
        preview: expect.stringContaining('# Notes 1.3.0'),
        releaseDigest: registry.release('1.3.0')?.releaseDigest,
      },
    });
    params.set('version', '1.0.0');
    const exact = await readCatalog(params, registry.client);
    const body = (await exact.json()) as { release: Record<string, unknown> };
    expect(body.release.version).toBe('1.0.0');
    expect(body.release).not.toHaveProperty('document');
    expect(body.release).not.toHaveProperty('files');
    const release = registry.release('1.0.0');
    if (!release) throw new Error('missing test release');
    release.document = release.document.replace('github', 'gitlab');
    expect((await readCatalog(params, registry.client)).status).toBe(422);
  });

  it('refuses reserved kits and invalid queries locally, and reports outages separately', async () => {
    const registry = await createLibraryRegistry();
    expect((await readCatalog(new URLSearchParams({ identity: '@agentkit/kit' }), registry.client)).status).toBe(403);
    expect((await readCatalog(new URLSearchParams({ q: 'arbitrary?$' }), registry.client)).status).toBe(400);
    expect(registry.calls).toHaveLength(0);
    registry.state.offline = true;
    expect((await readCatalog(new URLSearchParams({ identity: PACKAGE }), registry.client)).status).toBe(502);
  });

  it('only projects canonical public package names from anonymous MCP discovery', async () => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
      Response.json({
        result: {
          skills: [PACKAGE, '@agentkit/kit', '../invalid'].map((name) => ({
            _meta: { 'sh.skillx/release': { package: name } },
          })),
          nextCursor: 'page2',
        },
      }),
    );
    vi.stubGlobal('fetch', fetch);
    const response = await skillCatalog(
      new URL('https://console.test/console/skill-catalog?cursor=page1'),
      'https://registry.example.com',
    );
    expect(await response.json()).toEqual({ listings: [], packages: [PACKAGE], nextCursor: 'page2' });
    const [url, init] = fetch.mock.calls[0] ?? [];
    expect(url).toBe('https://registry.example.com/api/mcp');
    expect(init?.redirect).toBe('manual');
    expect(new Headers(init?.headers).has('authorization')).toBe(false);
    expect(JSON.parse(String(init?.body))).toMatchObject({ method: 'skills/list', params: { cursor: 'page1' } });
  });

  it('keeps the Worker fetch receiver and rejects redirects on both reads', async () => {
    const request = vi.fn(function (this: unknown) {
      return Promise.resolve(Response.redirect('https://other.example.com'));
    });
    vi.stubGlobal('fetch', request);
    const response = await skillCatalog(new URL('https://console.test/console/skill-catalog'));
    expect(response.status).not.toBe(200);
    expect(request).toHaveBeenCalledTimes(2);
    for (const receiver of request.mock.contexts) expect(receiver).toBe(globalThis);
    expect(request).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining('/api/search'),
      expect.objectContaining({ redirect: 'manual' }),
    );
  });

  it('offers an explicit public beta only for the default registry and relevant searches', async () => {
    vi.stubGlobal('fetch', async () => Response.json({ results: [] }));
    const url = new URL('https://console.test/console/skill-catalog?q=plan');
    expect(await (await skillCatalog(url)).json()).toMatchObject({
      starter: { identity: '@bestagentkits/plan', version: '0.1.0' },
    });
    expect(await (await skillCatalog(url, 'https://registry.example.com')).json()).not.toHaveProperty('starter');
    url.searchParams.set('q', 'css');
    expect(await (await skillCatalog(url)).json()).not.toHaveProperty('starter');
  });

  it('keeps the starter link available when keyword search is offline', async () => {
    vi.stubGlobal('fetch', async () => {
      throw new TypeError('offline');
    });
    const response = await skillCatalog(new URL('https://console.test/console/skill-catalog?q=plan'));
    expect(await response.json()).toMatchObject({
      starter: { identity: '@bestagentkits/plan' },
      searchUnavailable: true,
      listings: [],
    });
  });

  it('falls back to anonymous listings without inventing a package from author and slug', async () => {
    vi.stubGlobal('fetch', async (url: string) =>
      url.endsWith('/api/mcp')
        ? new Response(null, { status: 404 })
        : Response.json({ results: [{ author: 'acme', slug: 'notes', isPaid: true, content: 'omitted' }] }),
    );
    const response = await skillCatalog(new URL('https://console.test/console/skill-catalog'));
    const result = (await response.json()) as { listings: Record<string, unknown>[] };
    expect(result).toMatchObject({ browseUnavailable: true, listings: [{ paid: true, installable: false }] });
    expect(result.listings[0]).not.toHaveProperty('identity');
    expect(result.listings[0]).not.toHaveProperty('content');
  });
});
