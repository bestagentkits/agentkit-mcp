import { afterEach, describe, expect, it, vi } from 'vitest';
import { markCatalogStale } from '../../src/catalog/index.js';
import { API_KEY, API_KEY_HEADER } from '../upstream/fake-upstream.js';
import { createGatewayHarness, payload } from './gateway-harness.js';

const MANAGE = 'mcp:manage';

afterEach(() => vi.restoreAllMocks());

describe('gateway REST API: authentication', () => {
  it('answers 401 without a token, and 403 without mcp:manage', async () => {
    const h = await createGatewayHarness();
    const none = await h.api('GET', '/connections');
    expect(none.status).toBe(401);
    expect(none.headers.get('www-authenticate')).toMatch(/^Bearer/);
    const invalid = await h.api('GET', '/connections', 'not-a-jwt');
    expect(invalid.status).toBe(401);
    const discoverOnly = await h.api('GET', '/connections', await h.token('mcp:discover mcp:invoke'));
    expect(discoverOnly.status).toBe(403);
    expect(discoverOnly.json).toEqual({
      error: 'insufficient_scope',
      code: 'insufficient_scope',
      message: expect.any(String),
      remediation: expect.any(String),
      retryable: false,
    });
    expect(discoverOnly.headers.get('www-authenticate')).toContain('scope="mcp:manage"');
    expect((await h.api('GET', '/approvals', await h.token('skills:read'))).status).toBe(403);
    expect((await h.api('GET', '/connections', await h.token(MANAGE))).status).toBe(200);
  });
});

describe('gateway REST API: connections', () => {
  it('adds, lists with pagination, reads, disables and deletes a connection', async () => {
    const h = await createGatewayHarness();
    const manager = await h.token(MANAGE);
    const added = await h.addConnection(manager, 'alpha');
    expect(added.status).toBe(201);
    expect(added.json.connection).toMatchObject({ name: 'alpha', status: 'connected', authType: 'api_key' });
    expect(added.json.catalog).toMatchObject({ total: 3, added: 3 });
    await h.addConnection(manager, 'beta');
    expect((await h.addConnection(manager, 'beta')).status).toBe(409);

    const page = await h.api('GET', '/connections?limit=1', manager);
    expect(page.json).toMatchObject({ total: 2, nextOffset: 1 });
    expect(page.json.items.map((c: { name: string }) => c.name)).toEqual(['alpha']);
    expect((await h.api('GET', '/connections?limit=0', manager)).status).toBe(400);

    const id = added.json.connection.id as string;
    expect((await h.api('GET', `/connections/${id}`, manager)).json.connection.name).toBe('alpha');
    const patched = await h.api('PATCH', `/connections/${id}`, manager, { enabled: false });
    expect(patched.json.connection.enabled).toBe(false);
    const agent = await h.mcp(await h.token('mcp:discover'));
    const servers = payload(await agent.callTool({ name: 'mcp_list_servers', arguments: {} }));
    expect(servers.servers.map((s: { name: string }) => s.name)).toEqual(['beta']);

    const tools = await h.api('GET', `/connections/${id}/tools?limit=2`, manager);
    expect(tools.json.items).toHaveLength(2);
    expect(tools.json.nextOffset).toBe(2);
    const disabled = await h.api('PATCH', `/connections/${id}/tools/echo`, manager, { enabled: false });
    expect(disabled.json.tool.enabled).toBe(false);
    expect((await h.api('PATCH', `/connections/${id}/tools/echo`, manager, {})).status).toBe(400);
    expect((await h.api('PATCH', `/connections/${id}/tools/nope`, manager, { enabled: true })).status).toBe(404);

    expect((await h.api('DELETE', `/connections/${id}`, manager)).status).toBe(204);
    expect((await h.api('GET', `/connections/${id}`, manager)).status).toBe(404);
    const left = await h.db.prepare('SELECT COUNT(*) AS n FROM catalog_tools WHERE connection_id = ?').bind(id).first();
    expect(left).toEqual({ n: 0 });
  });

  it('keeps a connection whose credential is rejected, marked auth_required', async () => {
    const h = await createGatewayHarness();
    const manager = await h.token(MANAGE);
    const res = await h.api('POST', '/connections', manager, {
      name: 'wrongkey',
      url: 'https://upstream.test/mcp',
      credential: { type: 'api_key', headers: { [API_KEY_HEADER]: 'wrong-synthetic-key' } },
    });
    expect(res.status).toBe(201);
    expect(res.json.connection.status).toBe('auth_required');
    expect(res.json.error.code).toBe('auth_required');
    expect(JSON.stringify(res.json)).not.toContain('wrong-synthetic-key');
    const refresh = await h.api('POST', `/connections/${res.json.connection.id}/refresh`, manager);
    expect(refresh.status).toBe(502);
    expect(refresh.json.error).toBe('auth_required');
  });

  it.each([
    ['loopback literal', 'https://127.0.0.1/mcp'],
    ['cloud metadata', 'http://169.254.169.254/latest/meta-data'],
    ['IPv6 metadata', 'https://[fd00:ec2::254]/mcp'],
    ['private network', 'https://10.0.0.5/mcp'],
    ['own host', 'https://gw.test/mcp'],
    ['official zone', 'https://mcp.agentkit.best/mcp'],
    ['DNS rebinding to metadata', 'https://rebind.test/mcp'],
  ])('refuses an SSRF destination (%s) before storing anything', async (_label, url) => {
    const h = await createGatewayHarness();
    const manager = await h.token(MANAGE);
    const res = await h.api('POST', '/connections', manager, { name: 'evil', url, credential: { type: 'none' } });
    expect(res.status).toBe(400);
    expect(['blocked_destination', 'insecure_scheme']).toContain(res.json.error);
    expect(await h.db.prepare('SELECT COUNT(*) AS n FROM upstream_connections').first()).toEqual({ n: 0 });
    expect(h.upstream.requests).toHaveLength(0);
  });

  it('rejects malformed bodies without echoing submitted values', async () => {
    const h = await createGatewayHarness();
    const manager = await h.token(MANAGE);
    const bad = await h.api('POST', '/connections', manager, {
      name: 'x',
      url: 'https://upstream.test/mcp',
      credential: { type: 'api_key', headers: { 'Bad Header': 'leaky-secret-value' } },
    });
    expect(bad.status).toBe(400);
    expect(JSON.stringify(bad.json)).not.toContain('leaky-secret-value');
    const unknownField = await h.api('POST', '/connections', manager, { name: 'x', url: 'https://u.test', token: 'x' });
    expect(unknownField.status).toBe(400);
  });
});

