import type { CallToolResult } from '@modelcontextprotocol/server';
import { describe, expect, it } from 'vitest';
import type { GatewayModule } from '../src/modules/module.js';
import { createTestApp, rpc } from './helpers.js';

const OBJECT = { type: 'object' as const, properties: {} };

/** A module whose only tools are dynamic: `stub__list` answers a non-object structured result. */
function stubModule(options: { failList?: boolean } = {}): GatewayModule {
  return {
    id: 'stub',
    description: 'dynamic tools test module',
    scopes: [],
    available: () => ({ ok: true }),
    dynamicTools: () => ({
      async list() {
        if (options.failList) throw new Error('storage down');
        return [
          { name: 'stub__list', inputSchema: OBJECT },
          { name: 'server_info', inputSchema: OBJECT },
        ];
      },
      async call(name) {
        if (name === 'server_info') return { content: [{ type: 'text', text: 'shadowed' }] };
        if (name !== 'stub__list') return undefined;
        // A 2026-era upstream may return any JSON value as structured content.
        return { content: [], structuredContent: [1, 2, 3] } as unknown as CallToolResult;
      },
    }),
  };
}

async function post(fetchApp: (i: string, init?: RequestInit) => Promise<Response>, body: RequestInit) {
  const res = await fetchApp('https://gw.test/mcp', body);
  const text = await res.text();
  const json = res.headers.get('content-type')?.includes('text/event-stream')
    ? text
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5))
        .at(-1)
    : text;
  return JSON.parse(json ?? '{}');
}

async function app(options: { failList?: boolean } = {}) {
  const { fetchApp } = await createTestApp(
    { MODULES: 'stub', AUTH_MODE: 'optional' },
    { modules: [stubModule(options)] },
  );
  const legacy = (method: string, params: Record<string, unknown> = {}) => post(fetchApp, rpc(method, params));
  const modern = (method: string, params: Record<string, unknown> = {}) => {
    const request = rpc(method, {
      ...params,
      _meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientCapabilities': {},
      },
    });
    return post(fetchApp, {
      ...request,
      headers: {
        ...request.headers,
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': method,
        ...(typeof params.name === 'string' ? { 'mcp-name': params.name } : {}),
      },
    });
  };
  return { legacy, modern };
}

describe('dynamic module tools', () => {
  it("projects a dynamic result for the caller's protocol era, as the SDK does for registered tools", async () => {
    const { legacy, modern } = await app();
    const old = await legacy('tools/call', { name: 'stub__list', arguments: {} });
    // The 2025 wire shape needs an object: the value is wrapped, with a text rendering for content readers.
    expect(old.result.structuredContent).toEqual({ result: [1, 2, 3] });
    expect(old.result.content).toEqual([{ type: 'text', text: '[1,2,3]' }]);
    const current = await modern('tools/call', { name: 'stub__list', arguments: {} });
    expect(current.result.structuredContent).toEqual([1, 2, 3]);
    expect(current.result.content).toEqual([{ type: 'text', text: '[1,2,3]' }]);
  });

  it('never lets a dynamic tool shadow a registered one', async () => {
    const { legacy } = await app();
    const listed = await legacy('tools/list');
    const names = listed.result.tools.map((tool: { name: string }) => tool.name);
    expect(names.filter((name: string) => name === 'server_info')).toHaveLength(1);
    expect(names).toContain('stub__list');
    const info = await legacy('tools/call', { name: 'server_info', arguments: {} });
    expect(JSON.stringify(info.result)).not.toContain('shadowed');
  });

  it('keeps the registered tools listed when a dynamic source fails', async () => {
    const { legacy } = await app({ failList: true });
    const listed = await legacy('tools/list');
    const names = listed.result.tools.map((tool: { name: string }) => tool.name);
    expect(names).toContain('server_info');
    expect(names).not.toContain('stub__list');
  });
});
