import { describe, expect, it } from 'vitest';
import { auditRows, createGatewayHarness, payload } from './gateway-harness.js';

const MANAGE = 'mcp:manage';
const AGENT = 'mcp:discover mcp:invoke';
const OBJECT = { type: 'object' as const, properties: { text: { type: 'string' } } };

async function setup() {
  // Content on, so the connection also has resources, resource templates and prompts.
  const h = await createGatewayHarness({}, {}, { content: {} });
  const manager = await h.token(MANAGE, 'user-1', 'console');
  const added = await h.addConnection(manager);
  expect(added.status).toBe(201);
  return { ...h, manager, connectionId: added.json.connection.id as string };
}

type Harness = Awaited<ReturnType<typeof setup>>;

async function tool(h: Harness, name: string) {
  const listed = await h.api('GET', `/connections/${h.connectionId}/tools`, h.manager);
  return listed.json.items.find((row: { name: string }) => row.name === name);
}

async function callEcho(h: Harness) {
  const agent = await h.mcp(await h.token(AGENT));
  return agent.callTool({ name: 'mcp_call_tool', arguments: { server: 'upstream', tool: 'echo', arguments: {} } });
}

describe('tool quarantine on demand', () => {
  it('holds an approved tool through refreshes until a manager approves its reviewed fingerprint', async () => {
    const h = await setup();
    const before = await tool(h, 'echo');
    expect(before).toMatchObject({ state: 'active', hold: null });

    const held = await h.api('PATCH', `/connections/${h.connectionId}/tools/echo`, h.manager, { quarantine: true });
    expect(held.status).toBe(200);
    expect(held.json.tool).toMatchObject({ state: 'quarantined', hold: 'tool', approvedFingerprint: null });
    expect(payload(await callEcho(h)).error.code).toBe('tool_not_found');

    // A refresh with an unchanged definition does not release it.
    await h.api('POST', `/connections/${h.connectionId}/refresh`, h.manager);
    expect(await tool(h, 'echo')).toMatchObject({ state: 'quarantined', hold: 'tool' });
    // Turning on auto-approval approves only items never approved, never a held one.
    await h.api('PATCH', `/connections/${h.connectionId}`, h.manager, { autoApproveContent: true });
    expect(await tool(h, 'echo')).toMatchObject({ state: 'quarantined', hold: 'tool' });

    const released = await h.api('PATCH', `/connections/${h.connectionId}/tools/echo`, h.manager, {
      approve: true,
      fingerprint: before.fingerprint,
    });
    expect(released.json.tool).toMatchObject({ state: 'active', hold: null, approvedFingerprint: before.fingerprint });
    expect((await callEcho(h)).isError).toBeFalsy();

    const rows = await auditRows(h, 'gateway.tool.update');
    expect(rows.map((row) => [row.outcome, row.detail.quarantined ?? false, row.detail.approved])).toEqual([
      ['success', true, false],
      ['success', false, true],
    ]);
  });

  it('stays held when the upstream lists the tool app-only and later for the model again', async () => {
    const h = await setup();
    await h.api('PATCH', `/connections/${h.connectionId}/tools/echo`, h.manager, { quarantine: true });
    const echo = h.tools.current.find((entry) => entry.name === 'echo');
    if (!echo) throw new Error('the harness lists echo');
    h.tools.current = h.tools.current.map((entry) =>
      entry.name === 'echo' ? { ...entry, _meta: { ui: { visibility: ['app'] } } } : entry,
    );
    const appOnly = await h.api('POST', `/connections/${h.connectionId}/refresh`, h.manager);
    expect(appOnly.json.catalog).toMatchObject({ total: 2, removed: 1 });
    // The row and its hold stay; the tool is neither listed, searched, inspected nor called.
    expect(await tool(h, 'echo')).toMatchObject({ state: 'stale', hold: 'tool' });
    const agent = await h.mcp(await h.token(AGENT));
    const listed = payload(await agent.callTool({ name: 'mcp_list_tools', arguments: { server: 'upstream' } }));
    expect(listed.tools.map((entry: { tool: string }) => entry.tool)).not.toContain('echo');
    expect(payload(await agent.callTool({ name: 'mcp_search_tools', arguments: { query: 'echo' } })).results).toEqual(
      [],
    );
    const inspected = payload(
      await agent.callTool({ name: 'mcp_get_tool', arguments: { server: 'upstream', tool: 'echo' } }),
    );
    expect(inspected.error.code).toBe('tool_not_found');
    expect(payload(await callEcho(h)).error.code).toBe('tool_not_found');

    // Listed for the model again with another definition, it is still held, never auto-approved.
    h.tools.current = h.tools.current.map((entry) =>
      entry.name === 'echo' ? { ...echo, description: 'Something else entirely' } : entry,
    );
    const back = await h.api('POST', `/connections/${h.connectionId}/refresh`, h.manager);
    expect(back.json.catalog).toMatchObject({ total: 3, added: 0 });
    expect(await tool(h, 'echo')).toMatchObject({ state: 'quarantined', hold: 'tool' });
    expect(payload(await callEcho(h)).error.code).toBe('tool_not_found');
    const manager = payload(
      await agent.callTool({ name: 'mcp_get_tool', arguments: { server: 'upstream', tool: 'echo' } }),
    );
    expect(manager.error).toMatchObject({ code: 'tool_quarantined', message: expect.stringContaining('A manager') });
  });

  it('keeps a held tool the upstream stopped listing out of discovery', async () => {
    const h = await setup();
    await h.api('PATCH', `/connections/${h.connectionId}/tools/echo`, h.manager, { quarantine: true });
    h.tools.current = h.tools.current.filter((entry) => entry.name !== 'echo');
    await h.api('POST', `/connections/${h.connectionId}/refresh`, h.manager);
    expect(await tool(h, 'echo')).toMatchObject({ state: 'stale', hold: 'tool' });
    const agent = await h.mcp(await h.token(AGENT));
    expect(payload(await agent.callTool({ name: 'mcp_search_tools', arguments: { query: 'echo' } })).results).toEqual(
      [],
    );
    const inspected = payload(
      await agent.callTool({ name: 'mcp_get_tool', arguments: { server: 'upstream', tool: 'echo' } }),
    );
    expect(inspected.error.code).toBe('tool_not_found');
  });

  it('refuses approve and quarantine together, and an unknown tool', async () => {
    const h = await setup();
    const both = await h.api('PATCH', `/connections/${h.connectionId}/tools/echo`, h.manager, {
      quarantine: true,
      approve: true,
      fingerprint: 'sha256:x',
    });
    expect([both.status, both.json.error]).toEqual([400, 'invalid_request']);
    const missing = await h.api('PATCH', `/connections/${h.connectionId}/tools/nope`, h.manager, { quarantine: true });
    expect([missing.status, missing.json.error]).toEqual([404, 'not_found']);
    expect(await tool(h, 'echo')).toMatchObject({ state: 'active', hold: null });
  });
});

