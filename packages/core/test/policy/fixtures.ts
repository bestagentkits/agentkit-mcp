import type { CatalogToolRow } from '../../src/policy/index.js';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import { ensureSchema, type SqlDatabase } from '../../src/store/sql.js';

export async function openDb(): Promise<SqlDatabase & { close(): void }> {
  const db = openNodeSqlite();
  await ensureSchema(db);
  return db;
}

export function tool(overrides: Partial<CatalogToolRow> = {}): CatalogToolRow {
  return {
    connection_id: 'conn-1',
    owner: 'user-1',
    name: 'search',
    fingerprint: 'fp-1',
    approved_fingerprint: 'fp-1',
    annotations: JSON.stringify({ readOnlyHint: true }),
    risk: 'read',
    state: 'active',
    enabled: 1,
    discovered_at: 1_000,
    ...overrides,
  };
}

export async function addPolicy(
  db: SqlDatabase,
  row: { id: string; owner?: string; level: string; target: string; action: string; effect: string },
): Promise<void> {
  await db
    .prepare('INSERT INTO policies (id, owner, level, target, action, effect, created_at) VALUES (?, ?, ?, ?, ?, ?, 0)')
    .bind(row.id, row.owner ?? 'user-1', row.level, row.target, row.action, row.effect)
    .run();
}
