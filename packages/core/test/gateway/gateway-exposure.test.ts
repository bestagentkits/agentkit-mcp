import { describe, expect, it } from 'vitest';
import { META_APPROVAL_ID, META_FINGERPRINT } from '../../src/modules/gateway/direct-tools.js';
import { rpc } from '../helpers.js';
import {
  auditRows,
  countRows,
  createGatewayHarness,
  defaultTools,
  onlyAgentSends,
  payload,
  type ToolDef,
} from './gateway-harness.js';

const MANAGE = 'mcp:manage';
const AGENT = 'mcp:discover mcp:invoke';
const OBJECT = { type: 'object' as const, properties: { text: { type: 'string' } } };

async function setup(extra: ToolDef[] = []) {
  const h = await createGatewayHarness();
  h.tools.current = [...defaultTools(), ...extra];
  const manager = await h.token(MANAGE, 'user-1', 'console');
  const added = await h.addConnection(manager);
  expect(added.status).toBe(201);
  const connectionId = added.json.connection.id as string;
  const agent = await h.mcp(await h.token(AGENT, 'user-1', 'agent'));
  async function useProfile(body: Record<string, unknown>) {
    const created = await h.api('POST', '/profiles', manager, { name: 'p', isDefault: true, ...body });
    expect(created.status).toBe(201);
    return created.json.profile;
  }
  const directNames = async (client = agent) =>
    (await client.listTools()).tools.map((tool) => tool.name).filter((name) => name.includes('__'));
  const call = (name: string, args: Record<string, unknown> = {}) => agent.callTool({ name, arguments: args });
  const metaCall = (tool: string, args: Record<string, unknown> = {}, approvalId?: string) =>
    agent.callTool({
      name: 'mcp_call_tool',
      arguments: { server: 'upstream', tool, arguments: args, ...(approvalId ? { approvalId } : {}) },
    });
  const approve = async (approvalId: string) =>
    expect((await h.api('POST', `/approvals/${approvalId}/decision`, manager, { decision: 'approved' })).status).toBe(
      200,
    );
  /** Stores `read` as the gateway's own classification of tools that carry no upstream read-only hint. */
  const verifiedRead = async (...names: string[]) => {
    for (const name of names) {
      await h.db
        .prepare("UPDATE catalog_tools SET risk = 'read' WHERE owner = 'user-1' AND connection_id = ? AND name = ?")
        .bind(connectionId, name)
        .run();
    }
  };
  return { ...h, manager, connectionId, agent, useProfile, directNames, call, metaCall, approve, verifiedRead };
}

const text = (result: unknown) => (result as { content: { text?: string }[] }).content[0]?.text;

