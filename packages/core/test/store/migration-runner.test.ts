import { describe, expect, it } from 'vitest';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import {
  ensureSchema,
  MIGRATION_GROUP_STATEMENTS,
  MIGRATIONS,
  type Migration,
  migrationGroups,
  type SqlDatabase,
  type SqlStatement,
} from '../../src/store/sql.js';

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

/** A migration's batch size when its tables are new: statements, `after` and its record. */
const freshSize = (migration: Migration) => migration.statements.length + (migration.after ?? []).length + 1;

/**
 * A handle that records each batch's statements and fails a batch when `fail` says so, before any of
 * it runs (as a rolled-back batch leaves nothing).
 */
function recordingBatches(db: SqlDatabase, fail: (sqls: readonly string[]) => boolean | Promise<boolean>) {
  type Tagged = SqlStatement & { inner: SqlStatement; sql: string };
  const batches: string[][] = [];
  const tag = (sql: string, inner: SqlStatement): Tagged => ({
    inner,
    sql,
    bind: (...values) => tag(sql, inner.bind(...values)),
    first: () => inner.first(),
    all: () => inner.all(),
    run: () => inner.run(),
  });
  const handle: SqlDatabase = {
    prepare: (sql) => tag(sql, db.prepare(sql)),
    batch: async (statements) => {
      const sqls = (statements as Tagged[]).map((statement) => statement.sql);
      batches.push(sqls);
      if (await fail(sqls)) throw new Error('batch refused');
      return db.batch((statements as Tagged[]).map((statement) => statement.inner));
    },
  };
  return { handle, batches };
}

/** The ids recorded in `schema_migrations`, in migration order. */
async function recorded(db: SqlDatabase): Promise<string[]> {
  const { results } = await db.prepare('SELECT id FROM schema_migrations').all<{ id: string }>();
  const ids = new Set(results.map((row) => row.id));
  return MIGRATIONS.map((migration) => migration.id).filter((id) => ids.has(id));
}

/** The first statement of a migration, as the runner prepares it. */
const firstStatement = (migration: Migration) => migration.statements[0] as string;

