import { DatabaseSync } from 'node:sqlite';
import type { SyncSql } from './ports.js';

/** `SyncSql` over Node's built-in SQLite, for self-hosting and tests. Kept out of the root export. */
export function openNodeSyncSql(path = ':memory:'): SyncSql & { close(): void } {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  return {
    all: <T>(sql: string, ...params: (string | number | null)[]) => db.prepare(sql).all(...params) as T[],
    transaction(fn) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = fn();
        db.exec('COMMIT');
        return result;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    close: () => db.close(),
  };
}
