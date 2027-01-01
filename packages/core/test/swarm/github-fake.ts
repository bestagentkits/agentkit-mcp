import type { GitHubConnector } from '../../src/swarm/github-connection.js';
import { sha256Base64Url } from '../../src/upstream/oauth-http.js';

const refuse = (reason: string, message: string) => ({ ok: false as const, reason, error: { message } });

/** GitHub as the service with the App answers for it: people, repositories and who may push. */
export function createGitHubFake() {
  const people = new Map([
    [101, 'octo-ann'],
    [102, 'octo-ben'],
  ]);
  const repositories = [
    {
      id: 7001,
      installationId: 501,
      name: 'acme/app',
      head: 'a'.repeat(40),
      push: new Set([101, 102]),
      issues: new Map([[12, { title: 'Login fails', body: 'Steps:\n1. open the page', truncated: false }]]),
    },
    {
      id: 7002,
      installationId: 502,
      name: 'other/app',
      head: 'b'.repeat(40),
      push: new Set<number>(),
      issues: new Map(),
    },
  ];
  const signIns = new Map<string, { challenge: string; redirectUri: string }>();
  const codes = new Map<string, { userId: number; challenge: string; redirectUri: string }>();
  const state = {
    down: null as null | 'before' | 'after',
    calls: [] as string[],
    listed: null as null | { installations: number[] },
  };

  const answering = async <T>(name: string, answer: () => Promise<T> | T): Promise<T> => {
    state.calls.push(name);
    if (state.down === 'before') throw new Error('The service cannot be reached');
    const result = await answer();
    if (state.down === 'after') throw new Error('The answer was lost');
    return result;
  };
  const connector: GitHubConnector = {
    repositories: (request) =>
      answering('repositories', () => {
        state.listed = request;
        return {
          ok: true,
          repositories: repositories
            .filter(({ push }) => push.has(request.userId))
            .map(({ id, name }) => ({ repositoryId: id, repository: name, private: true, ready: true })),
          next: null,
        };
      }),
    authorizeUrl: (request) =>
      answering('authorizeUrl', () => {
        signIns.set(request.state, { challenge: request.codeChallenge, redirectUri: request.redirectUri });
        return { ok: true, url: `https://github.com/login/oauth/authorize?state=${request.state}` };
      }),
    identify: (request) =>
      answering('identify', async () => {
        const code = codes.get(request.code);
        codes.delete(request.code);
        const fits = code && code.challenge === (await sha256Base64Url(request.codeVerifier));
        if (!fits || code.redirectUri !== request.redirectUri) return refuse('sign_in_failed', 'Refused');
        return { ok: true, userId: code.userId, login: people.get(code.userId) ?? '', installations: [501] };
      }),
    resolve: (request) =>
      answering('resolve', () => {
        const found = repositories.find(({ name }) => name === request.repository);
        if (!found?.push.has(request.userId)) {
          return refuse(
            'repository_unavailable',
            'This repository is not shared with the App or you cannot push to it',
          );
        }
        const issue = request.issue === null ? null : found.issues.get(request.issue);
        if (issue === undefined) return refuse('issue_missing', 'This issue does not exist');
        return {
          ok: true,
          installationId: found.installationId,
          target: {
            provider: 'github',
            repositoryId: found.id,
            repository: found.name,
            issue: request.issue,
            baseBranch: request.baseBranch ?? 'main',
            baseSha: found.head,
          },
          issue,
        };
      }),
    confirm: (request) =>
      answering('confirm', () => {
        const found = repositories.find(
          ({ id, installationId }) => id === request.repositoryId && installationId === request.installationId,
        );
        if (!found?.push.has(request.userId)) return refuse('repository_unavailable', 'You cannot push to it any more');
        return { ok: true, repository: found.name, login: people.get(request.userId) ?? '' };
      }),
  };
  /** The person signs in on the page at `url`; GitHub sends them back with this. */
  const signIn = (url: string, userId: number) => {
    const state = new URL(url).searchParams.get('state') ?? '';
    const started = signIns.get(state);
    if (!started) throw new Error('GitHub knows no such sign-in');
    const code = ['gh', 'code', crypto.randomUUID()].join('-');
    codes.set(code, { userId, ...started });
    return { code, state };
  };
  const [app] = repositories;
  if (!app) throw new Error('The fake has a repository');
  return { connector, people, repositories, app, state, signIn };
}