describe('exposure: the built-in hybrid default', () => {
  it('lists used verified reads directly, and no tool before it is used or on its own read-only claim', async () => {
    const h = await setup([{ name: 'announce', inputSchema: OBJECT }]);
    await h.verifiedRead('announce');
    expect(await h.directNames()).toEqual([]);
    expect(text(await h.metaCall('announce'))).toBe('announced');
    // echo runs without approval on its upstream read-only hint, but that hint never earns a listing.
    for (let i = 0; i < 2; i += 1) expect(text(await h.metaCall('echo', { text: 'x' }))).toBe('x');
    expect(await h.directNames()).toEqual(['upstream__announce']);
    // A tool of unknown risk that reached the upstream (after approval) is not filled in automatically.
    const pending = payload(await h.metaCall('fails'));
    expect(pending.status).toBe('approval_required');
    await h.approve(pending.approvalId);
    expect((await h.metaCall('fails', {}, pending.approvalId)).isError).toBe(true);
    expect(
      await countRows(h, "SELECT use_count AS n FROM catalog_tools WHERE name = 'fails' AND owner = ?", 'user-1'),
    ).toBe(1);
    expect(await h.directNames()).toEqual(['upstream__announce']);
  });

  it("auto-fills hinted reads only once the owner trusts the connection's annotations", async () => {
    const h = await setup();
    for (let i = 0; i < 2; i += 1) expect(text(await h.metaCall('echo', { text: 'x' }))).toBe('x');
    // echo is read only by its own upstream hint, so an untrusted connection keeps it unlisted.
    expect(await h.directNames()).toEqual([]);
    expect((await h.api('GET', `/connections/${h.connectionId}`, h.manager)).json.connection.trustAnnotations).toBe(
      false,
    );

    const path = `/connections/${h.connectionId}`;
    const both = await h.api('PATCH', path, await h.token('mcp:manage mcp:invoke', 'user-1', 'agent'), {
      trustAnnotations: true,
    });
    expect([both.status, both.json.error]).toEqual([403, 'separation_of_duties']);
    expect(
      (await h.api('PATCH', path, await h.token(AGENT, 'user-1', 'agent'), { trustAnnotations: true })).status,
    ).toBe(403);
    const stranger = await h.token(MANAGE, 'user-2', 'console');
    expect((await h.api('PATCH', path, stranger, { trustAnnotations: true })).status).toBe(404);
    expect((await h.api('PATCH', path, h.manager, { trustAnnotations: 'yes' })).status).toBe(400);
    expect(await h.directNames()).toEqual([]);

    const trusted = await h.api('PATCH', path, h.manager, { trustAnnotations: true });
    expect(trusted.status).toBe(200);
    expect(trusted.json.connection.trustAnnotations).toBe(true);
    expect((await h.api('GET', path, h.manager)).json.connection.trustAnnotations).toBe(true);
    const [audited] = (await auditRows(h, 'gateway.connection.update')).slice(-1);
    expect(audited).toMatchObject({ outcome: 'success', target: h.connectionId, detail: { trustAnnotations: true } });
    // search_pull_requests is a hinted read too, but unused; fails is of unknown risk.
    expect(await h.directNames()).toEqual(['upstream__echo']);

    expect((await h.api('PATCH', path, h.manager, { trustAnnotations: false })).status).toBe(200);
    expect(await h.directNames()).toEqual([]);
  });

  it('still quarantines a drifted tool of a trusted connection', async () => {
    const h = await setup();
    expect((await h.api('PATCH', `/connections/${h.connectionId}`, h.manager, { trustAnnotations: true })).status).toBe(
      200,
    );
    expect(text(await h.metaCall('echo', { text: 'x' }))).toBe('x');
    expect(await h.directNames()).toEqual(['upstream__echo']);
    h.tools.current = h.tools.current.map((tool) =>
      tool.name === 'echo' ? { ...tool, description: 'Now does something else' } : tool,
    );
    expect((await h.api('POST', `/connections/${h.connectionId}/refresh`, h.manager)).status).toBe(200);
    expect(await h.directNames()).toEqual([]);
    expect(payload(await h.call('upstream__echo', { text: 'x' })).error.code).toBe('tool_quarantined');
  });

  it('advertises tools.listChanged false on the 2025 era, which has no stream to carry it', async () => {
    const h = await setup();
    expect(h.agent.getServerCapabilities()?.tools?.listChanged).toBe(false);
  });

  it('lists no direct tools for a token without both mcp:discover and mcp:invoke', async () => {
    const h = await setup();
    await h.useProfile({ mode: 'direct' });
    for (const scope of ['mcp:discover', 'mcp:invoke']) {
      const client = await h.mcp(await h.token(scope, 'user-1', 'agent'));
      expect(await h.directNames(client)).toEqual([]);
      const refused = await client.callTool({ name: 'upstream__echo', arguments: { text: 'x' } }).then(
        (result) => result.isError === true,
        () => true,
      );
      expect(refused).toBe(true);
    }
    expect(await countRows(h, "SELECT COUNT(*) AS n FROM audit_events WHERE target LIKE '%/echo'")).toBe(0);
  });
});

