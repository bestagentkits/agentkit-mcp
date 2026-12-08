import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseConfig } from '../../src/config.js';
import { CONSOLE_OAUTH_SCOPES } from '../../src/console/authorization-server.js';
import { consoleCookieName, consoleLoginCookieName } from '../../src/console/session.js';
import { createGatewayHarness, KEYRING } from '../gateway/gateway-harness.js';
import { ISSUER, RESOURCE } from '../helpers.js';

const ORIGIN = 'https://gw.test';
const COOKIE = consoleCookieName(RESOURCE);
const LOGIN_COOKIE = consoleLoginCookieName(RESOURCE);
const CLIENT_ID = 'console-client';
const MANAGE = 'mcp:manage';
const READ = 'observability:read';

/** A refresh-token-shaped value made at run time; never a literal secret. */
const opaque = (prefix: string) => `${prefix}-${crypto.randomUUID()}`;

interface TokenAnswer {
  status?: number;
  body: Record<string, unknown>;
}

/**
 * A fake authorization server: RFC 8414 metadata, a token endpoint answering from `answers` (one
 * per call, the last repeated) and a revocation endpoint. Records every form it receives.
 */
function fakeAuthorizationServer() {
  const forms: { path: string; form: URLSearchParams }[] = [];
  const answers: (() => Promise<TokenAnswer>)[] = [];
  const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.pathname === '/.well-known/oauth-authorization-server') {
      return Response.json({
        issuer: ISSUER,
        authorization_endpoint: `${ISSUER}/oauth/authorize`,
        token_endpoint: `${ISSUER}/oauth/token`,
        revocation_endpoint: `${ISSUER}/oauth/revoke`,
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
      });
    }
    const form = new URLSearchParams(await request.text());
    forms.push({ path: url.pathname, form });
    if (url.pathname === '/oauth/revoke') return new Response(null, { status: 200 });
    if (url.pathname === '/oauth/token') {
      const next = answers.length > 1 ? answers.shift() : answers[0];
      if (!next) return Response.json({ error: 'invalid_grant' }, { status: 400 });
      const { status = 200, body } = await next();
      return Response.json(body, { status });
    }
    return new Response('not found', { status: 404 });
  });
  const tokenForms = (grant: string) =>
    forms.filter((f) => f.path === '/oauth/token' && f.form.get('grant_type') === grant).map((f) => f.form);
  const revoked = () => forms.filter((f) => f.path === '/oauth/revoke').map((f) => f.form.get('token'));
  return { fetch: fetch as unknown as typeof globalThis.fetch, answers, tokenForms, revoked };
}

async function harness(extraEnv: Record<string, string> = { CONSOLE_OAUTH_CLIENT_ID: CLIENT_ID }) {
  const as = fakeAuthorizationServer();
  const h = await createGatewayHarness(
    { CONSOLE_ENABLED: 'true', OBSERVABILITY_ENABLED: 'true', ...extraEnv },
    {},
    { consoleFetch: as.fetch },
  );
  return { h, as };
}

type Harness = Awaited<ReturnType<typeof harness>>['h'];

function req(h: Harness, method: string, path: string, headers: Record<string, string> = {}) {
  return h.fetchApp(`${ORIGIN}${path}`, { method, headers: { host: 'gw.test', ...headers } });
}

/** The `name=value` pair of `name` among a response's Set-Cookie headers, or undefined. */
function cookieOf(res: Response, name: string): { pair: string; attributes: string } | undefined {
  const line = res.headers.getSetCookie().find((c) => c.startsWith(`${name}=`));
  return line ? { pair: line.split(';')[0] ?? '', attributes: line } : undefined;
}

/** Starts a sign-in; returns the login cookie pair and the state sent to the authorization server. */
async function startLogin(h: Harness) {
  const res = await req(h, 'GET', '/console/login', { 'sec-fetch-site': 'same-origin' });
  expect(res.status).toBe(302);
  const location = new URL(res.headers.get('location') ?? '');
  const login = cookieOf(res, LOGIN_COOKIE);
  return { res, location, loginCookie: login?.pair ?? '', loginAttributes: login?.attributes ?? '' };
}

/** Completes a sign-in whose token endpoint answers `answer`; returns the callback response. */
async function completeLogin(h: Harness, as: ReturnType<typeof fakeAuthorizationServer>, answer: TokenAnswer) {
  as.answers.push(async () => answer);
  const { location, loginCookie } = await startLogin(h);
  const state = location.searchParams.get('state') ?? '';
  return req(h, 'GET', `/console/callback?code=${opaque('code')}&state=${state}&iss=${encodeURIComponent(ISSUER)}`, {
    cookie: loginCookie,
    'sec-fetch-site': 'cross-site',
  });
}

