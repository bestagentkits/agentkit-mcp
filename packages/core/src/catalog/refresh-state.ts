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
 * - `failures`: consecutive failed refreshes, reset by a successful refresh or connection test and
 *   when the owner replaces the credential or re-enables the connection. A scheduled claim counts
 *   the attempt as failed up front, so a run killed mid-refresh (by a platform limit or an
 *   eviction) still backs off; a manual failure counts on settle, unless a scheduled claim that
 *   already counted is in flight. The scheduler backs off exponentially on it so a dead upstream is
 *   not retried every run.
 *
 * Every write is filtered on `owner`, like every other gateway table.
 */

/**
 * Mark a connection's catalog stale so the next scheduled refresh picks it up. Keeps the latest
 * mark, so a signal that arrives while a refresh runs survives that refresh's clear even when an
 * older mark was already stored.
 */
export async function markCatalogStale(db: SqlDatabase, owner: string, connectionId: string, at: number) {
  if (!owner || !connectionId) throw new Error('owner and connection id are required');
  await db
    .prepare(
      `INSERT INTO catalog_refresh_state (connection_id, owner, stale_since) VALUES (?, ?, ?)
       ON CONFLICT (connection_id) DO UPDATE
         SET stale_since = MAX(COALESCE(catalog_refresh_state.stale_since, 0), excluded.stale_since)
       WHERE catalog_refresh_state.owner = excluded.owner`,
    )
    .bind(connectionId, owner, at)
    .run();
}

/** The result of one refresh, as {@link settleCatalogRefresh} records it. */
export interface RefreshSettlement {
  ok: boolean;
  /** When the refresh started; a stale mark newer than this survives a success. */
  startedAt: number;
  /**
   * The lease the refresh ran under, released in the same write; absent for a manual refresh. A
   * leased (scheduled) failure was already counted by the claim.
   */
  leaseUntil?: number;
}

/**
 * Record a finished refresh in one statement. Success clears the stale mark (unless it is newer
 * than `startedAt`) and the failure count. Failure marks the catalog stale; a manual failure also
 * stamps `attempted_at` and counts the failure, as a scheduled claim does, so backoff measures from
 * the latest attempt of either kind; while a scheduled claim is in flight (its lease outlasts
 * `startedAt`) that claim has already counted the attempt, so the manual failure does not count it
 * again. Either way the caller's own lease is released, and a newer claim by another run is left
 * alone.
 */
export async function settleCatalogRefresh(
  db: SqlDatabase,
  owner: string,
  connectionId: string,
  settlement: RefreshSettlement,
) {
  if (!owner || !connectionId) throw new Error('owner and connection id are required');
  const lease = settlement.leaseUntil ?? null;
  const releaseLease = 'lease_until = CASE WHEN lease_until = ? THEN NULL ELSE lease_until END';
  if (settlement.ok) {
    await db
      .prepare(
        `UPDATE catalog_refresh_state
         SET stale_since = CASE WHEN stale_since <= ? THEN NULL ELSE stale_since END, failures = 0, ${releaseLease}
         WHERE owner = ? AND connection_id = ?`,
      )
      .bind(settlement.startedAt, lease, owner, connectionId)
      .run();
    return;
  }
  const markStale = 'stale_since = MAX(COALESCE(catalog_refresh_state.stale_since, 0), excluded.stale_since)';
  if (lease !== null) {
    await db
      .prepare(
        `INSERT INTO catalog_refresh_state (connection_id, owner, stale_since, failures) VALUES (?, ?, ?, 1)
         ON CONFLICT (connection_id) DO UPDATE
           SET ${markStale},
               lease_until = CASE WHEN catalog_refresh_state.lease_until = ? THEN NULL ELSE catalog_refresh_state.lease_until END
         WHERE catalog_refresh_state.owner = excluded.owner`,
      )
      .bind(connectionId, owner, settlement.startedAt, lease)
      .run();
    return;
  }
  await db
    .prepare(
      `INSERT INTO catalog_refresh_state (connection_id, owner, stale_since, attempted_at, failures) VALUES (?, ?, ?, ?, 1)
       ON CONFLICT (connection_id) DO UPDATE
         SET ${markStale}, attempted_at = excluded.attempted_at,
           failures = CASE WHEN catalog_refresh_state.lease_until > excluded.attempted_at
             THEN catalog_refresh_state.failures ELSE catalog_refresh_state.failures + 1 END
       WHERE catalog_refresh_state.owner = excluded.owner`,
    )
    .bind(connectionId, owner, settlement.startedAt, settlement.startedAt)
    .run();
}

