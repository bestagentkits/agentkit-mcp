import { describe, expect, it } from 'vitest';
import { toB64url } from '../../src/apivault/device/device-crypto.js';
import { compactInputSchema, compactTool, summary, withObjectProperties } from '../../src/tools/tool-listing.js';
import { countingDatabase, createGatewayHarness, defaultTools, payload } from './gateway-harness.js';

const MANAGE = 'mcp:manage';
const AGENT = 'mcp:discover mcp:invoke';
const ALL_ON = {
  API_VAULT_ENABLED: 'true',
  API_VAULT_SHARING_ENABLED: 'true',
  GATEWAY_WORKFLOWS_ENABLED: 'true',
  GATEWAY_MONITORING_ENABLED: 'true',
  GATEWAY_RESPONSE_CACHE_ENABLED: 'true',
  OBSERVABILITY_ENABLED: 'true',
};

async function setup(env: Record<string, string> = {}, extra: Parameters<typeof createGatewayHarness>[2] = {}) {
  const h = await createGatewayHarness(env, {}, extra);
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
        page: { type: 'object', properties: {}, description: 'A page' },
        limit: { type: 'integer' },
        note: { type: ['string', 'null'] },
        file: { type: 'string', 'x-mcp-file': { maxSize: 1 } },
      },
      required: ['query'],
    });
    // A union of two object shapes lists `object` once, not twice (a duplicate makes the schema invalid).
    expect(
      compactInputSchema({
        type: 'object',
        properties: {
          route: {
            oneOf: [
              { type: 'object', properties: { runtime: { type: 'string', const: 'cloud' } } },
              { type: 'object', properties: { runtime: { type: 'string', const: 'device' } } },
            ],
          },
          id: { anyOf: [{ type: 'string' }, { type: ['integer', 'null'] }, { type: 'string' }] },
        },
      }).properties,
    ).toEqual({ route: { type: 'object', properties: {} }, id: { type: ['string', 'integer', 'null'] } });
    expect(compactInputSchema({ type: 'object', properties: {} })).toEqual({ type: 'object', properties: {} });
    expect(compactInputSchema({ type: 'object' })).toEqual({ type: 'object', properties: {} });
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
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true, openWorldHint: false },
      execution: { taskSupport: 'optional' },
      _meta: { 'x/y': 1 },
    });
    const writing = { ...tool, annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false } };
    expect(compactTool(writing).annotations).toEqual(writing.annotations);
  });
});

describe('compact tool listing: served', () => {
  it('gives every listed object schema a properties map, so ChatGPT lists the tools', async () => {
    const production = {
      ...ALL_ON,
      API_VAULT_SYNC_ENABLED: 'true',
      GATEWAY_CODE_MODE_ENABLED: 'true',
      GATEWAY_FUNCTIONS_ENABLED: 'true',
      API_VAULT_DEVICE_ENABLED: 'true',
      API_VAULT_DEVICE_GRANT_KEY: toB64url(crypto.getRandomValues(new Uint8Array(32))),
    };
    const { h } = await setup(production);
    const bare: string[] = [];
    // A `type` list with a repeated or unknown name is invalid JSON Schema; ChatGPT then refuses
    // the whole server ("Invalid MCP tool schema for tool 'api_devices'").
    const badTypes: string[] = [];
    const TYPES = ['string', 'number', 'integer', 'boolean', 'object', 'array', 'null'];
    const visit = (schema: unknown, path: string): void => {
      if (Array.isArray(schema)) {
        schema.forEach((member, i) => {
          visit(member, `${path}[${i}]`);
        });
        return;
      }
      if (!schema || typeof schema !== 'object') return;
      const node = schema as Record<string, unknown>;
      const type = node.type;
      const names = Array.isArray(type) ? type : type === undefined ? [] : [type];
      if (new Set(names).size !== names.length || names.some((name) => !TYPES.includes(name as string)))
        badTypes.push(`${path}: ${JSON.stringify(type)}`);
      if ((type === 'object' || (Array.isArray(type) && type.includes('object'))) && node.properties === undefined)
        bare.push(path);
      for (const [key, child] of Object.entries(node)) {
        if (
          ['properties', 'patternProperties', '$defs', 'definitions'].includes(key) &&
          child &&
          typeof child === 'object'
        )
          for (const [name, sub] of Object.entries(child)) visit(sub, `${path}.${name}`);
        else if (
          [
            'items',
            'additionalProperties',
            'not',
            'anyOf',
            'oneOf',
            'allOf',
            'prefixItems',
            'contains',
            'propertyNames',
          ].includes(key)
        )
          visit(child, `${path}.${key}`);
      }
    };
    for (const scope of [
      AGENT,
      'mcp:invoke',
      MANAGE,
      'skills:read',
      `${AGENT} ${MANAGE} observability:read skills:read`,
    ]) {
      const client = await h.mcp(await h.token(scope, 'user-1', 'agent'));
      const { tools } = await client.listTools();
      expect(tools.length).toBeGreaterThan(4);
      for (const tool of tools) {
        visit(tool.inputSchema, `${scope}: ${tool.name}`);
        visit(tool.outputSchema, `${scope}: ${tool.name} output`);
      }
    }
    expect(bare).toEqual([]);
    expect(badTypes).toEqual([]);
  });

  it('adds properties to every schema that may be an object, wherever it is nested', () => {
    expect(
      withObjectProperties({
        type: 'object',
        properties: {
          list: { type: 'array', items: { type: 'object' } },
          either: { type: ['string', 'object'] },
          union: { anyOf: [{ type: 'object' }, { type: 'null' }] },
          map: { type: 'object', additionalProperties: { type: 'object' } },
          kept: { type: 'object', properties: { a: { type: 'string' } }, additionalProperties: false },
        },
      }),
    ).toEqual({
      type: 'object',
      properties: {
        list: { type: 'array', items: { type: 'object', properties: {} } },
        either: { type: ['string', 'object'], properties: {} },
        union: { anyOf: [{ type: 'object', properties: {} }, { type: 'null' }] },
        map: { type: 'object', properties: {}, additionalProperties: { type: 'object', properties: {} } },
        kept: { type: 'object', properties: { a: { type: 'string' } }, additionalProperties: false },
      },
    });
  });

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

  it('describes a gateway tool without reading any stored upstream tool', async () => {
    let counter: ReturnType<typeof countingDatabase>['counter'] | undefined;
    const { agent } = await setup(
      {},
      {
        wrapDb: (db) => {
          const counted = countingDatabase(db);
          counter = counted.counter;
          return counted.db;
        },
      },
    );
    const before = counter?.calls ?? Number.NaN;
    const full = payload(await agent.callTool({ name: 'mcp_get_tool', arguments: { tool: 'mcp_list_servers' } }));
    expect(full).toMatchObject({ server: null, tool: 'mcp_list_servers' });
    expect((counter?.calls ?? Number.NaN) - before).toBe(0);
    // The listing itself still reads the direct tools.
    const listed = (await agent.listTools()).tools;
    expect(listed.some((tool) => tool.name === 'upstream__echo')).toBe(true);
    expect((counter?.calls ?? 0) - before).toBeGreaterThan(0);
  });
});

