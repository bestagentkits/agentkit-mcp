import { describe, expect, it } from 'vitest';
import { auditRows, countRows, createGatewayHarness, payload } from './gateway-harness.js';

const OWNER = 'user-1';
const CLIENT = 'aksvc_CCCCCCCCCCCCCCCCCCCCCC';
const MANAGE = 'mcp:manage';
const AGENT = 'mcp:discover mcp:invoke';

type Harness = Awaited<ReturnType<typeof createGatewayHarness>>;

/** A client credentials token as the AgentKit authorization server issues it for this gateway. */
const serviceToken = (h: Harness, scope: string, client = CLIENT) =>
  h.issuer.sign(
    { sub: client, client_id: client, principal_type: 'service', owner_type: 'user', owner_id: OWNER, scope },
    { expiresIn: '60s' },
  );

interface ActorRow {
  subject: string | null;
  client_id: string | null;
  principal_kind: string | null;
  actor_chain: string | null;
  service_owner: string | null;
  outcome: string;
  detail: string | null;
}

async function actorRows(h: Harness, action: string): Promise<ActorRow[]> {
  const { results } = await h.db
    .prepare(
      `SELECT subject, client_id, principal_kind, actor_chain, service_owner, outcome, detail
       FROM audit_events WHERE action = ? ORDER BY at, rowid`,
    )
    .bind(action)
    .all<ActorRow>();
  return results;
}

describe('gateway: service principals', () => {
  it('serves the gateway tools a service token holds, and reports the caller as a service', async () => {
    const h = await createGatewayHarness();
    const agent = await h.mcp(await serviceToken(h, `${AGENT} account:read account:financial:read`));
    const names = (await agent.listTools()).tools.map((tool) => tool.name);
    expect(names).toEqual(expect.arrayContaining(['mcp_list_servers', 'mcp_search_tools', 'mcp_call_tool']));
    const info = payload(await agent.callTool({ name: 'server_info', arguments: {} }));
    expect(info.principal).toEqual({ subject: CLIENT, clientId: CLIENT, kind: 'service', scopes: AGENT.split(' ') });
    const gateway = info.capabilities.modules.find((module: { id: string }) => module.id === 'gateway');
    expect(gateway.servicePrincipals).toBe(true);
  });

  it("never sees its owner's connections, through MCP or the management API", async () => {
    const h = await createGatewayHarness();
    const added = await h.addConnection(await h.token(MANAGE, OWNER, 'console'));
    expect(added.status).toBe(201);
    const id = added.json.connection.id as string;

    const agent = await h.mcp(await serviceToken(h, AGENT));
    expect(payload(await agent.callTool({ name: 'mcp_list_servers', arguments: {} })).servers).toEqual([]);
    const call = payload(
      await agent.callTool({ name: 'mcp_call_tool', arguments: { server: 'upstream', tool: 'echo', arguments: {} } }),
    );
    expect(call.error.code).toBe('server_not_found');

    const manager = await serviceToken(h, MANAGE);
    expect((await h.api('GET', '/connections', manager)).json.items).toEqual([]);
    expect((await h.api('GET', `/connections/${id}`, manager)).status).toBe(404);
    expect((await h.api('DELETE', `/connections/${id}`, manager)).status).toBe(404);
    // The owner's connection is untouched.
    expect((await h.api('GET', `/connections/${id}`, await h.token(MANAGE, OWNER, 'console'))).status).toBe(200);
  });

  it('calls read-only tools in its own tenant and is refused human approval, with no pending request', async () => {
    const h = await createGatewayHarness();
    expect((await h.addConnection(await serviceToken(h, MANAGE))).status).toBe(201);
    const agent = await h.mcp(await serviceToken(h, AGENT));
    const echo = await agent.callTool({
      name: 'mcp_call_tool',
      arguments: { server: 'upstream', tool: 'echo', arguments: { text: 'hi' } },
    });
    expect(echo.isError).not.toBe(true);

    const gated = payload(
      await agent.callTool({ name: 'mcp_call_tool', arguments: { server: 'upstream', tool: 'fails', arguments: {} } }),
    );
    expect(gated.error.code).toBe('approval_unavailable');
    expect(gated.status).toBeUndefined();
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM approvals')).toBe(0);
    const denied = (await auditRows(h, 'gateway.tool.invoke')).find((row) => row.outcome === 'denied');
    expect(denied?.detail.reason).toBe('approval_unavailable');
  });

  it('may tighten its own policies but never add an allow rule', async () => {
    const h = await createGatewayHarness();
    const manager = await serviceToken(h, MANAGE);
    const allow = await h.api('POST', '/policies', manager, { action: 'invoke', effect: 'allow' });
    expect(allow.status).toBe(403);
    expect(allow.json.error).toBe('principal_not_allowed');
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM policies')).toBe(0);
    expect((await h.api('POST', '/policies', manager, { action: 'invoke', effect: 'deny' })).status).toBe(201);
    expect((await h.api('POST', '/policies', manager, { action: 'invoke', effect: 'approve' })).status).toBe(201);
    const [refusal] = await actorRows(h, 'gateway.policy.add');
    expect(refusal).toMatchObject({ outcome: 'denied', principal_kind: 'service', client_id: CLIENT });
  });

  it('records the explicit actor on every audit event, never a token', async () => {
    const h = await createGatewayHarness();
    const manager = await serviceToken(h, MANAGE);
    expect((await h.addConnection(manager)).status).toBe(201);
    const agentToken = await serviceToken(h, AGENT);
    const agent = await h.mcp(agentToken);
    await agent.callTool({ name: 'mcp_call_tool', arguments: { server: 'upstream', tool: 'echo', arguments: {} } });

    const [invoke] = await actorRows(h, 'gateway.tool.invoke');
    expect(invoke).toMatchObject({
      subject: CLIENT,
      client_id: CLIENT,
      principal_kind: 'service',
      actor_chain: null,
      service_owner: `user:${OWNER}`,
    });
    const { results } = await h.db.prepare('SELECT * FROM audit_events').all<Record<string, unknown>>();
    const dump = JSON.stringify(results);
    for (const token of [manager, agentToken]) expect(dump).not.toContain(token);

    // A person and a delegated actor are recorded as such.
    const person = await h.mcp(await h.token(AGENT, OWNER, 'desktop'));
    await person.callTool({ name: 'mcp_list_servers', arguments: {} });
    const delegated = await h.mcp(
      await h.issuer.sign({ sub: OWNER, client_id: 'desktop', scope: AGENT, act: { sub: 'ci-agent' } }),
    );
    await delegated.callTool({ name: 'mcp_call_tool', arguments: { server: 'none', tool: 'echo', arguments: {} } });
    const people = (await actorRows(h, 'gateway.tool.invoke')).filter((row) => row.subject === OWNER);
    expect(people).toEqual([
      expect.objectContaining({ principal_kind: 'delegated', actor_chain: '["ci-agent"]', service_owner: null }),
    ]);
  });
});

