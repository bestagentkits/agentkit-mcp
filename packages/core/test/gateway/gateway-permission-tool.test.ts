import { describe, expect, it } from 'vitest';
import { RESOURCE, rpc } from '../helpers.js';
import { auditRows, createGatewayHarness, type Payload, payload } from './gateway-harness.js';

const MANAGE = 'mcp:manage';
const AGENT = 'mcp:discover mcp:invoke';
const OWNER = 'user-1';
const PAGE = 'https://as.test/account/mcp/permissions';
const RAN: Payload = { ranUpstream: true };

/** A gateway with the shipped (automatic) preset; `fails` has unknown risk, so review holds it. */
async function setup(env: Record<string, string> = { PERMISSION_PRESET: '' }) {
  const h = await createGatewayHarness(env);
  const manager = await h.token(MANAGE, OWNER, 'console');
  const added = await h.addConnection(manager);
  expect(added.status).toBe(201);
  const connectionId = added.json.connection.id as string;
  const agentToken = await h.token(AGENT, OWNER, 'agent');
  const agent = await h.mcp(agentToken);
  const set = async (args: Record<string, unknown> = {}, client = agent) =>
    payload(await client.callTool({ name: 'permission_mode', arguments: args }));
  const call = async (tool: string) => {
    const result = await agent.callTool({
      name: 'mcp_call_tool',
      arguments: { server: 'upstream', tool, arguments: {} },
    });
    try {
      return payload(result);
    } catch {
      return RAN;
    }
  };
  const stored = async () => (await h.api('GET', '/permissions', manager)).json;
  const override = (mode: string, tool?: string) =>
    h.api('PUT', '/permissions/overrides', manager, { connectionId, mode, ...(tool ? { tool } : {}) });
  /** One `permission_mode` call on the 2026-07-28 wire of a client with URL elicitation. */
  const modern = async (args: Record<string, unknown>, extra: Record<string, unknown> = {}): Promise<Payload> => {
    const request = rpc('tools/call', {
      name: 'permission_mode',
      arguments: args,
      ...extra,
      _meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientCapabilities': { elicitation: { url: {} } },
      },
    });
    const res = await h.fetchApp(RESOURCE, {
      ...request,
      headers: {
        ...request.headers,
        authorization: `Bearer ${agentToken}`,
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': 'tools/call',
        'mcp-name': 'permission_mode',
      },
    });
    const text = await res.text();
    const data = text.split('\n').filter((line) => line.startsWith('data:'));
    return (JSON.parse(data.at(-1)?.slice(5) ?? text) as Payload).result;
  };
  return { ...h, manager, connectionId, agent, set, call, stored, override, modern };
}

