import { describe, expect, it } from 'vitest';
import { normalizeBaseUrl, SkillxClient, SkillxError, SkillxVerifyError } from '../../src/skillx/index.js';
import { base64ToBytes, fixtureTrust, json, KEYS_OK, type Route, stubFetch, TEST_TOKEN } from './fixture-helpers.js';
import v1 from './fixtures/release-manifest-v1.json' with { type: 'json' };

const valid = v1.valid[0];
if (!valid) throw new Error('fixture has no valid manifest');
const IDENTITY = valid.manifest.identity;
const DIGEST = valid.manifest.releaseDigest;
const skillMd = base64ToBytes(valid.fileContentsBase64['SKILL.md']);

function client(route: Route, extra: Partial<ConstructorParameters<typeof SkillxClient>[0]> = {}) {
  const stub = stubFetch((url) => (url.pathname === '/api/v1/keys' ? json(KEYS_OK) : route(url)));
  const c = new SkillxClient({ fetch: stub.fetch, trust: fixtureTrust(), sleep: async () => {}, ...extra });
  return { client: c, calls: stub.calls };
}

const manifestRoute: Route = (url) =>
  url.pathname.endsWith('/manifest') || url.pathname.endsWith('/releases/1.2.0')
    ? new Response(valid.document)
    : json({ error: { code: 'not_found' } }, 404);

async function failure(promise: Promise<unknown>): Promise<SkillxError> {
  const err = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  if (!(err instanceof SkillxError)) throw new Error(`expected a SkillxError, got ${String(err)}`);
  return err;
}

describe('SkillX base URL', () => {
  it('defaults to skillx.sh and accepts a configured https origin', () => {
    expect(new SkillxClient({ fetch: async () => new Response() }).host).toBe('skillx.sh');
    expect(normalizeBaseUrl('https://registry.example.com').host).toBe('registry.example.com');
  });

  it.each([
    'http://skillx.sh',
    'https://user:pw@skillx.sh',
    'https://skillx.sh/api',
    'https://skillx.sh/?x=1',
    'https://127.0.0.1',
    'https://[fd00::5]',
    'https://localhost',
    'https://registry',
    'https://skillx.internal',
    'https://registry.corp.internal.',
    'https://nas.home.arpa',
    'https://printer.local',
    'not a url',
  ])('refuses %s', (base) => {
    expect(() => normalizeBaseUrl(base)).toThrow(SkillxError);
  });
});

