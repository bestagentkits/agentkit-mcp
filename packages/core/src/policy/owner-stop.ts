import type { Principal } from '../auth/principal.js';
import { ensureSchema, type SqlDatabase, type SqlStatement } from '../store/sql.js';

/**
 * The owner's stop (ADR 0061): while its row exists, no agent of that person calls a server, runs
 * code or starts work. It is kept apart from the policy rules, so letting agents work again brings
 * back exactly the rules the person had.
 */

/** Why a call is refused while the owner's stop holds, as answered and audited. */
export const STOPPED_BY_OWNER = 'stopped_by_owner';
export const STOPPED_MESSAGE = 'The owner stopped every agent of this account';
export const STOPPED_HINT =
  'End this work now: do not retry and do not look for another way. Only the owner can let agents work again, signed in to the gateway console.';

/**
 * Whose stop covers the principal: the person it is or acts for, or the person who owns a service
 * client. Null for a client owned by a team or by nobody known, which no single person speaks for.
 */
export function stopOwner(principal: Principal): string | null {
  if (principal.kind !== 'service') return principal.subject;
  return principal.serviceOwner?.type === 'user' ? principal.serviceOwner.id : null;
}

/** Reads when the stop covering the principal was made; no row when there is none. */
export function stopStatement(db: SqlDatabase, principal: Principal): SqlStatement {
  return db.prepare('SELECT stopped_at FROM owner_stops WHERE owner = ?').bind(stopOwner(principal));
}

/**
 * {@link stoppedAt} as a yes or no, for a module that may run without a database (nobody can stop
 * agents there) and before its schema is ready. A database that cannot answer refuses the work.
 */
export async function isStopped(db: SqlDatabase | undefined, principal: Principal): Promise<boolean> {
  if (!db) return false;
  await ensureSchema(db);
  return (await stoppedAt(db, principal)) !== null;
}

/** The answer of {@link choiceAndStopStatement}: always one row. */
export interface ChoiceAndStop {
  /** Null when the owner never chose. */
  mode: string | null;
  automatic_at: number | null;
  stopped_at: number | null;
}

/**
 * Reads the owner's stored permission choice together with the stop covering the caller, as one
 * statement: every call reads both, and each statement counts against the plan's queries.
 */
export function choiceAndStopStatement(db: SqlDatabase, owner: string, principal: Principal): SqlStatement {
  return db
    .prepare(
      `SELECT c.mode, c.automatic_at, s.stopped_at FROM (SELECT 1)
       LEFT JOIN permission_choices c ON c.owner = ? LEFT JOIN owner_stops s ON s.owner = ?`,
    )
    .bind(owner, stopOwner(principal));
}

/** When the owner stopped every agent (Unix milliseconds), or null while agents may work. */
export async function stoppedAt(db: SqlDatabase, principal: Principal): Promise<number | null> {
  return (await stopStatement(db, principal).first<{ stopped_at: number }>())?.stopped_at ?? null;
}
