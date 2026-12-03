import type { SqlDatabase } from '../store/sql.js';

/**
 * Per-connection catalog refresh bookkeeping in `catalog_refresh_state`, kept apart from the
 * connection row so the scheduler never races a management update of that row:
 *
 * - `stale_since`: the catalog is known not to be current (a refresh failed, or a caller saw a
 *   catalog-change signal). The scheduled refresh treats it as due whatever its age; a successful
 *   refresh clears it unless the mark is newer than that refresh's start.
 * - `lease_until`: a scheduled run claimed the connection until then, so overlapping or retried
 *   runs never refresh one connection twice at once. An expired lease is free to claim.
 * - `attempted_at`: start of the last scheduled attempt, success or failure. The scheduler orders
 *   by it so a failing upstream rotates behind the others instead of starving them.
 *
 * Every write is filtered on `owner`, like every other gateway table.
 */

/**
 * Mark a connection's catalog stale so the next scheduled refresh picks it up. Idempotent: an
 * earlier mark is kept, so repeated signals cannot push the connection back in line.
 */
export async function markCatalogStale(db: SqlDatabase, owner: string, connectionId: string, at: number) {
  if (!owner || !connectionId) throw new Error('owner and connection id are required');
  await db
    .prepare(
      `INSERT INTO catalog_refresh_state (connection_id, owner, stale_since) VALUES (?, ?, ?)
       ON CONFLICT (connection_id) DO UPDATE SET stale_since = COALESCE(catalog_refresh_state.stale_since, excluded.stale_since)
       WHERE catalog_refresh_state.owner = excluded.owner`,
    )
    .bind(connectionId, owner, at)
    .run();
}

/**
 * Clear the stale mark after a successful refresh that started at `startedAt`. A mark set after
 * that start (a change signal that arrived during the refresh) survives for the next run.
 */
export async function clearCatalogStale(db: SqlDatabase, owner: string, connectionId: string, startedAt: number) {
  await db
    .prepare(
      `UPDATE catalog_refresh_state SET stale_since = NULL
       WHERE owner = ? AND connection_id = ? AND stale_since IS NOT NULL AND stale_since <= ?`,
    )
    .bind(owner, connectionId, startedAt)
    .run();
}

/**
 * Atomically claim a connection for one scheduled refresh until `leaseUntil`. Returns false when
 * another run holds an unexpired lease, so concurrent or retried runs skip it.
 */
export async function claimCatalogRefresh(
  db: SqlDatabase,
  owner: string,
  connectionId: string,
  at: number,
  leaseUntil: number,
): Promise<boolean> {
  const result = await db
    .prepare(
      `INSERT INTO catalog_refresh_state (connection_id, owner, lease_until, attempted_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (connection_id) DO UPDATE SET lease_until = excluded.lease_until, attempted_at = excluded.attempted_at
       WHERE catalog_refresh_state.owner = excluded.owner
         AND (catalog_refresh_state.lease_until IS NULL OR catalog_refresh_state.lease_until <= ?)`,
    )
    .bind(connectionId, owner, leaseUntil, at, at)
    .run();
  return result.meta.changes > 0;
}

/** Release a claim taken with {@link claimCatalogRefresh}; a newer claim by another run is left alone. */
export async function releaseCatalogRefresh(db: SqlDatabase, owner: string, connectionId: string, leaseUntil: number) {
  await db
    .prepare(
      'UPDATE catalog_refresh_state SET lease_until = NULL WHERE owner = ? AND connection_id = ? AND lease_until = ?',
    )
    .bind(owner, connectionId, leaseUntil)
    .run();
}

/** Rows one cleanup statement deletes. */
const ORPHAN_BATCH = 500;

/** Delete bookkeeping rows whose connection was removed. Bounded; the next run continues a backlog. */
export async function purgeOrphanedRefreshState(db: SqlDatabase): Promise<number> {
  const result = await db
    .prepare(
      `DELETE FROM catalog_refresh_state WHERE connection_id IN (
         SELECT s.connection_id FROM catalog_refresh_state s
         LEFT JOIN upstream_connections c ON c.id = s.connection_id AND c.owner = s.owner
         WHERE c.id IS NULL LIMIT ?)`,
    )
    .bind(ORPHAN_BATCH)
    .run();
  return result.meta.changes;
}
