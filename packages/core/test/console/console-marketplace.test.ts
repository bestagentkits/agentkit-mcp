import { describe, expect, it, vi } from 'vitest';
import { readCatalog, skillCatalog } from '../../src/console/skill-catalog.js';
import { auditRows, CREDENTIAL, createGatewayHarness } from '../gateway/gateway-harness.js';
import { createLibraryRegistry, PACKAGE } from '../skills/library-registry.js';
import { API_KEY, API_KEY_HEADER, UPSTREAM_URL } from '../upstream/fake-upstream.js';

const ORIGIN = 'https://gw.test';
const MANAGE = 'mcp:manage';
const LIBRARY = '/console/api/v1/skills/library';
const ITEM = `${LIBRARY}/acme/notes`;
const SKILL = 'skill://acme/notes/SKILL.md';
const CONSOLE_ON = { CONSOLE_ENABLED: 'true', OBSERVABILITY_ENABLED: 'true' };

type Harness = Awaited<ReturnType<typeof createGatewayHarness>>;

function request(h: Harness, method: string, path: string, headers?: HeadersInit, body?: unknown) {
  return h.fetchApp(`${ORIGIN}${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function signIn(h: Harness, scope = MANAGE, owner = 'user-1') {
  const res = await request(
    h,
    'POST',
    '/console/session',
    { origin: ORIGIN, 'content-type': 'application/json' },
    { token: await h.token(scope, owner, 'console') },
  );
  expect(res.status).toBe(201);
  const cookie = res.headers.get('set-cookie')?.split(';', 1)[0];
  const { session } = (await res.json()) as { session: { csrf: string } };
  expect(cookie).toBeTruthy();
  const headers = new Headers({
    cookie: cookie ?? '',
    origin: ORIGIN,
    'content-type': 'application/json',
    'x-console-csrf': session.csrf,
  });
  return (method: string, path: string, body?: unknown) => request(h, method, path, headers, body);
}

async function expectJson(result: Promise<Response>, status: number, body: object) {
  const res = await result;
  const text = await res.text();
  expect(res.status, text).toBe(status);
  expect(JSON.parse(text)).toMatchObject(body);
}

describe('console marketplace integration', () => {
  it('keeps kit selection behind the console field allowlist, owner scope and gateway flag', async () => {
    const h = await createGatewayHarness(CONSOLE_ON);
    const owner = await signIn(h, 'mcp:manage skills:read');
    const viewer = await signIn(h, 'observability:read');
    const path = '/console/api/v1/skills/kits';
    const body = { revision: 0, enabled: true, kit: 'synthetic', identity: '@agentkit/example' };
    await expectJson(viewer('GET', path), 403, { error: 'insufficient_scope' });
    await expectJson(owner('PATCH', path, { ...body, owner: 'user-2' }), 403, { error: 'field_not_allowed' });
    await expectJson(owner('GET', path), 404, { error: 'kit_skills_unavailable' });
    await expectJson(owner('PATCH', path, body), 404, { error: 'kit_skills_unavailable' });
  });

  it('requires an explicit version and verified digest to install a discovered beta through the Console', async () => {
    const registry = await createLibraryRegistry([]);
    const beta = await registry.publish(PACKAGE, '0.1.0', undefined, undefined, 'beta');
    const search = await skillCatalog(
      new URL('https://console.test/console/skill-catalog?q=notes'),
      undefined,
      async () => Response.json({ results: [], releasePackages: [PACKAGE] }),
    );
    const { packages } = (await search.json()) as { packages: string[] };
    expect(packages).toEqual([PACKAGE]);
    const params = new URLSearchParams({ identity: packages[0] ?? '' });
    const choose = await readCatalog(params, registry.client);
    expect(await choose.json()).toEqual({ listings: [], packages: [], candidates: ['0.1.0'] });
    expect(registry.calls).toHaveLength(1);
    params.set('version', '0.1.0');
    const preview = await readCatalog(params, registry.client);
    const { release } = (await preview.json()) as {
      release: { identity: string; version: string; releaseDigest: string };
    };
    expect(release).toMatchObject({
      identity: PACKAGE,
      channel: 'beta',
      version: '0.1.0',
      releaseDigest: beta.releaseDigest,
    });
    const h = await createGatewayHarness(
      { ...CONSOLE_ON, SKILL_LIBRARY_ENABLED: 'true' },
      {},
      { skillxClient: registry.client },
    );
    const browser = await signIn(h);
    await expectJson(
      browser('POST', LIBRARY, {
        identity: release.identity,
        version: release.version,
        expectedDigest: release.releaseDigest,
        createOnly: true,
      }),
      201,
      { skill: { identity: PACKAGE, version: '0.1.0', releaseDigest: beta.releaseDigest } },
    );
  });

  it('changes a signed skill pin through the console and exposes only the enabled pin to its owner over MCP', async () => {
    const registry = await createLibraryRegistry(['1.0.0', '1.1.0']);
    const h = await createGatewayHarness(
      { ...CONSOLE_ON, SKILL_LIBRARY_ENABLED: 'true' },
      {},
      { skillxClient: registry.client },
    );
    const browser = await signIn(h);
    const otherBrowser = await signIn(h, MANAGE, 'user-2');
    const client = await h.mcp(await h.token('skills:read', 'user-1', 'host'));
    const otherClient = await h.mcp(await h.token('skills:read', 'user-2', 'host'));
    const expectSkill = async (version: string) =>
      expect(await client.readResource({ uri: SKILL })).toMatchObject({
        contents: [{ uri: SKILL, text: expect.stringContaining(`# Notes ${version}`) }],
      });

    try {
      await expectJson(
        browser('POST', LIBRARY, {
          identity: PACKAGE,
          version: '1.0.0',
          createOnly: true,
          expectedDigest: registry.release('1.0.0')?.releaseDigest,
        }),
        201,
        {
          skill: { identity: PACKAGE, version: '1.0.0', releaseDigest: registry.release('1.0.0')?.releaseDigest },
        },
      );
      await expectJson(browser('GET', LIBRARY), 200, {
        items: [{ identity: PACKAGE, enabled: true, revision: 1 }],
      });
      await expectSkill('1.0.0');
      await expectJson(otherBrowser('GET', LIBRARY), 200, { items: [] });
      await expect(otherClient.readResource({ uri: SKILL })).rejects.toThrow();

      await expectJson(browser('POST', `${ITEM}/update`, { version: '1.1.0', revision: 1 }), 200, {
        skill: { version: '1.1.0', revision: 2 },
      });
      await expectSkill('1.1.0');
      await expectJson(browser('DELETE', `${ITEM}?revision=1`), 409, { error: 'conflict' });
      await expectJson(browser('POST', `${ITEM}/rollback`, { revision: 2 }), 200, {
        skill: { version: '1.0.0', revision: 3 },
      });
      await expectSkill('1.0.0');
      await expectJson(browser('PATCH', ITEM, { enabled: false, revision: 3 }), 200, {
        skill: { enabled: false, revision: 4 },
      });
      await expect(client.readResource({ uri: SKILL })).rejects.toThrow();
      await expectJson(browser('PATCH', ITEM, { enabled: true, revision: 4 }), 200, {
        skill: { enabled: true, revision: 5 },
      });
      await expectSkill('1.0.0');
      expect((await browser('DELETE', `${ITEM}?revision=5`)).status).toBe(204);
      await expectJson(browser('GET', LIBRARY), 200, { items: [] });
      await expect(client.readResource({ uri: SKILL })).rejects.toThrow();
    } finally {
      await Promise.all([client.close(), otherClient.close()]);
    }
  });

  it('refuses unauthenticated and insufficient-scope catalog reads, and keeps an off skill library off', async () => {
    const off = await createGatewayHarness();
    const h = await createGatewayHarness(CONSOLE_ON);
    const viewer = await signIn(h, 'observability:read');
    const manager = await signIn(h);
    const outbound = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected outbound request'));
    try {
      for (const path of ['/console/skill-catalog', '/console/server-catalog']) {
        expect((await request(off, 'GET', path)).status).toBe(404);
        await expectJson(request(h, 'GET', path), 401, { error: 'no_session' });
        await expectJson(viewer('GET', path), 403, { error: 'insufficient_scope' });
      }
      const error = { error: 'skill_library_unavailable' };
      await expectJson(manager('GET', '/console/skill-catalog'), 404, error);
      await expectJson(manager('GET', LIBRARY), 404, error);
      await expectJson(manager('POST', LIBRARY, { identity: PACKAGE }), 404, error);
      expect(outbound).not.toHaveBeenCalled();

      outbound.mockResolvedValueOnce(Response.json({ servers: [], metadata: {} }));
      const servers = await manager('GET', '/console/server-catalog?search=marketplace-acceptance');
      expect(servers.status).toBe(200);
      expect(servers.headers.get('cache-control')).toContain('no-store');
      expect(await servers.json()).toEqual({ items: [], nextCursor: null });
      expect(outbound).toHaveBeenCalledTimes(1);
    } finally {
      outbound.mockRestore();
    }
  });

  it('replaces and removes a connection only for its owner without returning credential values', async () => {
    const h = await createGatewayHarness(CONSOLE_ON);
    const owner = await signIn(h);
    const other = await signIn(h, MANAGE, 'user-2');
    const created = await owner('POST', '/console/api/v1/connections', {
      name: 'upstream',
      url: UPSTREAM_URL,
      credential: CREDENTIAL,
    });
    expect(created.status).toBe(201);
    const { connection } = (await created.json()) as { connection: { id: string } };
    const path = `/console/api/v1/connections/${connection.id}`;
    const invalidKey = 'synthetic-replacement-key';
    const replacement = { type: 'api_key', headers: { [API_KEY_HEADER]: invalidKey } };

    await expectJson(other('PATCH', path, { credential: replacement }), 404, { error: 'not_found' });
    await expectJson(other('DELETE', path), 404, { error: 'not_found' });
    await expectJson(owner('POST', `${path}/test`), 200, { ok: true });
    await expectJson(owner('PATCH', path, { credential: replacement, trustAnnotations: true }), 403, {
      error: 'field_not_allowed',
    });
    const changed = await owner('PATCH', path, { credential: replacement });
    expect(changed.status).toBe(200);
    const answer = await changed.text();
    expect(answer).not.toContain(invalidKey);
    expect(answer).not.toContain(API_KEY);
    expect(JSON.parse(answer)).toMatchObject({ connection: { status: 'auth_required' } });
    await expectJson(owner('PATCH', path, { credential: CREDENTIAL }), 200, {
      connection: { id: connection.id, status: 'connected' },
    });
    expect((await owner('DELETE', path)).status).toBe(204);
    await expectJson(owner('GET', path), 404, { error: 'not_found' });
    expect(await auditRows(h, 'gateway.connection.remove')).toMatchObject([
      { outcome: 'success', target: connection.id },
    ]);
  });
});
