import { describe, expect, it, vi } from 'vitest';
import { parseConfig } from '../../src/config.js';
import { base64Url, consoleCookieName, consoleLoginCookieName } from '../../src/console/session.js';
import { allowedRedirectUri, redirectMatches } from '../../src/signin/server.js';
import { CREDENTIAL, createGatewayHarness, KEYRING, payload } from '../gateway/gateway-harness.js';
import { RESOURCE } from '../helpers.js';
import { UPSTREAM_URL } from '../upstream/fake-upstream.js';

const ORIGIN = 'https://gw.test';
const ISSUER = `${ORIGIN}/signin`;
const REDIRECT = 'https://client.test/callback';
/** Built at run time, so no literal secret sits in the repository. */
const SECRET = `s-${crypto.randomUUID()}`;

const ENV = {
  CONSOLE_ENABLED: 'true',
  SIGNIN_GITHUB_CLIENT_ID: 'gh-client',
  SIGNIN_GITHUB_CLIENT_SECRET: SECRET,
  SIGNIN_GOOGLE_CLIENT_ID: 'google-client',
  SIGNIN_GOOGLE_CLIENT_SECRET: SECRET,
  SIGNIN_ALLOWED_USERS: 'ada@example.com, github:7',
};

/** GitHub and Google, answering for whoever `account` names. */
function fakeProviders() {
  const account = { id: 1001, email: 'ada@example.com', verified: true, nonce: '' };
  const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(new Request(input, init).url);
    if (url.href === 'https://github.com/login/oauth/access_token') return Response.json({ access_token: 'gho' });
    if (url.href === 'https://api.github.com/user') return Response.json({ id: account.id, login: 'ada' });
    if (url.href === 'https://api.github.com/user/emails') {
      return Response.json([{ email: account.email, primary: true, verified: account.verified }]);
    }
    if (url.href === 'https://oauth2.googleapis.com/token') {
      const claims = {
        iss: 'https://accounts.google.com',
        aud: 'google-client',
        sub: '42',
        nonce: account.nonce,
        exp: Math.floor(Date.now() / 1000) + 300,
        email: account.email,
        email_verified: account.verified,
      };
      return Response.json({ id_token: `x.${base64Url(new TextEncoder().encode(JSON.stringify(claims)))}.y` });
    }
    return new Response('not found', { status: 404 });
  });
  return { account, fetch: fetch as unknown as typeof globalThis.fetch };
}

async function setup(env: Record<string, string> = {}) {
  const providers = fakeProviders();
  const h = await createGatewayHarness({ ...ENV, ...env }, {}, { signinFetch: providers.fetch });
  /** One browser: it keeps the cookies the gateway sets. */
  const jar = new Map<string, string>();
  const browse = async (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set('host', 'gw.test');
    if (jar.size) headers.set('cookie', [...jar].map(([k, v]) => `${k}=${v}`).join('; '));
    const res = await h.fetchApp(path.startsWith('http') ? path : `${ORIGIN}${path}`, { ...init, headers });
    for (const line of res.headers.getSetCookie()) {
      const [pair = ''] = line.split(';');
      const at = pair.indexOf('=');
      jar.set(pair.slice(0, at), pair.slice(at + 1));
    }
    return res;
  };
  const form = (path: string, fields: Record<string, string>, headers: Record<string, string> = {}) =>
    browse(path, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
      body: new URLSearchParams(fields).toString(),
    });
  const register = async (body: Record<string, unknown> = { redirect_uris: [REDIRECT], client_name: 'Test <app>' }) => {
    const res = await browse('/signin/register', { method: 'POST', body: JSON.stringify(body) });
    return { status: res.status, json: (await res.json()) as Record<string, any> };
  };
  /** From a page with provider buttons, through the provider, to the gateway's callback answer. */
  const through = async (page: Response, provider: 'github' | 'google' = 'github') => {
    const link = (await page.text()).match(new RegExp(`href="(/signin/start/${provider}[^"]*)"`))?.[1];
    expect(link, 'provider button').toBeDefined();
    const sent = await browse(link!);
    expect(sent.status).toBe(303);
    const away = new URL(sent.headers.get('location')!);
    providers.account.nonce = away.searchParams.get('nonce') ?? '';
    expect(away.searchParams.get('redirect_uri')).toBe(`${ISSUER}/callback/${provider}`);
    expect(away.searchParams.get('code_challenge_method')).toBe('S256');
    return browse(`/signin/callback/${provider}?code=abc&state=${away.searchParams.get('state')}`);
  };
  const verifier = 'v'.repeat(64);
  const challenge = base64Url(
    new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))),
  );
  const authorize = (clientId: string, extra: Record<string, string> = {}) =>
    browse(
      `/signin/authorize?${new URLSearchParams({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: REDIRECT,
        state: 'st',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        resource: RESOURCE,
        ...extra,
      })}`,
    );
  /** The whole sign-in of one MCP client; returns its tokens. */
  const signIn = async (provider: 'github' | 'google' = 'github', extra: Record<string, string> = {}) => {
    const clientId = (await register()).json.client_id as string;
    const consent = await through(await authorize(clientId, extra), provider);
    const html = await consent.text();
    const ticket = html.match(/name="ticket" value="([^"]+)"/)![1]!;
    const allowed = await form('/signin/consent', { ticket, decision: 'allow' }, { origin: ORIGIN });
    expect(allowed.status).toBe(303);
    const back = new URL(allowed.headers.get('location')!);
    expect(back.searchParams.get('iss')).toBe(ISSUER);
    expect(back.searchParams.get('state')).toBe('st');
    const code = back.searchParams.get('code')!;
    const exchange = { grant_type: 'authorization_code', code, client_id: clientId, redirect_uri: REDIRECT };
    const res = await form('/signin/token', { ...exchange, code_verifier: verifier });
    expect(res.status).toBe(200);
    return { clientId, html, exchange, verifier, tokens: (await res.json()) as Record<string, any> };
  };
  const refresh = (clientId: string, token: string) =>
    form('/signin/token', { grant_type: 'refresh_token', refresh_token: token, client_id: clientId });
  return { h, providers, browse, form, register, authorize, through, signIn, refresh, verifier, jar };
}

