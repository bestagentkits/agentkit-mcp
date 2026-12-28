import { afterEach, describe, expect, it, vi } from 'vitest';
import { AS_ISSUER, createFakeOAuth, OAUTH_UPSTREAM_URL } from '../upstream/fake-oauth.js';
import { createGatewayHarness, type Payload, payload } from './gateway-harness.js';

/**
 * OAuth authorization code with PKCE on a REST collection (ADR 0044): a person consents in the
 * browser, the gateway refreshes the sealed grant, and a grant that can no longer be refreshed
 * refuses the agent's call with `auth_required` and a person-only consent hint; consenting again
 * serves calls again.
 */

const MANAGE = 'mcp:manage';
const AGENT = 'mcp:discover mcp:invoke';
const REST_BASE = 'https://oauth-upstream.test/rest';
const START_AT = Date.UTC(2026, 11, 17, 12, 0, 0);

type CallResult = { isError?: boolean; structuredContent?: Payload };

afterEach(() => vi.restoreAllMocks());

async function setup(protocols = 'oauth') {
  const clock = { now: START_AT };
  const as = createFakeOAuth(clock);
  const logs: string[] = [];
  for (const method of ['log', 'warn', 'error', 'info', 'debug'] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });
  }
  const restCalls: (string | null)[] = [];
  const intercept = async (request: Request): Promise<Response | undefined> => {
    const url = new URL(request.url);
    if (url.origin === 'https://oauth-upstream.test' && url.pathname.startsWith('/rest/')) {
      const auth = request.headers.get('authorization');
      restCalls.push(auth);
      // The fake upstream's MCP endpoint is the authority on whether the access token is live.
      const probe = await as.fetch(OAUTH_UPSTREAM_URL, {
        method: 'POST',
        headers: {
          ...(auth ? { authorization: auth } : {}),
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
      if (probe.status === 401) return Response.json({ error: 'unauthorized' }, { status: 401 });
      return Response.json({ user: 'ada' });
    }
    if (url.origin === 'https://oauth-upstream.test' || url.origin === AS_ISSUER) return as.fetch(request);
    return undefined;
  };
  const h = await createGatewayHarness(
    { API_VAULT_ENABLED: 'true', API_VAULT_PROTOCOLS: protocols },
    { now: () => clock.now },
    { intercept },
  );
  const manager = await h.token(MANAGE, 'user-1', 'console');
  const reviewer = await h.token(MANAGE, 'user-1', 'console-review');
  const agent = await h.mcp(await h.token(AGENT, 'user-1', 'agent-7'));
  const results: string[] = [];
  const call = async () => {
    const result = (await agent.callTool({
      name: 'mcp_call_tool',
      arguments: { server: 'secure', tool: 'get_me', arguments: {} },
    })) as CallResult;
    results.push(JSON.stringify(result));
    return result;
  };
  const approveAll = async (id: string) => {
    const items = (await h.api('GET', `/connections/${id}/tools?limit=100`, manager)).json.items as Payload[];
    for (const item of items.filter((entry) => entry.state === 'quarantined')) {
      await h.api('PATCH', `/connections/${id}/tools/${item.name}`, reviewer, {
        approve: true,
        fingerprint: item.fingerprint,
      });
    }
  };
  /** Start, approve in the browser, confirm and complete; the person's whole consent. */
  const consent = async (id: string, by = manager) => {
    const started = await h.api('POST', `/connections/${id}/oauth/start`, by, { issuer: AS_ISSUER });
    expect(started.status).toBe(200);
    expect(started.json.resource).toBe(REST_BASE);
    const page = await h.fetchApp(as.approve(started.json.authorizationUrl));
    const html = await page.text();
    const action = /<form method="post" action="([^"]*)">/.exec(html)?.[1] ?? '';
    const field = (name: string) => new RegExp(`name="${name}" value="([^"]*)"`).exec(html)?.[1] ?? '';
    const confirmed = await h.fetchApp(`https://gw.test${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ state: field('state'), nonce: field('nonce') }).toString(),
    });
    const code = /Confirmation code: ([0-9A-Z]{5}-[0-9A-Z]{5})/.exec(await confirmed.text())?.[1];
    const done = await h.api('POST', `/connections/${id}/oauth/complete`, by, { code });
    expect(done.status).toBe(200);
    if (by === manager) await approveAll(id);
  };
  const create = async () => {
    const created = await h.api('POST', '/connections', manager, {
      kind: 'rest',
      name: 'secure',
      environment: { baseUrl: REST_BASE },
      operations: [{ name: 'get_me', method: 'GET', path: '/me', risk: 'read' }],
    });
    expect(created.status).toBe(201);
    return created.json.connection.id as string;
  };
  return { ...h, clock, as, logs, manager, approveAll, call, consent, create, restCalls, results };
}

describe('API Vault protocols: OAuth authorization code on a REST collection', () => {
  it('serves calls after consent, refreshes an expired token, and asks a person to consent again', async () => {
    const h = await setup();
    const id = await h.create();
    await h.consent(id);
    expect((await h.call()).structuredContent?.status).toBe(200);
    expect(h.restCalls.at(-1)).toMatch(/^Bearer at-/);
    const exchange = h.as.tokenRequests.find((form) => form.get('grant_type') === 'authorization_code');
    expect(exchange?.get('code_verifier')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(exchange?.get('resource')).toBe(REST_BASE);

    // An access token past its expiry is refreshed with the sealed refresh token before the call.
    h.clock.now += 3600 * 1000;
    expect((await h.call()).structuredContent?.status).toBe(200);
    const refreshes = () => h.as.tokenRequests.filter((form) => form.get('grant_type') === 'refresh_token').length;
    expect(refreshes()).toBe(1);
    expect(h.as.tokenRequests.at(-1)?.get('resource')).toBe(REST_BASE);

    // A token the API rejects before its expiry: that call is refused and the grant is marked
    // rejected; the next call (once the grant is a minute old) renews it, as for an MCP server.
    h.as.expireAccessTokens();
    expect(payload(await h.call()).error.code).toBe('auth_required');
    h.clock.now += 61_000;
    expect((await h.call()).structuredContent?.status).toBe(200);
    expect(refreshes()).toBe(2);

    // The refresh token is refused: the agent is told a person must consent, and how, sending nothing.
    h.as.revokeAllRefreshTokens();
    h.clock.now += 3600 * 1000;
    const sent = h.restCalls.length;
    const refused = payload(await h.call());
    expect(refused.error.code).toBe('auth_required');
    expect(JSON.stringify(refused)).toContain(`/connections/${id}/oauth/start`);
    expect(h.restCalls.length).toBe(sent);

    // The person consents again: calls are served again.
    await h.consent(id);
    expect((await h.call()).structuredContent?.status).toBe(200);

    const observable = [...h.bodies, ...h.results, ...h.logs].join('\n');
    for (const value of h.as.issuedTokens()) expect(observable).not.toContain(value);
  });

  it('keeps whoever connected the account from approving what it changed', async () => {
    const h = await setup();
    const id = await h.create();
    await h.approveAll(id);
    const tool = async () => (await h.api('GET', `/connections/${id}/tools?limit=100`, h.manager)).json.items[0];
    expect((await tool()).state).toBe('active');

    const other = await h.token(MANAGE, 'user-1', 'other-client');
    await h.consent(id, other);
    const waiting = await tool();
    expect(waiting.state).toBe('quarantined');
    const refused = await h.api('PATCH', `/connections/${id}/tools/get_me`, other, {
      approve: true,
      fingerprint: waiting.fingerprint,
    });
    expect(refused.json.error).toBe('separation_of_duties');
    await h.approveAll(id);
    expect((await h.call()).structuredContent?.status).toBe(200);

    // Connecting again sends the same kind of credential: nothing to review.
    await h.consent(id, other);
    expect((await tool()).state).toBe('active');
    expect((await h.call()).structuredContent?.status).toBe(200);
  });

  it('refuses an issuer that is not https and an OAuth start while oauth is not staged', async () => {
    const h = await setup('oauth');
    const id = await h.create();
    const plain = await h.api('POST', `/connections/${id}/oauth/start`, h.manager, { issuer: 'http://as.test' });
    expect(plain.status).toBe(400);
    const off = await setup('graphql');
    const other = await off.create();
    const refused = await off.api('POST', `/connections/${other}/oauth/start`, off.manager, { issuer: AS_ISSUER });
    expect(refused.json.error).toBe('oauth_not_supported');
    expect(off.as.tokenRequests).toHaveLength(0);
  });
});
