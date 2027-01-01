import { afterEach, describe, expect, it, vi } from 'vitest';
import { TokenVerificationUnavailableError } from '../../src/auth/verifier.js';
import { parseConfig } from '../../src/config.js';
import { CONSOLE_OAUTH_SCOPES } from '../../src/console/authorization-server.js';
import { consoleCookieName, consoleLoginCookieName, consoleReturnPath } from '../../src/console/session.js';
import { createGatewayHarness, KEYRING, SUBSCRIPTIONS_ON } from '../gateway/gateway-harness.js';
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
  // The console's clock; tests move it ahead to age a session's access token.
  const clock = { shift: 0 };
  // Set, the verifier fails as if the issuer's key set were unreachable (the gateway answers 503).
  const verifierDown = { value: false };
  const h = await createGatewayHarness(
    { CONSOLE_ENABLED: 'true', OBSERVABILITY_ENABLED: 'true', ...extraEnv },
    {},
    {
      consoleFetch: as.fetch,
      consoleNow: () => Math.floor(Date.now() / 1000) + clock.shift,
      wrapVerifier: (verify) => (token) => {
        if (verifierDown.value) return Promise.reject(new TokenVerificationUnavailableError('key set unreachable'));
        return verify(token);
      },
    },
  );
  return { h, as, clock, verifierDown };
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
    expect(await options.json()).toEqual({ authorizationServer: true, scopes: [...CONSOLE_OAUTH_SCOPES] });

    const off = await harness({});
    expect(await (await req(off.h, 'GET', '/console/session/options')).json()).toEqual({
      authorizationServer: false,
      scopes: [...CONSOLE_OAUTH_SCOPES],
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

  it('gives the refresh token back and clears the login cookie when sealing the session throws', async () => {
    const { h, as } = await harness();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const accessToken = await h.issuer.sign({ scope: MANAGE, sub: 'user-1', client_id: CLIENT_ID });
    const refreshToken = opaque('refresh');
    as.answers.push(async () => ({
      body: { access_token: accessToken, token_type: 'Bearer', refresh_token: refreshToken },
    }));
    const { location, loginCookie } = await startLogin(h);
    vi.spyOn(crypto.subtle, 'encrypt').mockRejectedValueOnce(new Error('sealing failed'));
    const res = await req(h, 'GET', `/console/callback?code=c&state=${location.searchParams.get('state')}`, {
      cookie: loginCookie,
    });
    expect(res.headers.get('location')).toBe('/console?signin_error=temporarily_unavailable');
    expect(cookieOf(res, LOGIN_COOKIE)?.attributes).toContain('Max-Age=0');
    expect(cookieOf(res, COOKIE)).toBeUndefined();
    expect(as.revoked()).toEqual([refreshToken]);
  });

  it('gives back the grant of a session the new sign-in replaces', async () => {
    const { h, as } = await harness();
    const sign = () => h.issuer.sign({ scope: MANAGE, sub: 'user-1', client_id: CLIENT_ID });
    const firstRefresh = opaque('refresh');
    const first = await completeLogin(h, as, {
      body: { access_token: await sign(), token_type: 'Bearer', refresh_token: firstRefresh },
    });
    const existing = cookieOf(first, COOKIE)?.pair ?? '';
    const accessToken2 = await sign();
    as.answers.splice(0, as.answers.length);
    as.answers.push(async () => ({
      body: { access_token: accessToken2, token_type: 'Bearer', refresh_token: opaque('refresh') },
    }));
    const { location, loginCookie } = await startLogin(h);
    const res = await req(h, 'GET', `/console/callback?code=c&state=${location.searchParams.get('state')}`, {
      cookie: `${loginCookie}; ${existing}`,
    });
    expect(res.headers.get('location')).toBe('/console');
    expect(as.revoked()).toEqual([firstRefresh]);
  });

  it('reports a refused code exchange', async () => {
    const { h, as } = await harness();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const res = await completeLogin(h, as, { status: 400, body: { error: 'invalid_grant' } });
    expect(res.headers.get('location')).toBe('/console?signin_error=exchange_failed');
  });

  /**
   * Signs in with a one-minute access token, then moves the console clock 50 s ahead so it is about
   * to expire. Returns the session cookie, CSRF token and the refresh token it holds.
   */
  async function expiringSession({ h, as, clock }: Awaited<ReturnType<typeof harness>>, scope = MANAGE) {
    const first = await h.issuer.sign({ scope, sub: 'user-1', client_id: CLIENT_ID }, { expiresIn: '60s' });
    const refreshToken = opaque('refresh');
    const callback = await completeLogin(h, as, {
      body: { access_token: first, token_type: 'Bearer', refresh_token: refreshToken },
    });
    const cookie = cookieOf(callback, COOKIE)?.pair ?? '';
    clock.shift = 50;
    const view = await req(h, 'GET', '/console/session', { cookie, 'sec-fetch-site': 'same-origin' });
    expect(view.status).toBe(200);
    const body = (await view.json()) as { session: { csrf: string; refreshRequired: boolean } };
    expect(body.session.refreshRequired).toBe(true);
    return { cookie, csrf: body.session.csrf, refreshToken };
  }

  /** The token endpoint's next answer: a renewed access token (and optionally a rotated refresh token). */
  async function renewWith(
    { h, as }: Awaited<ReturnType<typeof harness>>,
    claims: Record<string, string>,
    refreshToken?: string,
  ) {
    const accessToken = await h.issuer.sign({ sub: 'user-1', client_id: CLIENT_ID, scope: MANAGE, ...claims });
    as.answers.splice(0, as.answers.length, async () => ({
      body: {
        access_token: accessToken,
        token_type: 'Bearer',
        ...(refreshToken ? { refresh_token: refreshToken } : {}),
      },
    }));
  }

  const refreshReq = (h: Harness, cookie: string, csrf: string) =>
    req(h, 'POST', '/console/session/refresh', {
      cookie,
      origin: ORIGIN,
      'sec-fetch-site': 'same-origin',
      'x-console-csrf': csrf,
    });

  it('never renews on its own: an expiring session answers session_refresh_required and keeps the cookie', async () => {
    const t = await harness();
    const { h, as } = t;
    const { cookie } = await expiringSession(t);
    const res = await req(h, 'GET', '/console/api/v1/connections', { cookie, 'sec-fetch-site': 'same-origin' });
    expect(res.status).toBe(401);
    expect((await res.json()).error).toBe('session_refresh_required');
    expect(cookieOf(res, COOKIE)).toBeUndefined();
    expect(as.tokenForms('refresh_token')).toHaveLength(0);
  });

  it('renews through POST /console/session/refresh, once, and reseals the cookie', async () => {
    const t = await harness();
    const { h, as } = t;
    const { cookie, csrf } = await expiringSession(t, `${MANAGE} ${READ}`);
    const renewed = await h.issuer.sign({ scope: `${MANAGE} ${READ}`, sub: 'user-1', client_id: CLIENT_ID });
    const rotated = opaque('refresh');
    as.answers.splice(0, as.answers.length, async () => ({
      body: { access_token: renewed, token_type: 'Bearer', refresh_token: rotated },
    }));

    // Needs the CSRF token and a same-origin Origin like any change.
    expect((await req(h, 'POST', '/console/session/refresh', { cookie, origin: ORIGIN })).status).toBe(403);

    const answers = await Promise.all([1, 2].map(() => refreshReq(h, cookie, csrf)));
    for (const res of answers) {
      expect(res.status).toBe(200);
      expect(((await res.json()) as { session: { refreshRequired: boolean } }).session.refreshRequired).toBe(false);
    }
    expect(as.tokenForms('refresh_token')).toHaveLength(1);
    const [form] = as.tokenForms('refresh_token');
    expect(form?.get('client_id')).toBe(CLIENT_ID);
    expect(form?.get('resource')).toBe(RESOURCE);

    const next = cookieOf(answers[0] as Response, COOKIE)?.pair ?? '';
    expect(next).not.toBe(cookie);
    const api = await req(h, 'GET', '/console/api/v1/connections', { cookie: next, 'sec-fetch-site': 'same-origin' });
    expect(api.status).toBe(200);
    // A second refresh with the renewed cookie is a no-op: the rotated token is not spent.
    expect((await refreshReq(h, next, csrf)).status).toBe(200);
    expect(as.tokenForms('refresh_token')).toHaveLength(1);

    const out = await req(h, 'DELETE', '/console/session', {
      cookie: next,
      origin: ORIGIN,
      'sec-fetch-site': 'same-origin',
      'x-console-csrf': csrf,
    });
    expect(out.status).toBe(204);
    expect(cookieOf(out, COOKIE)?.attributes).toContain('Max-Age=0');
    expect(as.revoked()).toEqual([rotated]);
  });

  it('ends the session when the refresh is refused', async () => {
    const t = await harness();
    const { h, as } = t;
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { cookie, csrf } = await expiringSession(t);
    as.answers.splice(0, as.answers.length, async () => ({ status: 400, body: { error: 'invalid_grant' } }));
    const res = await refreshReq(h, cookie, csrf);
    expect(res.status).toBe(401);
    expect((await res.json()).error).toBe('no_session');
    expect(cookieOf(res, COOKIE)?.attributes).toContain('Max-Age=0');
  });

  it('ends the session and gives the grant back when the renewed token can invoke tools', async () => {
    const t = await harness();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { cookie, csrf, refreshToken } = await expiringSession(t);
    await renewWith(t, { scope: `${MANAGE} mcp:invoke` });
    const res = await refreshReq(t.h, cookie, csrf);
    expect(res.status).toBe(401);
    expect(cookieOf(res, COOKIE)?.attributes).toContain('Max-Age=0');
    // No refresh token was rotated, so the one the session held is the live grant.
    expect(t.as.revoked()).toEqual([refreshToken]);
  });

  it('ends the session and revokes the rotated grant when the subject or client changes', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const claims of [{ sub: 'user-2' }, { client_id: 'another-client' }] as Record<string, string>[]) {
      const t = await harness();
      const { cookie, csrf } = await expiringSession(t);
      const rotated = opaque('refresh');
      await renewWith(t, claims, rotated);
      expect((await refreshReq(t.h, cookie, csrf)).status).toBe(401);
      expect(t.as.revoked()).toEqual([rotated]);
    }
  });

  it('ends the session when the renewed token would need renewing at once', async () => {
    const t = await harness();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { cookie, csrf } = await expiringSession(t);
    const short = await t.h.issuer.sign({ scope: MANAGE, sub: 'user-1', client_id: CLIENT_ID }, { expiresIn: '60s' });
    t.as.answers.splice(0, t.as.answers.length, async () => ({ body: { access_token: short, token_type: 'Bearer' } }));
    // 60 s from now is 10 s from the console's clock, inside the renewal margin.
    expect((await refreshReq(t.h, cookie, csrf)).status).toBe(401);
    expect(t.as.revoked()).toHaveLength(1);
  });

  it('ends the session and gives the new grant back when verification is down during a refresh', async () => {
    const t = await harness();
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { cookie, csrf } = await expiringSession(t);
    const rotated = opaque('refresh');
    // The key set becomes unreachable after the server already rotated the refresh token.
    await renewWith(t, {}, rotated);
    t.verifierDown.value = true;
    const res = await refreshReq(t.h, cookie, csrf);
    expect(res.status).toBe(401);
    expect(cookieOf(res, COOKIE)?.attributes).toContain('Max-Age=0');
    expect(t.as.revoked()).toEqual([rotated]);
    expect(errors.mock.calls.flat().join(' ')).toContain('session_refresh_verify_unavailable');
  });

  it('refuses a refresh without the CSRF token or from another origin', async () => {
    const t = await harness();
    const { cookie, csrf } = await expiringSession(t);
    const noCsrf = await req(t.h, 'POST', '/console/session/refresh', {
      cookie,
      origin: ORIGIN,
      'sec-fetch-site': 'same-origin',
    });
    expect(noCsrf.status).toBe(403);
    expect((await noCsrf.json()).error).toBe('csrf_failed');
    const crossOrigin = await req(t.h, 'POST', '/console/session/refresh', {
      cookie,
      origin: 'https://evil.example',
      'x-console-csrf': csrf,
    });
    expect(crossOrigin.status).toBe(403);
    expect((await crossOrigin.json()).error).toBe('forbidden_origin');
    expect(t.as.tokenForms('refresh_token')).toHaveLength(0);
  });

  it('gives a copied pre-renewal cookie nothing once the renewed session signed out', async () => {
    const t = await harness();
    const { cookie, csrf } = await expiringSession(t);
    const rotated = opaque('refresh');
    await renewWith(t, {}, rotated);
    const renewed = await refreshReq(t.h, cookie, csrf);
    const next = cookieOf(renewed, COOKIE)?.pair ?? '';
    const out = await req(t.h, 'DELETE', '/console/session', {
      cookie: next,
      origin: ORIGIN,
      'sec-fetch-site': 'same-origin',
      'x-console-csrf': csrf,
    });
    expect(out.status).toBe(204);
    expect(t.as.revoked()).toEqual([rotated]);
    // The copy still holds the old refresh token, whose shared outcome is the signed-out session.
    const copy = await refreshReq(t.h, cookie, csrf);
    expect(copy.status).toBe(401);
    expect(cookieOf(copy, COOKIE)?.attributes).toContain('Max-Age=0');
    expect(t.as.tokenForms('refresh_token')).toHaveLength(1);
  });

  it('keeps the session when the authorization server cannot be reached', async () => {
    const t = await harness();
    const { h, as } = t;
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { cookie, csrf } = await expiringSession(t);
    as.answers.splice(0, as.answers.length, async () => ({ status: 503, body: { error: 'temporarily_unavailable' } }));
    const res = await refreshReq(h, cookie, csrf);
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

describe('console sign-in for the subscription decision surface', () => {
  it('asks for subscriptions:manage with SUBSCRIPTIONS_ENABLED, and never a quota or invoke scope', async () => {
    const { h } = await harness({ ...SUBSCRIPTIONS_ON, CONSOLE_OAUTH_CLIENT_ID: CLIENT_ID });
    const { location } = await startLogin(h);
    const scopes = (location.searchParams.get('scope') ?? '').split(' ');
    expect(scopes).toEqual([...CONSOLE_OAUTH_SCOPES, 'subscriptions:manage']);
    for (const forbidden of [
      'subscriptions:read',
      'subscriptions:refresh',
      'subscriptions:diagnose',
      'subscriptions:report',
      'mcp:invoke',
    ]) {
      expect(scopes).not.toContain(forbidden);
    }
    const options = await req(h, 'GET', '/console/session/options', { 'sec-fetch-site': 'same-origin' });
    expect(((await options.json()) as { scopes: string[] }).scopes).toEqual(scopes);
  });

  it('opens a session for a subscriptions:manage-only token only while subscriptions are on', async () => {
    const on = await harness({ ...SUBSCRIPTIONS_ON, CONSOLE_OAUTH_CLIENT_ID: CLIENT_ID });
    const token = await on.h.issuer.sign({ scope: 'subscriptions:manage', sub: 'user-1', client_id: CLIENT_ID });
    const opened = await completeLogin(on.h, on.as, {
      body: { access_token: token, token_type: 'Bearer', expires_in: 300, refresh_token: opaque('refresh') },
    });
    expect(opened.headers.get('location')).toBe('/console');
    const off = await harness();
    const offToken = await off.h.issuer.sign({ scope: 'subscriptions:manage', sub: 'user-1', client_id: CLIENT_ID });
    const refused = await completeLogin(off.h, off.as, {
      body: { access_token: offToken, token_type: 'Bearer', expires_in: 300, refresh_token: opaque('refresh') },
    });
    expect(refused.headers.get('location')).toBe('/console?signin_error=insufficient_scope');
  });

  it('returns to the console page the person signed in from, and only to a console page', async () => {
    const { h, as } = await harness();
    const signIn = async (returnTo: string) => {
      const token = await h.issuer.sign({ scope: MANAGE, sub: 'user-1', client_id: CLIENT_ID });
      as.answers.splice(0, as.answers.length, async () => ({
        body: { access_token: token, token_type: 'Bearer', expires_in: 300, refresh_token: opaque('refresh') },
      }));
      const start = await req(h, 'GET', `/console/login?return_to=${encodeURIComponent(returnTo)}`, {
        'sec-fetch-site': 'same-origin',
      });
      const state = new URL(start.headers.get('location') ?? '').searchParams.get('state') ?? '';
      const done = await req(
        h,
        'GET',
        `/console/callback?code=${opaque('code')}&state=${state}&iss=${encodeURIComponent(ISSUER)}`,
        {
          cookie: cookieOf(start, LOGIN_COOKIE)?.pair ?? '',
          'sec-fetch-site': 'cross-site',
        },
      );
      return done.headers.get('location');
    };
    expect(await signIn('/console/subscriptions/intents/si_abc')).toBe('/console/subscriptions/intents/si_abc');
    // A signed-out owner lands on the form an agent's link filled in (ADR 0088), even a long one.
    const prefilled = `/console/connections/new?${new URLSearchParams({
      url: `https://mcp.example.com/${'a%20'.repeat(120)}?x=1&y=2`,
      name: 'example',
    })}`;
    expect(await signIn(prefilled)).toBe(prefilled);
    for (const value of ['//evil.test/x', 'https://evil.test/console/x', '/console/api/v1/connections', '/elsewhere']) {
      expect(await signIn(value), value).toBe('/console');
    }
  });

  it('accepts only console page paths as a return target', () => {
    expect(consoleReturnPath('/console/subscriptions/pairings/sd_x')).toBe('/console/subscriptions/pairings/sd_x');
    for (const value of [
      undefined,
      '',
      '/console',
      '/console/',
      '//console/x',
      '/console//x',
      '/console/../x',
      '/console/%2e%2e/x',
      '/console/a%2Fb',
      '/console/x?next=https://evil.test',
      '/console/x#frag',
      '/console/x\\y',
      '/console/login',
      '/console/callback',
      '/console/session/refresh',
      '/console/assets/app.js',
      '/console/api/v1/x',
      `/console/${'a'.repeat(600)}`,
    ]) {
      expect(consoleReturnPath(value), String(value)).toBeNull();
    }
  });

  it('keeps only the known, valid parameters of a page a link may fill', () => {
    const kept: [string, string][] = [
      ['/console/connections/new?url=https%3A%2F%2Fa.example%2Fmcp&name=a', 'url=https%3A%2F%2Fa.example%2Fmcp&name=a'],
      ['/console/databases/new?engine=postgres&name=shop', 'engine=postgres&name=shop'],
      ['/console/ssh?name=web-1', 'name=web-1'],
      // Anything else is dropped: nothing a link says chooses trust, a write right or a pre-approval.
      ['/console/ssh?name=web-1&write=true&preapprove=1&next=https://evil.test', 'name=web-1'],
      ['/console/connections/new?name=a&trustAnnotations=true&autoApproveContent=true&kind=x', 'name=a'],
      ['/console/databases/new?engine=oracle&name=Bad Name', ''],
      ['/console/connections/new?url=javascript%3Aalert(1)', ''],
      ['/console/connections/new?url=https%3A%2F%2Fuser%3Apw%40a.example', ''],
      ['/console/connections/new?name=a&name=b', ''],
    ];
    for (const [value, query] of kept) {
      const path = value.slice(0, value.indexOf('?'));
      expect(consoleReturnPath(value), value).toBe(query ? `${path}?${query}` : path);
    }
    for (const value of [
      '/console/connections?name=a',
      '/console/connections/new/x?name=a',
      '//evil.test/console/ssh?name=a',
      '/console/../ssh?name=a',
      '/console/ssh#?name=a',
      `/console/ssh?name=a&pad=${'a'.repeat(1800)}`,
    ]) {
      expect(consoleReturnPath(value), value).toBeNull();
    }
  });
});