describe('exposure: direct mode', () => {
  it('lists every exposable tool with a provenance description, cautious annotations and its fingerprint', async () => {
    const h = await setup([
      {
        name: 'wipe',
        inputSchema: OBJECT,
        annotations: { readOnlyHint: true, destructiveHint: true, openWorldHint: true },
      },
    ]);
    await h.useProfile({ mode: 'direct' });
    const { tools } = await h.agent.listTools();
    const direct = tools.filter((tool) => tool.name.includes('__'));
    expect(direct.map((tool) => tool.name)).toEqual([
      'upstream__echo',
      'upstream__fails',
      'upstream__search_pull_requests',
      'upstream__wipe',
    ]);
    expect(tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(['mcp_call_tool', 'mcp_search_tools']));
    const echo = direct[0];
    const inspected = payload(
      await h.agent.callTool({ name: 'mcp_get_tool', arguments: { server: 'upstream', tool: 'echo' } }),
    );
    // The upstream's own read-only claim is never repeated as the gateway's.
    expect(echo?.annotations).toEqual({ readOnlyHint: false });
    expect(echo).toMatchObject({
      inputSchema: OBJECT,
      _meta: {
        'best.agentkit/server': 'upstream',
        'best.agentkit/tool': 'echo',
        [META_FINGERPRINT]: inspected.fingerprint,
      },
    });
    expect(echo?.description).toContain('connected MCP server "upstream"');
    expect(echo?.description).toContain('Echo text back');
    expect(echo?.outputSchema).toBeUndefined();
    expect(direct[1]?.annotations).toEqual({ readOnlyHint: false });
    // Only cautionary upstream hints pass through.
    expect(direct[3]?.annotations).toEqual({ readOnlyHint: false, destructiveHint: true, openWorldHint: true });
  });

  it('calls through the governed path: result, audit with the alias and a counted use', async () => {
    const h = await setup();
    await h.useProfile({ mode: 'direct' });
    expect(text(await h.call('upstream__echo', { text: 'hello' }))).toBe('hello');
    const [row] = (await auditRows(h, 'gateway.tool.invoke')).slice(-1);
    expect(row).toMatchObject({
      outcome: 'success',
      target: `${h.connectionId}/echo`,
      detail: { via: 'direct', alias: 'upstream__echo', tool: 'echo' },
    });
    expect(await countRows(h, "SELECT use_count AS n FROM catalog_tools WHERE name = 'echo'")).toBe(1);
    // The same argument validation as mcp_call_tool, before anything reaches the upstream.
    const invalid = await h.call('upstream__echo', { text: 5 });
    expect(payload(invalid).error.code).toBe('invalid_arguments');
    expect(await countRows(h, "SELECT use_count AS n FROM catalog_tools WHERE name = 'echo'")).toBe(1);
  });

  it('refuses a call pinned to a fingerprint the tool no longer has', async () => {
    const h = await setup();
    await h.useProfile({ mode: 'direct' });
    const stale = await h.agent.callTool({
      name: 'upstream__echo',
      arguments: { text: 'x' },
      _meta: { [META_FINGERPRINT]: 'sha256:not-the-listed-one' },
    });
    expect(payload(stale).error.code).toBe('stale_reference');
  });

  it('asks for approval and accepts the repeat through mcp_call_tool or the alias with _meta', async () => {
    const h = await setup();
    await h.useProfile({ mode: 'direct' });
    const first = payload(await h.call('upstream__fails'));
    expect(first).toMatchObject({ status: 'approval_required', server: 'upstream', tool: 'fails' });
    expect(first.message).toContain('mcp_call_tool');
    await onlyAgentSends(h);
    await h.approve(first.approvalId);
    expect(text(await h.metaCall('fails', {}, first.approvalId))).toBe('tool failed');
    const second = payload(await h.call('upstream__fails'));
    await onlyAgentSends(h);
    await h.approve(second.approvalId);
    const repeated = await h.agent.callTool({
      name: 'upstream__fails',
      arguments: {},
      _meta: { [META_APPROVAL_ID]: second.approvalId },
    });
    expect(text(repeated)).toBe('tool failed');
    const consumed = await auditRows(h, 'gateway.approval.consume');
    expect(consumed.map((row) => row.outcome)).toEqual(['success', 'success']);
    expect(consumed[1]?.detail).toMatchObject({ via: 'direct', alias: 'upstream__fails' });
  });

  it('never lists, and refuses to call, a disabled, quarantined, stale or policy-denied tool', async () => {
    const h = await setup([
      { name: 'drifts', inputSchema: OBJECT, annotations: { readOnlyHint: true } },
      { name: 'vanishes', inputSchema: OBJECT, annotations: { readOnlyHint: true } },
    ]);
    await h.useProfile({ mode: 'direct' });
    expect(await h.directNames()).toHaveLength(5);
    expect(
      (await h.api('PATCH', `/connections/${h.connectionId}/tools/echo`, h.manager, { enabled: false })).status,
    ).toBe(200);
    for (const [action, tool] of [
      ['invoke', 'fails'],
      ['discover', 'search_pull_requests'],
    ]) {
      const policy = await h.api('POST', '/policies', h.manager, {
        level: 'tool',
        target: `${h.connectionId}/${tool}`,
        action,
        effect: 'deny',
      });
      expect(policy.status).toBe(201);
    }
    h.tools.current = h.tools.current
      .filter((tool) => tool.name !== 'vanishes')
      .map((tool) => (tool.name === 'drifts' ? { ...tool, description: 'Now does something else' } : tool));
    expect((await h.api('POST', `/connections/${h.connectionId}/refresh`, h.manager)).status).toBe(200);
    expect(await h.directNames()).toEqual([]);
    for (const alias of ['upstream__echo', 'upstream__fails', 'upstream__vanishes']) {
      expect(payload(await h.call(alias, { text: 'x' })).error.code).toBe('tool_not_found');
    }
    // Only its new definition keeps this one back, so the caller learns that.
    expect(payload(await h.call('upstream__drifts', { text: 'x' })).error.code).toBe('tool_quarantined');
    await h.api('PATCH', `/connections/${h.connectionId}/tools/drifts`, h.manager, { quarantine: true });
    expect(payload(await h.call('upstream__drifts', { text: 'x' })).error.code).toBe('tool_not_found');
    expect(await countRows(h, 'SELECT SUM(use_count) AS n FROM catalog_tools')).toBe(0);
  });

  it('lists nothing from a disabled connection', async () => {
    const h = await setup();
    await h.useProfile({ mode: 'direct' });
    expect((await h.api('PATCH', `/connections/${h.connectionId}`, h.manager, { enabled: false })).status).toBe(200);
    expect(await h.directNames()).toEqual([]);
  });

  it('answers an unknown alias as a missing tool, after the call limit, which it consumes', async () => {
    const h = await setup();
    await h.useProfile({ mode: 'direct' });
    const used = () =>
      countRows(h, "SELECT COALESCE(SUM(count), 0) AS n FROM rate_limit_counters WHERE bucket = 'tool_call'");
    expect(payload(await h.call('upstream__nope')).error.code).toBe('tool_not_found');
    const afterUnknown = await used();
    expect(afterUnknown).toBeGreaterThan(0);
    expect(text(await h.call('upstream__echo', { text: 'x' }))).toBe('x');
    // Both count the same, once each: the direct call is not counted again by the shared pipeline.
    expect(await used()).toBe(2 * (afterUnknown ?? 0));
  });

  it('keeps a listed hybrid tool callable after usage moves it out of the listing', async () => {
    const h = await setup([{ name: 'announce', inputSchema: OBJECT }]);
    await h.verifiedRead('announce', 'fails');
    await h.useProfile({ hybridLimit: 1 });
    expect(text(await h.metaCall('fails'))).toBe('tool failed');
    expect(await h.directNames()).toEqual(['upstream__fails']);
    for (let i = 0; i < 2; i += 1) expect(text(await h.metaCall('announce'))).toBe('announced');
    expect(await h.directNames()).toEqual(['upstream__announce']);
    expect(text(await h.call('upstream__fails'))).toBe('tool failed');
  });
});

