import { expect, test, vi } from 'vitest';
import { type EgressPolicy, forward } from '../src/egress.js';
import { deleteSnapshot } from '../src/native-snapshots.js';

const REPOSITORY = { repositoryId: 1, repository: 'example/fixture' };
const POLICY: EgressPolicy = { repository: { ...REPOSITORY, installationId: null }, packages: true };
const INSTALLED: EgressPolicy = { repository: { ...REPOSITORY, installationId: 501 }, packages: true };
const GIT = 'https://github.com/example/fixture.git';

async function ask(url: string, init: RequestInit = {}, policy = POLICY, token = '') {
  const send = vi.fn(async (_request: Request) => new Response('sent'));
  const credentials = { token: vi.fn(async () => token) };
  const response = await forward(new Request(url, init), policy, credentials, send);
  return { status: response.status, sent: send.mock.calls[0]?.[0], credentials };
}

test('lets Git read the approved repository', async () => {
  expect((await ask(`${GIT}/info/refs?service=git-upload-pack`)).status).toBe(200);
  expect((await ask(`${GIT}/git-upload-pack`, { method: 'POST', body: 'x' })).status).toBe(200);
});

test.each([
  ['a push', `${GIT}/info/refs?service=git-receive-pack`, 'GET'],
  ['a push', `${GIT}/git-receive-pack`, 'POST'],
  ['a second service', `${GIT}/info/refs?service=git-upload-pack&service=git-receive-pack`, 'GET'],
  ['another repository', 'https://github.com/example/other.git/info/refs?service=git-upload-pack', 'GET'],
  ['a longer name', 'https://github.com/example/fixture.git.git/info/refs?service=git-upload-pack', 'GET'],
  ['a path that climbs', `${GIT}/../other.git/info/refs?service=git-upload-pack`, 'GET'],
  ['the web site', 'https://github.com/example/fixture', 'GET'],
  ['another host', 'https://example.com/', 'GET'],
  ['another port', 'https://github.com:8443/example/fixture.git/info/refs?service=git-upload-pack', 'GET'],
  ['plain http', 'http://registry.npmjs.org/left-pad', 'GET'],
  ['publishing a package', 'https://registry.npmjs.org/left-pad', 'PUT'],
  ['a registry audit', 'https://registry.npmjs.org/-/npm/v1/security/audits', 'POST'],
])('denies %s', async (_, url, method) => {
  const { status, sent } = await ask(url, { method });
  expect(status).toBe(403);
  expect(sent).toBeUndefined();
});

test('needs the package capability for registries and a target for the repository', async () => {
  expect((await ask('https://registry.npmjs.org/left-pad')).status).toBe(200);
  const closed = { repository: null, packages: false };
  expect((await ask('https://registry.npmjs.org/left-pad', {}, closed)).status).toBe(403);
  expect((await ask(`${GIT}/info/refs?service=git-upload-pack`, {}, closed)).status).toBe(403);
});

test('replaces what the container sent with the brokered credential, for the repository only', async () => {
  const token = ['ghs', 'synthetic'].join('_');
  const headers = { authorization: 'Bearer from-the-container', cookie: 'a=b' };
  const url = `${GIT}/info/refs?service=git-upload-pack`;
  const repository = await ask(url, { headers }, INSTALLED, token);
  expect(repository.credentials.token).toHaveBeenCalledWith({ installationId: 501, repositoryId: 1 });
  expect(repository.sent?.headers.get('authorization')).toBe(`Basic ${btoa(`x-access-token:${token}`)}`);
  expect(repository.sent?.redirect).toBe('manual');

  const anonymous = await ask(url, { headers });
  expect(anonymous.sent?.headers.get('authorization')).toBeNull();
  expect(anonymous.credentials.token).not.toHaveBeenCalled();
  const registry = await ask('https://registry.npmjs.org/left-pad', { headers }, INSTALLED, token);
  expect(registry.sent?.headers.get('authorization')).toBeNull();
  expect(registry.sent?.headers.get('cookie')).toBeNull();
  expect(registry.credentials.token).not.toHaveBeenCalled();
});

test.each([
  ['refuses', { token: () => Promise.reject(new Error('installation 501 is suspended')) }],
  ['answers without a token', { token: async () => '' }],
  ['is not bound', undefined],
])('sends nothing when the service for read tokens %s', async (_, credentials) => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const send = vi.fn(async () => new Response('sent'));
  const request = new Request(`${GIT}/info/refs?service=git-upload-pack`);
  const response = await forward(request, INSTALLED, credentials, send);
  expect(response.status).toBe(403);
  expect(send).not.toHaveBeenCalled();
  expect(`${await response.text()} ${JSON.stringify(warn.mock.calls)}`).not.toContain('501');
  warn.mockRestore();
});

