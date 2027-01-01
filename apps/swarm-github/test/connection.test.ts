import { createHash, randomBytes } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { GitHubConnection } from '../src/connection.js';
import { GitHub } from '../src/github.js';
import { APP_ID, CLIENT_ID, CLIENT_SECRET, INSTALLATION, REPOSITORY_ID } from './support/fake-github.js';
import { PKCS1, start } from './support/fixture.js';

const ADA = 501;
const EVE = 502;
const redirectUri = 'https://gateway.example/console/swarm/github';
const wanted = { repository: 'acme/shop', issue: null, baseBranch: null };
const confirmed = { installationId: INSTALLATION, repositoryId: REPOSITORY_ID };
const app = { appId: APP_ID, privateKey: PKCS1, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET };
afterEach(() => vi.restoreAllMocks());

function open(credentials: ConstructorParameters<typeof GitHub>[0] = app) {
  const { github } = start();
  const connection = new GitHubConnection(new GitHub(credentials, github.send));
  const signIn = async (userId: number) => {
    const codeVerifier = randomBytes(32).toString('base64url');
    const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
    const answer = await connection.authorizeUrl({ state: 's'.repeat(43), codeChallenge, redirectUri });
    if (!answer.ok) throw new Error(answer.reason);
    return { url: answer.url, codeVerifier, code: github.signInAs(userId, answer.url) };
  };
  return { github, connection, signIn };
}

it('uses only the public install page of its own App and caches it across reads', async () => {
  const { github, connection } = open();
  for (let i = 0; i < 2; i++) {
    expect(await connection.installUrl()).toBe('https://github.com/apps/agentkit-test/installations/new');
  }
  expect(github.requests).toEqual(['GET /app']);
  expect(await open(null).connection.installUrl()).toBeNull();
  const bad = open();
  bad.github.fault = () => () => Response.json({ html_url: 'https://example.org/apps/agentkit-test' });
  expect(await bad.connection.installUrl()).toBeNull();
});

it('sends a person to GitHub with a one-time state and a PKCE challenge', async () => {
  const { github, signIn } = open();
  const url = new URL((await signIn(ADA)).url);
  expect(url.origin + url.pathname).toBe('https://github.com/login/oauth/authorize');
  expect(Object.fromEntries(url.searchParams)).toMatchObject({
    client_id: CLIENT_ID,
    redirect_uri: redirectUri,
    state: 's'.repeat(43),
    code_challenge_method: 'S256',
  });
  expect(url.href).not.toContain(CLIENT_SECRET);
  expect(github.requests).toEqual([]);
});

it('names who signed in and gives the token back, without returning or logging it', async () => {
  const logged: unknown[] = [];
  for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, method).mockImplementation((...args) => void logged.push(args));
  }
  const { github, connection, signIn } = open();
  const { code, codeVerifier } = await signIn(ADA);
  const results = [await connection.identify({ code, codeVerifier, redirectUri })];
  expect(results[0]).toEqual({ ok: true, userId: ADA, login: 'ada', installations: [INSTALLATION] });
  expect(github.issuedUserTokens).toHaveLength(1);
  expect(github.userTokens.size).toBe(0);

  const second = await signIn(ADA);
  github.fault = (label) => (label.startsWith('DELETE') ? 'dropped' : undefined);
  results.push(await connection.identify({ code: second.code, codeVerifier: second.codeVerifier, redirectUri }));
  expect(results[1]).toMatchObject({ ok: true });
  const third = await signIn(ADA);
  github.fault = (label) => (label === 'GET /user' ? 'dropped' : undefined);
  results.push(await connection.identify({ code: third.code, codeVerifier: third.codeVerifier, redirectUri }));
  expect(results[2]).toMatchObject({ ok: false, reason: 'unavailable', offerPatch: false });

  const seen = JSON.stringify([results, logged, connection]);
  for (const secret of [...github.issuedUserTokens, CLIENT_SECRET, code, 'ada@example.com']) {
    expect(JSON.stringify([results, logged])).not.toContain(secret);
  }
  for (const token of github.issuedUserTokens) expect(seen).not.toContain(token);
});

