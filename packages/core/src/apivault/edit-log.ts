import { HOLD_MARKERS } from '../catalog/catalog-model.js';
import type { SqlDatabase, SqlStatement, SqlValue } from '../store/sql.js';

/**
 * Who changed what a REST collection sends, and how far a person's approval covers it (ADR 0033,
 * "Rights"). An approval covers every change of an operation up to it, so nobody who made one of
 * them can give it, not only whoever made the last.
 *
 * Each change is kept under the part it changed (its scope), with the latest number per editor. A
 * part keeps its editors when it is deleted, so adding it back or restoring it does not clear them.
 * An approval of an operation notes, per part it is made of, the last number it covers, and under
 * the scope `last` the newest of those.
 */

/** Who made an edit: the principal's subject and the OAuth client it acted through. */
export interface Editor {
  subject: string;
  clientId: string;
}

/**
 * A part of a collection: an operation, an environment's values and its own key (by the environment's
 * name), the connection's credential, the device route.
 */
export type EditScope = `operation:${string}` | `environment:${string}` | `key:${string}` | 'credential' | 'route';

/** Which of its secrets an operation's fingerprint shows: the route's, or the credential it sends. */
export interface Bound {
  route: boolean;
  credential: boolean;
}

/** Who asks to approve. */
export interface Approver {
  subject: string;
  /** Only changes made through this client count; absent, the approver's own through any client. */
  clientId?: string;
  /**
   * The gateway's own console client, when it has one: a person's hands, never an agent's. While
   * another of their clients has a change waiting, the person may approve there, their own changes
   * included, or the two could only ever wait for each other.
   */
  consoleClientId?: string;
}

/**
 * The parts operation `?` is made of now: itself, the route, the active environment and the credential
 * it sends. The route and the connection's credential serve every environment, but an approval
 * shows them for one, so those are reviewed per environment.
 */
const PARTS = `FROM api_edits e
  LEFT JOIN api_environments a ON a.owner = e.owner AND a.connection_id = e.connection_id AND a.active = 1
  LEFT JOIN catalog_tools t ON t.connection_id = e.connection_id AND t.owner = e.owner AND t.name = ?
  LEFT JOIN api_edit_reviews r
    ON r.owner = e.owner AND r.connection_id = e.connection_id AND r.name = ?
    AND r.scope = CASE WHEN e.scope IN ('route', 'credential') THEN e.scope || '@' || COALESCE(a.name, '') ELSE e.scope END
  WHERE e.owner = ? AND e.connection_id = ?
    AND (e.scope IN ('operation:' || ?, 'route') OR e.scope IN ('environment:' || a.name, 'key:' || a.name)
         OR (e.scope = 'credential' AND a.secret_ref = 'connection:' || e.connection_id))`;

/**
 * No approval covers the change. The last change an approval covered counts again while a manager holds
 * the operation, so whoever made it does not lift the hold.
 */
const UNREVIEWED = `(e.seq > COALESCE(r.seq, 0) OR (COALESCE(t.approved_fingerprint, '') IN (?, ?) AND e.seq =
    (SELECT l.seq FROM api_edit_reviews l
     WHERE l.owner = e.owner AND l.connection_id = e.connection_id AND l.name = t.name AND l.scope = 'last')))`;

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
    record(
      owner: string,
      connectionId: string,
      editor: Editor,
      scopes: readonly EditScope[],
      /** Only when this still holds, before the change itself. */
      when: { sql: string; params: SqlValue[] } = { sql: 'true', params: [] },
    ): SqlStatement[] {
      if (scopes.length === 0) return [];
      return [
        db
          .prepare(
            `INSERT INTO api_edits (owner, connection_id, scope, subject, client, seq)
             SELECT ?, ?, s.value, ?, ?,
               (SELECT COALESCE(MAX(seq), 0) + 1 FROM api_edits WHERE owner = ? AND connection_id = ?)
             FROM json_each(?) s WHERE ${when.sql}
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
            ...when.params,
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
     * the changes it covers, and nothing changed since `head`, so an edit racing it cannot slip past. A
     * secret the fingerprint does not show (`bound`) stays unreviewed.
     */
    approval(
      owner: string,
      connectionId: string,
      name: string,
      approver: Approver,
      reviewed: { head: number; fingerprint: string; bound: Bound },
    ) {
      const { head, fingerprint, bound } = reviewed;
      const allowed = mayApprove(owner, connectionId, name, approver);
      const approveGuard = {
        sql: `${allowed.sql} AND NOT EXISTS (SELECT 1 FROM api_edits WHERE owner = ? AND connection_id = ? AND seq > ?)`,
        params: [...allowed.params, owner, connectionId, head],
      };
      const afterApprove = db
        .prepare(
          `WITH covered AS (
             SELECT e.scope AS part, a.name AS environment, e.seq ${PARTS} AND t.approved_fingerprint = ?
               AND ((e.scope <> 'credential' AND e.scope NOT LIKE 'key:%') OR ?) AND (e.scope <> 'route' OR ?)
               AND ${approveGuard.sql})
           INSERT INTO api_edit_reviews (owner, connection_id, name, scope, seq)
           SELECT ?, ?, ?, CASE WHEN part IN ('route', 'credential') THEN part || '@' || COALESCE(environment, '')
                                ELSE part END, MAX(seq)
           FROM covered GROUP BY part
           UNION ALL SELECT ?, ?, ?, 'last', seq FROM (SELECT MAX(seq) AS seq FROM covered) WHERE seq IS NOT NULL
           ON CONFLICT (owner, connection_id, name, scope) DO UPDATE SET seq = excluded.seq`,
        )
        .bind(
          ...partsParams(owner, connectionId, name),
          fingerprint,
          bound.credential ? 1 : 0,
          bound.route ? 1 : 0,
          ...approveGuard.params,
          ...[owner, connectionId, name],
          ...[owner, connectionId, name],
        );
      return { approveGuard, afterApprove };
    },
  };
}
