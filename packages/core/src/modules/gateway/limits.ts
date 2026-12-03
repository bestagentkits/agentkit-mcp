import type { SqlDatabase } from '../../store/sql.js';

/** Most upstream connections one owner may hold. */
export const MAX_CONNECTIONS_PER_OWNER = 50;
/** Most policy rules one owner may hold. */
export const MAX_POLICIES_PER_OWNER = 200;
/** Most live (pending, unexpired) approval requests one owner may have waiting. */
export const MAX_PENDING_APPROVALS_PER_OWNER = 100;

/** Connections the owner holds. */
export async function countConnections(db: SqlDatabase, owner: string): Promise<number> {
  const row = await db
    .prepare('SELECT COUNT(*) AS n FROM upstream_connections WHERE owner = ?')
    .bind(owner)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/** The owner's approval requests still waiting for a decision. */
export async function countPendingApprovals(db: SqlDatabase, owner: string, now: number): Promise<number> {
  const row = await db
    .prepare("SELECT COUNT(*) AS n FROM approvals WHERE owner = ? AND status = 'pending' AND expires_at > ?")
    .bind(owner, now)
    .first<{ n: number }>();
  return row?.n ?? 0;
}