afterEach(() => vi.restoreAllMocks());

describe('console sign-in through the authorization server', () => {
  it('is offered only when CONSOLE_OAUTH_CLIENT_ID is set', async () => {
    const on = await harness();
    const options = await req(on.h, 'GET', '/console/session/options', { 'sec-fetch-site': 'same-origin' });
    expect(options.status).toBe(200);
    expect(await options.json()).toEqual({ authorizationServer: true });

    const off = await harness({});
    expect(await (await req(off.h, 'GET', '/console/session/options')).json()).toEqual({
      authorizationServer: false,
    });
    expect((await req(off.h, 'GET', '/console/login')).status).toBe(404);
    expect((await req(off.h, 'GET', '/console/callback?code=x&state=y')).status).toBe(404);
  });

  it('validates the client id and needs the console', () => {
    const base = {
      MCP_RESOURCE_URL: RESOURCE,
      OAUTH_ISSUER: ISSUER,
      MODULES: 'gateway',
      DATA_ENCRYPTION_KEYS: KEYRING,
    };
    expect(() => parseConfig({ ...base, CONSOLE_OAUTH_CLIENT_ID: CLIENT_ID }, { version: '0' })).toThrow(
      /needs CONSOLE_ENABLED/,
    );
    expect(() =>
      parseConfig({ ...base, CONSOLE_ENABLED: 'true', CONSOLE_OAUTH_CLIENT_ID: 'has space' }, { version: '0' }),
    ).toThrow(/printable/);
    const config = parseConfig(
      { ...base, CONSOLE_ENABLED: 'true', CONSOLE_OAUTH_CLIENT_ID: CLIENT_ID },
      { version: '0' },
    );
    expect(config.consoleOAuthClientId).toBe(CLIENT_ID);
  });

  it('redirects to the authorization endpoint with PKCE, state and a Lax login cookie', async () => {
    const { h } = await harness();
    const { location, loginCookie, loginAttributes } = await startLogin(h);
    expect(`${location.origin}${location.pathname}`).toBe(`${ISSUER}/oauth/authorize`);
    const params = location.searchParams;
    expect(params.get('response_type')).toBe('code');
    expect(params.get('client_id')).toBe(CLIENT_ID);
    expect(params.get('redirect_uri')).toBe(`${ORIGIN}/console/callback`);
    expect(params.get('scope')).toBe(CONSOLE_OAUTH_SCOPES.join(' '));
    expect(params.get('scope')).not.toContain('mcp:invoke');
    expect(params.get('resource')).toBe(RESOURCE);
    expect(params.get('code_challenge_method')).toBe('S256');
    expect(params.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(params.get('state')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(loginCookie.startsWith(`${LOGIN_COOKIE}=`)).toBe(true);
    expect(loginAttributes).toContain('HttpOnly');
    expect(loginAttributes).toContain('SameSite=Lax');
    expect(loginAttributes).toContain('Secure');
    expect(loginAttributes).toContain('Max-Age=600');
  });

  it('refuses a callback whose state does not match, or without the login cookie', async () => {
    const { h, as } = await harness();
    const { loginCookie } = await startLogin(h);
    const mismatch = await req(h, 'GET', `/console/callback?code=abc&state=${opaque('other')}`, {
      cookie: loginCookie,
    });
    expect(mismatch.status).toBe(303);
    expect(mismatch.headers.get('location')).toBe('/console?signin_error=state_mismatch');
    expect(cookieOf(mismatch, LOGIN_COOKIE)?.attributes).toContain('Max-Age=0');
    expect(cookieOf(mismatch, COOKIE)).toBeUndefined();

    const missing = await req(h, 'GET', '/console/callback?code=abc&state=abc');
    expect(missing.headers.get('location')).toBe('/console?signin_error=login_expired');
    expect(as.tokenForms('authorization_code')).toHaveLength(0);
  });

  it('reports a denied authorization without exchanging anything', async () => {
    const { h, as } = await harness();
    const { location, loginCookie } = await startLogin(h);
    const state = location.searchParams.get('state') ?? '';
    const res = await req(h, 'GET', `/console/callback?error=access_denied&state=${state}`, { cookie: loginCookie });
    expect(res.headers.get('location')).toBe('/console?signin_error=authorization_denied');
    const wrongIssuer = await req(h, 'GET', `/console/callback?code=a&state=${state}&iss=https%3A%2F%2Fevil.test`, {
      cookie: loginCookie,
    });
    expect(wrongIssuer.headers.get('location')).toBe('/console?signin_error=authorization_failed');
    expect(as.tokenForms('authorization_code')).toHaveLength(0);
  });

  it('exchanges the code and opens a strict session holding the refresh token', async () => {
    const { h, as } = await harness();
    const accessToken = await h.issuer.sign({ scope: `${MANAGE} ${READ}`, sub: 'user-1', client_id: CLIENT_ID });
    const refreshToken = opaque('refresh');
    const res = await completeLogin(h, as, {
      body: { access_token: accessToken, token_type: 'Bearer', expires_in: 300, refresh_token: refreshToken },
    });
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe('/console');
    expect(JSON.stringify([...res.headers])).not.toContain(accessToken);
    const session = cookieOf(res, COOKIE);
    expect(session?.attributes).toContain('SameSite=Strict');
    expect(session?.attributes).toContain('HttpOnly');
    // The session outlives the access token: it lasts up to the 8-hour cap.
    expect(Number(/Max-Age=(\d+)/.exec(session?.attributes ?? '')?.[1])).toBeGreaterThan(7 * 3600);
    expect(session?.pair).not.toContain(refreshToken);
    expect(cookieOf(res, LOGIN_COOKIE)?.attributes).toContain('Max-Age=0');

    const [form] = as.tokenForms('authorization_code');
    expect(form?.get('client_id')).toBe(CLIENT_ID);
    expect(form?.get('redirect_uri')).toBe(`${ORIGIN}/console/callback`);
    expect(form?.get('resource')).toBe(RESOURCE);
    expect(form?.get('code_verifier')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(form?.has('client_secret')).toBe(false);

    const view = await req(h, 'GET', '/console/session', { cookie: session?.pair ?? '' });
    expect(view.status).toBe(200);
    const body = (await view.json()) as { session: { subject: string; scopes: string[] } };
    expect(body.session.subject).toBe('user-1');
    expect(JSON.stringify(body)).not.toContain(refreshToken);
  });

  it('refuses a token that can invoke tools and gives the refresh token back', async () => {
    const { h, as } = await harness();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const accessToken = await h.issuer.sign({ scope: `${MANAGE} mcp:invoke`, sub: 'user-1' });
    const refreshToken = opaque('refresh');
    const res = await completeLogin(h, as, {
      body: { access_token: accessToken, token_type: 'Bearer', refresh_token: refreshToken },
    });
    expect(res.headers.get('location')).toBe('/console?signin_error=separation_of_duties');
    expect(cookieOf(res, COOKIE)).toBeUndefined();
    expect(as.revoked()).toEqual([refreshToken]);
  });

  it('reports a refused code exchange', async () => {
    const { h, as } = await harness();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const res = await completeLogin(h, as, { status: 400, body: { error: 'invalid_grant' } });
    expect(res.headers.get('location')).toBe('/console?signin_error=exchange_failed');
  });

  it('renews an expiring access token once, even for concurrent requests, and reseals the cookie', async () => {
    const { h, as } = await harness();
    const scope = `${MANAGE} ${READ}`;
    const first = await h.issuer.sign({ scope, sub: 'user-1', client_id: CLIENT_ID }, { expiresIn: '10s' });
    const callback = await completeLogin(h, as, {
      body: { access_token: first, token_type: 'Bearer', refresh_token: opaque('refresh') },
    });
    const cookie = cookieOf(callback, COOKIE)?.pair ?? '';
    const renewed = await h.issuer.sign({ scope, sub: 'user-1', client_id: CLIENT_ID }, { expiresIn: '5m' });
    const rotated = opaque('refresh');
    as.answers.splice(0, as.answers.length, async () => ({
      body: { access_token: renewed, token_type: 'Bearer', refresh_token: rotated },
    }));

    const answers = await Promise.all(
      [1, 2, 3].map(() => req(h, 'GET', '/console/api/v1/connections', { cookie, 'sec-fetch-site': 'same-origin' })),
    );
    for (const res of answers) {
      expect(res.status).toBe(200);
      expect(cookieOf(res, COOKIE)?.attributes).not.toContain('Max-Age=0');
    }
    expect(as.tokenForms('refresh_token')).toHaveLength(1);
    const [form] = as.tokenForms('refresh_token');
    expect(form?.get('client_id')).toBe(CLIENT_ID);
    expect(form?.get('resource')).toBe(RESOURCE);

    // The resealed cookie carries the renewed token: it needs no further refresh.
    const next = cookieOf(answers[0] as Response, COOKIE)?.pair ?? '';
    expect(next).not.toBe(cookie);
    const again = await req(h, 'GET', '/console/api/v1/connections', { cookie: next, 'sec-fetch-site': 'same-origin' });
    expect(again.status).toBe(200);
    expect(cookieOf(again, COOKIE)).toBeUndefined();
    expect(as.tokenForms('refresh_token')).toHaveLength(1);

    // Signing out revokes the rotated refresh token.
    const view = (await (await req(h, 'GET', '/console/session', { cookie: next })).json()) as {
      session: { csrf: string };
    };
    const out = await req(h, 'DELETE', '/console/session', {
      cookie: next,
      origin: ORIGIN,
      'sec-fetch-site': 'same-origin',
      'x-console-csrf': view.session.csrf,
    });
    expect(out.status).toBe(204);
    expect(cookieOf(out, COOKIE)?.attributes).toContain('Max-Age=0');
    expect(as.revoked()).toEqual([rotated]);
  });

  it('carries the renewed cookie on a refused change too', async () => {
    const { h, as } = await harness();
    const first = await h.issuer.sign({ scope: MANAGE, sub: 'user-1' }, { expiresIn: '10s' });
    const callback = await completeLogin(h, as, {
      body: { access_token: first, token_type: 'Bearer', refresh_token: opaque('refresh') },
    });
    const cookie = cookieOf(callback, COOKIE)?.pair ?? '';
    const renewed = await h.issuer.sign({ scope: MANAGE, sub: 'user-1' });
    as.answers.splice(0, as.answers.length, async () => ({
      body: { access_token: renewed, token_type: 'Bearer', refresh_token: opaque('refresh') },
    }));
    const res = await req(h, 'POST', '/console/api/v1/connections/c1/test', {
      cookie,
      origin: ORIGIN,
      'sec-fetch-site': 'same-origin',
    });
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe('csrf_failed');
    const next = cookieOf(res, COOKIE);
    expect(next?.pair).not.toBe(cookie);
    expect(next?.attributes).not.toContain('Max-Age=0');
  });

  it('ends the session when the refresh is refused', async () => {
    const { h, as } = await harness();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const first = await h.issuer.sign({ scope: MANAGE, sub: 'user-1' }, { expiresIn: '10s' });
    const callback = await completeLogin(h, as, {
      body: { access_token: first, token_type: 'Bearer', refresh_token: opaque('refresh') },
    });
    const cookie = cookieOf(callback, COOKIE)?.pair ?? '';
    as.answers.splice(0, as.answers.length, async () => ({ status: 400, body: { error: 'invalid_grant' } }));
    const res = await req(h, 'GET', '/console/api/v1/connections', { cookie, 'sec-fetch-site': 'same-origin' });
    expect(res.status).toBe(401);
    expect((await res.json()).error).toBe('no_session');
    expect(cookieOf(res, COOKIE)?.attributes).toContain('Max-Age=0');
  });

  it('ends the session when the renewed token names someone else or can invoke tools', async () => {
    const { h, as } = await harness();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const first = await h.issuer.sign({ scope: MANAGE, sub: 'user-1' }, { expiresIn: '10s' });
    const callback = await completeLogin(h, as, {
      body: { access_token: first, token_type: 'Bearer', refresh_token: opaque('refresh') },
    });
    const cookie = cookieOf(callback, COOKIE)?.pair ?? '';
    const invoking = await h.issuer.sign({ scope: `${MANAGE} mcp:invoke`, sub: 'user-1' });
    as.answers.splice(0, as.answers.length, async () => ({ body: { access_token: invoking, token_type: 'Bearer' } }));
    const res = await req(h, 'GET', '/console/session', { cookie, 'sec-fetch-site': 'same-origin' });
    expect(res.status).toBe(401);
  });

  it('keeps the session when the authorization server cannot be reached', async () => {
    const { h, as } = await harness();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const first = await h.issuer.sign({ scope: MANAGE, sub: 'user-1' }, { expiresIn: '10s' });
    const callback = await completeLogin(h, as, {
      body: { access_token: first, token_type: 'Bearer', refresh_token: opaque('refresh') },
    });
    const cookie = cookieOf(callback, COOKIE)?.pair ?? '';
    as.answers.splice(0, as.answers.length, async () => ({ status: 503, body: { error: 'temporarily_unavailable' } }));
    const res = await req(h, 'GET', '/console/api/v1/connections', { cookie, 'sec-fetch-site': 'same-origin' });
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('5');
    expect(cookieOf(res, COOKIE)).toBeUndefined();
  });

  it('refuses tokens that would not fit the session cookie', async () => {
    const { h, as } = await harness();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const accessToken = await h.issuer.sign({ scope: MANAGE, sub: 'user-1', pad: 'x'.repeat(1500) });
    const res = await completeLogin(h, as, {
      body: { access_token: accessToken, token_type: 'Bearer', refresh_token: 'r'.repeat(2000) },
    });
    expect(res.headers.get('location')).toBe('/console?signin_error=token_too_large');
    expect(cookieOf(res, COOKIE)).toBeUndefined();
  });
});