describe('migration groups', () => {
  it('groups consecutive migrations in order up to the statement cap, a larger one alone', () => {
    const of = (...sizes: number[]) => sizes.map((n, i) => ({ id: String(i), statements: Array(n).fill(0) }));
    const ids = (groups: { id: string }[][]) => groups.map((group) => group.map((m) => m.id));
    expect(ids(migrationGroups(of(3, 4, 2, 5, 1), 9))).toEqual([
      ['0', '1', '2'],
      ['3', '4'],
    ]);
    expect(ids(migrationGroups(of(2, 12, 3), 9))).toEqual([['0'], ['1'], ['2']]);
    expect(ids(migrationGroups(of(9, 9), 9))).toEqual([['0'], ['1']]);
    expect(migrationGroups([], 9)).toEqual([]);
  });

  it('migrates a new database in a few batches to the schema one batch per migration gives', async () => {
    const reference = openNodeSqlite();
    await applyLikeBefore(reference, MIGRATIONS);
    const expected = await schemaOf(reference);
    reference.close();

    const raw = openNodeSqlite();
    const { handle, batches } = recordingBatches(raw, () => false);
    await ensureSchema(handle);
    expect(await schemaOf(raw)).toEqual(expected);
    expect(await recorded(raw)).toEqual(MIGRATIONS.map((migration) => migration.id));
    // Each batch holds whole migrations, each ending with its record, in order; a batch of several
    // stays within the cap. Far fewer D1 calls than one per migration.
    const records = batches.map(
      (sqls) => sqls.filter((sql) => sql.startsWith('INSERT OR IGNORE INTO schema_migrations')).length,
    );
    expect(records.reduce((sum, n) => sum + n, 0)).toBe(MIGRATIONS.length);
    for (const [index, sqls] of batches.entries()) {
      expect(sqls.at(-1)).toMatch(/^INSERT OR IGNORE INTO schema_migrations/);
      if ((records[index] ?? 0) > 1) expect(sqls.length).toBeLessThanOrEqual(MIGRATION_GROUP_STATEMENTS);
    }
    expect(batches[0]?.[0]).toBe(firstStatement(MIGRATIONS[0] as Migration));
    expect(batches.length).toBeLessThan(MIGRATIONS.length / 4);
    raw.close();
  });

  it('applies a failed group one migration at a time', async () => {
    const fresh = openNodeSqlite();
    await ensureSchema(fresh);
    const expected = await schemaOf(fresh);
    fresh.close();

    const raw = openNodeSqlite();
    // Every grouped batch fails once (as when another runtime raced it); single ones run.
    const records = (sqls: readonly string[]) =>
      sqls.filter((sql) => sql.startsWith('INSERT OR IGNORE INTO schema_migrations')).length;
    const { handle, batches } = recordingBatches(raw, (sqls) => records(sqls) > 1);
    await ensureSchema(handle);
    expect(await schemaOf(raw)).toEqual(expected);
    expect(await recorded(raw)).toEqual(MIGRATIONS.map((migration) => migration.id));
    // Every migration ran in its own batch after its group failed.
    expect(batches.filter((sqls) => records(sqls) === 1)).toHaveLength(MIGRATIONS.length);
    raw.close();
  });

  it('skips a migration of a failed group that another runtime applied meanwhile', async () => {
    const fresh = openNodeSqlite();
    await ensureSchema(fresh);
    const expected = await schemaOf(fresh);
    fresh.close();

    const raw = openNodeSqlite();
    await applyLikeBefore(raw, MIGRATIONS.slice(0, 1));
    // Another runtime applies the next migration while this run's grouped batch is in flight, which
    // then fails; this run applies the group one migration at a time and skips the raced one.
    const raced = MIGRATIONS[1] as Migration;
    let raceDone = false;
    const { handle, batches } = recordingBatches(raw, async (sqls) => {
      if (raceDone || !sqls.includes(firstStatement(raced)) || sqls.length === freshSize(raced)) return false;
      raceDone = true;
      await applyLikeBefore(raw, [raced]);
      return true;
    });
    await ensureSchema(handle);
    expect(raceDone).toBe(true);
    expect(await schemaOf(raw)).toEqual(expected);
    expect(await recorded(raw)).toEqual(MIGRATIONS.map((migration) => migration.id));
    // The raced migration's own batch ran too, as a no-op over what the other runtime applied.
    expect(batches.filter((sqls) => sqls[0] === firstStatement(raced)).length).toBeGreaterThanOrEqual(2);
    raw.close();
  });

  it('stops at a migration that fails, keeping the ones before it, and finishes on the next call', async () => {
    const fresh = openNodeSqlite();
    await ensureSchema(fresh);
    const expected = await schemaOf(fresh);
    fresh.close();

    const raw = openNodeSqlite();
    // The second migration, in the first group, fails whatever batch it is in.
    const broken = MIGRATIONS[1] as Migration;
    const failing = recordingBatches(raw, (sqls) => sqls.includes(firstStatement(broken)));
    await expect(ensureSchema(failing.handle)).rejects.toThrow('batch refused');
    // It failed in its group first, then alone after the migration before it.
    const recordsIn = (sqls: readonly string[]) =>
      sqls.filter((sql) => sql.startsWith('INSERT OR IGNORE INTO schema_migrations')).length;
    expect(failing.batches.map(recordsIn).slice(0, 3)).toEqual([expect.any(Number), 1, 1]);
    expect(recordsIn(failing.batches[0] ?? [])).toBeGreaterThan(2);
    // Only the migration before it is applied; it and everything after stay pending.
    expect(await recorded(raw)).toEqual([MIGRATIONS[0]?.id]);

    await ensureSchema(recordingBatches(raw, () => false).handle);
    expect(await schemaOf(raw)).toEqual(expected);
    expect(await recorded(raw)).toEqual(MIGRATIONS.map((migration) => migration.id));
    raw.close();
  });
});
