import { describe, expect, it } from 'vitest';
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
    const review = await h.serviceToken(MANAGE, { agent_mode: 'review' });
    expect((await h.api('PUT', '/permissions', review, { mode: 'allow_all' })).status).toBe(403);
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

  it('points at the account page of the hosted gateway', async () => {
    const h = await setup();
    const settings = (await h.api('GET', '/permissions', await h.serviceToken(MANAGE))).json.settingsUrl;
    expect([null, PAGE]).toContain(
      settings === null ? null : settings.replace(/^https:\/\/[^/]+/, 'https://agentkit.best'),
    );
  });
});
