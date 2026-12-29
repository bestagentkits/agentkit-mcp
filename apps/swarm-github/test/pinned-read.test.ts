import { describe, expect, it } from 'vitest';
import { GitHubDelivery } from '../src/delivery.js';
import { blobSha } from '../src/git-objects.js';
import { GitHub } from '../src/github.js';
import type { ReadPinnedRequest } from '../src/protocol.js';
import { INSTALLATION, REPOSITORY_ID } from './support/fake-github.js';
import { start } from './support/fixture.js';

function question({ name, baseSha }: { name: string; baseSha: string }, path = 'src/total.ts'): ReadPinnedRequest {
  return {
    installationId: INSTALLATION,
    target: {
      provider: 'github',
      repositoryId: REPOSITORY_ID,
      repository: name,
      issue: 12,
      baseBranch: 'main',
      baseSha,
    },
    path,
  };
}

describe('pinned repository reads', () => {
  it('screens the entire blob before paging the immutable source', async () => {
    const { github, delivery } = start({
      text: '🧰' + 'a'.repeat(50000),
      binary: Buffer.concat([Buffer.alloc(60000, 65), Buffer.of(0)]),
    });
    const req = { ...question(github, 'text'), range: { offset: 1, items: 3 } };
    const page = await delivery().readPinned(req);
    expect(page).toMatchObject({
      ok: true,
      page: { start: 0, next: 16000, truncated: true },
      text: '🧰' + 'a'.repeat(15998),
    });
    expect(await delivery().readPinned({ ...req, path: 'binary' })).toMatchObject({
      ok: false,
      reason: 'invalid_request',
    });
    expect(await delivery().readPinned({ ...req, range: { offset: 0, items: 4 } })).toMatchObject({
      ok: false,
      reason: 'invalid_request',
    });
  });
  it('reads the exact commit through a token restricted to the one repository and contents:read', async () => {
    const { github, delivery } = start();
    const request = question(github, './src/a b/é.txt');
    github.advanceBase('src/a b/é.txt');
    expect(await delivery().readPinned(request)).toEqual({ ok: true, text: 'one\ntwo\nthree' });
    expect(github.issuedTokens.map(({ repositories, permissions }) => ({ repositories, permissions }))).toEqual([
      { repositories: REPOSITORY_ID, permissions: { contents: 'read' } },
    ]);
    expect(github.requests).toContain(`GET /git/commits/${request.target.baseSha}`);
    expect(github.requests.filter((request) => !request.startsWith('GET '))).toEqual([
      `POST /app/installations/${INSTALLATION}/access_tokens`,
    ]);
  });

  it('checks the installation again, even when the read token is cached', async () => {
    const { github, delivery } = start();
    const client = delivery();
    const request = question(github);
    expect((await client.readPinned(request)).ok).toBe(true);
    github.suspended = true;
    github.requests.length = 0;
    expect(await client.readPinned(request)).toMatchObject({
      ok: false,
      reason: 'installation_suspended',
      offerPatch: false,
    });
    expect(github.requests).toEqual([`GET /app/installations/${INSTALLATION}`]);
  });

  it('rejects a changed repository name, a different ID, and a commit that is gone', async () => {
    const { github, delivery } = start();
    const client = delivery();
    const request = question(github);
    for (const change of [{ repositoryId: REPOSITORY_ID + 1 }, { repository: 'acme/other' }]) {
      expect(await client.readPinned({ ...request, target: { ...request.target, ...change } })).toMatchObject({
        ok: false,
        reason: 'repository_not_selected',
      });
    }
    expect(github.requests.some((path) => path.includes('/git/'))).toBe(false);
    expect(
      await client.readPinned({ ...request, target: { ...request.target, baseSha: '0'.repeat(40) } }),
    ).toMatchObject({ ok: false, reason: 'base_missing' });
  });

  it('rejects invalid paths before any network access', async () => {
    const { github, delivery } = start();
    const client = delivery();
    for (const path of [
      '/etc/passwd',
      '../file',
      'a/../file',
      'a//file',
      'a\\file',
      './.GiT/config',
      'a\0b',
      `${'a/'.repeat(33)}file`,
    ]) {
      expect(await client.readPinned(question(github, path))).toMatchObject({ ok: false, reason: 'invalid_request' });
    }
    expect(github.requests).toEqual([]);
  });

  it('does not resolve symlinks or return non-text files and credentials', async () => {
    const { github, delivery } = start({
      link: '->README.md',
      alias: '->src',
      binary: Buffer.of(0, 65),
      broken: Buffer.of(255),
      sensitive: ['ghp', 'x'.repeat(40)].join('_'),
    });
    const client = delivery();
    for (const path of ['link', 'alias/total.ts', 'binary', 'broken', 'src']) {
      expect(await client.readPinned(question(github, path))).toMatchObject({ ok: false, reason: 'invalid_request' });
    }
    expect(await client.readPinned(question(github, 'sensitive'))).toMatchObject({ ok: false, reason: 'secret_found' });
    expect(await client.readPinned(question(github, 'missing'))).toMatchObject({ ok: false, reason: 'file_missing' });
  });

  it('does not release a substituted blob or trust a partial tree', async () => {
    const { github, delivery } = start();
    const client = delivery();
    github.fault = (path) => (path.startsWith('GET /git/blobs/') ? () => new Response('different') : undefined);
    expect(await client.readPinned(question(github))).toMatchObject({ ok: false, reason: 'unavailable' });
    github.fault = (path) =>
      path.startsWith('GET /git/trees/')
        ? () =>
            Response.json({
              sha: path.split('/').at(-1),
              truncated: true,
              tree: [],
            })
        : undefined;
    expect(await client.readPinned(question(github))).toMatchObject({ ok: false, reason: 'unavailable' });
  });

  it('uses only anonymous requests for public targets and requires matching public metadata', async () => {
    const name = 'acme/shop';
    const sha = 'a'.repeat(40);
    const tree = 'b'.repeat(40);
    const bytes = new TextEncoder().encode('public content');
    const file = await blobSha(bytes);
    const request = { ...question({ name, baseSha: sha }, 'file'), installationId: null };
    const requests: Request[] = [];
    const metadata = { id: REPOSITORY_ID, private: false, full_name: name };
    const api = new GitHub(null, async (req) => {
      requests.push(req);
      const path = new URL(req.url).pathname;
      if (path === `/repos/${name}`) return Response.json(metadata);
      if (path === `/repos/${name}/git/commits/${sha}`) return Response.json({ sha, tree: { sha: tree } });
      if (path === `/repos/${name}/git/trees/${tree}`)
        return Response.json({
          sha: tree,
          truncated: false,
          tree: [{ path: 'file', mode: '100644', type: 'blob', sha: file }],
        });
      if (path === `/repos/${name}/git/blobs/${file}`) return new Response(bytes);
      return new Response(null, { status: 404 });
    });
    const client = new GitHubDelivery(api);
    expect(await client.readPinned(request)).toEqual({ ok: true, text: 'public content' });
    metadata.private = true;
    expect(await client.readPinned(request)).toMatchObject({ ok: false, reason: 'repository_unavailable' });
    metadata.private = false;
    metadata.id++;
    expect(await client.readPinned(request)).toMatchObject({ ok: false, reason: 'repository_unavailable' });
    expect(requests).toHaveLength(6);
    expect(
      requests.every((req) => req.method === 'GET' && !req.headers.has('authorization') && req.redirect === 'manual'),
    ).toBe(true);
  });
});
