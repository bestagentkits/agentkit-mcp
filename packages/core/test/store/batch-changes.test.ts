import { describe, expect, it } from 'vitest';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import { batchChanges, batchRows } from '../../src/store/sql.js';

describe('batchChanges', () => {
  it('reads the D1 shape and the node:sqlite shape', () => {
    expect(batchChanges({ meta: { changes: 3 } })).toBe(3);
    expect(batchChanges({ changes: 2, lastInsertRowid: 1 })).toBe(2);
    expect(batchChanges({ changes: 4n })).toBe(4);
  });

  it('counts nothing for a missing or unrecognised result', () => {
    for (const result of [undefined, null, 'x', {}, { meta: {} }, { changes: '1' }]) {
      expect(batchChanges(result)).toBe(0);
    }
  });

  it('reports what each statement of a node:sqlite batch wrote', async () => {
    const db = openNodeSqlite();
    await db.prepare('CREATE TABLE t (id INTEGER PRIMARY KEY)').run();
    const results = await db.batch([
      db.prepare('INSERT OR IGNORE INTO t (id) VALUES (1)'),
      db.prepare('INSERT OR IGNORE INTO t (id) VALUES (1)'),
    ]);
    expect(results.map(batchChanges)).toEqual([1, 0]);
  });

  it('returns the rows of a RETURNING statement in a node:sqlite batch, as D1 does', async () => {
    const db = openNodeSqlite();
    await db.prepare('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)').run();
    const [inserted, updated, missed] = await db.batch([
      db.prepare("INSERT INTO t (id, v) VALUES (1, 'a'), (2, 'b') RETURNING id"),
      db.prepare("UPDATE t SET v = 'c' WHERE id = 2 RETURNING *"),
      db.prepare("UPDATE t SET v = 'd' WHERE id = 9 RETURNING *"),
    ]);
    expect(batchRows(inserted)).toEqual([{ id: 1 }, { id: 2 }]);
    expect(batchChanges(inserted)).toBe(2);
    expect(batchRows(updated)).toEqual([{ id: 2, v: 'c' }]);
    expect([batchRows(missed), batchChanges(missed)]).toEqual([[], 0]);
    expect(batchRows({ meta: { changes: 1 }, results: [{ id: 3 }] })).toEqual([{ id: 3 }]);
    expect(batchRows(undefined)).toEqual([]);
  });

  it('tells reads from writes by what SQLite did, not by the leading keyword', async () => {
    const db = openNodeSqlite();
    await db.prepare('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)').run();
    const [inserted, read, cteWrite, cteRead, missed] = await db.batch([
      db.prepare("INSERT INTO t (v) VALUES ('a'), ('b')"),
      // A read right after a write reports no changes of its own, never the write's count.
      db.prepare('SELECT v FROM t ORDER BY id'),
      db.prepare("WITH x AS (SELECT 'z' AS v) INSERT INTO t (v) SELECT v FROM x"),
      db.prepare('WITH x AS (SELECT v FROM t) SELECT COUNT(*) AS n FROM x'),
      db.prepare("WITH x AS (SELECT 9 AS id) UPDATE t SET v = 'q' WHERE id IN (SELECT id FROM x)"),
    ]);
    expect(batchChanges(inserted)).toBe(2);
    expect([batchRows<{ v: string }>(read).map((row) => row.v), batchChanges(read)]).toEqual([['a', 'b'], 0]);
    expect(batchChanges(cteWrite)).toBe(1);
    expect([batchRows(cteRead), batchChanges(cteRead)]).toEqual([[{ n: 3 }], 0]);
    expect(batchChanges(missed)).toBe(0);
    db.close();
  });

  it('still aborts the whole batch when a guard statement fails', async () => {
    const db = openNodeSqlite();
    await db.prepare('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)').run();
    await expect(
      db.batch([
        db.prepare("INSERT INTO t (v) VALUES ('c')"),
        db.prepare("SELECT json(CASE WHEN 1 = 0 THEN '0' ELSE 'version_stale' END) AS fresh"),
      ]),
    ).rejects.toThrow();
    expect(await db.prepare('SELECT COUNT(*) AS n FROM t').first<{ n: number }>()).toEqual({ n: 0 });
    db.close();
  });
});
