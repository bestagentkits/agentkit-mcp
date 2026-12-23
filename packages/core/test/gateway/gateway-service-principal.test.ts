import { describe, expect, it } from 'vitest';
import { MAX_CONNECTIONS_PER_OWNER, MAX_POLICIES_PER_OWNER } from '../../src/modules/gateway/limits.js';
import { MAX_PENDING_FLOWS_PER_OWNER } from '../../src/upstream/oauth-flow-store.js';
import {
  auditRows,
  countRows,
  createGatewayHarness,
  onlyAgentSends,
  payload,
  stoppedClock,
} from './gateway-harness.js';

const OWNER = 'user-1';
const CLIENT = 'aksvc_CCCCCCCCCCCCCCCCCCCCCC';
const SECOND = 'aksvc_EEEEEEEEEEEEEEEEEEEEEE';
const THIRD = 'aksvc_FFFFFFFFFFFFFFFFFFFFFF';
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

  it('cannot approve a tool definition it connected itself, but may still disable and enable it', async () => {
    const h = await createGatewayHarness();
    const manager = await serviceToken(h, MANAGE);
    const id = (await h.addConnection(manager)).json.connection.id as string;
    const [tool] = (await h.api('GET', `/connections/${id}/tools`, manager)).json.items;
    const approve = await h.api('PATCH', `/connections/${id}/tools/${tool.name}`, manager, {
      approve: true,
      fingerprint: tool.fingerprint,
    });
    expect(approve.status).toBe(403);
    expect(approve.json.error).toBe('principal_not_allowed');
    const after = (await h.api('GET', `/connections/${id}/tools`, manager)).json.items[0];
    expect(after).toMatchObject({ state: tool.state, approvedFingerprint: tool.approvedFingerprint });
    const [refusal] = await actorRows(h, 'gateway.tool.update');
    expect(refusal).toMatchObject({ outcome: 'denied', principal_kind: 'service' });
    expect(JSON.parse(refusal?.detail ?? '{}').reason).toBe('principal_not_allowed');

    const disable = await h.api('PATCH', `/connections/${id}/tools/${tool.name}`, manager, { enabled: false });
    expect(disable.status).toBe(200);
    expect(disable.json.tool.enabled).toBe(false);
  });

  it('cannot approve a quarantined resource or prompt', async () => {
    const h = await createGatewayHarness();
    const manager = await serviceToken(h, MANAGE);
    const id = (await h.addConnection(manager)).json.connection.id as string;
    const resource = await h.api('POST', '/resources/approve', manager, {
      connectionId: id,
      kind: 'resource',
      key: 'file:///notes.txt',
      fingerprint: 'sha256:reviewed',
    });
    expect(resource.status).toBe(403);
    expect(resource.json.error).toBe('principal_not_allowed');
    const prompt = await h.api('POST', '/prompts/approve', manager, {
      connectionId: id,
      name: 'summarize',
      fingerprint: 'sha256:reviewed',
    });
    expect(prompt.status).toBe(403);
    expect(prompt.json.error).toBe('principal_not_allowed');
    const refusals = await actorRows(h, 'gateway.catalog_item.approve');
    expect(refusals.map((row) => [row.outcome, JSON.parse(row.detail ?? '{}').reason])).toEqual([
      ['denied', 'principal_not_allowed'],
      ['denied', 'principal_not_allowed'],
    ]);
  });

  it('cannot vouch for an upstream with trustAnnotations, autoApproveContent or appsFederation, but may turn them off', async () => {
    const h = await createGatewayHarness();
    const manager = await serviceToken(h, MANAGE);
    const id = (await h.addConnection(manager)).json.connection.id as string;
    for (const patch of [
      { trustAnnotations: true },
      { autoApproveContent: true },
      { appsFederation: true },
      { enabled: true, trustAnnotations: true },
    ]) {
      const refused = await h.api('PATCH', `/connections/${id}`, manager, patch);
      expect(refused.status).toBe(403);
      expect(refused.json.error).toBe('principal_not_allowed');
    }
    const connection = (await h.api('GET', `/connections/${id}`, manager)).json.connection;
    expect(connection).toMatchObject({ trustAnnotations: false, autoApproveContent: false, appsFederation: false });
    const off = await h.api('PATCH', `/connections/${id}`, manager, {
      trustAnnotations: false,
      autoApproveContent: false,
      appsFederation: false,
    });
    expect(off.status).toBe(200);
    const refusals = (await actorRows(h, 'gateway.connection.update')).filter((row) => row.outcome === 'denied');
    expect(refusals).toHaveLength(4);
    expect(refusals.every((row) => JSON.parse(row.detail ?? '{}').reason === 'principal_not_allowed')).toBe(true);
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
    await onlyAgentSends(h);
    const person = await h.api('POST', `/approvals/${approvalId}/decision`, await h.token(MANAGE, OWNER, 'console'), {
      decision: 'approved',
    });
    expect(person.status).toBe(200);
    expect(person.json.approval.status).toBe('approved');
  });
});

