import { describe, expect, it } from 'vitest';
import { compactInputSchema, compactTool, summary } from '../../src/tools/tool-listing.js';
import { createGatewayHarness, defaultTools, payload } from './gateway-harness.js';

const MANAGE = 'mcp:manage';
const AGENT = 'mcp:discover mcp:invoke';

async function setup() {
  const h = await createGatewayHarness();
  h.tools.current = defaultTools();
  const manager = await h.token(MANAGE, 'user-1', 'console');
  expect((await h.addConnection(manager)).status).toBe(201);
  expect((await h.api('POST', '/profiles', manager, { name: 'p', isDefault: true, mode: 'direct' })).status).toBe(201);
  const agent = await h.mcp(await h.token(AGENT, 'user-1', 'agent'));
  return { h, agent };
}

describe('compact tool listing: projection', () => {
  it('keeps the summary paragraph of a description', () => {
    expect(summary('Short.\n\nDetail.')).toBe('Short.');
    expect(summary('One paragraph, e.g. this.')).toBe('One paragraph, e.g. this.');
  });

  it('keeps top-level property types, enums, item types and summaries, and drops the rest', () => {
    expect(
      compactInputSchema({
        type: 'object',
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        additionalProperties: false,
        properties: {
          query: { type: 'string', minLength: 1, maxLength: 200, description: 'Keywords\n\nMore.' },
          kinds: { type: 'array', maxItems: 4, items: { type: 'string', enum: ['tool', 'skill'] } },
          page: { type: 'object', properties: { cursor: { type: 'string' } }, description: 'A page' },
          limit: { type: 'integer', default: 5, minimum: 1 },
          note: { anyOf: [{ type: 'string' }, { type: 'null' }] },
          file: { type: 'string', 'x-mcp-file': { maxSize: 1 } },
        },
        required: ['query'],
      }),
    ).toEqual({
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Keywords' },
        kinds: { type: 'array', items: { type: 'string', enum: ['tool', 'skill'] } },
        page: { type: 'object', description: 'A page' },
        limit: { type: 'integer' },
        note: { type: ['string', 'null'] },
        file: { type: 'string', 'x-mcp-file': { maxSize: 1 } },
      },
      required: ['query'],
    });
    expect(compactInputSchema({ type: 'object', properties: {} })).toEqual({ type: 'object' });
  });

  it('keeps the allowed values of union members and of array items', () => {
    expect(
      compactInputSchema({
        type: 'object',
        properties: {
          mode: { anyOf: [{ type: 'string', enum: ['a', 'b'] }, { type: 'null' }], description: 'Mode' },
          pick: { oneOf: [{ const: 'all' }, { type: 'integer', minimum: 1 }] },
          plain: { oneOf: [{ type: 'string', minLength: 1 }, { type: 'integer' }] },
          tags: { type: 'array', items: { anyOf: [{ const: 'x' }, { const: 'y' }] } },
          fixed: { type: 'array', items: { type: 'string', const: 'only', pattern: '^o' } },
        },
      }),
    ).toEqual({
      type: 'object',
      properties: {
        mode: { anyOf: [{ type: 'string', enum: ['a', 'b'] }, { type: 'null' }], description: 'Mode' },
        pick: { oneOf: [{ const: 'all' }, { type: 'integer' }] },
        plain: { type: ['string', 'integer'] },
        tags: { type: 'array', items: { anyOf: [{ const: 'x' }, { const: 'y' }] } },
        fixed: { type: 'array', items: { type: 'string', const: 'only' } },
      },
    });
  });

  it('drops the output schema and the write-only hints of a read-only tool, and keeps every other field', () => {
    const tool = {
      name: 't',
      title: 'T',
      description: 'Sum.\n\nDetail.',
      inputSchema: { type: 'object' as const },
      outputSchema: { type: 'object' as const, properties: { a: { type: 'string' } } },
      annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
      execution: { taskSupport: 'optional' as const },
      _meta: { 'x/y': 1 },
    };
    expect(compactTool(tool)).toEqual({
      name: 't',
      title: 'T',
      description: 'Sum.',
      inputSchema: { type: 'object' },
      annotations: { readOnlyHint: true, openWorldHint: false },
      execution: { taskSupport: 'optional' },
      _meta: { 'x/y': 1 },
    });
    const writing = { ...tool, annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false } };
    expect(compactTool(writing).annotations).toEqual(writing.annotations);
  });
});

describe('compact tool listing: served', () => {
  it('lists gateway tools in short and serves each full definition through mcp_get_tool', async () => {
    const { agent } = await setup();
    const listed = (await agent.listTools()).tools;
    const call = listed.find((tool) => tool.name === 'mcp_call_tool');
    expect(call?.description).not.toContain('\n\n');
    for (const tool of listed.filter((entry) => !entry.name.includes('__'))) {
      expect(tool.outputSchema, tool.name).toBeUndefined();
    }
    const full = payload(await agent.callTool({ name: 'mcp_get_tool', arguments: { tool: 'mcp_list_servers' } }));
    expect(full).toMatchObject({ server: null, tool: 'mcp_list_servers', title: 'List connected MCP servers' });
    expect(full.outputSchema.properties).toHaveProperty('servers');
    expect(full.inputSchema.additionalProperties).toBe(false);
    const described = payload(await agent.callTool({ name: 'mcp_get_tool', arguments: { tool: 'mcp_call_tool' } }));
    expect(described.description.startsWith(call?.description)).toBe(true);
    expect(described.description.length).toBeGreaterThan(call?.description?.length ?? 0);
  });

  it('lists direct tools as before and describes them only by server and tool', async () => {
    const { agent } = await setup();
    const listed = (await agent.listTools()).tools;
    const echo = listed.find((tool) => tool.name === 'upstream__echo');
    expect(echo?.inputSchema.properties).toEqual({ text: { type: 'string' } });
    const missing = await agent.callTool({ name: 'mcp_get_tool', arguments: { tool: 'upstream__echo' } });
    expect(missing.isError).toBe(true);
    expect(payload(missing).error.code).toBe('tool_not_found');
    const unknown = await agent.callTool({ name: 'mcp_get_tool', arguments: { tool: 'no_such_tool' } });
    expect(payload(unknown).error.code).toBe('tool_not_found');
    const upstream = payload(
      await agent.callTool({ name: 'mcp_get_tool', arguments: { server: 'upstream', tool: 'echo' } }),
    );
    expect(upstream).toMatchObject({ server: 'upstream', tool: 'echo' });
    expect(typeof upstream.fingerprint).toBe('string');
  });

  it('still validates calls against the full input schema', async () => {
    const { agent } = await setup();
    const refused = await agent.callTool({ name: 'mcp_search_tools', arguments: { query: '' } });
    expect(refused.isError).toBe(true);
  });

  it('lists every tool in full for a caller that cannot reach mcp_get_tool', async () => {
    const { h } = await setup();
    const invoker = await h.mcp(await h.token('mcp:invoke', 'user-1', 'agent-invoke'));
    const listed = (await invoker.listTools()).tools;
    expect(listed.some((tool) => tool.name === 'mcp_get_tool')).toBe(false);
    expect(listed.find((tool) => tool.name === 'server_info')?.outputSchema).toBeDefined();
  });
});