describe('permission_mode: tightening', () => {
  it('turns review on in one call from the chat, for the calls that follow', async () => {
    const h = await setup();
    expect(await h.set()).toMatchObject({ mode: 'automatic', overrides: [], settingsUrl: PAGE });
    expect(await h.call('fails')).toEqual(RAN);
    expect(await h.set({ mode: 'review' })).toMatchObject({ changed: true, mode: 'review' });
    expect(await h.call('fails')).toMatchObject({ status: 'approval_required' });
    expect(await h.stored()).toMatchObject({ mode: 'default', source: 'chosen' });
    expect(await h.set({ mode: 'review' })).toMatchObject({ changed: false, mode: 'review' });
    const audited = await auditRows(h, 'gateway.permission_mode.set');
    expect(audited).toHaveLength(1);
    expect(audited[0]).toMatchObject({ outcome: 'success', target: '*' });
  });

  it('stores review as chosen where it was only the preset', async () => {
    const h = await setup({ PERMISSION_PRESET: 'review' });
    expect(await h.set({ mode: 'review' })).toMatchObject({ changed: true, mode: 'review' });
    expect(await h.stored()).toMatchObject({ mode: 'default', source: 'chosen' });
  });

  it('sets ask and deny on a server and one tool, by name', async () => {
    const h = await setup();
    const asked = await h.set({ server: 'upstream', tool: 'fails', override: 'ask' });
    expect(asked).toMatchObject({
      changed: true,
      mode: 'automatic',
      overrides: [{ server: 'upstream', tool: 'fails', override: 'ask' }],
    });
    expect(await h.call('fails')).toMatchObject({ status: 'approval_required', reason: 'policy_approve' });
    expect((await h.set({ server: 'upstream', override: 'deny' })).changed).toBe(true);
    expect((await h.call('fails')).error.code).toBe('policy_denied');
  });

  it('removes an auto override, which only makes calls ask more', async () => {
    const h = await setup();
    await h.set({ mode: 'review' });
    await h.override('auto', 'fails');
    expect(await h.call('fails')).toEqual(RAN);
    expect(await h.set({ server: 'upstream', tool: 'fails', override: 'inherit' })).toMatchObject({ changed: true });
    expect(await h.call('fails')).toMatchObject({ status: 'approval_required' });
  });

  it('says what review does not hold, and that a deny replaced an ask', async () => {
    const h = await setup();
    await h.override('auto', 'fails');
    expect(await h.set({ mode: 'review' })).toMatchObject({ mode: 'review', runsWithoutAsking: ['upstream/fails'] });
    await h.db
      .prepare(
        `INSERT INTO policies (id, owner, level, target, action, effect, created_at)
         VALUES ('env', ?, 'environment', ?, 'invoke', 'allow', 1)`,
      )
      .bind(OWNER, `${h.connectionId}/prod`)
      .run();
    expect((await h.set()).runsWithoutAsking).toEqual(['upstream/fails', 'upstream (an environment set to Auto)']);
    expect((await h.stored()).autoEnvironments).toEqual([{ connectionId: h.connectionId, environmentId: 'prod' }]);
    await h.set({ server: 'upstream', override: 'ask' });
    expect((await h.set({ server: 'upstream', override: 'deny' })).note).toContain('replaced an ask');
  });

  it('tells of a switch ahead, and choosing review cancels it even under an account-wide deny', async () => {
    const h = await setup();
    await h.db
      .prepare("INSERT INTO permission_choices (owner, mode, updated_at) VALUES (?, 'notice', 0)")
      .bind(OWNER)
      .run();
    expect(await h.set()).toMatchObject({ mode: 'review', chosen: false, upcoming: expect.stringContaining('a day') });
    await h.api('POST', '/policies', h.manager, { action: 'invoke', effect: 'deny' });
    expect(await h.set({ mode: 'review' })).toMatchObject({ changed: true, mode: 'custom' });
    expect(await h.set({ mode: 'review' })).toMatchObject({ changed: false });
    expect((await h.stored()).upcoming).toBeNull();
    expect(await auditRows(h, 'gateway.permission_mode.set')).toHaveLength(1);
  });

  it('never puts anything weaker in place of a stricter rule', async () => {
    const h = await setup();
    await h.override('deny', 'fails');
    expect(await h.set({ server: 'upstream', tool: 'fails', override: 'ask' })).toMatchObject({
      changed: false,
      note: expect.stringContaining('stricter'),
      overrides: [{ override: 'deny' }],
    });
    const rule = await h.api('POST', '/policies', h.manager, { action: 'invoke', effect: 'approve' });
    expect(await h.set({ mode: 'review' })).toMatchObject({ changed: false, mode: 'custom' });
    expect((await h.stored()).userPolicyIds).toEqual([rule.json.policy.id]);
  });
});

describe('permission_mode: loosening stays with the person', () => {
  it('answers the settings page and changes nothing', async () => {
    const h = await setup();
    await h.set({ mode: 'review' });
    await h.override('ask', 'fails');
    const before = await h.stored();
    for (const args of [
      { mode: 'automatic' },
      { server: 'upstream', override: 'auto' },
      { server: 'upstream', tool: 'fails', override: 'auto' },
      { server: 'upstream', tool: 'fails', override: 'inherit' },
    ]) {
      const answer = await h.set(args);
      expect(answer, JSON.stringify(args)).toMatchObject({ status: 'confirmation_required', changed: false });
      expect(answer.next).toContain(PAGE);
    }
    expect(await h.stored()).toEqual(before);
    expect(await h.call('fails')).toMatchObject({ status: 'approval_required' });
    const denied = (await auditRows(h, 'gateway.permission_override.set')).filter((row) => row.outcome === 'denied');
    expect(denied).toHaveLength(3);
  });

  it('sends the person to the page in-band, and believes the stored mode, not the client', async () => {
    const h = await setup();
    await h.set({ mode: 'review' });
    const args = { mode: 'automatic' };
    const first = await h.modern(args);
    expect(first.resultType).toBe('input_required');
    expect(first.inputRequests.permission_mode.params.url).toBe(PAGE);

    const accept = { inputResponses: { permission_mode: { action: 'accept' } } };
    expect(payload(await h.modern(args, accept))).toMatchObject({ status: 'confirmation_required', mode: 'review' });
    expect(await h.call('fails')).toMatchObject({ status: 'approval_required' });
    const declined = await h.modern(args, { inputResponses: { permission_mode: { action: 'decline' } } });
    expect(payload(declined)).toMatchObject({ status: 'not_confirmed', mode: 'review' });

    // The person chooses it, signed in directly; the agent's repeated call then sees it.
    expect((await h.api('PUT', '/permissions', h.manager, { mode: 'allow_all' })).status).toBe(200);
    expect(payload(await h.modern(args, accept))).toMatchObject({ changed: false, mode: 'automatic' });
    expect(await h.call('fails')).toEqual(RAN);
  });
});