/**
 * Atomically claim a connection for one scheduled refresh until `leaseUntil`. The claim succeeds
 * only while the connection belongs to `owner`, is enabled and is not waiting for its owner to fix
 * authentication, and no other run holds an unexpired lease (compared against `at`, the claim
 * time). Returns false otherwise, so concurrent or retried runs skip it. A successful claim stamps
 * `attempted_at` and counts the attempt as a failure until a successful settle resets the count.
 * When `expectedAttemptedAt` is given, the claim also requires `attempted_at` to still hold the value
 * the caller selected the connection with, so a run whose selection went stale while another run
 * claimed, refreshed and released the connection does not refresh it a second time.
 */
export async function claimCatalogRefresh(
  db: SqlDatabase,
  owner: string,
  connectionId: string,
  at: number,
  leaseUntil: number,
  expectedAttemptedAt?: number | null,
): Promise<boolean> {
  const result = await db
    .prepare(
      `INSERT INTO catalog_refresh_state (connection_id, owner, lease_until, attempted_at, failures)
       SELECT id, owner, ?, ?, 1 FROM upstream_connections
       WHERE owner = ? AND id = ? AND enabled = 1 AND status <> 'auth_required'
       ON CONFLICT (connection_id) DO UPDATE SET lease_until = excluded.lease_until,
         attempted_at = excluded.attempted_at, failures = catalog_refresh_state.failures + 1
       WHERE catalog_refresh_state.owner = excluded.owner
         AND (catalog_refresh_state.lease_until IS NULL OR catalog_refresh_state.lease_until <= ?)
         AND (? = 0 OR catalog_refresh_state.attempted_at IS ?)`,
    )
    .bind(
      leaseUntil,
      at,
      owner,
      connectionId,
      at,
      expectedAttemptedAt === undefined ? 0 : 1,
      expectedAttemptedAt ?? null,
    )
    .run();
  return result.meta.changes > 0;
}

/**
 * Undo a scheduled claim that refreshed nothing because the connection was busy elsewhere (another
 * runtime was renewing its OAuth grant): release the lease and restore the failure count and the
 * attempt time from before the claim (`priorAttemptedAt`), so the connection keeps its place and
 * backoff. One statement; a newer claim by another run is left alone.
 */
export async function deferCatalogRefresh(
  db: SqlDatabase,
  owner: string,
  connectionId: string,
  leaseUntil: number,
  priorAttemptedAt: number | null,
) {
  if (!owner || !connectionId) throw new Error('owner and connection id are required');
  await db
    .prepare(
      `UPDATE catalog_refresh_state SET lease_until = NULL, failures = MAX(failures - 1, 0), attempted_at = ?
       WHERE owner = ? AND connection_id = ? AND lease_until = ?`,
    )
    .bind(priorAttemptedAt, owner, connectionId, leaseUntil)
    .run();
}

/**
 * Forget a connection's consecutive refresh failures, so the scheduler stops backing it off: its
 * owner fixed it (replaced the credential, re-enabled it) or it answered a test again. The stale
 * mark is kept, so a catalog that is not current stays due on the next run.
 */
export async function resetRefreshFailures(db: SqlDatabase, owner: string, connectionId: string) {
  if (!owner || !connectionId) throw new Error('owner and connection id are required');
  await db
    .prepare('UPDATE catalog_refresh_state SET failures = 0 WHERE owner = ? AND connection_id = ? AND failures <> 0')
    .bind(owner, connectionId)
    .run();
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