describe('compact tool listing: who is described', () => {
  it('never describes a tool the caller may not call', async () => {
    const { h, agent } = await setup({ ...ALL_ON, GATEWAY_LIST_ALL_TOOLS: 'true' });
    const listed = new Set((await agent.listTools()).tools.map((tool) => tool.name));
    const manager = await h.mcp(await h.token('mcp:manage mcp:discover', 'user-1', 'console2'));
    const managerOnly = (await manager.listTools()).tools
      .map((tool) => tool.name)
      .filter((name) => !listed.has(name) && !name.includes('__'));
    expect(managerOnly.length).toBeGreaterThan(0);
    for (const name of managerOnly) {
      const answer = await agent.callTool({ name: 'mcp_get_tool', arguments: { tool: name } });
      expect(payload(answer).error?.code, name).toBe('tool_not_found');
    }
    const discover = await h.mcp(await h.token('mcp:discover', 'user-1', 'disc'));
    const discoverListed = new Set((await discover.listTools()).tools.map((tool) => tool.name));
    const invokeTools = [...listed].filter((name) => !discoverListed.has(name) && !name.includes('__'));
    expect(invokeTools.length).toBeGreaterThan(0);
    for (const name of invokeTools) {
      const answer = await discover.callTool({ name: 'mcp_get_tool', arguments: { tool: name } });
      expect(payload(answer).error?.code, name).toBe('tool_not_found');
    }
    const other = await h.mcp(await h.token(AGENT, 'user-2', 'agent'));
    const upstream = await other.callTool({ name: 'mcp_get_tool', arguments: { server: 'upstream', tool: 'echo' } });
    expect(upstream.isError).toBe(true);
    const prefixed = await other.callTool({ name: 'mcp_get_tool', arguments: { tool: 'upstream__echo' } });
    expect(payload(prefixed).error?.code).toBe('tool_not_found');
  });

  it('never describes a tool whose flag is off', async () => {
    const { agent } = await setup();
    for (const name of [
      'api_history',
      'api_call_batch',
      'api_history_replay',
      'mcp_run_workflow',
      'mcp_list_workflows',
      'api_collections',
    ]) {
      const answer = await agent.callTool({ name: 'mcp_get_tool', arguments: { tool: name } });
      expect(payload(answer).error?.code, name).toBe('tool_not_found');
    }
  });

  it('describes each gateway tool exactly as the uncompacted listing lists it', async () => {
    const { h, agent } = await setup(ALL_ON);
    const invokeOnly = await h.mcp(await h.token('mcp:invoke', 'user-1', 'agent'));
    let compared = 0;
    for (const tool of (await invokeOnly.listTools()).tools.filter((entry) => !entry.name.includes('__'))) {
      const full = payload(await agent.callTool({ name: 'mcp_get_tool', arguments: { tool: tool.name } }));
      if (full.error) continue; // a tool only the invoke-only caller is listed
      compared += 1;
      expect(full.inputSchema, tool.name).toEqual(tool.inputSchema);
      expect(full.outputSchema ?? undefined, tool.name).toEqual(tool.outputSchema);
      expect(full.annotations ?? undefined, tool.name).toEqual(tool.annotations);
    }
    expect(compared).toBeGreaterThan(5);
  });
});