describe('gateway: one budget per service owner', () => {
  const OTHER_OWNER = 'user-2';
  const ownedToken = (h: Harness, scope: string, client: string, owner: string) =>
    h.issuer.sign(
      { sub: client, client_id: client, principal_type: 'service', owner_type: 'user', owner_id: owner, scope },
      { expiresIn: '60s' },
    );

  it('shares the tool call rate limit across every client of one owner', async () => {
    const h = await createGatewayHarness(
      {},
      { now: stoppedClock(), callWaitMs: 0, rateLimits: { tool_call: [{ windowMs: 60_000, limit: 2 }] } },
    );
    for (const client of [CLIENT, SECOND]) {
      expect((await h.addConnection(await serviceToken(h, MANAGE, client))).status).toBe(201);
    }
    const call = async (bearer: string) =>
      (await h.mcp(bearer)).callTool({
        name: 'mcp_call_tool',
        arguments: { server: 'upstream', tool: 'echo', arguments: { text: 'hi' } },
      });
    const ok = async (bearer: string) => expect((await call(bearer)).isError).not.toBe(true);
    await ok(await serviceToken(h, AGENT));
    await ok(await serviceToken(h, AGENT, SECOND));
    expect(payload(await call(await serviceToken(h, AGENT, SECOND))).error.code).toBe('rate_limited');
    // Another owner's client, and the owner's own personal tenant, keep their own budgets.
    expect((await h.addConnection(await ownedToken(h, MANAGE, THIRD, OTHER_OWNER))).status).toBe(201);
    await ok(await ownedToken(h, AGENT, THIRD, OTHER_OWNER));
    expect((await h.addConnection(await h.token(MANAGE, OWNER, 'console'))).status).toBe(201);
    await ok(await h.token(AGENT, OWNER, 'agent'));
  });

  it('shares the management API mutation limit across every client of one owner', async () => {
    const h = await createGatewayHarness(
      {},
      { now: stoppedClock(), rateLimits: { api_mutation: [{ windowMs: 60_000, limit: 1 }] } },
    );
    const deny = { action: 'invoke', effect: 'deny' };
    expect((await h.api('POST', '/policies', await serviceToken(h, MANAGE), deny)).status).toBe(201);
    expect((await h.api('POST', '/policies', await serviceToken(h, MANAGE, SECOND), deny)).status).toBe(429);
    expect((await h.api('POST', '/policies', await ownedToken(h, MANAGE, THIRD, OTHER_OWNER), deny)).status).toBe(201);
  });

  it('counts the connection and policy caps over every client of one owner', async () => {
    const h = await createGatewayHarness();
    // The first client is seen (recorded with its owner) by its first request, then fills both caps.
    expect((await h.api('GET', '/connections', await serviceToken(h, MANAGE))).status).toBe(200);
    const fill = (table: string, sql: string, n: number) =>
      h.db.batch(Array.from({ length: n }, (_, i) => h.db.prepare(sql).bind(`${table}-${i}`, CLIENT, `c${i}`)));
    await fill(
      'connection',
      `INSERT INTO upstream_connections (id, owner, name, url, auth_type, status, enabled, created_at, updated_at)
       VALUES (?, ?, ?, 'https://upstream.test/mcp', 'none', 'connected', 0, 1, 1)`,
      MAX_CONNECTIONS_PER_OWNER,
    );
    await fill(
      'policy',
      `INSERT INTO policies (id, owner, level, target, action, effect, created_at)
       VALUES (?, ?, 'user', '*', 'invoke', 'deny', 1 + length(?))`,
      MAX_POLICIES_PER_OWNER,
    );

    const second = await serviceToken(h, MANAGE, SECOND);
    const connection = await h.addConnection(second);
    expect(connection.status).toBe(409);
    expect(connection.json.error).toBe('limit_reached');
    expect(connection.json.message).toContain("Your owner's service clients");
    const imported = await h.api('POST', '/connections/import/preview', second, {
      config: { mcpServers: { extra: { url: 'https://upstream.test/mcp' } } },
    });
    expect(imported.json.items[0].reason).toBe('limit_reached');
    const policy = await h.api('POST', '/policies', second, { action: 'invoke', effect: 'deny' });
    expect(policy.status).toBe(409);
    expect(policy.json.error).toBe('limit_reached');

    // A client of another owner is not affected.
    const other = await ownedToken(h, MANAGE, THIRD, OTHER_OWNER);
    expect((await h.addConnection(other)).status).toBe(201);
    expect((await h.api('POST', '/policies', other, { action: 'invoke', effect: 'deny' })).status).toBe(201);
  });

  it('counts pending upstream OAuth authorizations over every client of one owner', async () => {
    const h = await createGatewayHarness();
    // The first client is seen (recorded with its owner), then holds every pending authorization.
    expect((await h.api('GET', '/connections', await serviceToken(h, MANAGE))).status).toBe(200);
    const pending = h.db.prepare(
      `INSERT INTO oauth_flows (state_hash, owner, connection_id, key_id, iv, ciphertext, created_at, expires_at)
       VALUES (?, ?, 'c0', 'k1', 'iv', 'sealed', 1, ?)`,
    );
    const farFuture = Date.UTC(2100, 0, 1);
    await h.db.batch(
      Array.from({ length: MAX_PENDING_FLOWS_PER_OWNER }, (_, i) => pending.bind(`flow-${i}`, CLIENT, farFuture)),
    );

    const start = async (bearer: string) => {
      const added = await h.addConnection(bearer);
      expect(added.status).toBe(201);
      return h.api('POST', `/connections/${added.json.connection.id}/oauth/start`, bearer);
    };
    const refused = await start(await serviceToken(h, MANAGE, SECOND));
    expect(refused.status).toBe(429);
    expect(refused.json.error).toBe('too_many_pending');
    // A client of another owner, and the owner's own personal tenant, keep their own room.
    expect((await start(await ownedToken(h, MANAGE, THIRD, OTHER_OWNER))).json.error).not.toBe('too_many_pending');
    expect((await start(await h.token(MANAGE, OWNER, 'console'))).json.error).not.toBe('too_many_pending');
  });
});
