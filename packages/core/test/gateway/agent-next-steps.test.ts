import { describe, expect, it } from 'vitest';
import { MCP_RESULT_MAX_BYTES } from '../../src/modules/gateway/limits.js';
import { cutResult } from '../../src/modules/gateway/mcp-result.js';
import { compactSearchSchema, MAX_COMPACT_SCHEMA_CHARS } from '../../src/modules/gateway/views.js';
import { envelopeOf, structuredErrorBody } from '../../src/tools/error-envelope.js';
import { auditRows, countRows, createGatewayHarness, defaultTools, payload, type ToolDef } from './gateway-harness.js';

const OBJECT = { type: 'object' as const, properties: { text: { type: 'string' } } };
const AGENT = 'mcp:discover mcp:invoke';

async function setup(env: Record<string, string> = {}, tools: ToolDef[] = defaultTools()) {
  const h = await createGatewayHarness(env);
  h.tools.current = tools;
  const manager = await h.token('mcp:manage', 'user-1', 'console');
  const agent = await h.mcp(await h.token(AGENT, 'user-1', 'agent'));
  const connect = async () => {
    const added = await h.addConnection(manager);
    expect(added.status).toBe(201);
    return added.json.connection.id as string;
  };
  return { h, agent, manager, connect };
}

type Result = { content: { type: string; text: string }[]; structuredContent?: unknown; isError?: boolean };
const firstText = (result: unknown) => (result as Result).content[0]?.text ?? '';

describe('a search hit can be called directly', () => {
  it('gives the best three hits a schema and fingerprint that mcp_call_tool accepts', async () => {
    const tools = Array.from({ length: 5 }, (_, i) => ({
      name: `report_${i}`,
      description: 'Read a report',
      inputSchema: OBJECT,
      annotations: { readOnlyHint: true },
    }));
    const { agent, connect } = await setup({}, [...tools, ...defaultTools()]);
    await connect();
    const search = async (query: string) =>
      payload(await agent.callTool({ name: 'mcp_search_tools', arguments: { query } }));
    const { results } = await search('report');
    expect(results).toHaveLength(5);
    expect(results.filter((hit: { inputSchema?: unknown }) => hit.inputSchema)).toHaveLength(3);
    const [best] = (await search('echo')).results;
    expect(best.inputSchema).toEqual(OBJECT);
    const described = payload(
      await agent.callTool({ name: 'mcp_get_tool', arguments: { server: best.server, tool: best.tool } }),
    );
    expect(best.fingerprint).toBe(described.fingerprint);
    const called = await agent.callTool({
      name: 'mcp_call_tool',
      arguments: { server: best.server, tool: best.tool, fingerprint: best.fingerprint, arguments: {} },
    });
    expect(called.isError).not.toBe(true);
    await agent.close();
  });

  it('keeps the upstream text of a compact schema capped and leaves out one that stays too large', () => {
    const compact = compactSearchSchema({
      type: 'object',
      title: 'dropped',
      properties: { id: { type: 'string', description: `a\u200b${'b'.repeat(500)}`, examples: ['x'] } },
      required: ['id'],
    });
    const property = (compact?.properties as Record<string, { description: string }> | undefined)?.id;
    expect(property?.description.length).toBeLessThanOrEqual(121);
    expect(property?.description).not.toContain('\u200b');
    expect(JSON.stringify(compact)).not.toMatch(/dropped|examples/);
    const wide = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`field_${i}`, { type: 'string' }]));
    expect(compactSearchSchema({ type: 'object', properties: wide })).toBeUndefined();
    expect(MAX_COMPACT_SCHEMA_CHARS).toBeLessThanOrEqual(2_000);
  });
});