it('refuses a used code, another verifier and another callback', async () => {
  const { connection, signIn } = open();
  const first = await signIn(ADA);
  const { code, codeVerifier } = first;
  expect(await connection.identify({ code, codeVerifier, redirectUri })).toMatchObject({ ok: true });
  expect(await connection.identify({ code, codeVerifier, redirectUri })).toMatchObject({ reason: 'sign_in_failed' });
  const second = await signIn(ADA);
  expect(await connection.identify({ code: second.code, codeVerifier, redirectUri })).toMatchObject({
    ok: false,
    reason: 'sign_in_failed',
  });
  const third = await signIn(ADA);
  const elsewhere = 'https://other.example/callback';
  expect(
    await connection.identify({ code: third.code, codeVerifier: third.codeVerifier, redirectUri: elsewhere }),
  ).toMatchObject({ reason: 'not_configured' });
});

it('needs the client id and secret for a sign-in only', async () => {
  const { connection } = open({ appId: APP_ID, privateKey: PKCS1 });
  const question = { state: 's'.repeat(43), codeChallenge: 'c'.repeat(43), redirectUri };
  expect(await connection.authorizeUrl(question)).toMatchObject({ ok: false, reason: 'not_configured' });
  expect(await connection.resolve({ userId: ADA, ...wanted })).toMatchObject({ ok: true });
});

it('finds the installation, the repository and the commit for a person who may push', async () => {
  const { github, connection } = open();
  expect(await connection.resolve({ userId: ADA, ...wanted, issue: 12 })).toEqual({
    ok: true,
    installationId: INSTALLATION,
    target: {
      provider: 'github',
      repositoryId: REPOSITORY_ID,
      repository: 'acme/shop',
      issue: 12,
      baseBranch: 'main',
      baseSha: github.baseSha,
    },
    issue: { title: 'Total is wrong', body: 'It adds twice.', truncated: false },
  });
  expect(await connection.confirm({ userId: ADA, ...confirmed })).toEqual({
    ok: true,
    repository: 'acme/shop',
    login: 'ada',
  });
  expect(github.issuedTokens.every(({ permissions }) => !Object.values(permissions).includes('write'))).toBe(true);
  expect(await connection.resolve({ userId: ADA, ...wanted, issue: 99 })).toMatchObject({ reason: 'issue_missing' });
  expect(await connection.resolve({ userId: ADA, ...wanted, baseBranch: 'gone' })).toMatchObject({
    reason: 'base_missing',
    offerPatch: false,
  });
});

it('answers every person without push access the same, whatever the reason', async () => {
  const states: ((github: ReturnType<typeof open>['github']) => void)[] = [
    (github) => github.roles.set(ADA, 'read'),
    (github) => github.roles.delete(ADA),
    (github) => github.people.delete(ADA),
    (github) => Object.assign(github, { installed: false }),
    (github) => Object.assign(github, { selected: false }),
    (github) => Object.assign(github, { suspended: true }),
    (github) => Object.assign(github, { permissions: { metadata: 'read' } }),
    (github) => Object.assign(github, { name: 'acme/renamed' }),
  ];
  const answers = new Set<string>();
  for (const change of states) {
    const { github, connection } = open();
    change(github);
    const answer = await connection.resolve({ userId: ADA, ...wanted });
    expect(answer).toMatchObject({ ok: false, reason: 'repository_unavailable', offerPatch: false });
    answers.add(JSON.stringify(answer));
  }
  expect(answers.size).toBe(1);
  expect([...answers][0]).toContain('https://github.com/apps/agentkit-test/installations/new');
});

it('refuses a forged installation or repository id and a person who was removed', async () => {
  const { github, connection } = open();
  const refused = { ok: false, reason: 'repository_unavailable' };
  expect(await connection.confirm({ userId: ADA, ...confirmed, installationId: 78 })).toMatchObject(refused);
  expect(await connection.confirm({ userId: ADA, ...confirmed, repositoryId: 5 })).toMatchObject(refused);
  expect(await connection.confirm({ userId: EVE, ...confirmed })).toMatchObject(refused);
  github.roles.delete(ADA);
  expect(await connection.confirm({ userId: ADA, ...confirmed })).toMatchObject(refused);
});

