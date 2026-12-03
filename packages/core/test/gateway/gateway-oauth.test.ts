import { afterEach, describe, expect, it, vi } from 'vitest';
import { createGatewayModule } from '../../src/modules/gateway/index.js';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import { connectClient, createTestApp } from '../helpers.js';
import { AS_ISSUER, createFakeOAuth, type FakeOAuthOptions, OAUTH_UPSTREAM_URL } from '../upstream/fake-oauth.js';
import { KEYRING, payload, stubResolver } from './gateway-harness.js';

const MANAGE = 'mcp:manage';
const CALLBACK = 'https://gw.test/api/v1/oauth/callback';
const START_AT = Date.UTC(2026, 11, 3, 12, 0, 0);

afterEach(() => vi.restoreAllMocks());

async function setup(options: FakeOAuthOptions = {}) {
  const clock = { now: START_AT };
  const as = createFakeOAuth(clock, options);
  const db = openNodeSqlite();
  const module = createGatewayModule({ fetch: as.fetch, resolver: stubResolver, now: () => clock.now });
  const { issuer, fetchApp } = await createTestApp(
    { MODULES: 'gateway', DATA_ENCRYPTION_KEYS: KEYRING },
    { db, modules: [module] },
  );
  const token = (scope: string, sub = 'user-1', clientId = 'client-1') =>
    issuer.sign({ scope, sub, client_id: clientId });
  const manager = await token(MANAGE);
  const bodies: string[] = [];
  const logs: string[] = [];
  for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });
  }

  async function api(method: string, path: string, bearer = manager, body?: unknown) {
    const res = await fetchApp(`https://gw.test/api/v1${path}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${bearer}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    bodies.push(text);
    return { status: res.status, headers: res.headers, json: text ? JSON.parse(text) : null };
  }

  async function callback(url: string) {
    const res = await fetchApp(url, { method: 'GET' });
    const text = await res.text();
    bodies.push(text);
    return { status: res.status, headers: res.headers, text };
  }

  async function addConnection(name = 'secure') {
    return api('POST', '/connections', manager, { name, url: OAUTH_UPSTREAM_URL });
  }

  /** Add a connection and complete the authorization; returns the connection id. */
  async function authorized(name = 'secure') {
    const id = (await addConnection(name)).json.connection.id as string;
    const started = await api('POST', `/connections/${id}/oauth/start`);
    expect(started.status).toBe(200);
    const done = await callback(as.approve(started.json.authorizationUrl));
    expect(done.status).toBe(200);
    return id;
  }

  async function auditRows(action: string) {
    const { results } = await db
      .prepare('SELECT outcome, target, detail FROM audit_events WHERE action = ? ORDER BY at, rowid')
      .bind(action)
      .all<{ outcome: string; target: string | null; detail: string | null }>();
    return results.map((row) => ({ ...row, detail: JSON.parse(row.detail ?? '{}') }));
  }

  /** Prove no issued token, refresh token or client secret shows up anywhere observable. */
  async function expectNoTokenLeak() {
    const { results: audit } = await db.prepare('SELECT * FROM audit_events').all();
    const { results: connections } = await db.prepare('SELECT * FROM upstream_connections').all();
    const { results: credentials } = await db.prepare('SELECT * FROM upstream_credentials').all();
    const { results: flows } = await db.prepare('SELECT * FROM oauth_flows').all();
    const observable = [
      ...bodies,
      ...logs,
      JSON.stringify(audit),
      JSON.stringify(connections),
      JSON.stringify(credentials),
      JSON.stringify(flows),
    ].join('\n');
    const tokens = as.issuedTokens();
    expect(tokens.length).toBeGreaterThan(0);
    for (const value of tokens) expect(observable).not.toContain(value);
  }

  return {
    clock,
    as,
    db,
    token,
    manager,
    api,
    callback,
    addConnection,
    authorized,
    auditRows,
    expectNoTokenLeak,
    fetchApp,
  };
}

describe('upstream OAuth: discovery and the authorization code flow', () => {
  it('discovers, registers, authorizes with PKCE S256 and resource, then connects', async () => {
    const h = await setup();
    const added = await h.addConnection();
    expect(added.status).toBe(201);
    expect(added.json.connection).toMatchObject({ status: 'auth_required', authType: 'none' });
    const id = added.json.connection.id as string;

    const started = await h.api('POST', `/connections/${id}/oauth/start`);
    expect(started.status).toBe(200);
    expect(started.json).toMatchObject({
      issuer: AS_ISSUER,
      resource: OAUTH_UPSTREAM_URL,
      scope: 'tools:read offline_access',
      registration: 'dynamic',
      expiresAt: START_AT + 10 * 60 * 1000,
    });
    const authorize = new URL(started.json.authorizationUrl);
    expect(authorize.origin + authorize.pathname).toBe(`${AS_ISSUER}/authorize`);
    expect(Object.fromEntries(authorize.searchParams)).toMatchObject({
      response_type: 'code',
      client_id: 'dcr-client-1',
      redirect_uri: CALLBACK,
      code_challenge_method: 'S256',
      resource: OAUTH_UPSTREAM_URL,
      scope: 'tools:read offline_access',
    });
    expect(authorize.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(authorize.searchParams.get('state')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(h.as.registrations).toEqual([
      expect.objectContaining({ redirect_uris: [CALLBACK], token_endpoint_auth_method: 'none' }),
    ]);

    const done = await h.callback(h.as.approve(started.json.authorizationUrl));
    expect(done.status).toBe(200);
    expect(done.text).toContain('is connected');
    expect(done.headers.get('referrer-policy')).toBe('no-referrer');
    expect(done.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(done.headers.get('cache-control')).toBe('no-store');

    // The code exchange carried the PKCE verifier and the resource indicator.
    const exchange = h.as.tokenRequests.find((form) => form.get('grant_type') === 'authorization_code');
    expect(exchange?.get('code_verifier')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(exchange?.get('resource')).toBe(OAUTH_UPSTREAM_URL);

    const shown = await h.api('GET', `/connections/${id}`);
    expect(shown.json.connection).toMatchObject({ status: 'connected', authType: 'oauth' });
    const tools = await h.api('GET', `/connections/${id}/tools`);
    expect(tools.json.items.map((tool: { name: string }) => tool.name)).toEqual(['whoami']);
    expect(h.as.upstreamAuth.at(-1)).toMatch(/^Bearer at-1-/);

    const agent = await connectClient(h.fetchApp, await h.token('mcp:discover mcp:invoke', 'user-1', 'agent'));
    const called = await agent.callTool({ name: 'mcp_call_tool', arguments: { server: 'secure', tool: 'whoami' } });
    expect(called.content).toEqual([{ type: 'text', text: 'oauth-user' }]);

    expect((await h.auditRows('gateway.connection.oauth.authorize'))[0]).toMatchObject({
      outcome: 'success',
      target: id,
      detail: { authType: 'oauth', registration: 'dynamic' },
    });
    await h.expectNoTokenLeak();
  });

  it('refuses a replayed, tampered or expired state and never exchanges its code twice', async () => {
    const h = await setup();
    const id = (await h.addConnection()).json.connection.id as string;
    const started = await h.api('POST', `/connections/${id}/oauth/start`);
    const callbackUrl = h.as.approve(started.json.authorizationUrl);
    expect((await h.callback(callbackUrl)).status).toBe(200);
    const exchanges = () => h.as.tokenRequests.filter((form) => form.get('grant_type') === 'authorization_code').length;
    expect(exchanges()).toBe(1);

    const replay = await h.callback(callbackUrl);
    expect(replay.status).toBe(400);
    expect(replay.text).toContain('already used');
    expect(exchanges()).toBe(1);

    const tampered = new URL(callbackUrl);
    tampered.searchParams.set('state', 'A'.repeat(43));
    expect((await h.callback(tampered.toString())).status).toBe(400);
    tampered.searchParams.set('state', '<script>');
    const injected = await h.callback(tampered.toString());
    expect(injected.status).toBe(400);
    expect(injected.text).not.toContain('<script>');

    const later = await h.api('POST', `/connections/${id}/oauth/start`);
    h.clock.now += 10 * 60 * 1000 + 1;
    const expired = await h.callback(h.as.approve(later.json.authorizationUrl));
    expect(expired.status).toBe(400);
    expect(exchanges()).toBe(1);
    expect(await h.db.prepare('SELECT COUNT(*) AS n FROM oauth_flows').first()).toEqual({ n: 0 });
  });

  it('checks the RFC 9207 issuer before acting on the response', async () => {
    const h = await setup();
    const id = (await h.addConnection()).json.connection.id as string;
    const started = await h.api('POST', `/connections/${id}/oauth/start`);
    const mixedUp = new URL(h.as.approve(started.json.authorizationUrl));
    mixedUp.searchParams.set('iss', 'https://attacker.test');
    const refused = await h.callback(mixedUp.toString());
    expect(refused.status).toBe(400);
    expect(refused.text).toContain('unexpected issuer');
    const missing = new URL(
      h.as.approve((await h.api('POST', `/connections/${id}/oauth/start`)).json.authorizationUrl),
    );
    missing.searchParams.delete('iss');
    expect((await h.callback(missing.toString())).status).toBe(400);
    expect(h.as.tokenRequests).toHaveLength(0);
    const shown = await h.api('GET', `/connections/${id}/health`);
    expect(shown.json.health).toMatchObject({ lastErrorCode: 'issuer_mismatch', auth: { type: 'none' } });
  });

  it('records a denied authorization without breaking the connection', async () => {
    const h = await setup();
    const id = (await h.addConnection()).json.connection.id as string;
    const started = await h.api('POST', `/connections/${id}/oauth/start`);
    const denied = await h.callback(h.as.deny(started.json.authorizationUrl));
    expect(denied.status).toBe(400);
    expect(denied.text).toContain('access_denied');
    const health = (await h.api('GET', `/connections/${id}/health`)).json.health;
    expect(health).toMatchObject({ lastErrorCode: 'authorization_denied', auth: { type: 'none' } });
    expect(health.hint).toContain(`/connections/${id}/oauth/start`);
    expect((await h.auditRows('gateway.connection.oauth.authorize'))[0]).toMatchObject({
      outcome: 'error',
      detail: { code: 'authorization_denied' },
    });
  });

  it('binds the flow to its owner: another user cannot start it, an invoker token cannot change it', async () => {
    const h = await setup();
    const id = (await h.addConnection()).json.connection.id as string;
    expect((await h.api('POST', `/connections/${id}/oauth/start`, await h.token(MANAGE, 'user-2'))).status).toBe(404);
    const invoker = await h.api('POST', `/connections/${id}/oauth/start`, await h.token(`${MANAGE} mcp:invoke`));
    expect(invoker.status).toBe(403);
    expect(invoker.json.error).toBe('separation_of_duties');
    // A caller can never plant tokens directly.
    const planted = await h.api('PATCH', `/connections/${id}`, h.manager, {
      credential: { type: 'oauth', oauth: { accessToken: 'x' } },
    });
    expect(planted.status).toBe(400);
    expect(planted.json.message).toContain('oauth/start');
  });

  it('finds metadata by well-known probing when the challenge has no hint', async () => {
    const h = await setup({ noChallengeHint: true });
    const id = (await h.addConnection()).json.connection.id as string;
    const started = await h.api('POST', `/connections/${id}/oauth/start`);
    expect(started.status).toBe(200);
    expect(started.json.resource).toBe(OAUTH_UPSTREAM_URL);
  });

  it('refuses an issuer mix-up, a server without S256 and a private metadata hint', async () => {
    const mixUp = await setup({ advertisedIssuer: 'https://other.test' });
    const a = (await mixUp.addConnection()).json.connection.id as string;
    expect((await mixUp.api('POST', `/connections/${a}/oauth/start`)).json.error).toBe('issuer_mismatch');

    const noPkce = await setup({ noPkce: true });
    const b = (await noPkce.addConnection()).json.connection.id as string;
    const refused = await noPkce.api('POST', `/connections/${b}/oauth/start`);
    expect(refused.status).toBe(422);
    expect(refused.json.message).toContain('S256');

    const ssrf = await setup({ challengeMetadataUrl: 'https://rebind.test/.well-known/oauth-protected-resource' });
    const c = (await ssrf.addConnection()).json.connection.id as string;
    const blocked = await ssrf.api('POST', `/connections/${c}/oauth/start`);
    expect(blocked.status).toBe(400);
    expect(blocked.json.error).toBe('blocked_destination');
  });

  it('uses a client ID metadata document when the server supports it, else a pre-registered client', async () => {
    const h = await setup({ cimd: true });
    const id = (await h.addConnection()).json.connection.id as string;
    const started = await h.api('POST', `/connections/${id}/oauth/start`);
    const metadataUrl = 'https://gw.test/api/v1/oauth/client-metadata.json';
    expect(started.json.registration).toBe('metadata_document');
    expect(new URL(started.json.authorizationUrl).searchParams.get('client_id')).toBe(metadataUrl);
    expect(h.as.registrations).toHaveLength(0);
    const document = await h.fetchApp(metadataUrl);
    expect(document.status).toBe(200);
    expect(await document.json()).toMatchObject({
      client_id: metadataUrl,
      redirect_uris: [CALLBACK],
      token_endpoint_auth_method: 'none',
    });

    const closed = await setup({ registration: false });
    const other = (await closed.addConnection()).json.connection.id as string;
    const needsClient = await closed.api('POST', `/connections/${other}/oauth/start`);
    expect(needsClient.status).toBe(409);
    expect(needsClient.json.error).toBe('client_required');
    const pre = await closed.api('POST', `/connections/${other}/oauth/start`, closed.manager, {
      client: { id: 'my-registered-client' },
    });
    expect(pre.json.registration).toBe('preregistered');
    expect(new URL(pre.json.authorizationUrl).searchParams.get('client_id')).toBe('my-registered-client');
  });
});

describe('upstream OAuth: refresh and revocation', () => {
  it('refreshes before expiry, with the resource indicator, and rotates the refresh token', async () => {
    const h = await setup({ expiresIn: 120 });
    const id = await h.authorized();
    h.clock.now += 90_000;
    const tested = await h.api('POST', `/connections/${id}/test`);
    expect(tested.json.ok).toBe(true);
    const refresh = h.as.tokenRequests.filter((form) => form.get('grant_type') === 'refresh_token');
    expect(refresh).toHaveLength(1);
    expect(refresh[0]?.get('resource')).toBe(OAUTH_UPSTREAM_URL);
    expect(h.as.upstreamAuth.at(-1)).toMatch(/^Bearer at-2-/);
    // The renewed grant is stored: the next use does not refresh again.
    await h.api('POST', `/connections/${id}/test`);
    expect(h.as.tokenRequests.filter((form) => form.get('grant_type') === 'refresh_token')).toHaveLength(1);
    await h.expectNoTokenLeak();
  });

  it('refreshes and retries once when the upstream rejects the access token', async () => {
    const h = await setup();
    const id = await h.authorized();
    h.as.expireAccessTokens();
    const tested = await h.api('POST', `/connections/${id}/test`);
    expect(tested.json).toMatchObject({ ok: true, health: { status: 'connected', lastErrorCode: 'auth_required' } });
    expect(h.as.tokenRequests.filter((form) => form.get('grant_type') === 'refresh_token')).toHaveLength(1);

    // A tool call that hits a 401 marks the connection; the next use renews the aged grant.
    h.as.expireAccessTokens();
    const agent = await connectClient(h.fetchApp, await h.token('mcp:discover mcp:invoke', 'user-1', 'agent'));
    const failed = await agent.callTool({ name: 'mcp_call_tool', arguments: { server: 'secure', tool: 'whoami' } });
    expect(payload(failed).error.code).toBe('auth_required');
    h.clock.now += 61_000;
    const retried = await agent.callTool({ name: 'mcp_call_tool', arguments: { server: 'secure', tool: 'whoami' } });
    expect(retried.content).toEqual([{ type: 'text', text: 'oauth-user' }]);
    expect(h.as.tokenRequests.filter((form) => form.get('grant_type') === 'refresh_token')).toHaveLength(2);
    await h.expectNoTokenLeak();
  });

  it('drops a refresh token the server rejects and asks for a new authorization', async () => {
    const h = await setup();
    const id = await h.authorized();
    h.as.revokeAllRefreshTokens();
    h.as.expireAccessTokens();
    const tested = await h.api('POST', `/connections/${id}/test`);
    expect(tested.json).toMatchObject({ ok: false, error: 'auth_required' });
    expect(tested.json.health.hint).toContain('/oauth/start');
    expect(tested.json.health.auth.oauth).toMatchObject({ issuer: AS_ISSUER, refreshable: false });
    const attempts = h.as.tokenRequests.length;
    await h.api('POST', `/connections/${id}/test`);
    expect(h.as.tokenRequests).toHaveLength(attempts);
  });

  it('keeps using an unexpired token when the authorization server is briefly down', async () => {
    const h = await setup({ expiresIn: 120 });
    const id = await h.authorized();
    h.as.state.failRefresh = true;
    h.clock.now += 90_000;
    expect((await h.api('POST', `/connections/${id}/test`)).json.ok).toBe(true);
    h.clock.now += 60_000;
    const expired = await h.api('POST', `/connections/${id}/test`);
    expect(expired.json).toMatchObject({ ok: false, error: 'transport_error' });
    expect(expired.json.message).toContain('Could not renew');
  });

  it('revokes the grant (refresh then access token) when the connection is deleted', async () => {
    const h = await setup();
    const id = await h.authorized();
    expect((await h.api('DELETE', `/connections/${id}`)).status).toBe(204);
    expect(h.as.revoked.map((entry) => entry.hint)).toEqual(['refresh_token', 'access_token']);
    expect((await h.auditRows('gateway.connection.remove'))[0]).toMatchObject({ detail: { grantRevoked: true } });
    expect(await h.db.prepare('SELECT COUNT(*) AS n FROM upstream_credentials').first()).toEqual({ n: 0 });
    await h.expectNoTokenLeak();

    const noEndpoint = await setup({ revocation: false });
    const other = await noEndpoint.authorized();
    expect((await noEndpoint.api('DELETE', `/connections/${other}`)).status).toBe(204);
    expect((await noEndpoint.auditRows('gateway.connection.remove'))[0]).toMatchObject({
      detail: { grantRevoked: false },
    });
  });

  it('revokes the old grant when the credential is replaced or re-authorized', async () => {
    const h = await setup();
    const id = await h.authorized();
    const again = await h.api('POST', `/connections/${id}/oauth/start`);
    // Re-authorizing reuses the dynamically registered client.
    expect(new URL(again.json.authorizationUrl).searchParams.get('client_id')).toBe('dcr-client-1');
    expect((await h.callback(h.as.approve(again.json.authorizationUrl))).status).toBe(200);
    expect(h.as.revoked).toHaveLength(2);
    await h.api('PATCH', `/connections/${id}`, h.manager, {
      credential: { type: 'api_key', headers: { 'X-Api-Key': 'synthetic-key-0002' } },
    });
    expect(h.as.revoked).toHaveLength(4);
  });
});

describe('connection test action and health view', () => {
  it('reports health without secrets and audits the test', async () => {
    const h = await setup();
    const id = await h.authorized();
    const health = (await h.api('GET', `/connections/${id}/health`)).json.health;
    expect(health).toMatchObject({
      status: 'connected',
      enabled: true,
      lastSuccessAt: START_AT,
      // The failure before authorization stays visible next to the later success.
      lastErrorCode: 'auth_required',
      lastErrorAt: START_AT,
      hint: null,
      auth: {
        type: 'oauth',
        oauth: {
          issuer: AS_ISSUER,
          resource: OAUTH_UPSTREAM_URL,
          scope: 'tools:read offline_access',
          refreshable: true,
          registration: 'dynamic',
          expiresAt: START_AT + 3600 * 1000,
        },
      },
    });
    h.clock.now += 5_000;
    h.as.state.rejectAll = true;
    const failed = await h.api('POST', `/connections/${id}/test`);
    expect(failed.json).toMatchObject({
      ok: false,
      error: 'auth_required',
      health: { status: 'auth_required', lastErrorCode: 'auth_required', lastErrorAt: START_AT + 5_000 },
    });
    expect(failed.json.health.lastSuccessAt).toBe(START_AT);
    expect((await h.auditRows('gateway.connection.test')).at(-1)).toMatchObject({
      outcome: 'error',
      detail: { code: 'auth_required' },
    });
    expect((await h.api('POST', `/connections/nope/test`)).status).toBe(404);
    expect((await h.api('GET', `/connections/${id}/health`, await h.token(MANAGE, 'user-2'))).status).toBe(404);
    await h.expectNoTokenLeak();
  });
});

describe('mcp_diagnose meta-tool', () => {
  it('needs mcp:discover', async () => {
    const h = await setup();
    await h.authorized();
    for (const scope of ['skills:read', 'mcp:invoke']) {
      const client = await connectClient(h.fetchApp, await h.token(scope, 'user-1', 'agent'));
      expect((await client.listTools()).tools.map((tool) => tool.name)).not.toContain('mcp_diagnose');
      // Not registered at all for this token, so the call is refused as an unknown tool.
      await expect(client.callTool({ name: 'mcp_diagnose', arguments: { server: 'secure' } })).rejects.toThrow(
        /not found/,
      );
    }
    // Without a token the MCP endpoint itself answers 401 here (AUTH_MODE=required).
    await expect(connectClient(h.fetchApp)).rejects.toThrow(/invalid_token/);
  });

  it('is owner-scoped: another user cannot see the server', async () => {
    const h = await setup();
    await h.authorized();
    const stranger = await connectClient(h.fetchApp, await h.token('mcp:discover', 'user-2', 'agent'));
    const result = await stranger.callTool({ name: 'mcp_diagnose', arguments: { server: 'secure' } });
    expect(payload(result).error.code).toBe('server_not_found');
  });

  it('returns the same health view as the REST route for a healthy server, without contacting it', async () => {
    const h = await setup();
    const id = await h.authorized();
    const agent = await connectClient(h.fetchApp, await h.token('mcp:discover', 'user-1', 'agent'));
    const before = h.as.upstreamAuth.length;
    const tokenCalls = h.as.tokenRequests.length;
    const updatedAt = (await h.api('GET', `/connections/${id}`)).json.connection.updatedAt;
    h.clock.now += 3_600_000; // past expiry: a refreshing read would call the token endpoint
    const result = await agent.callTool({ name: 'mcp_diagnose', arguments: { server: 'secure' } });
    expect(result.isError).toBeFalsy();
    const rest = (await h.api('GET', `/connections/${id}/health`)).json.health;
    expect(payload(result)).toEqual({ server: 'secure', id, health: rest });
    expect(payload(result).health).toMatchObject({ status: 'connected', hint: null, auth: { type: 'oauth' } });
    expect(h.as.upstreamAuth).toHaveLength(before);
    expect(h.as.tokenRequests).toHaveLength(tokenCalls);
    expect((await h.api('GET', `/connections/${id}`)).json.connection.updatedAt).toBe(updatedAt);
    expect(JSON.stringify(result)).not.toMatch(/at-\d|rt-\d/);
    await h.expectNoTokenLeak();
  });

  it('names the exact REST route for an auth_required server', async () => {
    const h = await setup();
    const id = (await h.addConnection('pending')).json.connection.id as string;
    const agent = await connectClient(h.fetchApp, await h.token('mcp:discover', 'user-1', 'agent'));
    const result = await agent.callTool({ name: 'mcp_diagnose', arguments: { server: 'pending' } });
    expect(payload(result).health).toMatchObject({
      status: 'auth_required',
      lastErrorCode: 'auth_required',
      auth: { type: 'none' },
    });
    expect(payload(result).health.hint).toContain(`POST /api/v1/connections/${id}/oauth/start`);
  });
});
