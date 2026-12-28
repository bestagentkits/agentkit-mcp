import { DatabaseSync } from 'node:sqlite';
import type { SyncSql } from './ports.js';

/** `SyncSql` over Node's built-in SQLite, for self-hosting and tests. Kept out of the root export. */
export function openNodeSyncSql(path = ':memory:'): SyncSql & { close(): void } {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  // The coordinator repeats a small, fixed set of statements; compiling them again took most of its time.
  const statements = new Map<string, ReturnType<DatabaseSync['prepare']>>();
  return {
    all<T>(sql: string, ...params: (string | number | null)[]) {
      let statement = statements.get(sql);
      if (!statement) {
        statement = db.prepare(sql);
        statements.set(sql, statement);
      }
      return statement.all(...params) as T[];
    },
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