describe('gateway REST API: owner isolation', () => {
  it('never shows, changes or decides another owner’s rows', async () => {
    const h = await createGatewayHarness();
    const alice = await h.token(MANAGE, 'alice', 'console-a');
    const bob = await h.token(MANAGE, 'bob', 'console-b');
    const added = await h.addConnection(alice);
    const id = added.json.connection.id as string;

    expect((await h.api('GET', '/connections', bob)).json.items).toEqual([]);
    expect((await h.api('GET', `/connections/${id}`, bob)).status).toBe(404);
    expect((await h.api('PATCH', `/connections/${id}`, bob, { enabled: false })).status).toBe(404);
    expect((await h.api('DELETE', `/connections/${id}`, bob)).status).toBe(404);
    expect((await h.api('POST', `/connections/${id}/refresh`, bob)).status).toBe(404);
    expect((await h.api('GET', `/connections/${id}/tools`, bob)).status).toBe(404);
    const policy = await h.api('POST', '/policies', bob, {
      level: 'connection',
      target: id,
      action: 'invoke',
      effect: 'allow',
    });
    expect(policy.json.error).toBe('invalid_target');

    const aliceAgent = await h.mcp(await h.token('mcp:discover mcp:invoke', 'alice', 'agent-a'));
    const pending = payload(
      await aliceAgent.callTool({
        name: 'mcp_call_tool',
        arguments: { server: 'upstream', tool: 'fails', arguments: {} },
      }),
    );
    expect(
      (await h.api('POST', `/approvals/${pending.approvalId}/decision`, bob, { decision: 'approved' })).status,
    ).toBe(404);
    expect((await h.api('GET', '/approvals', bob)).json.items).toEqual([]);

    const bobAgent = await h.mcp(await h.token('mcp:discover mcp:invoke', 'bob', 'agent-b'));
    expect(payload(await bobAgent.callTool({ name: 'mcp_list_servers', arguments: {} })).servers).toEqual([]);
    const call = await bobAgent.callTool({
      name: 'mcp_call_tool',
      arguments: { server: 'upstream', tool: 'echo', arguments: {} },
    });
    expect(payload(call).error.code).toBe('server_not_found');
  });
});

