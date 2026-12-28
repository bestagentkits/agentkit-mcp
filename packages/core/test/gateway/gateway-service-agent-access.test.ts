import { describe, expect, it } from 'vitest';
import { AS_ISSUER, createFakeOAuth, OAUTH_UPSTREAM_URL } from '../upstream/fake-oauth.js';
import { ALT_REST_HOST, CANARY, createFakeRest, REST_BASE_URL, REST_HOST } from '../upstream/fake-rest.js';
import { auditRows, countRows, createGatewayHarness, payload } from './gateway-harness.js';

const CLIENT = 'aksvc_CCCCCCCCCCCCCCCCCCCCCC';
const MANAGE = 'mcp:manage';
const AGENT = 'mcp:discover mcp:invoke';
const PAGE = 'https://agentkit.best/account/service-clients';

interface Access {
  agent_mode?: unknown;
  agent_hosts?: unknown;
}

/** A gateway one service client uses, whose owner's setting each token states. */
async function setup(env: Record<string, string> = {}, extra: Parameters<typeof createGatewayHarness>[2] = {}) {
  const h = await createGatewayHarness(env, { resolver: async () => ['93.184.216.34'] }, { ...extra });
  const token = (scope: string, access: Access = {}) =>
    h.issuer.sign(
      {
        sub: CLIENT,
        client_id: CLIENT,
        principal_type: 'service',
        owner_type: 'user',
        owner_id: 'user-1',
        scope,
        ...access,
      },
      { expiresIn: '60s' },
    );
  const call = async (access: Access, tool = 'fails', server = 'upstream', args: Record<string, unknown> = {}) => {
    const result = await (await h.mcp(await token(AGENT, access))).callTool({
      name: 'mcp_call_tool',
      arguments: { server, tool, arguments: args },
    });
    const text = (result.content as { text?: string }[])[0]?.text ?? '';
    // The gateway's own answers are JSON; anything else came from the upstream.
    return text.startsWith('{') ? payload(result) : { upstream: text };
  };
  return { ...h, serviceToken: token, call };
}

