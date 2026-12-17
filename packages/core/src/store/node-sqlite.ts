import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type { SqlDatabase, SqlRunResult, SqlStatement, SqlValue } from './sql.js';

/**
 * `SqlDatabase` over Node's built-in SQLite, for the Node/Docker adapter and tests. Not exported
 * from the package root, so Worker bundles never import `node:sqlite`.
 */
/** A statement that returns the rows it changed. */
const RETURNING = /\bRETURNING\b/i;
/** A read, whose rows a batch reports as D1 does. */
const READ = /^\s*(SELECT|WITH)\b/i;

export function openNodeSqlite(path = ':memory:'): SqlDatabase & { close(): void } {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');

  class Statement implements SqlStatement {
    constructor(
      readonly sql: string,
      readonly values: SqlValue[] = [],
    ) {}
    bind(...values: SqlValue[]): SqlStatement {
      return new Statement(this.sql, values);
    }
    private params(): SQLInputValue[] {
      return this.values as SQLInputValue[];
    }
    async first<T>(): Promise<T | null> {
      return (db.prepare(this.sql).get(...this.params()) as T | undefined) ?? null;
    }
    async all<T>(): Promise<{ results: T[] }> {
      return { results: db.prepare(this.sql).all(...this.params()) as T[] };
    }
    async run(): Promise<SqlRunResult> {
      const result = db.prepare(this.sql).run(...this.params());
      return { meta: { changes: Number(result.changes) } };
    }
    /** One batched statement's result: `changes`, plus the `results` rows of a read or a `RETURNING` statement, as D1 reports. */
    runSync(): unknown {
      const statement = db.prepare(this.sql);
      if (READ.test(this.sql)) return { results: statement.all(...this.params()), changes: 0 };
      if (!RETURNING.test(this.sql)) return statement.run(...this.params());
      const results = statement.all(...this.params());
      const { changes } = db.prepare('SELECT changes() AS changes').get() as { changes: number };
      return { results, changes };
    }
  }

  return {
    prepare: (sql) => new Statement(sql),
    async batch(statements) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const results = statements.map((statement) => (statement as Statement).runSync());
        db.exec('COMMIT');
        return results;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    close: () => db.close(),
  };
}