describe('gateway REST API: policies', () => {
  it('creates, lists and deletes user-level rules, validating targets', async () => {
    const h = await createGatewayHarness();
    const manager = await h.token(MANAGE);
    const created = await h.api('POST', '/policies', manager, { action: 'invoke', effect: 'deny' });
    expect(created.status).toBe(201);
    expect(created.json.policy).toMatchObject({ level: 'user', target: '*', effect: 'deny' });
    expect(
      (await h.api('POST', '/policies', manager, { level: 'user', target: 'x', action: 'invoke', effect: 'deny' }))
        .status,
    ).toBe(400);
    expect((await h.api('POST', '/policies', manager, { action: 'invoke', effect: 'maybe' })).status).toBe(400);
    expect((await h.api('GET', '/policies', manager)).json.items).toHaveLength(1);
    expect((await h.api('DELETE', `/policies/${created.json.policy.id}`, manager)).status).toBe(204);
    expect((await h.api('DELETE', `/policies/${created.json.policy.id}`, manager)).status).toBe(404);
  });
});

describe('gateway: credential secrecy', () => {
  it('never puts the upstream credential in responses, tool results, audit rows or logs', async () => {
    const logged: string[] = [];
    for (const method of ['log', 'error', 'warn', 'info', 'debug'] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        logged.push(args.map((a) => (a instanceof Error ? `${a.message} ${a.stack}` : JSON.stringify(a))).join(' '));
      });
    }
    const h = await createGatewayHarness();
    const manager = await h.token(MANAGE, 'user-1', 'console');
    const added = await h.addConnection(manager);
    const id = added.json.connection.id as string;
    await h.api('GET', `/connections/${id}`, manager);
    await h.api('GET', '/connections', manager);
    await h.api('POST', `/connections/${id}/refresh`, manager);
    const agent = await h.mcp(await h.token('mcp:discover mcp:invoke'));
    const results = [
      await agent.callTool({
        name: 'mcp_call_tool',
        arguments: { server: 'upstream', tool: 'echo', arguments: { text: 'a' } },
      }),
      await agent.callTool({ name: 'mcp_get_tool', arguments: { server: 'upstream', tool: 'echo' } }),
    ];
    // The `leaky` upstream tool throws an error that embeds the key; allow it so the call reaches upstream.
    await h.api('POST', '/policies', manager, {
      level: 'tool',
      target: `${id}/leaky`,
      action: 'invoke',
      effect: 'allow',
    });
    h.tools.current.push({ name: 'leaky', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } });
    await h.api('POST', `/connections/${id}/refresh`, manager);
    results.push(
      await agent.callTool({ name: 'mcp_call_tool', arguments: { server: 'upstream', tool: 'leaky', arguments: {} } }),
    );
    expect(payload(results[2]).error.code).toBe('tool_error');

    const audit = await h.db.prepare('SELECT * FROM audit_events').all();
    const stored = await h.db.prepare('SELECT * FROM upstream_credentials').all();
    const haystack = [...h.bodies, ...results.map((r) => JSON.stringify(r)), JSON.stringify(audit.results), ...logged];
    expect(audit.results.length).toBeGreaterThan(0);
    for (const text of haystack) expect(text).not.toContain(API_KEY);
    expect(JSON.stringify(stored.results)).not.toContain(API_KEY);
  });
});

describe('gateway REST API: manual refresh bookkeeping', () => {
  it('returns and audits a completed refresh when the stale-mark write fails', async () => {
    const h = await createGatewayHarness();
    const manager = await h.token(MANAGE);
    const id = (await h.addConnection(manager)).json.connection.id as string;
    await markCatalogStale(h.db, 'user-1', id, Date.now() - 60_000);
    // A storage outage on the bookkeeping table only.
    await h.db
      .prepare(
        `CREATE TRIGGER fail_refresh_settle BEFORE UPDATE OF failures ON catalog_refresh_state
         BEGIN SELECT RAISE(ABORT, 'storage unavailable'); END`,
      )
      .run();
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const refreshEvents = async () =>
      (
        await h.db
          .prepare("SELECT outcome FROM audit_events WHERE action = 'gateway.connection.refresh' AND target = ?")
          .bind(id)
          .all<{ outcome: string }>()
      ).results.map((row) => row.outcome);
    const before = await refreshEvents();

    const refresh = await h.api('POST', `/connections/${id}/refresh`, manager);

    expect(refresh.status).toBe(200);
    expect(refresh.json.catalog).toMatchObject({ total: expect.any(Number) });
    expect(await refreshEvents()).toEqual([...before, 'success']);
    expect(error.mock.calls.map(([line]) => JSON.parse(String(line)))).toContainEqual(
      expect.objectContaining({ schema: 'log/v1', event: 'refresh_bookkeeping_failed', errorClass: 'Error' }),
    );
  });
});
