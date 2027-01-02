import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MongoClient } from 'mongodb';
import mysql from 'mysql2/promise';
import { Client } from 'pg';
import { describe, expect, it, onTestFinished } from 'vitest';
import { parseConfig } from '../../src/database-runner/config.js';
import { serveRunner } from '../../src/database-runner/index.js';
import { statementOnDatabase, writeDatabase } from '../../src/databases/driver.js';
import type { DatabaseSource, DatabaseWrite, RawStatement } from '../../src/databases/plan.js';
import { validateWrite } from '../../src/databases/plan.js';
import { singleStatement } from '../../src/databases/statement.js';
import { connect } from '../database-runner/fixture.js';

// Run by `fixtures.sh` with logins that may write their own throwaway database.
const pgUrl = process.env.AK_TEST_POSTGRES_WRITE_URL;
const myUrl = process.env.AK_TEST_MYSQL_WRITE_URL;
const mongoUrl = process.env.AK_TEST_MONGODB_WRITE_URL;

const fields = { ref: 'string', qty: 'number', paid: 'boolean', api_key: 'string' } as const;
const write = (over: Partial<DatabaseWrite>): DatabaseWrite => ({
  kind: 'insert',
  object: 'items',
  tenantField: 'tenant',
  tenant: 'a',
  fields,
  values: {},
  filters: {},
  limit: 1,
  ...over,
});
const statement = (over: Partial<RawStatement>): RawStatement => ({
  kind: 'query',
  params: [],
  limit: 50,
  maxRows: 100,
  ...over,
});

