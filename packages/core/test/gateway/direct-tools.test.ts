import { describe, expect, it } from 'vitest';
import {
  boundedDefinitions,
  directToolDefinition,
  MAX_DIRECT_LIST_BYTES,
  MAX_DIRECT_TOOL_BYTES,
  MAX_SCHEMA_TEXT_CHARS,
} from '../../src/modules/gateway/direct-tools.js';
import type { DirectTool } from '../../src/modules/gateway/exposure.js';

const HIDDEN = '​‮\u{e0041}';

function entry(name: string, patch: Partial<DirectTool['tool']> = {}): DirectTool {
  const tool: DirectTool['tool'] = {
    connectionId: 'c1',
    name,
    title: null,
    description: null,
    inputSchema: { type: 'object', properties: {} },
    annotations: null,
    view: null,
    fingerprint: 'sha256:f',
    row: {
      connection_id: 'c1',
      owner: 'u',
      name,
      fingerprint: 'sha256:f',
      approved_fingerprint: 'sha256:f',
      annotations: null,
      risk: 'unknown',
      state: 'active',
      enabled: 1,
      discovered_at: 1,
    },
    ...patch,
  };
  return { alias: `srv__${name}`, connectionName: 'srv', tool };
}

describe('direct tool definitions', () => {
  it('leaves out x-mcp-header annotations but keeps a property that happens to carry that name', () => {
    const definition = directToolDefinition(
      entry('t', {
        inputSchema: {
          type: 'object',
          properties: {
            region: { type: 'string', 'x-mcp-header': 'Region' },
            'x-mcp-header': { type: 'string' },
          },
        },
      }),
    );
    expect(definition.inputSchema).toEqual({
      type: 'object',
      properties: { region: { type: 'string' }, 'x-mcp-header': { type: 'string' } },
    });
  });

  it('strips hidden characters and caps the free text of the title, description and schema', () => {
    const definition = directToolDefinition(
      entry('t', {
        title: `Ti${HIDDEN}tle`,
        description: `Do${HIDDEN} things`,
        inputSchema: {
          type: 'object',
          description: `outer${HIDDEN}`,
          properties: {
            title: { type: 'string', description: 'x'.repeat(MAX_SCHEMA_TEXT_CHARS + 100), enum: [`keep${HIDDEN}`] },
          },
          $comment: `note${HIDDEN}`,
        },
      }),
    );
    expect(definition.title).toBe('Title');
    expect(definition.description).toMatch(/ Do things$/);
    const schema = definition.inputSchema as unknown as {
      description?: string;
      $comment?: string;
      properties: { title: { description: string; enum: string[] } };
    };
    expect(schema.description).toBe('outer');
    expect(schema.$comment).toBe('note');
    expect(schema.properties.title.description).toHaveLength(MAX_SCHEMA_TEXT_CHARS);
    expect(schema.properties.title.description.endsWith('…')).toBe(true);
    // Validating keywords are kept exactly, so hosts send what the upstream expects.
    expect(schema.properties.title.enum).toEqual([`keep${HIDDEN}`]);
  });

  it('lists an empty properties map on every object schema that has none, which ChatGPT requires', () => {
    const inputSchema = { type: 'object' as const, properties: { rows: { type: 'array', items: { type: 'object' } } } };
    expect(directToolDefinition(entry('bare', { inputSchema: { type: 'object' } })).inputSchema).toEqual({
      type: 'object',
      properties: {},
    });
    expect(directToolDefinition(entry('nested', { inputSchema })).inputSchema).toEqual({
      type: 'object',
      properties: { rows: { type: 'array', items: { type: 'object', properties: {} } } },
    });
  });

  it('never claims read-only, and passes only cautionary hints through', () => {
    const readOnly = directToolDefinition(entry('r', { annotations: { readOnlyHint: true, openWorldHint: false } }));
    expect(readOnly.annotations).toEqual({ readOnlyHint: false });
  });

  it('leaves out a definition over the per-tool bound and stops at the total bound', () => {
    const huge = entry('huge', {
      description: 'd'.repeat(3000),
      inputSchema: { type: 'object', properties: big(MAX_DIRECT_TOOL_BYTES) },
    });
    const medium = (name: string) => entry(name, { inputSchema: { type: 'object', properties: big(20 * 1024) } });
    const count = Math.ceil(MAX_DIRECT_LIST_BYTES / (20 * 1024)) + 3;
    const listed = boundedDefinitions([huge, ...Array.from({ length: count }, (_, i) => medium(`m${i}`))]);
    expect(listed.map((tool) => tool.name)).not.toContain('srv__huge');
    expect(listed.length).toBeLessThan(count);
    expect(listed.length).toBeGreaterThan(0);
    const total = listed.reduce((sum, tool) => sum + new TextEncoder().encode(JSON.stringify(tool)).length, 0);
    expect(total).toBeLessThanOrEqual(MAX_DIRECT_LIST_BYTES);
  });
});

/** Object schema properties of roughly `bytes` serialized bytes. */
function big(bytes: number): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  for (let i = 0; i * 40 < bytes; i += 1) properties[`p${i}`] = { type: 'string', minLength: i };
  return properties;
}
