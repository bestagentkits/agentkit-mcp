import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type { SqlDatabase, SqlRunResult, SqlStatement, SqlValue } from './sql.js';

/**
 * How many values a statement takes, numbered as SQLite does: `?` is one more than the largest before
 * it. Text in quotes and comments holds none.
 */
function parameterCount(sql: string): number {
  let count = 0;
  for (const [, number] of sql.matchAll(/'(?:[^']|'')*'|"(?:[^"]|"")*"|--[^\n]*|\/\*[\s\S]*?\*\/|\?(\d*)/g)) {
    if (number !== undefined) count = number ? Math.max(count, Number(number)) : count + 1;
  }
  return count;
}

/**
 * `SqlDatabase` over Node's built-in SQLite, for the Node/Docker adapter and tests. Not exported
 * from the package root, so Worker bundles never import `node:sqlite`.
 */
export function openNodeSqlite(path = ':memory:'): SqlDatabase & { close(): void } {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');

  const totalChanges = () => Number((db.prepare('SELECT total_changes() AS n').get() as { n: number | bigint }).n);

  class Statement implements SqlStatement {
    constructor(
      readonly sql: string,
      readonly values: SqlValue[] = [],
    ) {}
    bind(...values: SqlValue[]): SqlStatement {
      return new Statement(this.sql, values);
    }
    private params(): SQLInputValue[] {
      // node:sqlite reads a missing value as NULL, where D1 refuses the statement.
      const wanted = parameterCount(this.sql);
      if (wanted !== this.values.length) {
        throw new Error(`The statement takes ${wanted} values, ${this.values.length} were bound`);
      }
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
    /**
     * One batched statement's result as D1 reports it: the `results` rows it returned (a read, or a
     * write with `RETURNING`) and the rows it `changes`. Whether it wrote is read from SQLite itself
     * (`total_changes()` moved), never guessed from the statement's text: a `WITH … INSERT` writes and
     * a `SELECT` does not, and `changes()` alone would report a read with the previous write's count.
     */
    runSync(): unknown {
      const before = totalChanges();
      const results = db.prepare(this.sql).all(...this.params());
      if (totalChanges() === before) return { results, changes: 0 };
      const { changes } = db.prepare('SELECT changes() AS changes').get() as { changes: number };
      return { results, changes: Number(changes) };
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