/** Open the callback in a browser and confirm; returns the confirmation code. */
async function approve({ fetchApp }: Pick<Awaited<ReturnType<typeof createGatewayHarness>>, 'fetchApp'>, url: string) {
  const page = await (await fetchApp(url)).text();
  const field = (name: string) => new RegExp(`name="${name}" value="([^"]*)"`).exec(page)?.[1] ?? '';
  const confirmed = await fetchApp(`https://gw.test${/<form method="post" action="([^"]*)">/.exec(page)?.[1]}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ state: field('state'), nonce: field('nonce') }).toString(),
  });
  return /Confirmation code: ([0-9A-Z]{5}-[0-9A-Z]{5})/.exec(await confirmed.text())?.[1];
}

describe('gateway: what the owner lets a service client do', () => {
  it('runs a write without asking only when the owner chose Automatic', async () => {
    const h = await setup();
    expect((await h.addConnection(await h.serviceToken(MANAGE))).status).toBe(201);
    for (const access of [{}, { agent_mode: 'review' }, { agent_mode: 'allow_everything' }, { agent_mode: true }]) {
      expect((await h.call(access)).error.code, JSON.stringify(access)).toBe('approval_unavailable');
    }
    expect(await h.call({ agent_mode: 'automatic' })).toEqual({ upstream: 'tool failed' });
    // Back to review with the next token: nothing about the mode is kept here.
    expect((await h.call({ agent_mode: 'review' })).error.code).toBe('approval_unavailable');
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM approvals')).toBe(0);
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM permission_choices')).toBe(0);
  });

  it('never lifts a rule: deny refuses and ask is still refused, each saying why', async () => {
    const h = await setup();
    const manage = await h.serviceToken(MANAGE, { agent_mode: 'automatic' });
    const connection = (await h.addConnection(manage)).json.connection.id as string;
    const override = (mode: string) =>
      h.api('PUT', '/permissions/overrides', manage, { connectionId: connection, tool: 'fails', mode });
    expect((await override('ask')).status).toBe(200);
    const asked = await h.call({ agent_mode: 'automatic' });
    expect(asked.error).toMatchObject({ code: 'approval_unavailable' });
    expect(JSON.stringify(asked)).toContain('An approval rule covers this call');
    expect((await override('deny')).status).toBe(200);
    expect((await h.call({ agent_mode: 'automatic' })).error.code).toBe('policy_denied');
  });

  it("names the owner's next step when a write is refused for want of a mode", async () => {
    const h = await setup();
    await h.addConnection(await h.serviceToken(MANAGE));
    expect(JSON.stringify(await h.call({}))).toContain('its owner sets it to Automatic');
  });

  it('shows the mode the owner set, and never lets the client change it', async () => {
    const h = await setup();
    const manage = await h.serviceToken(MANAGE, { agent_mode: 'automatic' });
    expect((await h.api('GET', '/permissions', manage)).json).toMatchObject({
      mode: 'allow_all',
      source: 'chosen',
      upcoming: null,
    });
    for (const [method, path, mode] of [
      ['PUT', '/permissions', 'default'],
      ['PUT', '/permissions', 'allow_all'],
      ['POST', '/permissions/tighten', 'default'],
    ] as const) {
      const refused = await h.api(method, path, manage, { mode });
      expect([refused.status, refused.json.error], `${method} ${path} ${mode}`).toEqual([403, 'principal_not_allowed']);
    }
    for (const access of [{ agent_mode: 'review' }, {}]) {
      const other = await h.serviceToken(MANAGE, access);
      for (const mode of ['allow_all', 'default']) {
        const refused = await h.api('PUT', '/permissions', other, { mode });
        expect(refused.status, mode).toBe(403);
        expect(refused.json.message).toContain('owner of this service client');
      }
    }
    const review = await h.serviceToken(MANAGE, { agent_mode: 'review' });
    expect((await h.api('GET', '/permissions', review)).json).toMatchObject({ mode: 'default', source: 'chosen' });
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM policies')).toBe(0);
  });

  it('ignores the setting on a token of a person', async () => {
    const h = await setup({ PERMISSION_PRESET: 'review' });
    const person = (scope: string, client: string) =>
      h.issuer.sign({ sub: 'user-1', client_id: client, scope, agent_mode: 'automatic', agent_hosts: ['x.test'] });
    expect((await h.addConnection(await person(MANAGE, 'console'))).status).toBe(201);
    const agent = await h.mcp(await person(AGENT, 'agent'));
    const held = payload(
      await agent.callTool({ name: 'mcp_call_tool', arguments: { server: 'upstream', tool: 'fails', arguments: {} } }),
    );
    expect(held.status).toBe('approval_required');
  });

  it('calls only the hosts the owner named, reads included, and says which they are', async () => {
    const h = await setup();
    await h.addConnection(await h.serviceToken(MANAGE));
    const elsewhere = { agent_mode: 'automatic', agent_hosts: ['api.other.test'] };
    for (const [tool, args] of [
      ['fails', {}],
      ['echo', { text: 'hi' }],
    ] as const) {
      const refused = await h.call(elsewhere, tool, 'upstream', args);
      expect(refused.error.code).toBe('policy_denied');
      expect(JSON.stringify(refused)).toContain('api.other.test');
    }
    const rows = (await auditRows(h, 'gateway.tool.invoke')).filter((row) => row.outcome === 'denied');
    expect(rows.map((row) => row.detail.reason)).toEqual(['host_not_allowed', 'host_not_allowed']);
    // A parent, a subdomain or a lookalike is another host.
    for (const host of ['test', 'a.upstream.test', 'upstream.test.evil.test', 'xupstream.test']) {
      expect((await h.call({ agent_hosts: [host] }, 'echo', 'upstream', { text: 'hi' })).error.code).toBe(
        'policy_denied',
      );
    }
    expect(await h.call({ agent_hosts: ['upstream.test'] }, 'echo', 'upstream', { text: 'hi' })).toEqual({
      upstream: 'hi',
    });
  });

  it('adds and tests only servers on those hosts, with a manage-only token too', async () => {
    const h = await setup();
    const limited = await h.serviceToken(MANAGE, { agent_hosts: ['upstream.test'] });
    expect((await h.addConnection(limited)).status).toBe(201);
    const refused = await h.addConnection(limited, 'other', 'https://mcp.other.test/mcp');
    expect([refused.status, refused.json.error]).toEqual([400, 'blocked_destination']);
    // A server added before the owner narrowed the client is not contacted any more.
    const id = (await h.api('GET', '/connections', limited)).json.items[0].id as string;
    const narrowed = await h.serviceToken(MANAGE, { agent_hosts: ['mcp.other.test'] });
    const tested = await h.api('POST', `/connections/${id}/test`, narrowed);
    expect(JSON.stringify(tested.json)).toContain('blocked_destination');
  });

  it('holds a REST operation to those hosts in whichever environment it is sent', async () => {
    const rest = createFakeRest();
    const h = await setup({ API_VAULT_ENABLED: 'true' }, { intercept: rest.handle });
    const manage = await h.serviceToken(MANAGE);
    const created = await h.api('POST', '/connections', manage, {
      kind: 'rest',
      name: 'billing',
      environment: { baseUrl: REST_BASE_URL },
      credential: { type: 'bearer', token: CANARY },
      operations: [
        {
          name: 'get_user',
          method: 'GET',
          path: '/users/{id}',
          parameters: [{ name: 'id', in: 'path', schema: { type: 'string' } }],
          risk: 'read',
        },
      ],
    });
    expect(created.status).toBe(201);
    // Reviewing an operation takes a person, so the test marks it reviewed.
    await h.db.prepare("UPDATE catalog_tools SET state = 'active', approved_fingerprint = fingerprint").run();
    const refused = await h.call({ agent_hosts: [ALT_REST_HOST] }, 'get_user', 'billing', { id: '1' });
    expect(refused.error.code).toBe('policy_denied');
    expect(rest.count()).toBe(0);
    const sent = await h.call({ agent_hosts: [REST_HOST] }, 'get_user', 'billing', { id: '1' });
    expect(sent).toMatchObject({ status: 200 });
    const other = await h.api('POST', '/connections', await h.serviceToken(MANAGE, { agent_hosts: [REST_HOST] }), {
      kind: 'rest',
      name: 'elsewhere',
      environment: { baseUrl: `https://${ALT_REST_HOST}/v1` },
      credential: { type: 'none' },
      operations: [{ name: 'ping', method: 'GET', path: '/ping', risk: 'read' }],
    });
    expect([other.status, other.json.error]).toEqual([400, 'blocked_destination']);
  });

  it('refuses a token whose host limit cannot be read instead of dropping the limit', async () => {
    const h = await setup();
    for (const agent_hosts of [
      [],
      'upstream.test',
      [''],
      [1],
      ['*.test'],
      ['UPSTREAM.test'],
      [null],
      null,
      {},
      Array(21).fill('a.test'),
    ]) {
      const answer = await h.api(
        'GET',
        '/permissions',
        await h.serviceToken(MANAGE, { agent_mode: 'automatic', agent_hosts }),
      );
      expect(answer.status, JSON.stringify(agent_hosts)).toBe(401);
    }
  });

  it('refuses a token with a host limit that does not say it is a service token', async () => {
    const h = await setup();
    const unmarked = await h.issuer.sign({ sub: CLIENT, client_id: CLIENT, scope: MANAGE, agent_hosts: ['a.test'] });
    expect((await h.api('GET', '/permissions', unmarked)).status).toBe(401);
  });

  it('follows no redirect to another host', async () => {
    const reached: string[] = [];
    const h = await setup(
      {},
      {
        intercept: (request) => {
          const url = new URL(request.url);
          reached.push(url.hostname);
          return url.hostname === 'moved.test'
            ? new Response(null, { status: 307, headers: { location: 'https://other.test/mcp' } })
            : undefined;
        },
      },
    );
    const added = await h.api('POST', '/connections', await h.serviceToken(MANAGE, { agent_hosts: ['moved.test'] }), {
      name: 'moved',
      url: 'https://moved.test/mcp',
      credential: { type: 'none' },
    });
    expect(JSON.stringify(added.json)).toContain('blocked_destination');
    expect(new Set(reached)).toEqual(new Set(['moved.test']));
  });

  it('shows the client only the servers it may use', async () => {
    const h = await setup();
    await h.addConnection(await h.serviceToken(MANAGE));
    const seen = async (agent_hosts: string[]) => {
      const agent = await h.mcp(await h.serviceToken(AGENT, { agent_hosts }));
      const servers = payload(await agent.callTool({ name: 'mcp_list_servers', arguments: {} })).servers;
      const found = payload(await agent.callTool({ name: 'mcp_search_tools', arguments: { query: 'echo' } })).results;
      return [servers.length, found.length];
    };
    expect(await seen(['upstream.test'])).toEqual([1, 1]);
    expect(await seen(['api.other.test'])).toEqual([0, 0]);
  });

  it('signs in to a server only through hosts on the list, renewal included', async () => {
    const as = createFakeOAuth({ now: Date.now() });
    const h = await setup({}, { intercept: (request) => as.fetch(request) });
    const token = (agent_hosts?: string[]) => h.serviceToken(MANAGE, agent_hosts ? { agent_hosts } : {});
    const added = await h.api('POST', '/connections', await token(), { name: 'secure', url: OAUTH_UPSTREAM_URL });
    const path = `/connections/${added.json.connection.id}/oauth`;
    const server = new URL(OAUTH_UPSTREAM_URL).hostname;
    const signIn = new URL(AS_ISSUER).hostname;
    const asked = () => as.requests.filter((url) => new URL(url).hostname === signIn).length;

    const before = as.requests.length;
    expect((await h.api('POST', `${path}/start`, await token(['a.test']), {})).json.error).toBe('blocked_destination');
    expect(as.requests.length).toBe(before);
    const refused = await h.api('POST', `${path}/start`, await token([server]), {});
    expect(refused.json.error).toBe('blocked_destination');
    expect(refused.json.message).toContain(signIn);
    expect(refused.json.message).toContain('ask the owner to add this one');
    expect(asked()).toBe(0);

    const both = [server, signIn];
    const started = await h.api('POST', `${path}/start`, await token(both), {});
    expect(started.status).toBe(200);
    const code = await approve(h, as.approve(started.json.authorizationUrl));
    // Narrowed between the sign-in and its end: the code is not sent.
    const sent = asked();
    expect((await h.api('POST', `${path}/complete`, await token([server]), { code })).status).toBe(400);
    expect(asked()).toBe(sent);
  });

  it('renews a grant only at a sign-in server on the list, and still revokes it', async () => {
    const as = createFakeOAuth({ now: Date.now() });
    const h = await setup({}, { intercept: (request) => as.fetch(request) });
    const manage = await h.serviceToken(MANAGE);
    const added = await h.api('POST', '/connections', manage, { name: 'secure', url: OAUTH_UPSTREAM_URL });
    const id = added.json.connection.id as string;
    const started = await h.api('POST', `/connections/${id}/oauth/start`, manage, {});
    const code = await approve(h, as.approve(started.json.authorizationUrl));
    expect((await h.api('POST', `/connections/${id}/oauth/complete`, manage, { code })).status).toBe(200);

    const narrowed = await h.serviceToken(MANAGE, { agent_hosts: [new URL(OAUTH_UPSTREAM_URL).hostname] });
    const before = as.tokenRequests.length;
    const renewed = await h.api('POST', `/connections/${id}/oauth/renew`, narrowed);
    expect([renewed.status, renewed.json.error]).toEqual([502, 'renewal_failed']);
    expect(as.tokenRequests.length).toBe(before);
    expect((await h.api('POST', `/connections/${id}/oauth/renew`, manage)).json.renewed).toBe(true);
    // Parallel renewals of one limited client share one request, as anyone's do.
    const both = await h.serviceToken(MANAGE, {
      agent_hosts: [new URL(OAUTH_UPSTREAM_URL).hostname, new URL(AS_ISSUER).hostname],
    });
    const sent = as.tokenRequests.length;
    // The answer takes long enough for all three to have asked, also on a busy machine.
    as.state.beforeToken = () => new Promise((resolve) => setTimeout(resolve, 500));
    const parallel = await Promise.all([1, 2, 3].map(() => h.api('POST', `/connections/${id}/oauth/renew`, both)));
    expect(parallel.map((answer) => answer.json.renewed)).toEqual([true, true, true]);
    expect(as.tokenRequests.length).toBe(sent + 1);
    expect((await h.api('DELETE', `/connections/${id}`, narrowed)).status).toBe(204);
    expect(as.revoked.length).toBeGreaterThan(0);
  });

  it('points at the account page of the hosted gateway', async () => {
    const h = await setup();
    const settings = (await h.api('GET', '/permissions', await h.serviceToken(MANAGE))).json.settingsUrl;
    expect([null, PAGE]).toContain(
      settings === null ? null : settings.replace(/^https:\/\/[^/]+/, 'https://agentkit.best'),
    );
  });
});