/** The same story on every SQL engine: bounded writes that keep to the tenant, then custom statements. */
async function exercise(source: DatabaseSource, placeholder: (n: number) => string) {
  const run = (over: Partial<DatabaseWrite>) => writeDatabase(source, write(over));
  const sql = (text: string, over: Partial<RawStatement> = {}) =>
    statementOnDatabase(source, statement({ sql: text, ...over }));
  expect((await run({ values: { ref: 'one', qty: 1, paid: true } })).affected).toBe(1);
  expect((await run({ values: { ref: 'two', qty: 1, paid: false } })).affected).toBe(1);
  await sql(`INSERT INTO items (tenant, ref, qty) VALUES ('b', 'one', 9)`, { kind: 'execute' });

  const update = { kind: 'update' as const, values: { qty: 5 } };
  await expect(run({ ...update, filters: { qty: 1 } })).rejects.toThrow('too_many_rows');
  expect((await sql('SELECT COUNT(*) AS n FROM items WHERE qty = 5')).rows).toEqual([{ n: expect.anything() }]);
  expect(Number((await sql('SELECT COUNT(*) AS n FROM items WHERE qty = 5')).rows[0]?.n)).toBe(0);
  expect(await run({ ...update, filters: { ref: 'one' } })).toEqual({ affected: 1 });
  expect(await run({ ...update, filters: { ref: 'ONE' } })).toEqual({ affected: 0 });
  // The other tenant's row with the same ref kept its value.
  expect(Number((await sql("SELECT qty FROM items WHERE tenant = 'b'")).rows[0]?.qty)).toBe(9);

  await expect(run({ values: { ref: 'one' } })).rejects.toMatchObject({ code: 'write_refused', reason: 'unique' });
  await expect(run({ values: { qty: 2 } })).rejects.toMatchObject({ code: 'write_refused', reason: 'required' });
  await expect(run({ values: { api_key: 'x' } })).rejects.toThrow('invalid_query');
  await expect(run({ object: 'items_view', values: { ref: 'v' } })).rejects.toMatchObject({ reason: 'not_a_table' });
  expect(await run({ kind: 'delete', filters: { ref: 'two' } })).toEqual({ affected: 1 });

  // Custom statements: parameters, masking, read-only, one statement, the row cap.
  const found = await sql(`SELECT ref, qty, api_key FROM items WHERE tenant = ${placeholder(1)} ORDER BY ref`, {
    params: ['a'],
  });
  expect(found.rows.map((row) => row.api_key)).toEqual(['[hidden]']);
  for (const refused of [
    'DELETE FROM items',
    'SELECT 1; DELETE FROM items',
    'WITH x AS (SELECT 1) DELETE FROM items',
    'COMMIT',
    'SET SESSION TRANSACTION READ WRITE',
  ])
    await expect(sql(refused)).rejects.toThrow();
  await expect(sql('SELECT nope FROM items')).rejects.toThrow(/statement_failed|invalid_query/);
  expect(Number((await sql('SELECT COUNT(*) AS n FROM items')).rows[0]?.n)).toBe(2);
  await sql('ALTER TABLE items ADD COLUMN note VARCHAR(40)', { kind: 'execute' });
  expect((await sql("UPDATE items SET note = 'x'", { kind: 'execute' })).affected).toBe(2);
  if (source.engine !== 'd1') {
    await expect(sql('DELETE FROM items', { kind: 'execute', maxRows: 1 })).rejects.toThrow('too_many_rows');
    expect(Number((await sql('SELECT COUNT(*) AS n FROM items')).rows[0]?.n)).toBe(2);
  }
  // Forms that would write from a read, or change more rows than their own count shows.
  if (source.engine === 'postgres') {
    for (const hidden of [
      'WITH d AS (DELETE FROM items RETURNING 1) SELECT COUNT(*) FROM d',
      'EXPLAIN ANALYZE DELETE FROM items',
    ])
      await expect(sql(hidden, { kind: 'execute', maxRows: 1 })).rejects.toThrow('too_many_rows');
    await expect(sql('SELECT pg_terminate_backend(0)')).rejects.toThrow('invalid_query');
    // Postgres nests comments, and a schema statement can carry a CTE that writes.
    for (const hidden of [
      "/* /* */ create */ INSERT INTO items (tenant, ref) VALUES ('z', '1'), ('z', '2')",
      "CREATE TABLE c AS WITH d AS (INSERT INTO items (tenant, ref) VALUES ('z', '1'), ('z', '2') RETURNING *) SELECT * FROM d",
    ])
      await expect(sql(hidden, { kind: 'execute', maxRows: 1 })).rejects.toThrow('too_many_rows');
  } else {
    for (const hidden of ['/*!KILL */ (select 0)', '/*!50000 DELETE FROM items */', '/*M! DELETE FROM items */'])
      for (const kind of ['query', 'execute'] as const)
        await expect(sql(hidden, { kind })).rejects.toThrow('invalid_query');
    await expect(sql('EXPLAIN ANALYZE DELETE FROM items', { kind: 'execute' })).rejects.toThrow('invalid_query');
    await expect(sql('# x\nEXPLAIN ANALYZE DELETE FROM items', { kind: 'execute' })).rejects.toThrow('invalid_query');
    const commented = "#x\nINSERT INTO items (tenant, ref) VALUES ('z', '1'), ('z', '2')";
    await expect(sql(commented, { kind: 'execute', maxRows: 1 })).rejects.toThrow('too_many_rows');
  }
  expect(Number((await sql('SELECT COUNT(*) AS n FROM items')).rows[0]?.n)).toBe(2);
  await sql('CREATE TABLE extra (id INTEGER)', { kind: 'execute' });
  await sql('DROP TABLE extra', { kind: 'execute' });
}

const table = `CREATE TABLE items (id SERIAL_TYPE, tenant VARCHAR(20) NOT NULL, ref VARCHAR(20) NOT NULL, qty INTEGER, paid BOOLEAN, api_key VARCHAR(40) DEFAULT 'k', UNIQUE (tenant, ref))`;