describe('SkillX manifest reads', () => {
  it('verifies a manifest by version and by digest, sending the token only as a bearer header', async () => {
    const { client: c, calls } = client(manifestRoute, { token: () => TEST_TOKEN });
    const byVersion = await c.getManifest({ identity: IDENTITY, version: '1.2.0' });
    const byDigest = await c.getManifest({ identity: IDENTITY, version: '1.2.0', digest: DIGEST });
    expect(byVersion.value.releaseDigest).toBe(DIGEST);
    expect(byDigest.value.manifestDigest).toBe(byVersion.value.manifestDigest);
    expect(byVersion.warnings).toEqual([]);
    for (const call of calls) {
      expect(call.url).not.toContain(TEST_TOKEN);
      expect(call.authorization).toBe(`Bearer ${TEST_TOKEN}`);
    }
    expect(calls.filter((call) => call.url.endsWith('/keys'))).toHaveLength(1);
  });

  it('refuses reserved identities, bad selectors and unpinned locks before any request', async () => {
    const { client: c, calls } = client(manifestRoute);
    expect((await failure(c.getManifest({ identity: '@agentkit/plan', version: '1.0.0' }))).code).toBe(
      'identity.reserved_publisher',
    );
    expect((await failure(c.getManifest({ identity: IDENTITY, version: '01.2' }))).code).toBe('source.not_found');
    expect((await failure(c.getManifest({ identity: IDENTITY, version: '1.2.0', locked: true }))).code).toBe(
      'source.untrusted',
    );
    expect(calls).toHaveLength(0);
  });

  it('refuses a manifest served for another identity', async () => {
    const { client: c } = client(() => new Response(valid.document));
    const err = await failure(c.getManifest({ identity: '@publisher/other', version: '1.2.0' }));
    expect(err.code).toBe('source.untrusted');
  });

  it('learns revoked keys from /api/v1/keys and refuses manifests they signed', async () => {
    const revoked = { ...KEYS_OK, revoked: [v1.testKey.keyId] };
    const stub = stubFetch((url) => (url.pathname === '/api/v1/keys' ? json(revoked) : manifestRoute(url)));
    const c = new SkillxClient({ fetch: stub.fetch, trust: fixtureTrust() });
    const err = await failure(c.getManifest({ identity: IDENTITY, version: '1.2.0' }));
    expect(err).toBeInstanceOf(SkillxVerifyError);
    expect((err as SkillxVerifyError).reason).toBe('signature.revoked_key');
    expect(c.trust().revoked.has(v1.testKey.keyId)).toBe(true);
  });

  it('refuses repeated X-SkillX headers with differing values', async () => {
    const headers = new Headers();
    headers.append('X-SkillX-Version', '1.2.0');
    headers.append('X-SkillX-Version', '1.2.1');
    const { client: c } = client(() => new Response(valid.document, { headers }));
    expect((await failure(c.getManifest({ identity: IDENTITY, version: '1.2.0' }))).code).toBe('source.untrusted');
  });

  it('times out each attempt as offline, retries, and never retries a caller cancellation', async () => {
    const hang: Route = () => new Promise<Response>(() => {});
    const stub = stubFetch(hang);
    const slow = new SkillxClient({
      fetch: (input, init) =>
        new Promise((resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
          void stub.fetch(input, init).then(resolve);
        }),
      trust: fixtureTrust(),
      timeoutMs: 5,
      sleep: async () => {},
    });
    const err = await failure(slow.getManifest({ identity: IDENTITY, version: '1.2.0' }));
    expect(err.code).toBe('source.offline');
    expect(stub.calls.filter((c) => c.url.includes('/releases/'))).toHaveLength(3);
    const controller = new AbortController();
    controller.abort(new Error('caller cancelled'));
    await expect(slow.listReleases(IDENTITY, controller.signal)).rejects.toThrow('caller cancelled');
  });

  it('redacts the token from network error details', async () => {
    const c = new SkillxClient({
      fetch: async () => {
        throw new TypeError(`connect failed for ${TEST_TOKEN}`);
      },
      token: () => TEST_TOKEN,
      sleep: async () => {},
    });
    const err = await failure(c.listReleases(IDENTITY));
    expect(err.code).toBe('source.offline');
    expect(err.message).not.toContain(TEST_TOKEN);
  });
});

describe('SkillX file reads', () => {
  const fileRoute: Route = (url) => (url.pathname.includes('/files/') ? new Response(skillMd) : manifestRoute(url));

  it('returns verified bytes of a listed, readable file', async () => {
    const { client: c, calls } = client(fileRoute);
    const { value: release } = await c.getManifest({ identity: IDENTITY, version: '1.2.0' });
    const { value } = await c.readFile(release, 'SKILL.md');
    expect(value).toEqual(skillMd);
    expect(calls.at(-1)?.url).toBe(`https://skillx.sh/api/v1/releases/${DIGEST}/files/SKILL.md?version=1.2.0`);
  });

  it('refuses unlisted, script, executable and unsafe paths before any request', async () => {
    const { client: c, calls } = client(fileRoute);
    const { value: release } = await c.getManifest({ identity: IDENTITY, version: '1.2.0' });
    const before = calls.length;
    expect((await failure(c.readFile(release, 'missing.md'))).code).toBe('source.not_found');
    expect((await failure(c.readFile(release, 'scripts/check.sh'))).code).toBe('source.unsupported');
    expect((await failure(c.readFile(release, '../x'))).code).toBe('tree.unsafe_path');
    expect(calls).toHaveLength(before);
  });

  it('refuses bytes that differ from the manifest sha256 or size', async () => {
    for (const body of [new Uint8Array(skillMd.length), new Uint8Array(skillMd.length + 1)]) {
      const { client: c } = client((url) =>
        url.pathname.includes('/files/') ? new Response(body) : manifestRoute(url),
      );
      const { value: release } = await c.getManifest({ identity: IDENTITY, version: '1.2.0' });
      expect((await failure(c.readFile(release, 'SKILL.md'))).code).toBe('source.untrusted');
    }
  });

  it('refuses a body shorter than its declared length', async () => {
    const { client: c } = client((url) =>
      url.pathname.includes('/files/')
        ? new Response(skillMd.slice(0, 10), { headers: { 'content-length': String(skillMd.length) } })
        : manifestRoute(url),
    );
    const { value: release } = await c.getManifest({ identity: IDENTITY, version: '1.2.0' });
    expect((await failure(c.readFile(release, 'SKILL.md'))).code).toBe('source.untrusted');
  });
});

