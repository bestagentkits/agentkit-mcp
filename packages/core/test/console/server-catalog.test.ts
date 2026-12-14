import { afterEach, describe, expect, it, vi } from 'vitest';
import { serverCatalog } from '../../src/console/server-catalog.js';

const query = (search: string) => new URL(`https://gateway.test/console/server-catalog?${search}`);
const entry = (status = 'active') => ({
  server: {
    name: 'com.example/notes',
    websiteUrl: 'https://notes.test/docs',
    version: '1.2.0',
    description: 'Read notes',
    remotes: [
      {
        type: 'streamable-http',
        url: 'https://notes.test/mcp',
        headers: [
          { name: 'Authorization', isRequired: true, value: 'do-not-share' },
          { name: 'Optional', isRequired: false, value: 'do-not-share' },
        ],
      },
      { type: 'streamable-http', url: 'https://notes.test/mcp' },
      { type: 'streamable-http', url: 'https://notes.test/{user}' },
      { type: 'streamable-http', url: 'https://notes.test/mcp?token=do-not-share' },
      { type: 'streamable-http', url: 'https://user:do-not-share@notes.test/mcp' },
      { type: 'streamable-http', url: 'http://notes.test/mcp' },
      { type: 'sse', url: 'https://notes.test/events' },
    ],
    packages: [{ identifier: 'unused', runtimeArguments: ['do-not-share'] }],
  },
  _meta: { 'io.modelcontextprotocol.registry/official': { status } },
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('console registry projection', () => {
  it('uses a fixed registry, forwards only public search controls and caches only the public result briefly', async () => {
    vi.useFakeTimers();
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      Response.json({
        servers: [entry(), entry('deprecated')],
        metadata: { nextCursor: 'com.example/notes:1.2.0' },
      }),
    );
    const request = query('search=notes&cursor=a%2Fb%3A1&url=https://other.test&token=do-not-share');
    const response = await serverCatalog(request);
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(fetch).toHaveBeenCalledWith(
      'https://registry.modelcontextprotocol.io/v0.1/servers?version=latest&limit=24&search=notes&cursor=a%2Fb%3A1',
      expect.objectContaining({
        credentials: 'omit',
        redirect: 'manual',
        headers: { Accept: 'application/json' },
        signal: expect.any(AbortSignal),
      }),
    );
    expect(await response.json()).toEqual({
      items: [
        {
          name: 'com.example/notes',
          title: 'notes',
          version: '1.2.0',
          description: 'Read notes',
          endpoints: ['https://notes.test/mcp'],
          publisher: 'com.example',
          website: 'https://notes.test/docs',
          requiredHeaders: { 'https://notes.test/mcp': ['Authorization'] },
          requiresSetup: true,
          sse: true,
          packaged: true,
        },
      ],
      nextCursor: 'com.example/notes:1.2.0',
    });
    await serverCatalog(request);
    expect(fetch).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(61_000);
    await serverCatalog(request);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('keeps endpoint header names separate and rejects transport-owned names and unsafe publisher links', async () => {
    const server = entry();
    server.server.websiteUrl = 'https://notes.test/docs?key=do-not-share';
    const remote = (name: string, headers: string[]) => ({
      type: 'streamable-http',
      url: `https://notes.test/${name}`,
      headers: headers.map((header) => ({ name: header, isRequired: true, value: 'do-not-share' })),
    });
    server.server.remotes = [
      remote('multi', ['Authorization', 'X-Team', 'x-team']),
      remote('single', ['X-Key']),
      remote('reserved', ['Host']),
      remote('malformed', ['Bad Header']),
    ];
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({ servers: [server], metadata: {} }));
    const response = await serverCatalog(query('search=headers'));
    const body = await response.json();
    expect(body.items[0]).toMatchObject({
      website: null,
      requiresSetup: true,
      endpoints: ['https://notes.test/multi', 'https://notes.test/single'],
      requiredHeaders: {
        'https://notes.test/multi': ['Authorization', 'x-team'],
        'https://notes.test/single': ['X-Key'],
      },
    });
    expect(JSON.stringify(body)).not.toContain('do-not-share');
  });

  it('rejects short searches, URLs and overlong cursors without contacting the registry', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch');
    for (const invalid of ['search=ab', 'search=https://notes.test', `cursor=${'a'.repeat(513)}`]) {
      expect((await serverCatalog(query(invalid))).status).toBe(400);
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it('redacts errors and lets a later attempt recover from an outage, malformed page or oversized body', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce(new Error('private detail'))
      .mockResolvedValueOnce(new Response('private detail', { status: 429 }))
      .mockResolvedValueOnce(Response.json({ servers: 'invalid' }))
      .mockResolvedValueOnce(new Response('a'.repeat(1024 * 1024 + 1)))
      .mockResolvedValueOnce(Response.json({ servers: [], metadata: {} }));
    const request = query('search=recover');
    for (let i = 0; i < 4; i++) {
      const response = await serverCatalog(request);
      expect(response.status).toBe(502);
      expect(await response.text()).not.toContain('private detail');
    }
    expect(await (await serverCatalog(request)).json()).toEqual({ items: [], nextCursor: null });
  });
});