describe('permission_mode: who and what', () => {
  it('is offered to a person’s agent only', async () => {
    const h = await setup({ PERMISSION_PRESET: '', GATEWAY_LIST_ALL_TOOLS: 'true' });
    const names = async (token: string) => (await (await h.mcp(token)).listTools()).tools.map((tool) => tool.name);
    expect(await names(await h.token(AGENT, OWNER, 'agent'))).toContain('permission_mode');
    expect(await names(await h.token('mcp:discover', OWNER, 'agent'))).not.toContain('permission_mode');
    const service = 'aksvc_CCCCCCCCCCCCCCCCCCCCCC';
    const machine = await h.issuer.sign(
      {
        sub: service,
        client_id: service,
        principal_type: 'service',
        owner_type: 'user',
        owner_id: OWNER,
        scope: AGENT,
      },
      { expiresIn: '60s' },
    );
    expect(await names(machine)).not.toContain('permission_mode');
  });

  it('refuses unclear input and names nothing outside the exposure profile', async () => {
    const h = await setup();
    const code = async (args: Record<string, unknown>) => (await h.set(args)).error?.code;
    expect(await code({ mode: 'review', server: 'upstream' })).toBe('invalid_request');
    expect(await code({ override: 'ask' })).toBe('invalid_request');
    expect(await code({ server: 'upstream' })).toBe('invalid_request');
    expect(await code({ server: 'nope', override: 'ask' })).toBe('server_not_found');
    expect(await code({ server: 'upstream', tool: 'nope', override: 'ask' })).toBe('tool_not_found');

    await h.override('ask', 'fails');
    const hide = { level: 'tool', target: `${h.connectionId}/fails`, action: 'discover', effect: 'deny' };
    const rule = await h.api('POST', '/policies', h.manager, hide);
    expect((await h.set()).overrides).toEqual([]);
    expect(await code({ server: 'upstream', tool: 'fails', override: 'deny' })).toBe('tool_not_found');
    await h.api('DELETE', `/policies/${rule.json.policy.id}`, h.manager);
    expect((await h.set()).overrides).toHaveLength(1);
    const profile = await h.api('POST', '/profiles', h.manager, {
      name: 'narrow',
      isDefault: true,
      mode: 'direct',
      connections: [],
    });
    expect(profile.status).toBe(201);
    expect((await h.set()).overrides).toEqual([]);
    expect(await code({ server: 'upstream', override: 'ask' })).toBe('server_not_found');
  });
});

describe('POST /permissions/tighten', () => {
  it('tightens and never loosens, whoever calls it', async () => {
    const h = await setup();
    const tighten = (body: Record<string, unknown>) => h.api('POST', '/permissions/tighten', h.manager, body);
    expect((await tighten({ mode: 'default' })).json).toMatchObject({
      changed: true,
      permissions: { mode: 'default', source: 'chosen' },
    });
    const target = { connectionId: h.connectionId, tool: 'fails' };
    expect((await tighten({ ...target, mode: 'deny' })).json).toMatchObject({ changed: true });
    expect((await tighten({ ...target, mode: 'deny' })).json).toMatchObject({ changed: false });
    const asked = await tighten({ ...target, mode: 'ask' });
    expect(asked).toMatchObject({ status: 200, json: { changed: false } });
    expect(asked.json.permissions.overrides).toMatchObject([{ tool: 'fails', mode: 'deny' }]);
    for (const body of [
      { mode: 'allow_all' },
      { ...target, mode: 'auto' },
      { ...target, mode: 'inherit' },
      { mode: 'default', connectionId: h.connectionId },
    ]) {
      expect((await tighten(body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await tighten({ connectionId: 'other', mode: 'ask' })).json.error).toBe('invalid_target');
  });

  it('refuses a token that can invoke tools, as every management change does', async () => {
    const h = await setup();
    const both = await h.token(`${MANAGE} ${AGENT}`, OWNER, 'agent');
    expect((await h.api('POST', '/permissions/tighten', both, { mode: 'default' })).status).toBe(403);
  });
});
