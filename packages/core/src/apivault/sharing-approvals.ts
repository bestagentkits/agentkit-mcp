import type { SqlDatabase, SqlStatement } from '../store/sql.js';
import { ROLE_SQL, roleNeedle, workspaceApprovalOwner, workspacePrefix } from './sharing-model.js';

/**
 * The held calls of a workspace's members (ADR 0039): each member's calls wait in their own
 * namespace of the workspace (`api-workspace:<workspace>:<subject>`), which only the workspace's
 * approvers read and decide. Every query names the workspace prefix, so an approver of one
 * workspace never reaches another's.
 */

export interface WorkspaceApprovalRow {
  id: string;
  owner: string;
  requester_client_id: string;
  connection_id: string;
  tool_name: string;
  fingerprint: string;
  args_digest: string;
  status: string;
  decided_by_client_id: string | null;
  decided_by_subject: string | null;
  created_at: number;
  expires_at: number;
  decided_at: number | null;
  consumed_at: number | null;
}

export const WORKSPACE_APPROVAL_STATUSES = ['pending', 'approved', 'denied', 'consumed', 'expired'] as const;
export type WorkspaceApprovalStatus = (typeof WORKSPACE_APPROVAL_STATUSES)[number];

/** The member whose call an approval holds, read from its namespace. */
export function approvalRequester(workspaceId: string, owner: string): string | null {
  const prefix = workspacePrefix(workspaceId);
  return owner.startsWith(prefix) ? owner.slice(prefix.length) : null;
}

/** An approval as a workspace approver sees it: the call, who asked, never its arguments. */
export function workspaceApprovalView(workspaceId: string, row: WorkspaceApprovalRow, at: number) {
  const live = row.status === 'pending' || row.status === 'approved';
  return {
    id: row.id,
    status: live && row.expires_at <= at ? 'expired' : row.status,
    requester: approvalRequester(workspaceId, row.owner),
    requesterClientId: row.requester_client_id,
    connectionId: row.connection_id,
    toolName: row.tool_name,
    fingerprint: row.fingerprint,
    argsDigest: row.args_digest,
    decidedBy: row.decided_by_subject,
    decidedByClientId: row.decided_by_client_id,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    decidedAt: row.decided_at,
    consumedAt: row.consumed_at,
  };
}

export function createWorkspaceApprovals(db: SqlDatabase, now: () => number) {
  /**
   * The condition under which `decider` may decide the approval now: it waits in this workspace,
   * undecided and unexpired; it is not the decider's own call (by subject) nor requested through
   * the decider's client; and the decider holds `approver` in the workspace at this moment.
   */
  const decidable = (workspaceId: string, id: string, decider: { subject: string; clientId: string }) => {
    const prefix = workspacePrefix(workspaceId);
    return {
      sql: `id = ? AND substr(owner, 1, ?) = ? AND owner <> ? AND status = 'pending' AND expires_at > ?
        AND requester_client_id <> ?
        AND EXISTS (SELECT 1 FROM api_workspace_members m WHERE m.workspace_id = ? AND m.subject = ? AND ${ROLE_SQL('m')})`,
      params: [
        id,
        prefix.length,
        prefix,
        workspaceApprovalOwner(workspaceId, decider.subject),
        now(),
        decider.clientId,
        workspaceId,
        decider.subject,
        roleNeedle('approver'),
      ] as (string | number)[],
    };
  };

  return {
    decidable,

    async list(
      workspaceId: string,
      status: WorkspaceApprovalStatus | undefined,
      page: { limit: number; offset: number },
    ): Promise<{ items: WorkspaceApprovalRow[]; nextOffset: number | null }> {
      const prefix = workspacePrefix(workspaceId);
      const at = now();
      const [where, values] =
        status === undefined
          ? ['', []]
          : status === 'pending' || status === 'approved'
            ? [' AND status = ? AND expires_at > ?', [status, at]]
            : status === 'expired'
              ? [" AND status IN ('pending', 'approved') AND expires_at <= ?", [at]]
              : [' AND status = ?', [status]];
      const { results } = await db
        .prepare(
          `SELECT * FROM approvals WHERE substr(owner, 1, ?) = ?${where}
           ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
        )
        .bind(prefix.length, prefix, ...values, page.limit + 1, page.offset)
        .all<WorkspaceApprovalRow>();
      return {
        items: results.slice(0, page.limit),
        nextOffset: results.length > page.limit ? page.offset + page.limit : null,
      };
    },

    async get(workspaceId: string, id: string): Promise<WorkspaceApprovalRow | null> {
      const prefix = workspacePrefix(workspaceId);
      return db
        .prepare('SELECT * FROM approvals WHERE id = ? AND substr(owner, 1, ?) = ?')
        .bind(id, prefix.length, prefix)
        .first<WorkspaceApprovalRow>();
    },

    /** The statement that records the decision under {@link decidable}'s condition. */
    decide(
      workspaceId: string,
      id: string,
      decider: { subject: string; clientId: string },
      decision: 'approved' | 'denied',
    ): SqlStatement {
      const condition = decidable(workspaceId, id, decider);
      return db
        .prepare(
          `UPDATE approvals SET status = ?, decided_by_client_id = ?, decided_by_subject = ?, decided_at = ?,
             args_sealed = NULL
           WHERE ${condition.sql} RETURNING *`,
        )
        .bind(decision, decider.clientId, decider.subject, now(), ...condition.params);
    },

    /** The sealed arguments of a held call while it waits for a decision, or null. */
    async sealedArguments(workspaceId: string, id: string): Promise<{ owner: string; sealed: string } | null> {
      const prefix = workspacePrefix(workspaceId);
      const row = await db
        .prepare(
          `SELECT owner, args_sealed FROM approvals WHERE id = ? AND substr(owner, 1, ?) = ?
             AND status = 'pending' AND expires_at > ?`,
        )
        .bind(id, prefix.length, prefix, now())
        .first<{ owner: string; args_sealed: string | null }>();
      return row?.args_sealed ? { owner: row.owner, sealed: row.args_sealed } : null;
    },
  };
}
