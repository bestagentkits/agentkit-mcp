import { mkdtempSync, rmSync } from 'node:fs';
import { type AddressInfo, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { Client } from 'pg';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { type DatabaseRead, type DatabaseSource, inspectMetadata, readDatabase } from '../../src/databases/driver.js';
import { failureReason } from '../../src/databases/failure.js';
import { discoveredObjects } from '../../src/databases/managed.js';
import { mongoPlan, mongoTarget } from '../../src/databases/mongo.js';
import { checkSchema, finish, sqlPlan } from '../../src/databases/plan.js';
import { sqlConnection } from '../../src/databases/sql.js';

const q: DatabaseRead = {
  object: 'orders',
  tenantField: 'tenant',
  tenant: 'shop-A',
  fields: { status: 'string', qty: 'number', paid: 'boolean' },
  filters: { ref: 'A123' },
  limit: 10,
};
const paid = { status: 'paid', qty: 3, paid: true };
const model = `CREATE TABLE orders(tenant TEXT COLLATE NOCASE,ref TEXT,status TEXT,qty INTEGER,paid BOOLEAN);
INSERT INTO orders VALUES ('shop-A','A123','paid',3,1),('shop-a','A123','hidden',4,0),('shop-A','A124','paid',3,1),('shop-A','A125','pending',2,0);`;

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
  vi.unstubAllGlobals();
});
function sqlite() {
  const tmp = mkdtempSync(join(tmpdir(), 'ak-db-'));
  cleanups.push(() => rmSync(tmp, { recursive: true, force: true }));
  const url = join(tmp, 'test.db');
  const db = new DatabaseSync(url);
  db.exec(model);
  db.close();
  return { engine: 'sqlite', url } as const;
}
async function exercise(source: DatabaseSource) {
  await exerciseAllTables(source);
  const metadata = await inspectMetadata(source, new AbortController().signal);
  const objects = discoveredObjects(source, metadata);
  const order = objects.find((item) => item.name === 'orders');
  expect(order?.fields).toMatchObject({ status: 'string', qty: 'number', paid: 'boolean', ref: 'string' });
  const role = { ...q, tenant: '', tenantField: '', roleOnly: true };
  expect((await readDatabase(source, role)).rows).toHaveLength(source.engine === 'mongodb' ? 3 : 2);
  expect((await readDatabase(source, { ...role, filters: {} })).rows).toHaveLength(source.engine === 'mongodb' ? 5 : 4);
  expect(await readDatabase(source, q)).toEqual({ rows: [paid], truncated: false });
  expect(await readDatabase(source, { ...q, tenant: 'shop-a', fields: { status: 'string' } })).toEqual({
    rows: [{ status: 'hidden' }],
    truncated: false,
  });
  expect((await readDatabase(source, { ...q, tenant: 'shop-B' })).rows).toEqual([]);
  expect((await readDatabase(source, { ...q, filters: {}, limit: 1 })).truncated).toBe(true);
  expect((await readDatabase(source, { ...q, filters: {}, groupBy: 'status' })).rows).toEqual(
    expect.arrayContaining([
      { status: 'paid', count: 2 },
      { status: 'pending', count: 1 },
    ]),
  );
  expect((await readDatabase(source, { ...q, filters: { ref: "A123'" } })).rows).toEqual([]);
  await expect(readDatabase(source, { ...q, fields: { status: 'number' } })).rejects.toMatchObject({
    code: 'schema_changed',
  });
}

/** The live metadata an all-tables connection asks for: a filtered page of names, then one table. */
async function exerciseAllTables(source: DatabaseSource) {
  const signal = new AbortController().signal;
  const names = async (search: string, after: string, column?: string) =>
    (await inspectMetadata(source, signal, { list: { search, after, ...(column ? { column } : {}) } })).map(
      (row) => row.object_name,
    );
  expect(await names('', '')).toContain('orders');
  expect(await names('RDER', '')).toEqual(['orders']);
  expect(await names('', 'orders')).not.toContain('orders');
  expect(await names('nothing_here', '')).toEqual([]);
  // A document store has no column catalog to filter tables by; the read itself enforces the tenant.
  if (source.engine !== 'mongodb') {
    expect(await names('orders', '', 'tenant')).toEqual(['orders']);
    expect(await names('orders', '', 'no_such_column')).toEqual([]);
  }
  const described = discoveredObjects(source, await inspectMetadata(source, signal, { describe: 'orders' }), 512);
  expect(described.map((object) => object.name)).toEqual(['orders']);
  expect(described[0]?.fields).toMatchObject({ status: 'string', qty: 'number' });
}

