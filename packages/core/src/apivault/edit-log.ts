import { HOLD_MARKERS } from '../catalog/catalog-model.js';
import type { SqlDatabase, SqlStatement, SqlValue } from '../store/sql.js';

/**
 * Who changed what a REST collection sends, and how far a person's approval covers it (ADR 0033,
 * "Rights"). An approval covers every change of an operation up to it, so nobody who made one of them can
 * give it, not only whoever made the last.
 *
 * Each change is kept under the part it changed (its scope), with the latest number per editor. A part
 * keeps its editors when it is deleted, so adding it back or restoring it does not clear them. An approval of an
 * operation notes, per part it is made of, the last number it covers.
 */

/** Who made an edit: the principal's subject and the OAuth client it acted through. */
export interface Editor {
  subject: string;
  clientId: string;
}

/** A part of a collection: an operation, an environment (by name), the connection's credential, the device route. */
export type EditScope = `operation:${string}` | `environment:${string}` | 'credential' | 'route';

/** Who asks to approve. */
export interface Approver {
  subject: string;
  /** Only changes made through this client count; absent, the approver's own through any client. */
  clientId?: string;
  /**
   * The gateway's own console client, when it has one: a person's hands, never an agent's. There the
   * person may approve what another of their clients changed, also when they corrected it.
   */
  consoleClientId?: string;
}

/** The parts operation `?` is made of now: itself, the route, the active environment and the credential it sends. */
const PARTS = `FROM api_edits e
  LEFT JOIN api_environments a ON a.owner = e.owner AND a.connection_id = e.connection_id AND a.active = 1
  LEFT JOIN catalog_tools t ON t.connection_id = e.connection_id AND t.owner = e.owner AND t.name = ?
  LEFT JOIN api_edit_reviews r
    ON r.owner = e.owner AND r.connection_id = e.connection_id AND r.name = ? AND r.scope = e.scope
  WHERE e.owner = ? AND e.connection_id = ?
    AND (e.scope IN ('operation:' || ?, 'route') OR e.scope = 'environment:' || a.name
         OR (e.scope = 'credential' AND a.secret_ref = 'connection:' || e.connection_id))`;

/** No approval covers the change; one a manager then put on hold covers all but the last of each part. */
const UNREVIEWED = `e.seq > COALESCE(r.seq, 0) - (COALESCE(t.approved_fingerprint, '') IN (?, ?))`;

export function createEditLog(db: SqlDatabase) {
  const partsParams = (owner: string, connectionId: string, name: string): SqlValue[] => [
    name,
    name,
    owner,
    connectionId,
    name,
  ];
  /** Whether nobody but others made the changes an approval of `name` would cover. */
  const mayApprove = (owner: string, connectionId: string, name: string, approver: Approver) => {
    const unreviewed = `SELECT 1 ${PARTS} AND ${UNREVIEWED} AND e.subject = ?`;
    const params = [
      ...partsParams(owner, connectionId, name),
      HOLD_MARKERS.tool,
      HOLD_MARKERS.connection,
      approver.subject,
    ];
    const inConsole = approver.clientId !== undefined && approver.clientId === approver.consoleClientId;
    if (approver.clientId === undefined) return { sql: `NOT EXISTS (${unreviewed})`, params };
    return {
      sql: `(NOT EXISTS (${unreviewed} AND e.client = ?)${inConsole ? ` OR EXISTS (${unreviewed} AND e.client <> ?)` : ''})`,
      params: [...params, approver.clientId, ...(inConsole ? [...params, approver.clientId] : [])],
    };
  };

  return {
    /** Note that `editor` changed `scopes`, in the batch of that change. One statement or none. */
    record(owner: string, connectionId: string, editor: Editor, scopes: readonly EditScope[]): SqlStatement[] {
      if (scopes.length === 0) return [];
      return [
        db
          .prepare(
            `INSERT INTO api_edits (owner, connection_id, scope, subject, client, seq)
             SELECT ?, ?, s.value, ?, ?,
               (SELECT COALESCE(MAX(seq), 0) + 1 FROM api_edits WHERE owner = ? AND connection_id = ?)
             FROM json_each(?) s WHERE true
             ON CONFLICT (owner, connection_id, scope, subject, client) DO UPDATE SET seq = excluded.seq`,
          )
          .bind(
            owner,
            connectionId,
            editor.subject,
            editor.clientId,
            owner,
            connectionId,
            JSON.stringify([...new Set(scopes)]),
          ),
      ];
    },

    /**
     * Count every earlier editor of `scopes` again: an older version of them is brought back, so what
     * those editors wrote is what runs. Before {@link record} of whoever restores it.
     */
    restored(owner: string, connectionId: string, scopes: readonly EditScope[]): SqlStatement[] {
      if (scopes.length === 0) return [];
      return [
        db
          .prepare(
            `UPDATE api_edits
             SET seq = (SELECT COALESCE(MAX(seq), 0) + 1 FROM api_edits WHERE owner = ? AND connection_id = ?)
             WHERE owner = ? AND connection_id = ? AND scope IN (SELECT value FROM json_each(?))`,
          )
          .bind(owner, connectionId, owner, connectionId, JSON.stringify(scopes)),
      ];
    },

    /** The number of the collection's last change; read it before the definitions an approval compares. */
    async head(owner: string, connectionId: string): Promise<number> {
      const row = await db
        .prepare('SELECT MAX(seq) AS seq FROM api_edits WHERE owner = ? AND connection_id = ?')
        .bind(owner, connectionId)
        .first<{ seq: number | null }>();
      return row?.seq ?? 0;
    },

    async mayApprove(owner: string, connectionId: string, name: string, approver: Approver): Promise<boolean> {
      const { sql, params } = mayApprove(owner, connectionId, name, approver);
      const row = await db
        .prepare(`SELECT ${sql} AS ok`)
        .bind(...params)
        .first<{ ok: number }>();
      return row?.ok === 1;
    },

    /**
     * What an approval commits under, and what it notes, both in its own batch: the approver made none of
     * the changes it covers, and nothing changed since `head`, so an edit racing it cannot slip past.
     */
    approval(owner: string, connectionId: string, name: string, approver: Approver, head: number, fingerprint: string) {
      const allowed = mayApprove(owner, connectionId, name, approver);
      const approveGuard = {
        sql: `${allowed.sql} AND NOT EXISTS (SELECT 1 FROM api_edits WHERE owner = ? AND connection_id = ? AND seq > ?)`,
        params: [...allowed.params, owner, connectionId, head],
      };
      const afterApprove = db
        .prepare(
          `INSERT INTO api_edit_reviews (owner, connection_id, name, scope, seq)
           SELECT e.owner, e.connection_id, ?, e.scope, MAX(e.seq) ${PARTS} AND t.approved_fingerprint = ?
             AND ${approveGuard.sql}
           GROUP BY e.owner, e.connection_id, e.scope
           ON CONFLICT (owner, connection_id, name, scope) DO UPDATE SET seq = excluded.seq`,
        )
        .bind(name, ...partsParams(owner, connectionId, name), fingerprint, ...approveGuard.params);
      return { approveGuard, afterApprove };
    },
  };
}
