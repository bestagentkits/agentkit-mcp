import { type JsonObject, SkillxClient, sha256Hex, treeDigest } from '../../src/skillx/index.js';
import { createTestSigner, fixtureTrust, json, stubFetch } from '../skillx/fixture-helpers.js';

export const PACKAGE = '@acme/notes';
const encoder = new TextEncoder();

interface FakeRelease {
  channel: string;
  version: string;
  releaseDigest: string;
  document: string;
  files: Map<string, Uint8Array>;
}

/**
 * A stub SkillX registry serving signed releases of {@link PACKAGE} (and any other package added),
 * signed by a throwaway key the returned client trusts. `offline` makes every request fail like an
 * unreachable registry, `hang` makes every request wait until the client gives up on it, and a
 * release whose digest is in `quarantined` is served with the quarantine header; `calls` records
 * each request.
 */
export async function createLibraryRegistry(versions: readonly string[] = ['1.0.0', '1.1.0', '1.2.0', '1.3.0']) {
  const signer = await createTestSigner();
  const releases = new Map<string, FakeRelease>();
  const state = { offline: false, hang: false, quarantined: new Set<string>() };

  /** `content` names the version the files describe, so two releases can carry identical files. */
  async function publish(
    identity: string,
    version: string,
    content = version,
    name = identity.split('/')[1] ?? '',
    channel = 'stable',
  ): Promise<FakeRelease> {
    const slug = identity.split('/')[1] ?? '';
    const contents: Record<string, Uint8Array> = {
      'SKILL.md': encoder.encode(`---\nname: ${name}\ndescription: Notes skill ${content}.\n---\n# Notes ${content}\n`),
      'references/guide.md': encoder.encode(`Guide for ${content}\n`),
    };
    const files = await Promise.all(
      Object.entries(contents).map(async ([path, bytes]) => ({
        path,
        mode: '100644',
        sha256: await sha256Hex(bytes),
        size: bytes.length,
      })),
    );
    files.sort((a, b) => (a.path < b.path ? -1 : 1));
    const releaseDigest = await treeDigest(files);
    const manifest = {
      schemaVersion: 'skillx.release/v1',
      identity,
      version,
      channel,
      kind: 'skill',
      releaseDigest,
      artifactDigest: `sha256:${'c'.repeat(64)}`,
      artifactSize: 1024,
      files,
      fileCount: files.length,
      treeSize: files.reduce((n, f) => n + f.size, 0),
      publisher: { handle: identity.slice(1).split('/')[0] ?? '', verifiedBy: 'github' },
      sourceProvenance: {
        repo: `https://github.com/acme/${slug}`,
        commit: '0123456789abcdef0123456789abcdef01234567',
        path: `skills/${slug}`,
      },
      declaredScripts: [],
      createdAt: '2026-11-01T00:00:00Z',
      signatureAlgorithm: 'ed25519',
    } as unknown as JsonObject;
    const release = {
      channel,
      version,
      releaseDigest,
      document: await signer.sign(manifest),
      files: new Map(Object.entries(contents)),
    };
    releases.set(`${identity}@${version}`, release);
    return release;
  }

  for (const version of versions) await publish(PACKAGE, version);

  const hanging: (() => void)[] = [];
  /** End the hang: every waiting request fails like a dropped connection. */
  const unhang = () => {
    state.hang = false;
    for (const fail of hanging.splice(0)) fail();
  };
  const quarantineHeaders = (release: FakeRelease): Record<string, string> =>
    state.quarantined.has(release.releaseDigest) ? { 'x-skillx-release-state': 'quarantined' } : {};

  const stub = stubFetch(async (url, init) => {
    if (state.hang) {
      return new Promise<Response>((_, reject) => {
        const signal = init?.signal;
        if (signal?.aborted) reject(signal.reason);
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        hanging.push(() => reject(new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } })));
      });
    }
    if (state.offline) throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
    const path = decodeURIComponent(url.pathname);
    if (path === '/api/v1/keys') return json({ algorithm: 'ed25519', active: [signer.keyId], revoked: [] });
    const list = /^\/api\/v1\/packages\/(@[^/]+\/[^/]+)\/releases$/.exec(path);
    if (list) {
      const identity = list[1] ?? '';
      const items = [...releases.entries()]
        .filter(([key]) => key.startsWith(`${identity}@`))
        .map(([, { version, channel }]) => ({ version, channel, state: 'published' }));
      if (items.length === 0) return json({ error: { code: 'not_found', message: 'Not found' } }, 404);
      return json({ identity, releases: items });
    }
    const one = /^\/api\/v1\/packages\/(@[^/]+\/[^/]+)\/releases\/([^/]+)$/.exec(path);
    if (one) {
      const release = releases.get(`${one[1]}@${one[2]}`);
      return release
        ? new Response(release.document, { headers: quarantineHeaders(release) })
        : json({ error: { code: 'not_found', message: 'Not found' } }, 404);
    }
    const byDigest = /^\/api\/v1\/releases\/(sha256:[0-9a-f]{64})\/(manifest|files\/(.+))$/s.exec(path);
    if (byDigest) {
      const version = url.searchParams.get('version');
      const release = [...releases.values()].find((r) => r.releaseDigest === byDigest[1] && r.version === version);
      if (release && byDigest[2] === 'manifest') {
        return new Response(release.document, { headers: quarantineHeaders(release) });
      }
      const bytes = byDigest[3] ? release?.files.get(byDigest[3]) : undefined;
      if (bytes) return new Response(bytes.slice());
    }
    return json({ error: { code: 'not_found', message: 'Not found' } }, 404);
  });

  const client = new SkillxClient({
    fetch: stub.fetch,
    trust: fixtureTrust([], { [signer.keyId]: signer.publicKey }),
    sleep: async () => {},
  });

  return {
    client,
    calls: stub.calls,
    state,
    unhang,
    publish,
    release: (version: string, identity = PACKAGE) => releases.get(`${identity}@${version}`),
  };
}