describe('gateway: approvals need a person', () => {
  async function pendingApproval() {
    const h = await createGatewayHarness();
    expect((await h.addConnection(await h.token(MANAGE, OWNER, 'console'))).status).toBe(201);
    const agent = await h.mcp(await h.token(AGENT, OWNER, 'agent'));
    const pending = payload(
      await agent.callTool({ name: 'mcp_call_tool', arguments: { server: 'upstream', tool: 'fails', arguments: {} } }),
    );
    expect(pending.status).toBe('approval_required');
    return { h, approvalId: pending.approvalId as string };
  }

  it('refuses a decision from a service principal, whatever approval it names', async () => {
    const { h, approvalId } = await pendingApproval();
    const decided = await h.api('POST', `/approvals/${approvalId}/decision`, await serviceToken(h, MANAGE), {
      decision: 'approved',
    });
    expect(decided.status).toBe(403);
    expect(decided.json.error).toBe('principal_not_allowed');
    const [audit] = await actorRows(h, 'gateway.approval.decide');
    expect(audit).toMatchObject({ outcome: 'denied', principal_kind: 'service' });
    expect(JSON.parse(audit?.detail ?? '{}').reason).toBe('principal_not_allowed');
  });

  it("refuses a decision from a delegated actor on the owner's own approval", async () => {
    const { h, approvalId } = await pendingApproval();
    const delegated = await h.issuer.sign({ sub: OWNER, client_id: 'console', scope: MANAGE, act: { sub: 'bot' } });
    const decided = await h.api('POST', `/approvals/${approvalId}/decision`, delegated, { decision: 'approved' });
    expect(decided.status).toBe(403);
    expect(decided.json.error).toBe('principal_not_allowed');
    // The person can still decide it.
    const person = await h.api('POST', `/approvals/${approvalId}/decision`, await h.token(MANAGE, OWNER, 'console'), {
      decision: 'approved',
    });
    expect(person.status).toBe(200);
    expect(person.json.approval.status).toBe('approved');
  });
});
