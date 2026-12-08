import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConsoleAuthorizationError, createConsoleAuthorizationClient } from '../../src/console/authorization-server.js';

const ISSUER = 'https://as.test';

/** A client against a fake server answering metadata `overrides` and `token` for the token endpoint. */
function client(overrides: Record<string, unknown> = {}, token?: () => Response) {
  const fetch = vi.fn(async (input: string | URL | Request, _init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.pathname === '/.well-known/oauth-authorization-server') {
      return Response.json({
        issuer: ISSUER,
        authorization_endpoint: `${ISSUER}/oauth/authorize`,
        token_endpoint: `${ISSUER}/oauth/token`,
        ...overrides,
      });
    }
    return token ? token() : Response.json({ error: 'invalid_grant' }, { status: 400 });
  });
  const c = createConsoleAuthorizationClient({
    issuer: ISSUER,
    clientId: 'console-client',
    redirectUri: 'https://gw.test/console/callback',
    resource: 'https://gw.test/mcp',
    fetch: fetch as unknown as typeof globalThis.fetch,
  });
  return { c, fetch };
}

async function failure(promise: Promise<unknown>): Promise<ConsoleAuthorizationError> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ConsoleAuthorizationError);
  return error as ConsoleAuthorizationError;
}

afterEach(() => vi.restoreAllMocks());

describe('console authorization server client', () => {
  it('refuses metadata naming another issuer', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { c } = client({ issuer: 'https://evil.test' });
    expect((await failure(c.authorizeUrl({ state: 's', codeChallenge: 'x' }))).kind).toBe('unavailable');
  });

  it('accepts the issuer with a trailing slash', async () => {
    const { c } = client({ issuer: `${ISSUER}/` });
    expect(await c.authorizeUrl({ state: 's', codeChallenge: 'x' })).toMatch(/^https:\/\/as\.test\/oauth\/authorize\?/);
  });

  it('refuses a token endpoint on another origin or over plain http', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const token_endpoint of ['https://other.test/oauth/token', 'http://as.test/oauth/token']) {
      const { c } = client({ token_endpoint });
      expect((await failure(c.refresh('r'))).kind).toBe('unavailable');
    }
    const { c } = client({ authorization_endpoint: 'http://as.test/oauth/authorize' });
    expect((await failure(c.authorizeUrl({ state: 's', codeChallenge: 'x' }))).kind).toBe('unavailable');
  });

  it('never follows a redirect from the token endpoint', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { c, fetch } = client(
      {},
      () => new Response(null, { status: 302, headers: { location: 'https://evil.test/steal' } }),
    );
    expect((await failure(c.refresh('r'))).kind).toBe('unavailable');
    expect(fetch.mock.calls.every(([, init]) => (init as RequestInit | undefined)?.redirect === 'manual')).toBe(true);
  });

  it('treats a 4xx from the token endpoint as a refusal', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { c } = client();
    expect((await failure(c.refresh('r'))).kind).toBe('refused');
  });
});