describe('scoped database drivers', () => {
  it('reads an actual SQLite snapshot, isolates tenants, truncates and rejects drift', async () => {
    const source = sqlite();
    await exercise(source);
    const db = new DatabaseSync(source.url);
    db.exec('ALTER TABLE orders DROP COLUMN paid');
    db.close();
    await expect(readDatabase(source, { ...q, filters: { ref: 'missing' } })).rejects.toMatchObject({
      code: 'schema_changed',
    });
  }, 60000);

  it('rejects oversized SQLite values and requires a registered absolute path', async () => {
    const source = sqlite();
    const db = new DatabaseSync(source.url);
    db.prepare('UPDATE orders SET status=?').run('x'.repeat(150000));
    db.close();
    await expect(readDatabase(source, q)).rejects.toMatchObject({ code: 'result_too_large' });
    await expect(readDatabase({ ...source, url: 'relative.db' }, q)).rejects.toMatchObject({ code: 'invalid_source' });
  });
  it('rejects ambiguous scopes, non-scalar values and excessive requests before connecting', async () => {
    for (const changes of [
      { tenant: '' },
      { tenantField: 'status' },
      { roleOnly: 'yes' },
      { roleOnly: true },
      { roleOnly: true, tenant: '' },
      { fields: { Tenant: 'string' } },
      { filters: { tenant: 'shop-a' } },
      { filters: { status: { $eq: 'pending' } } },
      { object: 'other.orders' },
      { groupBy: 'other' },
      { limit: 201 },
      { limit: -1 },
      { fields: {} },
    ]) {
      await expect(
        readDatabase({ engine: 'sqlite', url: 'unused' }, { ...q, ...changes } as DatabaseRead),
      ).rejects.toMatchObject({ code: 'invalid_query' });
    }
    await expect(readDatabase({ engine: 'mysql', url: 'unused' }, q, AbortSignal.abort())).rejects.toMatchObject({
      code: 'cancelled',
    });
  });
  it('verifies certificates unless the URL says otherwise', () => {
    const url = 'postgresql://reader@127.0.0.1:6543/postgres';
    const ssl = (engine: 'mysql' | 'postgres' | 'supabase', value: string) =>
      sqlConnection({ engine, url: value }).options.ssl;
    expect(sqlConnection({ engine: 'supabase', url }).options).toMatchObject({
      port: 6543,
      ssl: { rejectUnauthorized: true },
    });
    expect(ssl('postgres', url)).toBeUndefined();
    const remote = 'mysql://reader@db.example.invalid/shop';
    for (const value of [remote, `${remote}?ssl-mode=REQUIRED`, `${remote}?sslaccept=strict`])
      expect(ssl('mysql', value)).toMatchObject({ rejectUnauthorized: true, verifyIdentity: true });
    expect(ssl('mysql', `${remote}?sslmode=verify-ca`)).toMatchObject({
      rejectUnauthorized: true,
      verifyIdentity: false,
    });
    for (const off of ['sslmode=disable', 'ssl-mode=DISABLED', 'ssl=false'])
      expect(ssl('supabase', `${url}?${off}&channel_binding=require`)).toBeUndefined();
    for (const unverified of ['sslmode=no-verify', 'sslaccept=accept_invalid_certs']) {
      const connection = sqlConnection({ engine: 'mysql', url: `${remote}?${unverified}` });
      expect(connection.options.ssl).toMatchObject({ rejectUnauthorized: false });
      expect(connection.plaintextFallback).toBe(false);
    }
    for (const lax of ['sslmode=prefer', 'sslmode=allow']) {
      const connection = sqlConnection({ engine: 'mysql', url: `${remote}?${lax}` });
      expect(connection.options.ssl).toMatchObject({ rejectUnauthorized: false });
      expect(connection.plaintextFallback).toBe(true);
    }
    expect(() => ssl('postgres', `${url}?sslmode=off-ish`)).toThrow('invalid_source');
  });
  it('keeps sslmode=require verified, with no plain-text fallback', () => {
    for (const engine of ['postgres', 'supabase'] as const) {
      const url = 'postgresql://reader@db.example.invalid/shop?sslmode=require';
      const connection = sqlConnection({ engine, url });
      expect(connection.options.ssl).toMatchObject({ rejectUnauthorized: true, verifyIdentity: true });
      expect(connection.plaintextFallback).toBe(false);
    }
  });
  it('frees the source after a server that never answers', async () => {
    const server = createServer(() => {});
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    onTestFinished(() => void server.close());
    const url = `postgresql://reader@127.0.0.1:${(server.address() as AddressInfo).port}/shop?sslmode=prefer`;
    // A held slot would answer `source_busy` on the third attempt.
    for (let attempt = 0; attempt < 3; attempt++)
      await expect(readDatabase({ engine: 'postgres', url }, q, AbortSignal.timeout(100))).rejects.toMatchObject({
        code: 'cancelled',
      });
  });
  it('tries unverified and then verified TLS before plain text under prefer', async () => {
    let attempts = 0;
    const server = createServer((socket) => {
      attempts++;
      socket.once('data', () => socket.destroy());
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    onTestFinished(() => void server.close());
    const url = `postgresql://reader@127.0.0.1:${(server.address() as AddressInfo).port}/shop?sslmode=prefer`;
    await expect(readDatabase({ engine: 'postgres', url }, q, AbortSignal.timeout(3000))).rejects.toThrow();
    expect(attempts).toBe(3);
  });
  it('does not send a refused password again under prefer', async () => {
    const connect = vi.spyOn(Client.prototype, 'connect').mockImplementation(async () => {
      throw Object.assign(new Error('password authentication failed'), { code: '28P01' });
    });
    onTestFinished(() => connect.mockRestore());
    const url = 'postgresql://reader@db.example.invalid/shop?sslmode=prefer';
    await expect(readDatabase({ engine: 'postgres', url }, q)).rejects.toMatchObject({ reason: 'auth' });
    expect(connect).toHaveBeenCalledTimes(1);
  });
  it('discovers a large schema up to the gateway limit', () => {
    const rows = Array.from({ length: 300 }, (_, t) =>
      Array.from({ length: 20 }, (_, c) => ({ object_name: `t${t}`, name: `c${c}`, type: 'text' })),
    ).flat();
    const found = discoveredObjects({ engine: 'postgres', url: 'postgresql://reader@db.example.invalid/shop' }, rows);
    expect(found).toHaveLength(256);
    expect(Object.keys(found[255]?.fields ?? {})).toHaveLength(20);
  });
  it('names why a connection failed without repeating driver text', () => {
    const of = (code: string | undefined, message: string) => failureReason({ code, message });
    expect(of('28P01', 'password authentication failed for user "a"')).toEqual({ reason: 'auth', driverCode: '28P01' });
    expect(of(undefined, 'The server does not support SSL connections')).toEqual({ reason: 'tls' });
    expect(of(undefined, 'internal error; reference = abc')).toEqual({ reason: 'tls' });
    expect(of(undefined, 'proxy request failed, cannot connect to the specified address')).toEqual({
      reason: 'network',
    });
    expect(of('secret value', 'anything else')).toEqual({});
  });
  it('drops MongoDB options that could redirect the connection or read local files', () => {
    const target = mongoTarget(
      'mongodb://reader@db.example.invalid:30000/shop?authsource=admin&retryWrites=true&proxyHost=127.0.0.1&tlsCAFile=/etc/passwd&tlsInsecure=true',
    );
    expect(target.url.search).toBe('?authSource=admin');
    expect(target).toMatchObject({ tls: true, skipCertificate: true, skipHostname: true });
    expect(mongoTarget('mongodb://db.example.invalid/shop?tls=false').tls).toBe(false);
  });
  it('binds all dialects and returns only declared scalar outputs', () => {
    for (const dialect of ['postgres', 'mysql', 'sqlite'] as const) {
      const plan = sqlPlan(q, dialect);
      expect(plan.values).toEqual(['shop-A', 'A123']);
      expect(plan.select).not.toContain('shop-A');
      expect(plan.select).not.toContain('A123');
      expect(plan.select).toContain('LIMIT 11');
    }
    expect(finish(q, [{ ...paid, secret: 'hidden' }], false).rows).toEqual([paid]);
    expect(() => finish(q, [{ ...paid, qty: 2 ** 54 }], false)).toThrow('schema_changed');
    expect(
      finish(
        q,
        [
          { ...paid, status: 'x'.repeat(70000) },
          { ...paid, status: 'x'.repeat(70000) },
        ],
        false,
      ).truncated,
    ).toBe(true);
  });
  it('keeps fixed decimals as text without rounding away precision', () => {
    const money: DatabaseRead = { ...q, fields: { amount: 'string' } };
    for (const dialect of ['postgres', 'mysql'] as const) {
      const columns = [
        { name: 'tenant', type: 'text' },
        { name: 'ref', type: 'text' },
        { name: 'amount', type: dialect === 'postgres' ? 'numeric' : 'decimal(28,2)' },
      ];
      checkSchema(money, columns, dialect);
      expect(() => checkSchema({ ...money, fields: { amount: 'number' } }, columns, dialect)).toThrow('schema_changed');
    }
    const amount = '12345678901234567890.55';
    expect(finish(money, [{ amount, '_ak.tooBig': 0 }]).rows).toEqual([{ amount }]);
  });
  it('matches exact tenant and parameter literals in MongoDB without projection of hidden fields', () => {
    const plan = mongoPlan({ ...q, filters: { ref: '$status' } });
    expect(plan.projection).toEqual({ _id: 0, status: 1, qty: 1, paid: 1 });
    expect(plan.filter).toEqual({
      $expr: { $and: [{ $eq: ['$tenant', { $literal: q.tenant }] }, { $eq: ['$ref', { $literal: '$status' }] }] },
    });
  });
  const d1: DatabaseSource = {
    engine: 'd1',
    url: `https://api.cloudflare.com/client/v4/accounts/${'a'.repeat(32)}/d1/database/${crypto.randomUUID()}/query`,
    token: crypto.randomUUID(),
  };
  it('executes the D1 HTTPS adapter SQL on a local Miniflare D1 database', async ({ onTestFinished }) => {
    const mf = new Miniflare(
      convertV4MiniflareOptions({
        cf: false,
        modules: true,
        script: 'export default { fetch() { return new Response(null); } }',
        d1Databases: ['DB'],
        compatibilityDate: '2025-09-01',
      }),
    );
    onTestFinished(async () => {
      vi.unstubAllGlobals();
      await mf.dispose();
    });
    const db = await mf.getD1Database('DB');
    await db.exec(model);
    const send = vi.fn(async (_url: string, init: RequestInit) => {
      const { sql, params } = JSON.parse(String(init.body));
      const result = await db
        .prepare(sql)
        .bind(...params)
        .all();
      return Response.json({ success: true, result: [result] });
    });
    vi.stubGlobal('fetch', send);
    await exercise(d1);
    expect(send.mock.calls[1]?.[0]).toBe(d1.url);
    expect(send.mock.calls[1]?.[1].redirect).toBe('error');
    await expect(
      readDatabase({ ...d1, url: d1.url.replace('api.cloudflare.com', 'example.invalid') }, q),
    ).rejects.toMatchObject({ code: 'invalid_source' });
  }, 30000);
  it('redacts provider errors and refuses unexpected D1 response shapes', async () => {
    vi.stubGlobal('fetch', async () => {
      throw new Error('private error');
    });
    await expect(readDatabase(d1, q)).rejects.toThrow(/^query_failed$/);
    vi.stubGlobal('fetch', async () =>
      Response.json({ success: true, result: [{ success: true, results: [], meta: { rows_written: 1 } }] }),
    );
    await expect(readDatabase(d1, q)).rejects.toThrow(/^query_failed$/);
  });
  it('caps concurrency and aborts in-flight reads', async () => {
    vi.stubGlobal(
      'fetch',
      (_url: string, init: RequestInit) =>
        new Promise((_, reject) => init.signal?.addEventListener('abort', () => reject(new Error('stopped')))),
    );
    const controller = new AbortController();
    const reads = Promise.allSettled([readDatabase(d1, q, controller.signal), readDatabase(d1, q, controller.signal)]);
    await expect(readDatabase(d1, q)).rejects.toMatchObject({ code: 'source_busy' });
    controller.abort();
    expect(await reads).toEqual(
      Array.from({ length: 2 }, () =>
        expect.objectContaining({ status: 'rejected', reason: expect.objectContaining({ code: 'cancelled' }) }),
      ),
    );
  });
  // Optional local conformance fixtures only. The tests never provision or write remote data.
  for (const engine of ['postgres', 'mysql', 'mongodb'] as const) {
    const url = process.env[`AK_TEST_${engine.toUpperCase()}_URL`];
    it.skipIf(!url)(
      `checks the local ${engine} fixture`,
      async () => {
        if (!url || new URL(url).hostname !== '127.0.0.1') throw new Error('A loopback fixture is required');
        await exercise({ engine, url });
      },
      30000,
    );
  }
});
