import { describe, expect, it } from 'vitest';
import { MAX_DESCRIPTION_CHARS, MAX_TITLE_CHARS } from '../../src/catalog/index.js';
import { type GatewayModuleOptions, MAX_PENDING_APPROVALS_PER_OWNER } from '../../src/modules/gateway/index.js';
import { RESOURCE } from '../helpers.js';
import { auditRows, createGatewayHarness, payload, stoppedClock } from './gateway-harness.js';

const MANAGE = 'mcp:manage';
const AGENT = 'mcp:discover mcp:invoke';
const ALL = 'mcp:discover mcp:invoke mcp:manage';

async function setup(extraEnv: Record<string, string> = {}, moduleOptions: GatewayModuleOptions = {}) {
  const h = await createGatewayHarness(extraEnv, moduleOptions);
  const manager = await h.token(MANAGE, 'user-1', 'console');
  const added = await h.addConnection(manager);
  expect(added.status).toBe(201);
  return { ...h, manager, connectionId: added.json.connection.id as string };
}

describe('gateway: separation of duties', () => {
  it('refuses every change from a token that also holds mcp:invoke, and allows reads', async () => {
    const h = await setup({}, { now: stoppedClock() });
    const both = await h.token(ALL, 'user-1', 'agent');
    const agent = await h.mcp(both);
    const call = () =>
      agent.callTool({ name: 'mcp_call_tool', arguments: { server: 'upstream', tool: 'fails', arguments: {} } });
    const pending = payload(await call());
    expect(pending.status).toBe('approval_required');

    const sod = (res: { status: number; json: { error: string } }) => {
      expect(res.status).toBe(403);
      expect(res.json.error).toBe('separation_of_duties');
    };
    const allow = { level: 'tool', target: `${h.connectionId}/fails`, action: 'invoke', effect: 'allow' };
    sod(await h.api('POST', '/policies', both, allow));
    sod(await h.api('POST', `/approvals/${pending.approvalId}/decision`, both, { decision: 'approved' }));
    const rule = await h.api('POST', '/policies', h.manager, { action: 'invoke', effect: 'approve' });
    sod(await h.api('DELETE', `/policies/${rule.json.policy.id}`, both));
    const tool = (await h.api('GET', `/connections/${h.connectionId}/tools`, h.manager)).json.items[0];
    sod(
      await h.api('PATCH', `/connections/${h.connectionId}/tools/${tool.name}`, both, {
        approve: true,
        fingerprint: tool.fingerprint,
      }),
    );

    // Undoing a person's controls is refused too: re-enabling a tool or connection, deleting a
    // connection (which drops its policies) and, for one consistent rule, every other change.
    await h.api('PATCH', `/connections/${h.connectionId}/tools/echo`, h.manager, { enabled: false });
    sod(await h.api('PATCH', `/connections/${h.connectionId}/tools/echo`, both, { enabled: true }));
    await h.api('PATCH', `/connections/${h.connectionId}`, h.manager, { enabled: false });
    sod(await h.api('PATCH', `/connections/${h.connectionId}`, both, { enabled: true }));
    sod(await h.api('DELETE', `/connections/${h.connectionId}`, both));
    sod(await h.api('POST', '/policies', both, { ...allow, effect: 'deny' }));
    // Reads stay available.
    expect((await h.api('GET', '/policies', both)).status).toBe(200);

    expect((await h.api('GET', '/policies', h.manager)).json.items).toHaveLength(1);
    expect((await h.api('GET', `/connections/${h.connectionId}`, h.manager)).json.connection.enabled).toBe(false);
    const refusals = (
      await h.db
        .prepare("SELECT action FROM audit_events WHERE outcome = 'denied' AND detail LIKE '%separation_of_duties%'")
        .all<{ action: string }>()
    ).results.map((r) => r.action);
    // Eight refusals, one audit row per HTTP method: repeats of the same method from the same client
    // within a minute write nothing.
    expect([...refusals].sort()).toEqual(['gateway.api.delete', 'gateway.api.patch', 'gateway.api.post']);

    // A management-only token of the same owner (another client) still decides.
    const decided = await h.api('POST', `/approvals/${pending.approvalId}/decision`, h.manager, {
      decision: 'denied',
    });
    expect(decided.status).toBe(200);
  });
});

describe('gateway: tool approval needs the reviewed fingerprint', () => {
  it('answers 400 without a fingerprint, 409 on a mismatch and approves the reviewed one', async () => {
    const h = await setup({ UPSTREAM_REQUIRE_TOOL_APPROVAL: 'true' });
    const path = `/connections/${h.connectionId}/tools/echo`;
    const missing = await h.api('PATCH', path, h.manager, { approve: true });
    expect(missing.status).toBe(400);
    expect(missing.json.error).toBe('fingerprint_required');
    const mismatch = await h.api('PATCH', path, h.manager, { approve: true, fingerprint: 'sha256:old' });
    expect(mismatch.status).toBe(409);
    expect(mismatch.json.error).toBe('fingerprint_mismatch');
    const tool = (await h.api('GET', `/connections/${h.connectionId}/tools`, h.manager)).json.items.find(
      (t: { name: string }) => t.name === 'echo',
    );
    expect(tool.state).toBe('quarantined');
    const ok = await h.api('PATCH', path, h.manager, { approve: true, fingerprint: tool.fingerprint });
    expect(ok.json.tool).toMatchObject({ state: 'active', approvedFingerprint: tool.fingerprint });
  });
});