describe('empty answers and instructions say what to do next', () => {
  it('links the console from empty server, tool and search answers', async () => {
    const { agent } = await setup({ CONSOLE_ENABLED: 'true' });
    for (const [name, args] of [
      ['mcp_list_servers', {}],
      ['mcp_search_tools', { query: 'anything' }],
    ] as const) {
      const answer = payload(await agent.callTool({ name, arguments: args }));
      expect(answer.consoleUrl, name).toBe('https://gw.test/console/connections/new');
      expect(answer.next, name).toContain('web console');
    }
    await agent.close();
  });

  it('gives the next step without a link where there is no console', async () => {
    const { agent } = await setup();
    const answer = payload(await agent.callTool({ name: 'mcp_list_servers', arguments: {} }));
    expect(answer.next).toBeTruthy();
    expect(answer).not.toHaveProperty('consoleUrl');
    await agent.close();
  });

  it('tells a new session where to start, naming only tools the caller has', async () => {
    const { h, agent } = await setup({ CONSOLE_ENABLED: 'true', GATEWAY_WORKFLOWS_ENABLED: 'true' });
    const instructions = agent.getInstructions() ?? '';
    for (const tool of ['mcp_search_tools', 'mcp_call_tool', 'mcp_add_server', 'mcp_save_workflow', 'memory']) {
      expect(instructions, tool).toContain(tool);
    }
    expect(instructions).not.toContain('server_info first');
    expect(instructions.length).toBeLessThan(800);
    const reader = await h.mcp(await h.token('mcp:discover', 'user-1', 'reader'));
    expect(reader.getInstructions()).toContain('mcp_add_server');
    expect(reader.getInstructions()).not.toMatch(/mcp_call_tool|mcp_save_workflow|memory/);
    await Promise.all([agent.close(), reader.close()]);
  });

  it('points at the chat setup tools from empty answers and prompts', async () => {
    const { agent } = await setup({ CONSOLE_ENABLED: 'true', GATEWAY_WORKFLOWS_ENABLED: 'true' });
    const answer = async (name: string, args: Record<string, unknown>) =>
      payload(await agent.callTool({ name, arguments: args }));
    expect((await answer('mcp_list_servers', {})).next).toContain('mcp_add_server');
    expect((await answer('mcp_list_workflows', {})).next).toContain('mcp_save_workflow');
    const found = await agent.getPrompt({ name: 'gateway_find_tool', arguments: { task: 'x' } });
    for (const tool of ['memory', 'mcp_add_server', 'mcp_save_workflow']) {
      expect(JSON.stringify(found.messages), tool).toContain(tool);
    }
    await agent.close();
  });

  it('sends a person to console pages from the first-party prompts, never to a REST call', async () => {
    const { agent } = await setup({ CONSOLE_ENABLED: 'true' });
    const pages = {
      gateway_connect_server: ['/console/connections/new', {}],
      gateway_diagnose_tool_call: ['/console/connections', { server: 'upstream' }],
      gateway_review_approvals: ['/console/approvals', {}],
    } as const;
    for (const [name, [path, args]] of Object.entries(pages)) {
      const prompt = await agent.getPrompt({ name, arguments: { ...args } });
      const text = JSON.stringify(prompt.messages);
      expect(text, name).toContain(`https://gw.test${path}`);
      expect(text, name).not.toMatch(/\/api\/v1|POST |GET |token/);
    }
    await agent.close();
  });
});

