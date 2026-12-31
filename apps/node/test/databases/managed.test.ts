import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { createDatabaseRunner } from '../../src/database-runner/index.js';
import { nodeDatabaseRuntime } from '../../src/database-runtime.js';
import { discoveredObjects, managedDatabaseRuntime } from '../../src/databases/managed.js';
import type { DatabaseSource } from '../../src/databases/plan.js';
import { connect } from '../database-runner/fixture.js';

const actor = 'fixture-owner';
const signal = new AbortController().signal;
const sqlite = { engine: 'sqlite', url: 'orders.db' } as const;
function binding(source: DatabaseSource) {
  return {
    source,
    revisionKey: crypto.randomUUID(),
    objects: [{ name: 'orders', fields: { status: 'string' }, filters: { ref: 'string' } }],
    operations: [
      { name: 'order_status', version: 1, object: 'orders', fields: ['status'], parameters: ['ref'], limit: 1 },
    ],
    grants: [
      {
        bearer: crypto.randomUUID(),
        tools: ['order_status', source.engine === 'mongodb' ? 'db_find' : 'db_select'],
        objects: ['orders'],
      },
    ],
  };
}

describe('direct database runtime', () => {
  it('keeps direct SQLite inside an owner-specific operator mount and requires deliberate role-only scope', async ({
    onTestFinished,
  }) => {
    const root = mkdtempSync(join(tmpdir(), 'ak-managed-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const runtime = nodeDatabaseRuntime(root);
    expect(runtime.engines).toContain('sqlite');
    expect(nodeDatabaseRuntime().engines).not.toContain('sqlite');
    const dir = join(root, createHash('sha256').update(actor).digest('hex'));
    mkdirSync(dir);
    const file = join(dir, sqlite.url);
    const db = new DatabaseSync(file);
    db.exec(
      "CREATE TABLE orders (ref TEXT, status TEXT, tenant TEXT, hidden BLOB); INSERT INTO orders VALUES ('A123','done','north',NULL)",
    );
    db.close();
    symlinkSync(file, join(dir, 'link.db'));
    expect(await runtime.inspect(sqlite, signal, actor)).toEqual([
      { name: 'orders', fields: { ref: 'string', status: 'string', tenant: 'string' } },
    ]);
    await expect(runtime.inspect(sqlite, signal, 'other-owner')).rejects.toThrow('query_failed');
    await expect(runtime.inspect({ ...sqlite, url: 'link.db' }, signal, actor)).rejects.toThrow('invalid_source');
    await expect(runtime.inspect({ ...sqlite, url: file }, signal, actor)).rejects.toThrow('invalid_source');
    const config = binding(sqlite);
    expect(() => createDatabaseRunner(config)).toThrow();
    expect(() => runtime.create({ ...config, tenantField: 'tenant' }, actor)).toThrow();
    expect(() => runtime.create({ ...config, grants: [{ ...config.grants[0], tenant: 'north' }] }, actor)).toThrow();
    const grant = config.grants[0];
    if (!grant) throw new Error('Missing test grant');
    const role = await connect(runtime.create(config, actor), grant.bearer, 'modern');
    onTestFinished(() => role.client.close());
    const result = await role.call('order_status', { ref: 'A123' });
    expect(result.structuredContent).toMatchObject({ rows: [{ status: 'done' }] });
    expect((await role.call('db_select', { object: 'orders', fields: ['tenant'] })).isError).toBe(true);
    const tenant = await connect(
      runtime.create({ ...config, tenantField: 'tenant', grants: [{ ...grant, tenant: 'south' }] }, actor),
      grant.bearer,
      'legacy',
    );
    onTestFinished(() => tenant.client.close());
    expect((await tenant.call('order_status', { ref: 'A123' })).structuredContent).toMatchObject({ rows: [] });
  }, 30000);
  it('rejects untrusted targets before opening sockets on local and hosted runtimes', async () => {
    const sample = crypto.randomUUID();
    for (const runtime of [nodeDatabaseRuntime(), managedDatabaseRuntime(() => ({}))]) {
      for (const [engine, url] of [
        ['sqlite', '/tmp/x.db'],
        ['sqlite', '../x.db'],
        ['postgres', `postgres://u:${sample}@127.0.0.1/public`],
        ['postgres', `postgres://u:${sample}@local.service.internal/db`],
        ['mongodb', `mongodb+srv://u:${sample}@x.invalid/db`],
        ['postgres', `postgres://u:${sample}@10.0.0.8:5432/db?sslmode=disable`],
        ['postgres', `postgres://u:${sample}@169.254.169.254:80/db`],
        ['mysql', `mysql://u:${sample}@0177.0.0.1/db`],
        ['mongodb', `mongodb://u:${sample}@192.168.1.4:27018/db`],
        ['mysql', `mysql://u:${sample}@[::1]/db`],
        ['d1', 'https://other.invalid/'],
      ] as const) {
        const source = { engine, url, ...(engine === 'd1' ? { token: sample } : {}) };
        expect(() => runtime.create(binding(source), actor)).toThrow('invalid_source');
        await expect(runtime.inspect(source, signal, actor)).rejects.toThrow('invalid_source');
      }
      for (const [engine, url] of [
        ['postgres', `postgres://u:${sample}@db.invalid/db`],
        ['supabase', `postgresql://u:${sample}@db.invalid:6543/db?sslmode=require`],
        ['mysql', `mysql://u:${sample}@db.invalid:4000/db`],
        ['mongodb', `mongodb+srv://u:${sample}@cluster.mongodb.net/db?authSource=admin`],
        ['postgres', `postgres://writer:${sample}@db.invalid:25060/db?sslmode=disable&channel_binding=require`],
        ['mysql', 'mysql://anonymous@203.0.114.10:4497/db?ssl-mode=DISABLED'],
        ['supabase', 'postgres://u@x.invalid/db'],
        ['mongodb', 'mongodb://db.invalid:30000/db?tls=false&retryWrites=true'],
      ] as const) {
        const config = binding({ engine, url });
        expect(typeof runtime.create(config, actor)).toBe('function');
      }
    }
  });
  it('filters metadata to valid scalar columns and names', () => {
    expect(
      discoveredObjects(sqlite, [
        { object_name: 'orders', name: 'status', type: 'text', value: 'hidden' },
        { object_name: 'bad.table', name: 'note', type: 'text' },
        { object_name: 'orders', name: '__proto__', type: 'text' },
        { object_name: 'orders', name: 'status', type: 'blob' },
      ]),
    ).toEqual([{ name: 'orders', fields: { status: 'string' } }]);
  });
  it('inspects D1 through the fixed API with redirect rejection and no untrusted errors', async ({
    onTestFinished,
  }) => {
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const runtime = managedDatabaseRuntime(() => ({}));
    const source: DatabaseSource = {
      engine: 'd1',
      url:
        'https://api.cloudflare.com/client/v4/accounts/' +
        'b'.repeat(32) +
        '/d1/database/' +
        crypto.randomUUID() +
        '/query',
      token: crypto.randomUUID(),
    };
    const send = vi.fn(
      async (_url: string, _init: RequestInit) =>
        new Response('private', { status: 302, headers: { location: 'https://other.invalid' } }),
    );
    vi.stubGlobal('fetch', send);
    await expect(runtime.inspect(source, signal, actor)).rejects.toThrow(/^query_failed$/);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[1].redirect).toBe('manual');
  });
});
