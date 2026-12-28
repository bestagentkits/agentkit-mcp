import { afterEach, describe, expect, it, vi } from 'vitest';
import { createGitHubDelivery } from '../src/client.js';
import { GitHubDelivery } from '../src/delivery.js';
import { GitHub } from '../src/github.js';
import { CloneTargetSchema, Failure, type GitHubDeliveryRpc } from '../src/protocol.js';
import { APP_ID, INSTALLATION, REPOSITORY_ID } from './support/fake-github.js';
import { deliverable, PKCS1, PKCS8, start } from './support/fixture.js';

const target = { installationId: INSTALLATION, repositoryId: REPOSITORY_ID };
afterEach(() => vi.restoreAllMocks());

describe('the clone token', () => {
  it('reads the content of one repository and nothing else', async () => {
    const { github } = start();
    const client = new GitHub({ appId: APP_ID, privateKey: PKCS1 }, github.send);
    const token = await client.cloneToken(target);
    expect(github.issuedTokens).toEqual([
      { value: token, repositories: REPOSITORY_ID, permissions: { contents: 'read' } },
    ]);
    expect(await client.cloneToken(target)).toBe(token);
    expect(github.issuedTokens).toHaveLength(1);
  });

  it.each([{ installed: false }, { suspended: true }, { selected: false }, { permissions: {} }])(
    'checks current access before restoring with a cached token, including %j',
    async (changed) => {
      const { github } = start();
      const client = new GitHub({ appId: APP_ID, privateKey: PKCS1 }, github.send);
      await client.cloneToken(target);
      expect(await client.mayRestore(target, 'Acme/Shop')).toBe(true);
      expect(await client.mayRestore(target, 'acme/moved')).toBe(false);
      Object.assign(github, changed);
      expect(await client.mayRestore(target, 'acme/shop')).toBe(false);
      expect(github.issuedTokens.map(({ permissions }) => permissions)).toEqual([{ contents: 'read' }]);
    },
  );

  it('is replaced before it ends', async () => {
    const { github } = start();
    const client = new GitHub({ appId: APP_ID, privateKey: PKCS1 }, github.send);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const token = await client.cloneToken(target);
      vi.advanceTimersByTime(56 * 60_000);
      expect(await client.cloneToken(target)).not.toBe(token);
    } finally {
      vi.useRealTimers();
    }
  });

  it('is refused without access, also for an installation or a repository that somebody made up', async () => {
    for (const state of [{ installed: false }, { selected: false }, { suspended: true }, { permissions: {} }]) {
      const { github } = start();
      Object.assign(github, state);
      const client = new GitHub({ appId: APP_ID, privateKey: PKCS1 }, github.send);
      await expect(client.cloneToken(target)).rejects.toBeInstanceOf(Failure);
    }
    await expect(new GitHub(null).cloneToken(target)).rejects.toBeInstanceOf(Failure);
    const { github } = start();
    const client = new GitHub({ appId: APP_ID, privateKey: PKCS1 }, github.send);
    await expect(client.cloneToken({ ...target, repositoryId: 5 })).rejects.toBeInstanceOf(Failure);
    await expect(client.cloneToken({ ...target, installationId: 78 })).rejects.toBeInstanceOf(Failure);
    expect(github.issuedTokens).toEqual([]);
  });

  it('needs both ids; a name is not enough', () => {
    expect(CloneTargetSchema.safeParse(target).success).toBe(true);
    for (const wrong of [
      { repositoryId: REPOSITORY_ID, repository: 'acme/shop' },
      { installationId: INSTALLATION, repository: 'acme/shop' },
      { ...target, repository: 'acme/shop' },
    ]) {
      expect(CloneTargetSchema.safeParse(wrong).success).toBe(false);
    }
  });

  it('fails instead of cloning without a token when GitHub is down', async () => {
    const { github } = start();
    github.fault = () => 'dropped';
    const client = new GitHub({ appId: APP_ID, privateKey: PKCS1 }, github.send);
    await expect(client.cloneToken(target)).rejects.toThrow('GitHub did not answer as expected');
  });
});

describe('the App key', () => {
  const question = { installationId: INSTALLATION, repository: 'acme/shop', issue: null, baseBranch: null };

  it.each([
    ['as GitHub offers it', PKCS1],
    ['converted to PKCS#8', PKCS8],
    ['on one line', PKCS1.replaceAll('\n', '\\n')],
  ])('works %s', async (_, privateKey) => {
    const { github } = start();
    const delivery = new GitHubDelivery(new GitHub({ appId: APP_ID, privateKey }, github.send));
    expect(await delivery.resolve(question)).toMatchObject({ ok: true, issue: null });
  });

  it('is reported as missing or wrong without quoting it', async () => {
    const { github } = start();
    for (const app of [null, { appId: APP_ID, privateKey: 'not-a-key' }, { appId: '1', privateKey: PKCS1 }]) {
      const result = await new GitHubDelivery(new GitHub(app, github.send)).resolve(question);
      expect(result).toMatchObject({ ok: false, reason: 'not_configured', error: { code: 'credential_missing' } });
      expect(JSON.stringify(result)).not.toContain('not-a-key');
    }
  });
});

describe('secrecy', () => {
  it('never logs or returns a token, the key or text from GitHub', async () => {
    const logged: unknown[] = [];
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, method).mockImplementation((...args) => void logged.push(args));
    }
    const { github, delivery, request } = start();
    const wanted = deliverable(request({ 'a.txt': 'a\n' }));
    const results: unknown[] = [];
    const bodies = [{ message: 'private detail' }, 'private detail', [], null];
    for (const status of [200, 201, 400, 401, 403, 404, 409, 422, 429, 500, 302]) {
      for (const body of bodies) {
        const from = github.requests.length + 5;
        github.fault = (_, index) => (index >= from ? () => Response.json(body, { status }) : undefined);
        results.push(await delivery().deliver(wanted));
      }
    }
    const seen = JSON.stringify([results, logged]);
    expect(results.every((result) => (result as { ok: boolean }).ok === false)).toBe(true);
    expect(seen).not.toContain('private detail');
    expect(seen).not.toContain('PRIVATE KEY');
    for (const { value } of github.issuedTokens) expect(seen).not.toContain(value);
    expect(github.pulls).toEqual([]);
  });
});

describe('the client', () => {
  it('turns a lost binding into a failure, unknown only for a delivery', async () => {
    const lost = () => Promise.reject(new Error('Network connection lost'));
    const service: GitHubDeliveryRpc = {
      readPinned: lost,
      resolve: lost,
      deliver: lost,
      update: lost,
      reconcile: lost,
      inspect: lost,
    };
    const client = createGitHubDelivery(service);
    const { request } = start();
    const wanted = deliverable(request({ 'a.txt': 'a\n' }));
    expect(
      await client.readPinned({ installationId: wanted.installationId, target: wanted.target, path: 'a.txt' }),
    ).toMatchObject({ ok: false, reason: 'unavailable', offerPatch: false });
    expect(await client.deliver(wanted, () => true)).toMatchObject({ ok: false, reason: 'outcome_unknown' });
    expect(await client.reconcile(wanted)).toMatchObject({ ok: false, reason: 'unavailable' });
  });
});