test.each([
  [[404], true],
  [[202, 404], true],
  [[202, 202], false],
  [[409], false],
  [[500], false],
])('a snapshot whose deletion answers %j is gone: %s', async (statuses, gone) => {
  const answers = [...statuses];
  const send = vi.fn(async () => new Response(null, { status: answers.shift() ?? 500 }));
  expect(await deleteSnapshot({ accountId: 'account', token: 'token' }, 'a/b', send)).toBe(gone);
  expect(send).toHaveBeenCalledWith(
    'https://api.cloudflare.com/client/v4/accounts/account/containers/snapshots/a%2Fb',
    expect.objectContaining({ method: 'DELETE' }),
  );
});

test.each(['https://pypi.org/simple/example/', 'https://files.pythonhosted.org/packages/ab/cd/f/example.whl'])(
  'brokers public Python artifacts, never a credential or an upload, at %s',
  async (url) => {
    const headers = {
      'Proxy-Authorization': 'local',
      Authorization: 'private',
      'x-api-key': 'not public',
      Cookie: 'a=b',
    };
    const response = await ask(url, { headers });
    expect(response.status).toBe(200);
    for (const name of Object.keys(headers)) expect(response.sent?.headers.has(name)).toBe(false);
    expect(response.sent?.redirect).toBe('manual');
    expect((await ask(url, {}, { ...POLICY, packages: false })).status).toBe(403);
    expect((await ask(url, { method: 'POST' })).status).toBe(403);
  },
);
test.each([
  'https://pypi.org/account/',
  'https://files.pythonhosted.org/login',
  'https://pypi.org.example/simple/',
  'http://pypi.org/simple/',
  'https://files.pythonhosted.org:444/packages/a',
])('denies an unapproved registry redirect to %s', async (url) => {
  expect((await ask(url)).status).toBe(403);
});

test('npm-ci-v1 permits only the exact pinned archive and strips credentials even while a legacy worker denies it', async () => {
  const body = 'fixture';
  const sha = await crypto.subtle.digest('SHA-512', new TextEncoder().encode(body));
  const pin = 'sha512-' + btoa(String.fromCharCode(...new Uint8Array(sha)));
  const url = 'https://registry.npmjs.org/fixture/-/fixture-1.2.3.tgz';
  const install = {
    version: 'npm-ci-v1' as const,
    attempt: 'fixture-workspace',
    expiresAt: Date.now() + 10_000,
    pins: { [url]: pin },
  };
  const policy = { repository: null, packages: false, install };
  const registry = {
    version: 'npm-ci-v1',
    store: async () => {
      throw new Error('cache disabled');
    },
  };
  const send = vi.fn(async (_req: Request) => new Response(body, { headers: { 'content-length': '7' } }));
  const auth = { authorization: 'ignored', cookie: 'ignored', 'x-foreign': 'ignored' };
  const req = new Request(url, { headers: auth });
  expect(await (await forward(req, policy, undefined, send, registry)).text()).toBe(body);
  expect(send.mock.calls[0]?.[0].redirect).toBe('manual');
  expect(Array.from(send.mock.calls[0]?.[0].headers.keys() ?? [])).toEqual([]);
  for (const address of [
    url + '?x=y',
    url.replace('-1.2.3', '-2.0.0'),
    url.replace('registry.npmjs.org', 'example.net'),
  ]) {
    const item = await forward(new Request(address), policy, undefined, send, registry);
    expect(item.status).toBe(403);
  }
  expect((await forward(new Request(url, { method: 'POST' }), policy, undefined, send, registry)).status).toBe(403);
  expect((await forward(req, policy, undefined, send)).status).toBe(403);
  expect((await forward(req, policy, undefined, send, { ...registry, version: 'off' })).status).toBe(403);
  expect(
    (await forward(req, { ...policy, install: { ...install, expiresAt: Date.now() } }, undefined, send, registry))
      .status,
  ).toBe(403);
  expect(send).toHaveBeenCalledTimes(1);
  const redirected = await forward(
    req,
    policy,
    undefined,
    async () => Response.redirect('https://example.test'),
    registry,
  );
  expect(redirected.status).toBe(403);
  expect(redirected.headers.has('location')).toBe(false);
});

test('a stalled request ends at the grant deadline even when the peer never answers', async () => {
  vi.useFakeTimers();
  try {
    const url = 'https://registry.npmjs.org/fixture/-/fixture-1.2.3.tgz';
    const policy: EgressPolicy = {
      repository: null,
      packages: false,
      install: {
        version: 'npm-ci-v1',
        attempt: 'fixture-workspace',
        expiresAt: Date.now() + 250,
        pins: { [url]: 'sha512-' + 'A'.repeat(86) + '==' },
      },
    };
    const send = vi.fn((_req: Request) => new Promise<Response>(() => {}));
    const result = forward(new Request(url), policy, undefined, send, {
      version: 'npm-ci-v1',
      store: async () => {
        throw new Error();
      },
    });
    await vi.advanceTimersByTimeAsync(250);
    expect((await result).status).toBe(403);
    expect(send.mock.calls[0]?.[0].signal.aborted).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});
