import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { auditRows, countRows, createGatewayHarness } from '../../../../packages/core/test/gateway/gateway-harness.js';
import { nodeDatabaseRuntime } from '../../src/database-runtime.js';

function prepare() {
  const root = mkdtempSync(join(tmpdir(), 'ak-db-managed-'));
  const folder = join(root, createHash('sha256').update('user-1').digest('hex'));
  mkdirSync(folder);
  const database = new DatabaseSync(join(folder, 'orders.sqlite'));
  database.exec(
    "CREATE TABLE orders(tenant_id TEXT,ref TEXT,status TEXT,internal TEXT); INSERT INTO orders VALUES ('north','A123','delivered','private'),('south','A123','pending','private');",
  );
  database.close();
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const source = { engine: 'sqlite', url: 'orders.sqlite' };
const object = { name: 'orders', fields: { status: 'string' }, filters: { ref: 'string' } };
const input = {
  name: 'shop',
  source,
  objects: [object],
  tenantField: 'tenant_id',
  tenant: 'north',
  tools: ['db_select', 'db_describe', 'db_list_objects'],
};

it('inspects metadata and publishes, rotates and revokes a sealed local source without giving the console invocation rights', {
  timeout: 30000,
}, async ({ onTestFinished }) => {
  const { root, cleanup } = prepare();
  onTestFinished(cleanup);
  const h = await createGatewayHarness(
    { PERMISSION_PRESET: 'automatic' },
    { databaseRuntime: nodeDatabaseRuntime(root), recordAuditPayloads: true },
  );
  const manager = await h.token('mcp:manage', 'user-1', 'console');
  const other = await h.token('mcp:manage', 'other-owner');
  const agent = await h.mcp(await h.token('mcp:discover mcp:invoke'));
  onTestFinished(() => agent.close());
  const create = (body: unknown) => h.api('POST', '/databases', manager, body);
  expect((await h.api('GET', '/databases/capabilities', manager)).json.engines).toContain('sqlite');
  const inspect = await h.api('POST', '/databases/inspect', manager, { source });
  expect(inspect.status).toBe(200);
  expect(inspect.json.objects[0].fields.status).toBe('string');
  expect(JSON.stringify(inspect.json)).not.toContain('delivered');
  expect((await h.api('POST', '/databases/inspect', other, { source })).status).toBe(400);
  const refused = await h.api('POST', '/databases/inspect', manager, {
    source: { engine: 'postgres', url: 'postgres://db.example.invalid/shop' },
  });
  expect(refused.json.message).toMatch(/does not accept this connection URL/);
  const trail = await auditRows(h, 'gateway.database.inspect');
  expect(JSON.stringify(trail)).toContain('invalid_source');
  expect(JSON.stringify(trail)).not.toContain('db.example.invalid');
  expect((await create({ ...input, tenant: undefined })).status).toBe(400);
  expect((await create({ ...input, roleOnly: true })).status).toBe(400);
  expect((await create({ ...input, objects: [{ ...object, fields: { extra: 'string' } }] })).status).toBe(400);
  const added = await create(input);
  expect(added.status, added.json.message).toBe(201);
  expect(added.json.connection.status).toBe('connected');
  const id = added.json.connection.id;
  const path = `/databases/${id}`;
  const details = async () => (await h.api('GET', path, manager)).json;
  expect((await h.api('GET', path, other)).status).toBe(404);
  const view = await details();
  expect(view.managed).toBe(true);
  expect(view.objects).toEqual([object]);
  const invoke = (tool: string, args: Record<string, unknown>) =>
    agent.callTool({ name: 'mcp_call_tool', arguments: { server: 'shop', tool, arguments: args } });
  const review = async (name: string) => {
    const listing = await h.api('GET', `/connections/${id}/tools`, manager);
    const item = listing.json.items.find((entry: { name: string }) => entry.name === name);
    expect(item?.state).toBe('quarantined');
    expect(
      (
        await h.api('PATCH', `/connections/${id}/tools/${name}`, manager, {
          approve: true,
          fingerprint: item.fingerprint,
        })
      ).status,
    ).toBe(200);
  };
  const args = { object: 'orders', fields: ['status'], filters: { ref: 'A123' } };
  expect((await invoke('db_select', args)).isError).toBe(true);
  await review('db_select');
  const result = await invoke('db_select', args);
  expect(result.structuredContent).toMatchObject({ rows: [{ status: 'delivered' }] });
  expect((await invoke('db_select', { ...args, fields: ['internal'] })).isError).toBe(true);
  const operation = {
    name: 'order_status',
    object: 'orders',
    fields: ['status'],
    parameters: ['ref'],
    version: 1,
    limit: 1,
  };
  const add = (revision: string) => h.api('POST', `${path}/operations`, manager, { revision, operation });
  expect((await add(view.revision)).status).toBe(200);
  expect((await add(view.revision)).status).toBe(409);
  expect((await invoke('db_select', args)).isError).toBe(true);
  await review('order_status');
  expect((await invoke('order_status', { ref: 'A123' })).structuredContent).toMatchObject({
    rows: [{ status: 'delivered' }],
  });
  const { revision } = await details();
  expect(
    (await h.api('POST', `${path}/rotate`, manager, { revision, source: { ...source, url: 'another.sqlite' } })).status,
  ).toBe(400);
  expect((await h.api('POST', `${path}/rotate`, manager, { revision, source })).status).toBe(200);
  expect((await invoke('order_status', { ref: 'A123' })).isError).toBe(true);
  const upgrade = { type: 'api_key', headers: { Authorization: `Bearer ${crypto.randomUUID()}` } };
  expect((await h.api('PATCH', `/connections/${id}`, manager, { credential: upgrade })).status).toBe(400);
  expect(await countRows(h, 'SELECT COUNT(*) AS n FROM audit_payloads')).toBe(0);
  const dispatch = await auditRows(h, 'gateway.database.dispatch');
  expect(dispatch.length).toBeGreaterThanOrEqual(2);
  const observed = JSON.stringify([
    h.bodies,
    await h.db.prepare('SELECT * FROM upstream_credentials').all(),
    await h.db.prepare('SELECT * FROM audit_events').all(),
  ]);
  for (const value of ['orders.sqlite', 'north', 'A123', 'delivered', 'pending-secret', root])
    expect(observed.includes(value)).toBe(false);
});

it('requires a human management principal and supports a deliberate role-only read', { timeout: 30000 }, async ({
  onTestFinished,
}) => {
  const { root, cleanup } = prepare();
  onTestFinished(cleanup);
  const h = await createGatewayHarness({}, { databaseRuntime: nodeDatabaseRuntime(root) });
  const manager = await h.token('mcp:manage');
  const both = await h.token('mcp:manage mcp:invoke');
  const reader = await h.token('mcp:discover mcp:invoke');
  expect((await h.api('POST', '/databases', both, input)).status).toBe(403);
  expect((await h.api('POST', '/databases/inspect', reader, { source })).status).toBe(403);
  const role = { ...input, roleOnly: true, tenantField: undefined, tenant: undefined };
  const res = await h.api('POST', '/databases', manager, role);
  expect(res.status).toBe(201);
  const path = `/connections/${res.json.connection.id}/tools`;
  const tool = (await h.api('GET', path, manager)).json.items.find(
    (item: { name: string }) => item.name === 'db_select',
  );
  expect(
    (await h.api('PATCH', `${path}/db_select`, manager, { approve: true, fingerprint: tool.fingerprint })).status,
  ).toBe(200);
  const agent = await h.mcp(reader);
  onTestFinished(() => agent.close());
  const result = await agent.callTool({
    name: 'mcp_call_tool',
    arguments: { server: 'shop', tool: 'db_select', arguments: { object: 'orders', fields: ['status'] } },
  });
  expect(result.structuredContent).toMatchObject({ meta: { returned: 2 } });
});

it('saves one connection that holds every table of a large schema', { timeout: 60000 }, async ({ onTestFinished }) => {
  const { root, cleanup } = prepare();
  onTestFinished(cleanup);
  const columns = Array.from({ length: 20 }, (_, i) => `reporting_column_${i}`);
  const database = new DatabaseSync(join(root, createHash('sha256').update('user-1').digest('hex'), 'orders.sqlite'));
  database.exec('DROP TABLE orders');
  for (let i = 0; i < 145; i++) database.exec(`CREATE TABLE t${i}(${columns.map((name) => `${name} TEXT`).join(',')})`);
  database.close();
  const h = await createGatewayHarness({}, { databaseRuntime: nodeDatabaseRuntime(root) });
  const manager = await h.token('mcp:manage', 'user-1', 'console');
  const inspect = await h.api('POST', '/databases/inspect', manager, { source });
  const objects = inspect.json.objects.map((o: { name: string; fields: object }) => ({ ...o, filters: o.fields }));
  expect(objects).toHaveLength(145);
  const body = { name: 'shop', source, objects, roleOnly: true, tools: ['db_list_objects', 'db_select'] };
  expect(JSON.stringify(body).length).toBeGreaterThan(64 * 1024);
  const added = await h.api('POST', '/databases', manager, body);
  expect(added.status, added.json.message).toBe(201);
  expect(added.json.connection.status).toBe('connected');
  const view = await h.api('GET', `/databases/${added.json.connection.id}`, manager);
  expect(view.json.objects).toHaveLength(145);
});
