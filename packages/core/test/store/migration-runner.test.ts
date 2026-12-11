import { describe, expect, it } from 'vitest';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import { ensureSchema, MIGRATIONS, type Migration, type SqlDatabase } from '../../src/store/sql.js';

/** The only CREATE the runner's column plan recognizes: unquoted, non-TEMP, at the start of a statement. */
const PLAIN_CREATE = /^\s*CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([a-z_][a-z0-9_]*)\b/i;

const columnTables = new Set(MIGRATIONS.flatMap((m) => (m.columns ?? []).map((c) => c.table)));

/** Any statement that creates, drops, renames or rebuilds `table`, in whatever spelling. */
function touchesTable(sql: string, table: string): 'create' | 'drop' | 'rename' | undefined {
  const name = `["'\`\\[]?${table}["'\`\\]]?(?![a-z0-9_])`;
  const create = `CREATE\\s+(?:TEMP(?:ORARY)?\\s+)?TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(?:\\w+\\.)?${name}`;
  if (new RegExp(create, 'i').test(sql)) return 'create';
  if (new RegExp(`DROP\\s+TABLE\\s+(?:IF\\s+EXISTS\\s+)?(?:\\w+\\.)?${name}`, 'i').test(sql)) return 'drop';
  if (new RegExp(`ALTER\\s+TABLE\\s+(?:\\w+\\.)?${name}\\s+RENAME\\s+TO\\b`, 'i').test(sql)) return 'rename';
  if (new RegExp(`RENAME\\s+TO\\s+${name}`, 'i').test(sql)) return 'rename';
  return undefined;
}

async function createdColumns(sql: string, table: string): Promise<string[]> {
  const scratch = openNodeSqlite();
  try {
    await scratch.prepare(sql).run();
    const { results } = await scratch.prepare(`PRAGMA table_info(${table})`).all<{ name: string }>();
    return results.map((row) => row.name);
  } finally {
    scratch.close();
  }
}

describe('Migration.columns rules the column plan relies on', () => {
  it('creates every table a migration adds columns to with a plain CREATE in its statements first', () => {
    for (const [index, migration] of MIGRATIONS.entries()) {
      for (const { table, column } of migration.columns ?? []) {
        const creator = MIGRATIONS.slice(0, index + 1).find((m) =>
          m.statements.some((sql) => PLAIN_CREATE.exec(sql)?.[1]?.toLowerCase() === table),
        );
        expect(creator, `${migration.id} adds ${table}.${column}, but no plain CREATE makes ${table}`).toBeDefined();
      }
    }
  });

  it('never creates, drops or renames such a table any other way', () => {
    for (const table of columnTables) {
      for (const migration of MIGRATIONS) {
        for (const sql of migration.after ?? []) {
          expect(touchesTable(sql, table), `${migration.id} after: ${sql}`).toBeUndefined();
        }
        for (const sql of migration.statements) {
          const touch = touchesTable(sql, table);
          if (touch === 'create') {
            expect(PLAIN_CREATE.exec(sql)?.[1]?.toLowerCase(), `${migration.id}: ${sql}`).toBe(table);
          } else {
            expect(touch, `${migration.id}: ${sql}`).toBeUndefined();
          }
        }
      }
    }
  });

  it('never lists a column an earlier CREATE of its table already has', async () => {
    for (const [index, migration] of MIGRATIONS.entries()) {
      for (const { table, column } of migration.columns ?? []) {
        for (const earlier of MIGRATIONS.slice(0, index)) {
          for (const sql of earlier.statements) {
            if (PLAIN_CREATE.exec(sql)?.[1]?.toLowerCase() !== table) continue;
            expect(await createdColumns(sql, table), `${earlier.id} creates ${table} with ${column}`).not.toContain(
              column,
            );
          }
        }
      }
    }
  });
});

/**
 * The runner before the column plan: a live `PRAGMA table_info` before each migration, adding a
 * listed column only when its table exists without it. The reference every partial shape is built with.
 */
async function applyLikeBefore(db: SqlDatabase, migrations: readonly Migration[]): Promise<void> {
  await db
    .prepare('CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)')
    .run();
  for (const migration of migrations) {
    const additions = [];
    for (const addition of migration.columns ?? []) {
      const { results } = await db.prepare(`PRAGMA table_info(${addition.table})`).all<{ name: string }>();
      if (results.length > 0 && !results.some((row) => row.name === addition.column)) additions.push(addition);
    }
    await db.batch([
      ...migration.statements.map((sql) => db.prepare(sql)),
      ...additions.map(({ table, column, definition }) =>
        db.prepare(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`),
      ),
      ...(migration.after ?? []).map((sql) => db.prepare(sql)),
      db.prepare('INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)').bind(migration.id, 1),
    ]);
  }
}

/** Every table's columns (type, notnull, default, pk) and the SQL of every index, trigger and view. */
async function schemaOf(db: SqlDatabase) {
  const { results: objects } = await db
    .prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name")
    .all<{ type: string; name: string; sql: string | null }>();
  const schema: Record<string, unknown> = {};
  for (const { type, name, sql } of objects) {
    if (type === 'table') {
      const { results } = await db
        .prepare(`SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_info(?) ORDER BY name`)
        .bind(name)
        .all();
      schema[`table ${name}`] = results;
    } else {
      schema[`${type} ${name}`] = sql;
    }
  }
  return schema;
}

function countingReads(db: SqlDatabase): { handle: SqlDatabase; reads: string[] } {
  const reads: string[] = [];
  return {
    reads,
    handle: {
      prepare: (sql) => {
        if (/table_info/i.test(sql)) reads.push(sql);
        return db.prepare(sql);
      },
      batch: (statements) => db.batch(statements),
    },
  };
}

describe('migration runner', () => {
  it.each(MIGRATIONS.map((migration, k) => [k, migration.id] as const))(
    'finishes a database migrated the old way through the first %i migrations (next: %s) like a fresh one',
    async (k) => {
      const fresh = openNodeSqlite();
      await ensureSchema(fresh);
      const expected = await schemaOf(fresh);
      fresh.close();

      const db = openNodeSqlite();
      await applyLikeBefore(db, MIGRATIONS.slice(0, k));
      const first = countingReads(db);
      await ensureSchema(first.handle);
      const pendingAddsColumns = MIGRATIONS.slice(k).some((m) => (m.columns ?? []).length > 0);
      expect(first.reads).toHaveLength(pendingAddsColumns ? 1 : 0);
      expect(await schemaOf(db)).toEqual(expected);

      const second = countingReads(db);
      await ensureSchema(second.handle);
      expect(second.reads).toHaveLength(0);
      expect(await schemaOf(db)).toEqual(expected);
      db.close();
    },
  );
});