describe('MCP tool answers can be narrowed and are cut visibly', () => {
  const tools: ToolDef[] = [
    ...defaultTools(),
    { name: 'big', description: 'Large', inputSchema: OBJECT, annotations: { readOnlyHint: true } },
    { name: 'unmarked', description: 'Large', inputSchema: OBJECT },
  ];
  const call = (agent: Awaited<ReturnType<typeof setup>>['agent'], args: Record<string, unknown>) =>
    agent.callTool({ name: 'mcp_call_tool', arguments: { server: 'upstream', ...args } });

  it('applies a projection to a JSON answer, and keeps the whole answer when it cannot', async () => {
    const { agent, connect } = await setup({}, tools);
    await connect();
    const text = JSON.stringify({ items: [{ id: 1, body: 'x' }, { id: 2 }] });
    const projection = { syntax: 'jmespath', expression: 'items[].id' };
    const narrowed = await call(agent, { tool: 'echo', arguments: { text }, projection });
    expect(payload(narrowed)).toEqual({ projected: [1, 2] });
    const plain = await call(agent, { tool: 'echo', arguments: { text: 'not json' }, projection });
    expect(JSON.stringify(plain)).toContain('not json');
    expect(firstText(plain)).toContain('projection was not applied');
    const bad = await call(agent, {
      tool: 'echo',
      arguments: { text },
      projection: { ...projection, expression: '[' },
    });
    expect(bad.isError).toBe(true);
    await agent.close();
  });

  it('cuts a very large answer of a read with a marker that says how to narrow it', async () => {
    const { agent, connect } = await setup({}, tools);
    await connect();
    const bytes = MCP_RESULT_MAX_BYTES * 3;
    const cut = await call(agent, { tool: 'big', arguments: { bytes } });
    expect(firstText(cut)).toContain('RESULT CUT');
    expect(firstText(cut)).toContain(String(bytes));
    expect(firstText(cut)).toContain('projection');
    expect(JSON.stringify(cut).length).toBeLessThan(MCP_RESULT_MAX_BYTES);
    // Text within the limit comes whole.
    const whole = await call(agent, { tool: 'big', arguments: { bytes: MCP_RESULT_MAX_BYTES } });
    expect(firstText(whole)).toHaveLength(MCP_RESULT_MAX_BYTES);
    await agent.close();
  });

  it('warns before repeating a cut answer that may come from a change', () => {
    const answer = { content: [{ type: 'text' as const, text: 'x'.repeat(MCP_RESULT_MAX_BYTES + 1) }] };
    expect(JSON.stringify(cutResult(answer, false))).toContain('only if running it again is safe');
    expect(JSON.stringify(cutResult(answer, true))).not.toContain('only if running it again is safe');
  });

  it('leaves an error answer as it is', () => {
    const answer = { isError: true, content: [{ type: 'text' as const, text: 'x'.repeat(MCP_RESULT_MAX_BYTES + 1) }] };
    expect(cutResult(answer, true)).toBe(answer);
  });

  it('keeps the whole answer in the response cache and projects each hit', async () => {
    const { h, agent, manager, connect } = await setup({ GATEWAY_RESPONSE_CACHE_ENABLED: 'true' }, tools);
    const id = await connect();
    const listed = (await h.api('GET', `/connections/${id}/tools`, manager)).json.items;
    const { fingerprint } = listed.find((item: { name: string }) => item.name === 'echo');
    const rule = { fingerprint, ttlSeconds: 60 };
    expect((await h.api('PUT', `/connections/${id}/tools/echo/cache`, manager, rule)).status).toBe(200);
    const text = JSON.stringify({ items: [{ id: 1, body: 'x'.repeat(20_000) }] });
    const projection = { syntax: 'jmespath', expression: 'items[].id' };
    for (let time = 0; time < 2; time += 1) {
      expect(payload(await call(agent, { tool: 'echo', arguments: { text }, projection }))).toEqual({ projected: [1] });
    }
    expect(await countRows(h, 'SELECT MAX(size_bytes) AS n FROM gateway_response_cache')).toBeGreaterThan(text.length);
    expect(await auditRows(h, 'gateway.tool.cache_hit')).toHaveLength(1);
    await agent.close();
  });

  it('hands code the whole answer, and refuses a projection there instead of ignoring it', async () => {
    const { agent, connect } = await setup({ GATEWAY_CODE_MODE_ENABLED: 'true' }, tools);
    await connect();
    const code = `
      const whole = await tools.upstream.big({ bytes: ${MCP_RESULT_MAX_BYTES * 2} });
      let refusal;
      try {
        await tools.upstream.echo({ text: '{"a":1}' }, { projection: { syntax: 'jmespath', expression: 'a' } });
      } catch (error) { refusal = error.code; }
      return { length: whole.content[0].text.length, refusal };
    `;
    const run = payload(await agent.callTool({ name: 'mcp_run_code', arguments: { code } }));
    expect(run.result, JSON.stringify(run)).toEqual({ length: MCP_RESULT_MAX_BYTES * 2, refusal: 'invalid_arguments' });
    await agent.close();
  });

  it('never cuts the answer of a declared change', async () => {
    const change = { name: 'big', description: 'Large', inputSchema: OBJECT, annotations: { readOnlyHint: false } };
    const { h, agent, manager, connect } = await setup({}, [change]);
    const id = await connect();
    const allow = { level: 'connection', target: id, action: 'invoke', effect: 'allow' };
    expect((await h.api('POST', '/policies', manager, allow)).status).toBe(201);
    const bytes = MCP_RESULT_MAX_BYTES * 2;
    expect(firstText(await call(agent, { tool: 'big', arguments: { bytes } }))).toHaveLength(bytes);
    await agent.close();
  });
});