it('names a failing App when it confirms a stored choice, but not when it resolves a name', async () => {
  for (const [change, reason] of [
    [{ suspended: true }, 'installation_suspended'],
    [{ permissions: { metadata: 'read' } }, 'permission_missing'],
  ] as const) {
    const { github, connection } = open();
    Object.assign(github, change);
    expect(await connection.confirm({ userId: ADA, ...confirmed })).toMatchObject({ ok: false, reason });
    expect(await connection.resolve({ userId: ADA, ...wanted })).toMatchObject({ reason: 'repository_unavailable' });
  }
});

it('follows a renamed repository and login by their ids', async () => {
  const { github, connection } = open();
  github.name = 'acme/store';
  github.people.set(ADA, 'ada-new');
  expect(await connection.confirm({ userId: ADA, ...confirmed })).toEqual({
    ok: true,
    repository: 'acme/store',
    login: 'ada-new',
  });
  // Somebody else took the old login; only the id counts.
  github.people.set(EVE, 'ada');
  github.roles.set(ADA, 'read').set(EVE, 'admin');
  expect(await connection.confirm({ userId: ADA, ...confirmed })).toMatchObject({ ok: false });
});

it('does not accept a permission that GitHub reports for another account', async () => {
  const { github, connection } = open();
  github.fault = (label) =>
    label.includes('/collaborators/')
      ? () => Response.json({ permission: 'admin', user: { id: EVE, login: 'ada' } })
      : undefined;
  expect(await connection.confirm({ userId: ADA, ...confirmed })).toMatchObject({ reason: 'repository_unavailable' });
});

it('says when GitHub did not answer instead of calling the repository unavailable', async () => {
  const { github, connection } = open();
  github.fault = (label) => (label.includes('/collaborators/') ? 'dropped' : undefined);
  expect(await connection.confirm({ userId: ADA, ...confirmed })).toMatchObject({ reason: 'unavailable' });
});

it('lists only the repositories this person may push to, and says which are not ready', async () => {
  const { github, connection } = open();
  const ask = (userId: number, login: string, installations = [INSTALLATION]) =>
    connection.repositories({ userId, login, installations, cursor: null });
  const list = () => ask(ADA, 'ada');
  const shop = { repositoryId: REPOSITORY_ID, repository: 'acme/shop', private: true, ready: true };
  expect(await list()).toEqual({ ok: true, repositories: [shop], next: null });
  // The token that reads names can do nothing else.
  expect(github.issuedTokens.at(-1)?.permissions).toEqual({ metadata: 'read' });

  expect(await ask(EVE, 'eve')).toMatchObject({ repositories: [] });
  // An installation GitHub did not name for this person is not even read.
  const unasked = github.requests.length;
  expect(await ask(ADA, 'ada', [])).toMatchObject({ repositories: [] });
  expect(github.requests.slice(unasked)).toEqual(['GET /users/ada/installation']);
  github.roles.set(ADA, 'read');
  expect(await list()).toMatchObject({ repositories: [] });
  // Their own account: every repository there is theirs, so nothing more is asked about each.
  github.account = { id: ADA, type: 'User' };
  const before = github.requests.length;
  expect(await ask(ADA, 'ada', [])).toMatchObject({ repositories: [shop] });
  expect(github.requests.slice(before).filter((request) => request.includes('/collaborators/'))).toEqual([]);

  github.permissions = { ...github.permissions, contents: 'read' };
  expect(await list()).toMatchObject({ repositories: [{ ready: false }] });
  github.archived = true;
  expect(await list()).toMatchObject({ repositories: [] });
  github.archived = false;
  github.suspended = true;
  expect(await list()).toEqual({ ok: true, repositories: [], next: null });
});

it('reports a lost GitHub instead of an empty list, and refuses a malformed cursor', async () => {
  const { github, connection } = open();
  github.fault = (label) => (label === 'GET /installation/repositories' ? 'dropped' : undefined);
  expect(
    await connection.repositories({ userId: ADA, login: 'ada', installations: [INSTALLATION], cursor: null }),
  ).toMatchObject({
    ok: false,
    reason: 'unavailable',
  });
  expect(await connection.repositories({ userId: ADA, login: 'ada', installations: [], cursor: '../1' })).toMatchObject(
    { ok: false },
  );
});