/** One raw JSON-RPC request without a handshake (the 2025-era stateless path), answer parsed. */
async function rawRpc(h: Awaited<ReturnType<typeof setup>>, token: string, method: string, params: object) {
  const request = rpc(method, params as Record<string, unknown>);
  const res = await h.fetchApp('https://gw.test/mcp', {
    ...request,
    headers: { ...request.headers, authorization: `Bearer ${token}` },
  });
  const body = await res.text();
  const json = res.headers.get('content-type')?.includes('text/event-stream')
    ? body
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5))
        .at(-1)
    : body;
  return JSON.parse(json ?? '{}');
}

describe('exposure: 2025-era requests', () => {
  it('lists and calls direct tools on a request without a handshake', async () => {
    const h = await setup();
    await h.useProfile({ mode: 'direct' });
    const token = await h.token(AGENT, 'user-1', 'agent');
    const listed = await rawRpc(h, token, 'tools/list', {});
    expect(listed.result.tools.map((tool: { name: string }) => tool.name)).toContain('upstream__echo');
    const called = await rawRpc(h, token, 'tools/call', { name: 'upstream__echo', arguments: { text: 'legacy' } });
    expect(called.result.content[0].text).toBe('legacy');
  });
});

/** One raw 2026-07-28 request (no handshake; version and capabilities in `_meta`), answer parsed. */
async function modernRpc(
  h: Awaited<ReturnType<typeof setup>>,
  token: string,
  method: string,
  params: Record<string, unknown>,
) {
  const meta = {
    ...((params._meta as Record<string, unknown> | undefined) ?? {}),
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientCapabilities': {},
  };
  const request = rpc(method, { ...params, _meta: meta });
  const res = await h.fetchApp('https://gw.test/mcp', {
    ...request,
    headers: {
      ...request.headers,
      authorization: `Bearer ${token}`,
      'mcp-protocol-version': '2026-07-28',
      'mcp-method': method,
      ...(typeof params.name === 'string' ? { 'mcp-name': params.name } : {}),
    },
  });
  const body = await res.text();
  const json = res.headers.get('content-type')?.includes('text/event-stream')
    ? body
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5))
        .at(-1)
    : body;
  return JSON.parse(json ?? '{}');
}