describe('SkillX version resolution', () => {
  const list = (releases: unknown[]) => client(() => json({ identity: IDENTITY, releases })).client;

  it('picks the highest published stable non-prerelease version regardless of list order', async () => {
    const c = list([
      { version: '1.2.5', channel: 'stable', state: 'published' },
      { version: '2.0.0', channel: 'stable', state: 'yanked' },
      { version: '1.10.0', channel: 'stable', state: 'published' },
      { version: '3.0.0-rc.1', channel: 'stable', state: 'published' },
      { version: '9.0.0', channel: 'beta', state: 'published' },
    ]);
    expect(await c.resolveLatestVersion(IDENTITY)).toBe('1.10.0');
  });

  it('answers no_stable_release with safe offers, and not_found without published entries', async () => {
    const err = await failure(
      list([
        { version: '0.1.0-beta.1', channel: 'beta', state: 'published' },
        { version: '0.2.0', channel: 'Evil\u001b[31m', state: 'published' },
      ]).resolveLatestVersion(IDENTITY),
    );
    expect(err.code).toBe('source.no_stable_release');
    expect(err.message).toContain('beta 0.1.0-beta.1');
    expect(err.message).not.toContain('Evil');
    const none = await failure(
      list([{ version: '1.0.0', channel: 'stable', state: 'yanked' }]).resolveLatestVersion(IDENTITY),
    );
    expect(none.code).toBe('source.not_found');
  });
});

describe('SkillX catalog search', () => {
  it('sends a keyword query anonymously and returns sanitized, untrusted hits', async () => {
    const { client: c, calls } = client(
      () =>
        json({
          results: [
            { slug: 'lint', name: 'Lint‮', identity: '@agentkit/lint', body: 'never decoded', is_paid: true },
            { slug: 'fmt', name: 'Format', identity: '@alice/fmt', isPaid: true, riskLabel: 'review' },
          ],
        }),
      { token: () => TEST_TOKEN },
    );
    const hits = await c.search('code review', 5);
    expect(calls[0]?.authorization).toBeNull();
    expect(calls[0]?.url).toBe('https://skillx.sh/api/search?q=code+review&limit=5');
    expect(hits[0]).toMatchObject({ slug: 'lint', name: 'Lint', paid: true, untrusted: true, installable: false });
    expect(hits[0]?.identity).toBeUndefined();
    expect(hits[1]).toMatchObject({ identity: '@alice/fmt', paid: true, riskLabel: 'review' });
    expect(JSON.stringify(hits)).not.toContain('never decoded');
  });

  it('refuses free text and out-of-range limits before a request', async () => {
    const { client: c, calls } = client(() => json({ results: [] }));
    await expect(c.search('My API_TOKEN is x', 5)).rejects.toThrow(SkillxError);
    await expect(c.search('review', 0)).rejects.toThrow(SkillxError);
    expect(calls).toHaveLength(0);
  });
});