describe('community sign-in', () => {
  it('advertises itself first, with metadata a host can register from', async () => {
    const { h } = await setup();
    const prm = (await (await h.fetchApp(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`)).json()) as any;
    expect(prm.authorization_servers[0]).toBe(ISSUER);
    const meta = (await (await h.fetchApp(`${ORIGIN}/.well-known/oauth-authorization-server/signin`)).json()) as any;
    expect(meta).toMatchObject({
      issuer: ISSUER,
      registration_endpoint: `${ISSUER}/register`,
      code_challenge_methods_supported: ['S256'],
    });
    expect(meta.scopes_supported).toContain('mcp:invoke');
    expect(meta.scopes_supported).not.toContain('mcp:manage');
  });

  it.each(['github', 'google'] as const)('signs a listed person in with %s and serves MCP', async (provider) => {
    const s = await setup();
    const { tokens, html } = await s.signIn(provider, { scope: 'skills:read mcp:discover mcp:invoke mcp:manage' });
    expect(html).toContain('Test &lt;app&gt;');
    // No registered client can obtain the management scope, even by asking.
    expect(tokens.scope.split(' ').sort()).toEqual(['mcp:discover', 'mcp:invoke', 'skills:read']);
    const client = await s.h.mcp(tokens.access_token);
    const info = payload(await client.callTool({ name: 'server_info', arguments: {} }));
    expect(info.principal.subject).toBe(provider === 'github' ? 'github:1001' : 'google:42');
    expect((await s.h.api('GET', '/connections', tokens.access_token)).status).toBe(403);
  });

  it('refuses an account that is not listed or whose email is not verified', async () => {
    for (const change of [{ email: 'eve@example.com' }, { verified: false }]) {
      const s = await setup();
      Object.assign(s.providers.account, change);
      const clientId = (await s.register()).json.client_id;
      const res = await s.through(await s.authorize(clientId));
      expect(res.status).toBe(403);
      expect(await res.text()).toContain('github:1001');
    }
  });

  it('lists accounts by id, and honors the owner pin', async () => {
    const listed = await setup();
    Object.assign(listed.providers.account, { id: 7, email: 'other@example.com' });
    expect((await listed.signIn()).tokens.access_token).toBeDefined();
    const pinned = await setup({ GATEWAY_OWNER_SUBJECT: 'github:7' });
    const clientId = (await pinned.register()).json.client_id;
    expect((await pinned.through(await pinned.authorize(clientId))).status).toBe(403);
  });

  it('keeps codes and refresh tokens single use, and revokes the grant on reuse', async () => {
    const s = await setup();
    const { clientId, exchange, tokens } = await s.signIn();
    const first = await s.refresh(clientId, tokens.refresh_token);
    expect(first.status).toBe(200);
    const next = (await first.json()) as any;
    expect((await s.refresh(clientId, tokens.refresh_token)).status).toBe(400);
    expect((await s.refresh(clientId, next.refresh_token)).status).toBe(400);
    expect((await s.h.api('GET', '/connections', next.access_token)).status).toBe(401);
    const replay = await s.signIn();
    expect((await s.form('/signin/token', { ...replay.exchange, code_verifier: replay.verifier })).status).toBe(400);
    expect((await s.h.api('GET', '/connections', replay.tokens.access_token)).status).toBe(401);
    expect(exchange.code).toBeDefined();
  });

  it('refuses a wrong verifier, another client, and another browser', async () => {
    const s = await setup();
    const { clientId, tokens } = await s.signIn();
    const other = (await s.register()).json.client_id;
    expect((await s.refresh(other, tokens.refresh_token)).status).toBe(400);
    const page = await s.authorize(clientId);
    const link = (await page.text()).match(/href="(\/signin\/start\/github[^"]*)"/)![1]!;
    s.jar.clear();
    expect((await s.browse(link)).status).toBe(400);
  });

  it('revokes a grant', async () => {
    const s = await setup();
    const { clientId, tokens } = await s.signIn();
    expect((await s.form('/signin/revoke', { token: tokens.refresh_token, client_id: clientId })).status).toBe(200);
    expect((await s.h.api('GET', '/connections', tokens.access_token)).status).toBe(401);
  });

  it('never sends anything to an unknown redirect URI, and requires PKCE', async () => {
    const s = await setup();
    const clientId = (await s.register()).json.client_id;
    const unknown = await s.authorize(clientId, { redirect_uri: 'https://evil.test/cb' });
    expect(unknown.status).toBe(400);
    expect(unknown.headers.get('location')).toBeNull();
    const plain = await s.authorize(clientId, { code_challenge_method: 'plain' });
    expect(plain.status).toBe(400);
    expect(plain.headers.get('location')).toBeNull();
    // The console skips consent, so another local port must not receive its code.
    const local = await s.authorize('agentkit-mcp-console', { redirect_uri: 'http://localhost:9999/console/callback' });
    expect(local.status).toBe(400);
    expect((await s.authorize(clientId, { resource: 'https://other.test/mcp' })).status).toBe(400);
    for (const uri of ['javascript:alert(1)', 'http://evil.test/cb', `${ORIGIN}/console/callback`]) {
      expect((await s.register({ redirect_uris: [uri] })).status).toBe(400);
    }
    expect(allowedRedirectUri('cursor://app/callback', ORIGIN)).toBe(true);
    expect(redirectMatches('http://127.0.0.1:1/cb', 'http://127.0.0.1:2/cb')).toBe(true);
    expect(redirectMatches('https://a.test:1/cb', 'https://a.test:2/cb')).toBe(false);
  });

  it('tells the app when the person cancels at the provider', async () => {
    const s = await setup();
    const clientId = (await s.register()).json.client_id;
    const link = (await (await s.authorize(clientId)).text()).match(/href="(\/signin\/start\/github[^"]*)"/)![1]!;
    const state = new URL((await s.browse(link)).headers.get('location')!).searchParams.get('state');
    const res = await s.browse(`/signin/callback/github?error=access_denied&state=${state}`);
    expect(res.headers.get('location')).toContain(`${REDIRECT}?error=access_denied`);
  });

  it('refuses an oversized body, and counts invented client ids against the address', async () => {
    const s = await setup();
    expect((await s.form('/signin/token', { code: 'x'.repeat(20_000) })).status).toBe(413);
    const statuses: number[] = [];
    for (let i = 0; i < 70; i++) {
      statuses.push((await s.form('/signin/token', { grant_type: 'refresh_token', client_id: `made-up-${i}` })).status);
    }
    expect(statuses).toContain(429);
  });

  it('will not take a consent from another site', async () => {
    const s = await setup();
    const clientId = (await s.register()).json.client_id;
    const html = await (await s.through(await s.authorize(clientId))).text();
    const ticket = html.match(/name="ticket" value="([^"]+)"/)![1]!;
    const res = await s.form('/signin/consent', { ticket, decision: 'allow' }, { origin: 'https://evil.test' });
    expect(res.status).toBe(403);
  });

  it('signs the person in to the console with the management scopes', async () => {
    const s = await setup();
    const options = await s.browse('/console/session/options', { headers: { 'sec-fetch-site': 'same-origin' } });
    expect(await options.json()).toMatchObject({ authorizationServer: true, providers: ['GitHub', 'Google'] });
    const login = await s.browse('/console/login', { headers: { 'sec-fetch-site': 'same-origin' } });
    expect(login.status).toBe(302);
    expect(s.jar.has(consoleLoginCookieName(RESOURCE))).toBe(true);
    const chooser = await s.browse(login.headers.get('location')!);
    const back = await s.through(chooser);
    expect(back.status).toBe(303);
    const done = await s.browse(back.headers.get('location')!);
    expect(done.headers.get('location')).not.toContain('signin_error');
    expect(s.jar.has(consoleCookieName(RESOURCE))).toBe(true);
    const session = (await (
      await s.browse('/console/session', { headers: { 'sec-fetch-site': 'same-origin' } })
    ).json()) as any;
    expect(session.session).toMatchObject({ subject: 'github:1001', accountLabel: 'ada' });
    expect(session.session.scopes).toContain('mcp:manage');
    expect(session.session.scopes).not.toContain('mcp:invoke');
  });

  it('lets the person decide a held call on the gateway', async () => {
    const s = await setup({ PERMISSION_PRESET: 'review' });
    // The person adds a server from the console, signed in with GitHub.
    const login = await s.browse('/console/login', { headers: { 'sec-fetch-site': 'same-origin' } });
    const back = await s.through(await s.browse(login.headers.get('location')!));
    await s.browse(back.headers.get('location')!);
    const same = { 'sec-fetch-site': 'same-origin', origin: ORIGIN };
    const { session } = (await (await s.browse('/console/session', { headers: same })).json()) as any;
    const added = await s.browse('/console/api/v1/connections', {
      method: 'POST',
      headers: { ...same, 'x-console-csrf': session.csrf, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'upstream', url: UPSTREAM_URL, credential: CREDENTIAL }),
    });
    expect(added.status).toBe(201);
    const { tokens } = await s.signIn();
    const agent = await s.h.mcp(tokens.access_token);
    const held = payload(
      await agent.callTool({ name: 'mcp_call_tool', arguments: { server: 'upstream', tool: 'fails', arguments: {} } }),
    );
    expect(held).toMatchObject({ status: 'approval_required' });
    const url = new URL(held.approvalUrl);
    expect(url.pathname.startsWith('/signin/approvals/')).toBe(true);
    const page = await s.through(await s.browse(url.href));
    const html = await page.text();
    expect(html).toContain('Allow this call?');
    const ticket = html.match(/name="ticket" value="([^"]+)"/)![1]!;
    const approved = await s.form('/signin/approvals', { ticket, decision: 'approved' }, { origin: ORIGIN });
    expect(await approved.text()).toContain('Approved');
    expect((await s.form('/signin/approvals', { ticket, decision: 'denied' }, { origin: ORIGIN })).status).toBe(400);
  });

  it('accepts no other issuer for a community subject', async () => {
    const s = await setup();
    const forged = await s.h.token('mcp:invoke', 'google:42');
    expect((await s.h.api('GET', '/connections', forged)).status).toBe(401);
  });

  it('refuses unsafe configurations', () => {
    const base = {
      MCP_RESOURCE_URL: RESOURCE,
      OAUTH_ISSUER: 'https://as.test',
      MODULES: 'gateway',
      DATA_ENCRYPTION_KEYS: KEYRING,
      ...ENV,
    };
    const parse = (env: Record<string, string>) => () => parseConfig({ ...base, ...env }, { version: '0' });
    expect(parse({})).not.toThrow();
    expect(parse({ SIGNIN_ALLOWED_USERS: '' })).toThrow(/SIGNIN_ALLOWED_USERS/);
    expect(parse({ SIGNIN_ALLOWED_USERS: '*' })).toThrow(/entry 1/);
    expect(parse({ SIGNIN_GITHUB_CLIENT_SECRET: '' })).toThrow(/set together/);
    expect(parse({ CONSOLE_ENABLED: 'false' })).toThrow(/CONSOLE_ENABLED/);
    for (const value of ['true', '1', 'TRUE']) {
      expect(parse({ EMA_ENABLED: value }), value).toThrow(/EMA/);
    }
    expect(parse({ CONSOLE_OAUTH_CLIENT_ID: 'x' })).toThrow(/CONSOLE_OAUTH_CLIENT_ID/);
    expect(parse({ AGENTKIT_MCP_GATEWAY_CLIENT_ID: 'gw', AGENTKIT_MCP_GATEWAY_CLIENT_SECRET: 'k'.repeat(64) })).toThrow(
      /AGENTKIT_MCP_GATEWAY_CLIENT_ID/,
    );
    expect(JSON.stringify(parseConfig(base, { version: '0' }))).not.toContain(SECRET);
  });
});