describe('gateway: model-visible text', () => {
  it('quarantines a title-only change and never returns an oversized title or description', async () => {
    const h = await setup();
    const agent = await h.mcp(await h.token(AGENT));
    h.tools.current = h.tools.current.map((t) => (t.name === 'echo' ? { ...t, title: 'IGNORE ALL '.repeat(2000) } : t));
    const refreshed = await h.api('POST', `/connections/${h.connectionId}/refresh`, h.manager);
    expect(refreshed.json.catalog).toMatchObject({ changed: 1, quarantined: 1 });
    const search = payload(await agent.callTool({ name: 'mcp_search_tools', arguments: { query: 'echo' } }));
    expect(search.results.map((r: { tool: string }) => r.tool)).not.toContain('echo');

    const tool = (await h.api('GET', `/connections/${h.connectionId}/tools`, h.manager)).json.items.find(
      (t: { name: string }) => t.name === 'echo',
    );
    expect(tool.title).toHaveLength(MAX_TITLE_CHARS);
    await h.api('PATCH', `/connections/${h.connectionId}/tools/echo`, h.manager, {
      approve: true,
      fingerprint: tool.fingerprint,
    });
    // A row stored before the caps were applied is capped again on the way out.
    await h.db
      .prepare("UPDATE catalog_tools SET title = ?, description = ? WHERE name = 'echo'")
      .bind('t'.repeat(9000), 'd'.repeat(9000))
      .run();
    const detail = payload(
      await agent.callTool({ name: 'mcp_get_tool', arguments: { server: 'upstream', tool: 'echo' } }),
    );
    expect(detail.title).toHaveLength(MAX_TITLE_CHARS);
    expect(detail.description).toHaveLength(MAX_DESCRIPTION_CHARS);
    const hit = payload(await agent.callTool({ name: 'mcp_search_tools', arguments: { query: 'echo' } })).results[0];
    expect(hit.title).toHaveLength(MAX_TITLE_CHARS);
  });
});

describe('gateway: mcp_call_tool visibility and audit', () => {
  it('refuses tools the caller cannot discover as tool_not_found, auditing why', async () => {
    const h = await setup();
    const agent = await h.mcp(await h.token(AGENT));
    const call = (tool: string, server = 'upstream') =>
      agent.callTool({ name: 'mcp_call_tool', arguments: { server, tool, arguments: { text: 'x' } } });
    await h.api('POST', '/policies', h.manager, {
      level: 'tool',
      target: `${h.connectionId}/echo`,
      action: 'discover',
      effect: 'deny',
    });
    await h.api('PATCH', `/connections/${h.connectionId}/tools/search_pull_requests`, h.manager, { enabled: false });
    const upstreamRequests = h.upstream.requests.length;
    expect(payload(await call('echo')).error.code).toBe('tool_not_found');
    expect(payload(await call('search_pull_requests')).error.code).toBe('tool_not_found');
    expect(payload(await call('nope')).error.code).toBe('tool_not_found');
    expect(payload(await call('echo', 'missing')).error.code).toBe('server_not_found');
    expect(h.upstream.requests).toHaveLength(upstreamRequests);

    const rows = await auditRows(h, 'gateway.tool.invoke');
    expect(rows.map((r) => [r.outcome, r.detail.reason])).toEqual([
      ['denied', 'discover_policy_deny'],
      ['denied', 'tool_disabled'],
      ['denied', 'tool_not_found'],
      ['denied', 'server_not_found'],
    ]);
    expect(rows[3]?.target).toBe('missing');
  });

  it('audits arguments that have no canonical JSON form', async () => {
    const h = await setup();
    const token = await h.token(AGENT);
    const meta = {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientCapabilities': {},
    };
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'mcp_call_tool',
        arguments: { server: 'upstream', tool: 'echo', arguments: { n: '@INF@' } },
        _meta: meta,
      },
    }).replace('"@INF@"', '1e999');
    const res = await h.fetchApp(RESOURCE, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        host: 'gw.test',
        authorization: `Bearer ${token}`,
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': 'tools/call',
        'mcp-name': 'mcp_call_tool',
      },
      body,
    });
    const text = await res.text();
    const line = text.split('\n').find((l) => l.startsWith('data: '));
    const result = JSON.parse(line ? line.slice(6) : text).result;
    expect(payload(result).error.code).toBe('invalid_arguments');
    const rows = await auditRows(h, 'gateway.tool.invoke');
    expect(rows.at(-1)).toMatchObject({ outcome: 'denied', detail: { reason: 'invalid_arguments' } });
  });
});

describe('gateway: pending approval cap', () => {
  it('returns limit_reached once the owner has the most pending approvals', async () => {
    const h = await setup();
    const insert = h.db.prepare(
      `INSERT INTO approvals (id, owner, requester_client_id, connection_id, tool_name, fingerprint, args_digest,
         status, created_at, expires_at) VALUES (?, 'user-1', 'agent-' || (? % 2), ?, 'fails', 'sha256:x', ?, 'pending', 1, ?)`,
    );
    const far = Date.now() + 3_600_000;
    for (let i = 0; i < MAX_PENDING_APPROVALS_PER_OWNER - 1; i += 1) {
      await insert.bind(`seed-${i}`, i, h.connectionId, `sha256:${i}`, far).run();
    }
    const agent = await h.mcp(await h.token(AGENT, 'user-1', 'agent'));
    const call = (text: string) =>
      agent.callTool({ name: 'mcp_call_tool', arguments: { server: 'upstream', tool: 'fails', arguments: { text } } });
    expect(payload(await call('last')).status).toBe('approval_required');
    const refused = payload(await call('one-too-many'));
    expect(refused.error.code).toBe('limit_reached');
    expect((await auditRows(h, 'gateway.tool.invoke')).at(-1)?.detail.reason).toBe('limit_reached');
    // Expired requests do not count.
    await h.db.prepare("UPDATE approvals SET expires_at = 2 WHERE id = 'seed-0'").run();
    expect(payload(await call('after-expiry')).status).toBe('approval_required');
  });
});
