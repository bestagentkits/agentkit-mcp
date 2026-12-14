import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { describe, expect, it } from 'vitest';
import worker, { API_KEY_HEADER, SUM_VIEW_HTML, SUM_VIEW_URI } from '../src/index.js';

const KEY = crypto.randomUUID(); // synthetic per run
const env = { FIXTURE_API_KEY: KEY };
const fetchWorker = (input: string | URL | Request, init?: RequestInit) => worker.fetch(new Request(input, init), env);

async function connect(key: string) {
  const client = new Client({ name: 'fixture-test', version: '0.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL('https://fixture.test/mcp'), {
    fetch: fetchWorker,
    requestInit: { headers: { [API_KEY_HEADER]: key } },
  });
  await client.connect(transport);
  return client;
}

describe('fixture upstream', () => {
  it('lists read and write tools and answers calls with the right key', async () => {
    const client = await connect(KEY);
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual(['echo', 'add', 'send_note']);
    expect(tools.find((tool) => tool.name === 'send_note')?.annotations?.readOnlyHint).toBe(false);
    const sum = await client.callTool({ name: 'add', arguments: { a: 2, b: 3 } });
    expect(sum.structuredContent).toEqual({ sum: 5 });
    await client.close();
  });

  it('links an MCP Apps view from add and serves it unlisted', async () => {
    const client = await connect(KEY);
    const { tools } = await client.listTools();
    expect(tools.find((tool) => tool.name === 'add')?._meta).toEqual({ ui: { resourceUri: SUM_VIEW_URI } });
    expect((await client.listResources()).resources).toEqual([]);
    const read = await client.readResource({ uri: SUM_VIEW_URI });
    expect(read.contents).toEqual([
      expect.objectContaining({ uri: SUM_VIEW_URI, mimeType: 'text/html;profile=mcp-app', text: SUM_VIEW_HTML }),
    ]);
    // The view loads nothing and calls no tool.
    expect(SUM_VIEW_HTML).not.toMatch(/src=|href=|tools\/call|fetch\(/);
    await expect(client.readResource({ uri: 'ui://fixture/other' })).rejects.toThrow();
    await client.close();
  });

  it('refuses a wrong key and an unconfigured fixture', async () => {
    await expect(connect('wrong')).rejects.toThrow();
    const res = await worker.fetch(new Request('https://fixture.test/mcp', { method: 'POST' }), {});
    expect(res.status).toBe(503);
  });
});
