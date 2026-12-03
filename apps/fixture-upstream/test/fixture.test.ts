import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { describe, expect, it } from 'vitest';
import worker, { API_KEY_HEADER } from '../src/index.js';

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

  it('refuses a wrong key and an unconfigured fixture', async () => {
    await expect(connect('wrong')).rejects.toThrow();
    const res = await worker.fetch(new Request('https://fixture.test/mcp', { method: 'POST' }), {});
    expect(res.status).toBe(503);
  });
});