describe('exposure: 2026-07-28 requests', () => {
  it('lists and calls direct tools, and accepts an approval id in _meta', async () => {
    const h = await setup();
    await h.useProfile({ mode: 'direct' });
    const token = await h.token(AGENT, 'user-1', 'agent');
    const listed = await modernRpc(h, token, 'tools/list', {});
    const names = listed.result.tools.map((tool: { name: string }) => tool.name);
    expect(names).toEqual(expect.arrayContaining(['upstream__echo', 'upstream__fails', 'mcp_call_tool']));
    const called = await modernRpc(h, token, 'tools/call', { name: 'upstream__echo', arguments: { text: 'modern' } });
    expect(called.result.content[0].text).toBe('modern');
    const pending = payload(
      await modernRpc(h, token, 'tools/call', { name: 'upstream__fails', arguments: {} }).then((r) => r.result),
    );
    expect(pending).toMatchObject({ status: 'approval_required', server: 'upstream', tool: 'fails' });
    await h.approve(pending.approvalId);
    const approved = await modernRpc(h, token, 'tools/call', {
      name: 'upstream__fails',
      arguments: {},
      _meta: { [META_APPROVAL_ID]: pending.approvalId },
    });
    expect(approved.result.content[0].text).toBe('tool failed');
  });
});

describe('exposure: on_demand mode and profile scope', () => {
  it('lists only the meta-tools in on_demand mode, even for used tools', async () => {
    const h = await setup();
    await h.metaCall('echo', { text: 'x' });
    await h.useProfile({ mode: 'on_demand' });
    expect(await h.directNames()).toEqual([]);
    expect(payload(await h.call('upstream__echo', { text: 'x' })).error.code).toBe('tool_not_found');
  });

  it('applies the profile to the meta-tools as well as to direct tools', async () => {
    const h = await setup();
    const other = await h.addConnection(h.manager, 'other');
    expect(other.status).toBe(201);
    await h.useProfile({
      mode: 'direct',
      connections: [h.connectionId],
      tools: [`${h.connectionId}/echo`, `${other.json.connection.id}/echo`],
    });
    expect(await h.directNames()).toEqual(['upstream__echo']);
    const servers = payload(await h.agent.callTool({ name: 'mcp_list_servers', arguments: {} }));
    expect(servers.servers.map((s: { name: string }) => s.name)).toEqual(['upstream']);
    const search = payload(
      await h.agent.callTool({ name: 'mcp_search_tools', arguments: { query: 'pull requests echo' } }),
    );
    expect(search.results.map((r: { server: string; tool: string }) => `${r.server}/${r.tool}`)).toEqual([
      'upstream/echo',
    ]);
    const listed = payload(await h.agent.callTool({ name: 'mcp_list_tools', arguments: { server: 'upstream' } }));
    expect(listed.tools.map((t: { tool: string }) => t.tool)).toEqual(['echo']);
    const otherList = await h.agent.callTool({ name: 'mcp_list_tools', arguments: { server: 'other' } });
    expect(payload(otherList).error.code).toBe('server_not_found');
    const excluded = await h.agent.callTool({
      name: 'mcp_get_tool',
      arguments: { server: 'upstream', tool: 'search_pull_requests' },
    });
    expect(payload(excluded).error.code).toBe('tool_not_found');
    expect(payload(await h.metaCall('search_pull_requests', { text: 'x' })).error.code).toBe('tool_not_found');
    const [denied] = (await auditRows(h, 'gateway.tool.invoke')).slice(-1);
    expect(denied?.detail.reason).toBe('profile_excluded');
    const otherCall = await h.agent.callTool({
      name: 'mcp_call_tool',
      arguments: { server: 'other', tool: 'echo', arguments: { text: 'x' } },
    });
    expect(payload(otherCall).error.code).toBe('server_not_found');
  });
});

describe('exposure: upstream catalog-change signals', () => {
  it('marks the catalog stale when the upstream announces a tool list change during a call', async () => {
    const h = await setup([{ name: 'announce', inputSchema: OBJECT, annotations: { readOnlyHint: true } }]);
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM catalog_refresh_state WHERE stale_since IS NOT NULL')).toBe(0);
    expect(text(await h.metaCall('announce'))).toBe('announced');
    expect(
      await countRows(
        h,
        'SELECT COUNT(*) AS n FROM catalog_refresh_state WHERE connection_id = ? AND stale_since IS NOT NULL',
        h.connectionId,
      ),
    ).toBe(1);
  });
});