describe('database writes', () => {
  it('refuses a SQLite variable that would put the statement scan out of step', () => {
    expect(() => singleStatement("select $a(')) ; DELETE FROM t; SELECT * FROM (SELECT 1 --'")).toThrow();
    for (const blank of ['\u00a0', '\u2028', '\ufeff', '\u3000'])
      expect(() => singleStatement(`select $${blank}(')) ; DELETE FROM t; SELECT * FROM (SELECT 1 --'`)).toThrow();
    expect(singleStatement("select 'a$b(' as x;")).toBe("select 'a$b(' as x");
  });
  it('refuses the tenant column, secret columns and an update or delete without a filter', () => {
    for (const bad of [
      write({ values: { tenant: 'b' } }),
      write({ values: { api_key: 'x' } }),
      write({ values: { other: 'x' } }),
      write({ kind: 'update', values: { qty: 1 } }),
      write({ kind: 'delete' }),
    ])
      expect(() => validateWrite(bad)).toThrow('invalid_query');
  });

  it('accepts exactly one SQLite statement', () => {
    expect(singleStatement("SELECT ';' -- ;\n;  ")).toBe("SELECT ';' -- ;\n");
    for (const bad of ['SELECT 1; SELECT 2', "SELECT '", 'SELECT 1); DELETE FROM t; SELECT (1', 'SELECT 1 /*'])
      expect(() => singleStatement(bad)).toThrow('invalid_query');
  });

  it('keeps a SQLite snapshot read-only and offers custom statements only with every table', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ak-write-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const url = join(dir, 'a.db');
    const db = new DatabaseSync(url);
    db.exec("CREATE TABLE items(ref TEXT); INSERT INTO items VALUES ('one')");
    db.close();
    const source = { engine: 'sqlite', url } as const;
    expect((await statementOnDatabase(source, statement({ sql: 'SELECT * FROM items' }))).rows).toEqual([
      { ref: 'one' },
    ]);
    await expect(statementOnDatabase(source, statement({ kind: 'execute', sql: 'DELETE FROM items' }))).rejects.toThrow(
      'write_refused',
    );
    await expect(writeDatabase(source, write({ values: { ref: 'x' } }))).rejects.toThrow('write_refused');
    const base = (tools: string[], extra: object) => ({
      source: { engine: 'postgres', url: 'postgres://u@db.example.com/x' },
      revisionKey: 'k'.repeat(40),
      grants: [{ bearer: 'b'.repeat(40), tools, objects: [] }],
      objects: [],
      ...extra,
    });
    expect(() => parseConfig(base(['db_query'], { allTables: true }), true)).not.toThrow();
    expect(() =>
      parseConfig(
        {
          ...base(['db_query'], { allTables: true, tenantField: 'tenant' }),
          grants: [{ bearer: 'b'.repeat(40), tenant: 'a', tools: ['db_query'], objects: [] }],
        },
        true,
      ),
    ).toThrow();
  });

  it.skipIf(!pgUrl)(
    'writes PostgreSQL',
    async () => {
      const admin = new Client({ connectionString: pgUrl });
      await admin.connect();
      await admin.query('DROP TABLE IF EXISTS items CASCADE');
      await admin.query(table.replace('SERIAL_TYPE', 'SERIAL PRIMARY KEY'));
      await admin.query('CREATE VIEW items_view AS SELECT tenant, ref FROM items');
      await admin.end();
      await exercise({ engine: 'postgres', url: pgUrl as string }, (n) => `$${n}`);

      // The same connection through the tools an agent calls.
      const bearer = 'b'.repeat(40);
      const runner = serveRunner(
        parseConfig(
          {
            source: { engine: 'postgres', url: pgUrl },
            revisionKey: 'k'.repeat(40),
            allTables: true,
            objects: [],
            grants: [{ bearer, tools: ['db_insert', 'db_update', 'db_delete', 'db_query', 'db_execute'], objects: [] }],
          },
          true,
        ),
      );
      const agent = await connect(runner, bearer, 'modern');
      onTestFinished(() => agent.client.close());
      const added = await agent.call('db_insert', { object: 'items', values: { tenant: 'c', ref: 'new', qty: 3 } });
      expect(added.structuredContent).toMatchObject({ affected: 1, row: { ref: 'new', qty: 3 } });
      const bad = await agent.call('db_query', { sql: 'SELECT missing FROM items' });
      expect(JSON.stringify(bad.structuredContent)).toContain('does not exist');
      const joined = await agent.call('db_query', {
        sql: 'SELECT tenant, COUNT(*)::int AS n FROM items GROUP BY tenant ORDER BY tenant',
        limit: 2,
      });
      expect(joined.structuredContent).toMatchObject({ meta: { returned: 2, truncated: true } });
    },
    60_000,
  );

  it.skipIf(!myUrl)(
    'writes MySQL',
    async () => {
      const admin = await mysql.createConnection(myUrl as string);
      await admin.query('DROP VIEW IF EXISTS items_view');
      await admin.query('DROP TABLE IF EXISTS items');
      await admin.query(table.replace('SERIAL_TYPE', 'INTEGER AUTO_INCREMENT PRIMARY KEY'));
      await admin.query('CREATE VIEW items_view AS SELECT tenant, ref FROM items');
      await admin.end();
      await exercise({ engine: 'mysql', url: myUrl as string }, () => '?');
    },
    60_000,
  );

  it.skipIf(!mongoUrl)(
    'writes MongoDB',
    async () => {
      const admin = new MongoClient(mongoUrl as string);
      onTestFinished(() => admin.close());
      const db = admin.db();
      await db.dropDatabase();
      await db.collection('items').createIndex({ tenant: 1, ref: 1 }, { unique: true });
      await db.collection('items').insertOne({ tenant: 'b', ref: 'one', qty: 9, at: new Date('2020-01-01T00:00:00Z') });
      const source = { engine: 'mongodb', url: mongoUrl as string } as const;
      const dated = { ...fields, at: 'string' } as const;
      const run = (over: Partial<DatabaseWrite>) => writeDatabase(source, write({ fields: dated, ...over }));
      expect((await run({ values: { ref: 'one', qty: 1, at: '2027-01-02T10:00:00Z' } })).id).toBeTruthy();
      expect((await db.collection('items').findOne({ tenant: 'a' }))?.at).toBeInstanceOf(Date);
      await expect(run({ values: { ref: 'one' } })).rejects.toMatchObject({ reason: 'unique' });
      await expect(run({ object: 'missing', values: { ref: 'x' } })).rejects.toMatchObject({ reason: 'not_a_table' });
      expect(await run({ kind: 'update', values: { qty: 5 }, filters: { ref: 'one' } })).toEqual({ affected: 1 });
      expect((await db.collection('items').findOne({ tenant: 'b' }))?.qty).toBe(9);
      expect(await run({ kind: 'delete', filters: { ref: 'one' } })).toEqual({ affected: 1 });

      const raw = (over: Partial<RawStatement>) => statementOnDatabase(source, statement(over));
      const found = await raw({ collection: 'items', pipeline: [{ $match: { qty: { $gte: 1 } } }] });
      expect(found.rows).toHaveLength(1);
      for (const pipeline of [[{ $out: 'copy' }], [{ $match: { $where: 'true' } }]])
        await expect(raw({ collection: 'items', pipeline })).rejects.toThrow('invalid_query');
      await expect(raw({ kind: 'execute', command: { dropDatabase: 1 } })).rejects.toThrow('invalid_query');
      await db.collection('items').insertOne({ tenant: 'c', ref: 'x' });
      const wipe = { delete: 'items', deletes: [{ q: {}, limit: 0 }] };
      await expect(raw({ kind: 'execute', command: wipe, maxRows: 1 })).rejects.toThrow('too_many_rows');
      for (const sneaky of [
        { delete: 'items', deletes: [{ q: {}, limit: false }] },
        { aggregate: 'items', pipeline: [{ $out: { db: 'elsewhere', coll: 'leak' } }], cursor: {} },
        { aggregate: 'items', pipeline: [{ $merge: { into: 'copy' } }], cursor: {} },
      ])
        await expect(raw({ kind: 'execute', command: sneaky, maxRows: 1 })).rejects.toThrow('invalid_query');
      const collated = {
        delete: 'items',
        deletes: [{ q: { ref: 'X' }, limit: 0, collation: { locale: 'en', strength: 2 } }],
      };
      expect((await db.collection('items').countDocuments()) >= 1).toBe(true);
      await expect(raw({ kind: 'execute', command: collated, maxRows: 0 })).rejects.toThrow('too_many_rows');
      expect((await raw({ kind: 'execute', command: wipe })).affected).toBe(2);
      await expect(raw({ kind: 'execute', command: { find: 'items' } })).rejects.toThrow('invalid_query');
    },
    60_000,
  );
});
