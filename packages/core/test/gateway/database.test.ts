import { describe, expect, it, vi } from 'vitest';
import { databaseOutcome } from '../../src/modules/gateway/database.js';
import { allowsDirectSource } from '../../src/modules/gateway/managed-runner.js';
import { sha256Hex } from '../../src/skillx/skill-tree.js';
import { createFakeUpstream, UPSTREAM_URL } from '../upstream/fake-upstream.js';
import { auditRows, countRows, createGatewayHarness, payload } from './gateway-harness.js';

async function setup(env: Record<string, string> = {}) {
  const credential = { type: 'api_key', headers: { Authorization: `Bearer ${crypto.randomUUID()}` } };
  let description = 'Order status v1';
  const runner = createFakeUpstream({
    serverName: 'agentkit-database-runner',
    tools: () => [
      {
        name: 'echo',
        description,
        inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
        annotations: { readOnlyHint: true },
      },
    ],
  });
  const calls: Headers[] = [];
  const h = await createGatewayHarness(
    { GATEWAY_RESPONSE_CACHE_ENABLED: 'true', ...env },
    {
      recordAuditPayloads: true,
      fetch: async (url, init) => {
        const r = new Request(url, init);
        if (r.headers.get('x-agentkit-database-revision')) calls.push(r.headers);
        return runner.fetch(url, init);
      },
    },
  );
  const manager = await h.token('mcp:manage', 'user-1', 'console');
  const agent = await h.mcp(await h.token('mcp:discover mcp:invoke'));
  const config = { name: 'support', kind: 'database', url: UPSTREAM_URL, credential };
  const added = await h.api('POST', '/connections', manager, config);
  expect(added.json.error).toBeUndefined();
  expect(added.json.connection.kind).toBe('database');
  const id = added.json.connection.id as string;
  const review = async () => {
    const item = (await h.api('GET', `/connections/${id}/tools`, manager)).json.items[0];
    expect(item.state).toBe('quarantined');
    const res = await h.api('PATCH', `/connections/${id}/tools/echo`, manager, {
      approve: true,
      fingerprint: item.fingerprint,
    });
    expect(res.status).toBe(200);
  };
  const text = 'synthetic-private-order';
  const invoke = (extra = {}) =>
    agent.callTool({
      name: 'mcp_call_tool',
      arguments: { server: 'support', tool: 'echo', arguments: { text }, ...extra },
    });
  return {
    h,
    agent,
    manager,
    review,
    id,
    calls,
    config,
    invoke,
    text,
    drift: () => {
      description = 'Order status v2';
    },
  };
}