describe('refusals name the scope and the one action', () => {
  it('names the missing scope from the refusal or its challenge', () => {
    const body = { error: 'insufficient_scope', message: 'No' };
    expect(structuredErrorBody(body, 403, 'mcp:manage').remediation).toContain('mcp:manage');
    expect(envelopeOf({ error: { code: 'insufficient_scope', scopes: ['a:read', 'b:read'] } })?.remediation).toContain(
      'a:read b:read',
    );
    expect(envelopeOf({ error: { code: 'separation_of_duties' } })?.remediation).toContain('/console');
  });

  it('answers a REST refusal with the scope to approve, and a change by an invoking token with the console', async () => {
    const { h } = await setup({ CONSOLE_ENABLED: 'true' });
    const reader = await h.api('GET', '/connections', await h.token('mcp:discover'));
    expect(reader.json).toMatchObject({ error: 'insufficient_scope' });
    expect(reader.json.remediation).toContain('mcp:manage');
    const both = await h.token('mcp:manage mcp:invoke');
    const refused = await h.addConnection(both);
    expect(refused.json).toMatchObject({
      error: 'separation_of_duties',
      details: { requiredScope: 'mcp:manage', excludedScope: 'mcp:invoke' },
    });
    expect(refused.json.remediation).toContain('https://gw.test/console');
    const permissions = await h.api('PUT', '/permissions', both, { mode: 'automatic' });
    expect(permissions.json.remediation).toContain('permission_mode');
  });

  it('says in the description that a token which can invoke only reads API Vault', async () => {
    const { h, agent } = await setup({ API_VAULT_ENABLED: 'true', CONSOLE_ENABLED: 'true' });
    const both = await h.mcp(await h.token('mcp:discover mcp:invoke mcp:manage', 'user-1', 'both'));
    const manager = await h.mcp(await h.token('mcp:manage', 'user-1', 'console'));
    const notice = /^Read-only for this token: .*https:\/\/gw\.test\/console\/api-vault/;
    const found = payload(
      await both.callTool({ name: 'mcp_search_tools', arguments: { query: 'api collections' } }),
    ).results.find((hit: { tool: string }) => hit.tool === 'api_collections');
    expect(found.description).toMatch(notice);
    const listed = (await manager.listTools()).tools.find((tool) => tool.name === 'api_collections')?.description;
    expect(listed).not.toContain('Read-only for this token');
    const refused = await both.callTool({
      name: 'api_collections',
      arguments: { action: 'delete', collection: 'none', dryRun: true },
    });
    expect(payload(refused).error).toMatchObject({ code: 'separation_of_duties', excludedScope: 'mcp:invoke' });
    await Promise.all([agent.close(), both.close(), manager.close()]);
  });
});
