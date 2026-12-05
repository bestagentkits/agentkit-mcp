import { describe, expect, it } from 'vitest';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import { batchChanges } from '../../src/store/sql.js';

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
});
