import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { RunnerConfig } from '../../src/database-runner/config.js';

const secret = () => randomBytes(32).toString('base64url');
export const revisionOf = (description: string) => createHash('sha256').update(description).digest('hex');

export function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'ak-orders-'));
  const path = join(dir, 'orders.sqlite');
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE orders (tenant_id TEXT,order_ref TEXT,status TEXT, updated_at TEXT,internal TEXT);
    INSERT INTO orders VALUES
      ('north','A123','delivered','2025-07-01','never-export'),
      ('south','A123','pending','2025-07-01','never-export'),
      ('south','B234','declined','2025-07-01','never-export');`);
  db.close();
  const north = secret();
  const south = secret();
  const config: RunnerConfig = {
    revisionKey: secret(),
    source: { engine: 'sqlite', url: path },
    tenantField: 'tenant_id',
    objects: [{ name: 'orders', fields: { status: 'string', updated_at: 'string' }, filters: { order_ref: 'string' } }],
    operations: [
      {
        name: 'order_status',
        version: 1,
        object: 'orders',
        fields: ['status', 'updated_at'],
        parameters: ['order_ref'],
        limit: 1,
      },
    ],
    grants: [
      { tenant: 'north', bearer: north, tools: ['order_status'], objects: [] },
      {
        tenant: 'south',
        bearer: south,
        tools: ['order_status', 'db_list_objects', 'db_describe', 'db_select'],
        objects: ['orders'],
      },
    ],
  };
  return { config, north, south, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export async function connect(
  fetchApp: (request: Request) => Promise<Response>,
  bearer: string,
  era: 'modern' | 'legacy',
) {
  const client = new Client(
    { name: `fixture-${era}`, version: '1.0.0' },
    {
      versionNegotiation: { mode: era === 'modern' ? { pin: '2026-07-28' } : 'legacy' },
    },
  );
  let revision: string | undefined;
  const transport = new StreamableHTTPClientTransport(new URL('https://runner.test/mcp'), {
    fetch: async (input, init) => {
      const request = new Request(input, init);
      request.headers.set('authorization', `Bearer ${bearer}`);
      request.headers.set('x-agentkit-database', '1');
      if (revision) request.headers.set('x-agentkit-database-revision', revision);
      return fetchApp(request);
    },
  });
  await client.connect(transport);
  const tools = (await client.listTools()).tools;
  const call = async (name: string, args: Record<string, unknown>, override?: string) => {
    revision = override ?? revisionOf(tools.find((t) => t.name === name)?.description ?? '');
    return client.callTool({ name, arguments: args });
  };
  return { client, tools, call };
}