describe('database transport and data handling', () => {
  it('never saves a database tool as a workflow step', async () => {
    const { h, agent, manager, review } = await setup({ GATEWAY_WORKFLOWS_ENABLED: 'true' });
    await review();
    const body = { name: 'orders', steps: [{ id: 'read', server: 'support', tool: 'echo', arguments: {} }] };
    const managed = await h.api('POST', '/workflows', manager, body);
    expect(managed.status).toBe(400);
    expect(managed.json.error).toBe('invalid_target');
    const chat = await agent.callTool({ name: 'mcp_save_workflow', arguments: body });
    expect(JSON.stringify(chat)).toContain('runs only as a direct call');
    expect((await h.api('GET', '/approvals', manager)).json.items).toEqual([]);
  });

  it('records only fixed diagnostic labels and bounded result counts', () => {
    const error = (code: string) =>
      databaseOutcome({ isError: true, content: [], structuredContent: { error: { code, message: 'private' } } });
    expect(error('schema_changed')).toEqual({ code: 'schema_changed' });
    expect(error('malformed private error')).toEqual({ code: 'query_failed' });
    expect(
      databaseOutcome({
        content: [],
        structuredContent: {
          meta: { truncated: true, version: 2, executionMs: 12, queueMs: 0, filteringMs: -1, prepareMs: 'private' },
          rows: [{ private: true }],
        },
      }),
    ).toEqual({ operationVersion: 2, rowsReturned: 1, truncated: true, executionMs: 12, queueMs: 0 });
  });
  it('requires reviewed definitions and binds dispatch to the revision, with no argument recording', async () => {
    const { h, agent, manager, review, id, calls, config, invoke, text, drift } = await setup();
    expect((await invoke()).isError).toBe(true);
    expect(calls).toHaveLength(0);
    await review();
    const read = await invoke();
    expect(read.isError, JSON.stringify(read)).not.toBe(true);
    expect(JSON.stringify(read)).toContain(text);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.get('x-agentkit-database')).toBe('1');
    expect(calls[0]?.get('x-agentkit-database-revision')).toBe(await sha256Hex('Order status v1'));
    const dispatch = await auditRows(h, 'gateway.database.dispatch');
    expect(dispatch).toHaveLength(1);
    expect(dispatch[0]?.detail.policyRevision).toMatch(/^[a-f0-9]{64}$/);
    expect(dispatch[0]?.detail.policyMs).toEqual(expect.any(Number));
    expect(read._meta?.invocationId).toBe(dispatch[0]?.detail.invocationId);
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM audit_payloads')).toBe(0);
    expect(JSON.stringify(await auditRows(h, 'gateway.tool.invoke'))).not.toContain(text);
    expect(JSON.stringify(h.bodies)).not.toContain(config.credential.headers.Authorization);
    drift();
    expect((await h.api('POST', `/connections/${id}/refresh`, manager, {})).status).toBe(200);
    expect((await invoke()).isError).toBe(true);
    await review();
    await h.api('PATCH', `/connections/${id}`, manager, { enabled: false });
    expect((await invoke()).isError).toBe(true);
    expect(calls).toHaveLength(1);
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM audit_payloads')).toBe(0);
    await agent.close();
  });
  it('never stores approval arguments or schedules the read for later', async () => {
    const { h, agent, manager, review, id, calls, invoke } = await setup();
    await review();
    await h.api('POST', '/policies', manager, { level: 'connection', target: id, action: 'invoke', effect: 'approve' });
    const held = payload(await invoke());
    expect(held.status).toBe('approval_required');
    expect(
      await h.db.prepare('SELECT args_sealed,call_sealed FROM approvals WHERE id=?').bind(held.approvalId).first(),
    ).toEqual({ args_sealed: null, call_sealed: null });
    expect(calls).toHaveLength(0);
    const decision = await h.api('POST', `/approvals/${held.approvalId}/decision`, manager, { decision: 'approved' });
    expect(decision.status).toBe(200);
    expect((await invoke({ approvalId: held.approvalId })).isError).not.toBe(true);
    expect(calls).toHaveLength(1);
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM audit_payloads')).toBe(0);
    await agent.close();
  });
  it('requires a new review after bearer rotation even for the same tool schema', async () => {
    const { h, agent, manager, review, id, calls, invoke } = await setup();
    await review();
    const rotated = await h.api('PATCH', `/connections/${id}`, manager, {
      credential: { type: 'api_key', headers: { Authorization: `Bearer ${crypto.randomUUID()}` } },
    });
    expect(rotated.status).toBe(200);
    expect((await invoke()).isError).toBe(true);
    expect(calls).toHaveLength(0);
    await review();
    expect((await invoke()).isError).not.toBe(true);
    await agent.close();
  });
  it('stops before dispatch when durable evidence is unavailable', async () => {
    const { h, agent, review, calls, invoke } = await setup();
    await review();
    await h.db
      .prepare(
        "CREATE TRIGGER no_dispatch BEFORE INSERT ON audit_events WHEN NEW.action='gateway.database.dispatch' BEGIN SELECT RAISE(ABORT, 'storage unavailable'); END",
      )
      .run();
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect((await invoke()).isError).toBe(true);
    } finally {
      quiet.mockRestore();
    }
    expect(calls).toHaveLength(0);
    await agent.close();
  });
  it('refuses anonymous and retargetable connections and reserved headers', async () => {
    const { h, agent, manager, config } = await setup();
    for (const extra of [
      { credential: { type: 'none' } },
      { url: 'not a URL' },
      { url: `${UPSTREAM_URL}?x=y` },
      { kind: 'mcp', credential: { type: 'headers', headers: { 'X-AgentKit-Database': '1' } } },
    ]) {
      expect((await h.api('POST', '/connections', manager, { ...config, name: 'another', ...extra })).status).toBe(400);
    }
    await agent.close();
  });
});

it('applies the gateway host exclusions to direct database connections even in development', () => {
  const policy = { deniedHostSuffixes: ['gateway.example'], allowPrivateNetworks: true };
  const source = { engine: 'postgres' as const, url: 'postgres://db.example/orders' };
  expect(allowsDirectSource(policy, source)).toBe(true);
  expect(allowsDirectSource(policy, { ...source, url: 'postgres://reports.gateway.example/orders' })).toBe(false);
  expect(allowsDirectSource(policy, { ...source, url: 'postgres://localhost/orders' })).toBe(false);
  expect(allowsDirectSource({ ...policy, onlyHosts: ['db.example'] }, source)).toBe(false);
  expect(allowsDirectSource(policy, { engine: 'sqlite', url: 'reports.db' })).toBe(true);
});