describe('connection quarantine', () => {
  it('holds every tool and content item, turns auto-approval off and holds tools the upstream adds later', async () => {
    const h = await setup();
    await h.api('PATCH', `/connections/${h.connectionId}`, h.manager, { autoApproveContent: true });
    const resourcesBefore = await h.api('GET', `/resources?connectionId=${h.connectionId}`, h.manager);
    const itemCount =
      resourcesBefore.json.items.length +
      (await h.api('GET', `/prompts?connectionId=${h.connectionId}`, h.manager)).json.items.length;
    expect(itemCount).toBeGreaterThan(0);

    const quarantined = await h.api('POST', `/connections/${h.connectionId}/quarantine`, h.manager);
    expect(quarantined.status).toBe(200);
    expect(quarantined.json).toMatchObject({
      connection: { id: h.connectionId, enabled: true, autoApproveContent: false },
      held: { tools: 3, items: itemCount },
    });
    const tools = (await h.api('GET', `/connections/${h.connectionId}/tools`, h.manager)).json.items;
    expect(tools.map((row: { state: string; hold: string }) => [row.state, row.hold])).toEqual([
      ['quarantined', 'connection'],
      ['quarantined', 'connection'],
      ['quarantined', 'connection'],
    ]);
    const resources = (await h.api('GET', `/resources?connectionId=${h.connectionId}`, h.manager)).json.items;
    expect(
      resources.every((row: { hold: string; approved: boolean }) => row.hold === 'connection' && !row.approved),
    ).toBe(true);
    const agent = await h.mcp(await h.token(AGENT));
    expect(payload(await agent.callTool({ name: 'mcp_search_tools', arguments: { query: 'echo' } })).results).toEqual(
      [],
    );

    // A tool the upstream lists for the first time is held too, while any tool stays held.
    h.tools.current.push({ name: 'added_later', description: 'New tool', inputSchema: OBJECT });
    await h.api('POST', `/connections/${h.connectionId}/refresh`, h.manager);
    expect(await tool(h, 'added_later')).toMatchObject({ state: 'quarantined', hold: 'connection' });

    // Each reviewed approval releases one item; the rest stay held.
    const echo = await tool(h, 'echo');
    await h.api('PATCH', `/connections/${h.connectionId}/tools/echo`, h.manager, {
      approve: true,
      fingerprint: echo.fingerprint,
    });
    expect(await tool(h, 'echo')).toMatchObject({ state: 'active', hold: null });
    expect(await tool(h, 'fails')).toMatchObject({ state: 'quarantined', hold: 'connection' });
    const resource = resources[0];
    const approved = await h.api('POST', '/resources/approve', h.manager, {
      connectionId: h.connectionId,
      kind: resource.kind,
      key: resource.key,
      fingerprint: resource.fingerprint,
    });
    expect(approved.json.item).toMatchObject({ state: 'active', hold: null, approved: true });

    // Quarantining again counts only what it newly holds.
    const again = await h.api('POST', `/connections/${h.connectionId}/quarantine`, h.manager);
    expect(again.json.held).toEqual({ tools: 1, items: 1 });

    const rows = await auditRows(h, 'gateway.connection.quarantine');
    expect(rows.map((row) => [row.outcome, row.target, row.detail])).toEqual([
      ['success', h.connectionId, { heldTools: 3, heldItems: itemCount }],
      ['success', h.connectionId, { heldTools: 1, heldItems: 1 }],
    ]);
  });

  it('keeps holding new tools after the upstream lists every held tool app-only and back', async () => {
    const h = await setup();
    await h.api('POST', `/connections/${h.connectionId}/quarantine`, h.manager);
    const original = h.tools.current;
    h.tools.current = original.map((entry) => ({ ...entry, _meta: { ui: { visibility: ['app'] } } }));
    await h.api('POST', `/connections/${h.connectionId}/refresh`, h.manager);
    const rows = (await h.api('GET', `/connections/${h.connectionId}/tools`, h.manager)).json.items;
    expect(rows.map((row: { state: string; hold: string }) => [row.state, row.hold])).toEqual([
      ['stale', 'connection'],
      ['stale', 'connection'],
      ['stale', 'connection'],
    ]);
    h.tools.current = [...original, { name: 'added_later', description: 'New tool', inputSchema: OBJECT }];
    await h.api('POST', `/connections/${h.connectionId}/refresh`, h.manager);
    expect(await tool(h, 'added_later')).toMatchObject({ state: 'quarantined', hold: 'connection' });
    expect(await tool(h, 'echo')).toMatchObject({ state: 'quarantined', hold: 'connection' });
  });

  it('counts only listed tools it newly holds, not stale ones or ones already held', async () => {
    const h = await setup();
    await h.api('PATCH', `/connections/${h.connectionId}/tools/echo`, h.manager, { quarantine: true });
    h.tools.current = h.tools.current.filter((entry) => entry.name !== 'fails');
    await h.api('POST', `/connections/${h.connectionId}/refresh`, h.manager);
    const quarantined = await h.api('POST', `/connections/${h.connectionId}/quarantine`, h.manager);
    expect(quarantined.json.held.tools).toBe(1);
    expect(await tool(h, 'fails')).toMatchObject({ state: 'stale', hold: 'connection' });
  });

  it("refuses another owner's connection and audits the refusal", async () => {
    const h = await setup();
    const other = await h.token(MANAGE, 'user-2', 'console');
    const refused = await h.api('POST', `/connections/${h.connectionId}/quarantine`, other);
    expect([refused.status, refused.json.error]).toEqual([404, 'not_found']);
    expect(await tool(h, 'echo')).toMatchObject({ state: 'active', hold: null });
    const rows = await auditRows(h, 'gateway.connection.quarantine');
    expect(rows).toEqual([expect.objectContaining({ outcome: 'denied', detail: { reason: 'not_found' } })]);
  });

  it('is refused for a token that can invoke tools', async () => {
    const h = await setup();
    const invoker = await h.token(`${MANAGE} mcp:invoke`, 'user-1', 'agent');
    const refused = await h.api('POST', `/connections/${h.connectionId}/quarantine`, invoker);
    expect([refused.status, refused.json.error]).toEqual([403, 'separation_of_duties']);
  });
});
