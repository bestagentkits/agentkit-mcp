import type { SqlDatabase, SqlStatement } from '../store/sql.js';
import type { EncryptedCredential } from '../upstream/credential-vault.js';
import { keyFits, originOf } from './key-host.js';
import {
  OWNER_IN_RANGE,
  parseNameList,
  parseRoles,
  parseStoredLimits,
  prefixRange,
  ROLE_SQL,
  roleNeedle,
  SHARING_LIMITS,
  type ShareLimits,
  storedNameList,
  storedRoles,
  type Workspace,
  type WorkspaceMember,
  type WorkspaceRole,
  type WorkspaceShare,
  workspaceApprovalOwner,
  workspacePrefix,
} from './sharing-model.js';

/**
 * Storage of workspaces, members, shares, member credentials and credential delegations (ADR 0039).
 * Reads that grant access (a member resolving a shared server, listing what is shared with them)
 * join the member's row and the share owner's row in the same query, so a removed member or a
 * share whose owner left or lost `admin` is refused by the very read that would have used it. Writes are returned
 * as statements, so a route commits them in one batch with the audit record.
 */

interface WorkspaceRow {
  id: string;
  owner: string;
  slug: string;
  name: string;
  max_approval_ttl_ms: number | null;
  created_at: number;
  updated_at: number;
}

interface MemberRow {
  workspace_id: string;
  subject: string;
  roles: string;
  added_by: string;
  created_at: number;
  updated_at: number;
}

interface ShareRow {
  id: string;
  workspace_id: string;
  owner: string;
  connection_id: string;
  name: string;
  operations: string | null;
  pinned: string | null;
  limits: string;
  created_at: number;
  updated_at: number;
}

/** A share as one member reaches it: the share, its workspace and the member's own rights. */
export interface MemberShare {
  share: WorkspaceShare;
  workspace: Workspace;
  roles: WorkspaceRole[];
}

export interface Delegation {
  id: string;
  shareId: string;
  owner: string;
  environmentId: string;
  /** The member it is for, or null for every member who may call. */
  member: string | null;
  /** The operations it covers, or null for every shared operation. */
  operations: string[] | null;
  expiresAt: number;
  createdAt: number;
  revokedAt: number | null;
}

interface DelegationRow {
  id: string;
  share_id: string;
  owner: string;
  environment_id: string;
  member: string | null;
  operations: string | null;
  expires_at: number;
  created_at: number;
  revoked_at: number | null;
}

const toWorkspace = (row: WorkspaceRow): Workspace => ({
  id: row.id,
  owner: row.owner,
  slug: row.slug,
  name: row.name,
  maxApprovalTtlMs: row.max_approval_ttl_ms,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const toMember = (row: MemberRow): WorkspaceMember => ({
  workspaceId: row.workspace_id,
  subject: row.subject,
  roles: parseRoles(row.roles),
  addedBy: row.added_by,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const toShare = (row: ShareRow): WorkspaceShare => ({
  id: row.id,
  workspaceId: row.workspace_id,
  owner: row.owner,
  connectionId: row.connection_id,
  name: row.name,
  operations: parseNameList(row.operations),
  pinned: parseNameList(row.pinned) ?? [],
  limits: parseStoredLimits(row.limits),
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const toDelegation = (row: DelegationRow): Delegation => ({
  id: row.id,
  shareId: row.share_id,
  owner: row.owner,
  environmentId: row.environment_id,
  member: row.member,
  operations: parseNameList(row.operations),
  expiresAt: row.expires_at,
  createdAt: row.created_at,
  revokedAt: row.revoked_at,
});

/**
 * Columns of a share joined with its workspace and the member's roles, for {@link MemberShare}. The
 * share's owner must still be an admin of the workspace (sharing needs that right, ADR 0039), so a
 * share stops working the moment its owner leaves or loses `admin`, and works again if it is given
 * back.
 */
const MEMBER_SHARE_SELECT = `SELECT s.*, w.owner AS w_owner, w.slug AS w_slug, w.name AS w_name,
    w.max_approval_ttl_ms AS w_ttl, w.created_at AS w_created, w.updated_at AS w_updated, m.roles AS m_roles
  FROM api_workspace_shares s
  JOIN api_workspaces w ON w.id = s.workspace_id
  JOIN api_workspace_members m ON m.workspace_id = s.workspace_id AND m.subject = ?
  JOIN api_workspace_members o ON o.workspace_id = s.workspace_id AND o.subject = s.owner
    AND instr(o.roles, '${roleNeedle('admin')}') > 0
  JOIN upstream_connections c ON c.id = s.connection_id AND c.owner = s.owner AND c.kind = 'rest'`;

type MemberShareRow = ShareRow & {
  w_owner: string;
  w_slug: string;
  w_name: string;
  w_ttl: number | null;
  w_created: number;
  w_updated: number;
  m_roles: string;
};

const toMemberShare = (row: MemberShareRow): MemberShare => ({
  share: toShare(row),
  workspace: toWorkspace({
    id: row.workspace_id,
    owner: row.w_owner,
    slug: row.w_slug,
    name: row.w_name,
    max_approval_ttl_ms: row.w_ttl,
    created_at: row.w_created,
    updated_at: row.w_updated,
  }),
  roles: parseRoles(row.m_roles),
});

/** The binding a member's own credential for one environment of one share is sealed under. */
export function memberCredentialBinding(member: string, shareId: string, environmentId: string) {
  return { owner: member, connectionId: `share/${shareId}/environment/${environmentId}` };
}

export function createSharingStore(db: SqlDatabase, now: () => number) {
  /** Void (expire) every approval in a workspace namespace matching `where`, still usable. */
  const voidWhere = (where: string, params: (string | number)[]) =>
    db
      .prepare(
        `UPDATE approvals SET expires_at = ?, args_sealed = NULL
         WHERE ${where} AND status IN ('pending', 'approved') AND expires_at > ?`,
      )
      .bind(now() - 1, ...params, now() - 1);

  return {
    // --- Workspaces -------------------------------------------------------------------------

    async getWorkspace(id: string): Promise<Workspace | null> {
      const row = await db.prepare('SELECT * FROM api_workspaces WHERE id = ?').bind(id).first<WorkspaceRow>();
      return row ? toWorkspace(row) : null;
    },

    async countOwned(owner: string): Promise<number> {
      const row = await db
        .prepare('SELECT COUNT(*) AS n FROM api_workspaces WHERE owner = ?')
        .bind(owner)
        .first<{ n: number }>();
      return row?.n ?? 0;
    },

    /**
     * Whether `owner` cannot take the slug: a workspace holds it, or a deleted workspace of another
     * owner left it reserved (a shared server name must never move to another owner's API).
     */
    async slugTaken(slug: string, owner: string): Promise<boolean> {
      const row = await db
        .prepare(
          `SELECT 1 AS x WHERE EXISTS (SELECT 1 FROM api_workspaces WHERE slug = ?)
             OR EXISTS (SELECT 1 FROM api_workspace_retired_slugs WHERE slug = ? AND owner <> ?)`,
        )
        .bind(slug, slug, owner)
        .first();
      return row !== null;
    },

    /** The workspaces the subject belongs to, with their own roles (bounded by the owner cap times members). */
    async workspacesOf(subject: string): Promise<Array<{ workspace: Workspace; roles: WorkspaceRole[] }>> {
      const { results } = await db
        .prepare(
          `SELECT w.*, m.roles AS m_roles FROM api_workspaces w
           JOIN api_workspace_members m ON m.workspace_id = w.id AND m.subject = ?
           ORDER BY w.slug LIMIT 200`,
        )
        .bind(subject)
        .all<WorkspaceRow & { m_roles: string }>();
      return results.map((row) => ({ workspace: toWorkspace(row), roles: parseRoles(row.m_roles) }));
    },

    /**
     * Create a workspace with its owner as its first member (an admin), in one batch, while the
     * owner has room and the slug is not reserved to another owner by a deleted workspace.
     */
    createWorkspace(workspace: Workspace): SqlStatement[] {
      return [
        db
          .prepare(
            `INSERT INTO api_workspaces (id, owner, slug, name, max_approval_ttl_ms, created_at, updated_at)
             SELECT ?, ?, ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM api_workspaces WHERE owner = ?) < ?
               AND NOT EXISTS (SELECT 1 FROM api_workspace_retired_slugs WHERE slug = ? AND owner <> ?)`,
          )
          .bind(
            workspace.id,
            workspace.owner,
            workspace.slug,
            workspace.name,
            workspace.maxApprovalTtlMs,
            workspace.createdAt,
            workspace.updatedAt,
            workspace.owner,
            SHARING_LIMITS.maxWorkspacesPerOwner,
            workspace.slug,
            workspace.owner,
          ),
        db
          .prepare(
            `INSERT INTO api_workspace_members (workspace_id, subject, roles, added_by, created_at, updated_at)
             SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM api_workspaces WHERE id = ? AND owner = ?)`,
          )
          .bind(
            workspace.id,
            workspace.owner,
            storedRoles(['admin']),
            workspace.owner,
            workspace.createdAt,
            workspace.createdAt,
            workspace.id,
            workspace.owner,
          ),
      ];
    },

    updateWorkspace(id: string, fields: { name?: string; maxApprovalTtlMs?: number | null }): SqlStatement {
      return db
        .prepare(
          `UPDATE api_workspaces SET name = COALESCE(?, name),
             max_approval_ttl_ms = CASE WHEN ? THEN ? ELSE max_approval_ttl_ms END, updated_at = ?
           WHERE id = ?`,
        )
        .bind(
          fields.name ?? null,
          fields.maxApprovalTtlMs === undefined ? 0 : 1,
          fields.maxApprovalTtlMs ?? null,
          now(),
          id,
        );
    },

    /**
     * Everything of a workspace, and every approval in its namespaces voided; its slug stays
     * reserved to its owner.
     */
    deleteWorkspace(id: string): SqlStatement[] {
      const shares = 'SELECT id FROM api_workspace_shares WHERE workspace_id = ?';
      return [
        db
          .prepare(
            `INSERT INTO api_workspace_retired_slugs (slug, owner, retired_at)
             SELECT slug, owner, ? FROM api_workspaces WHERE id = ?
             ON CONFLICT (slug) DO NOTHING`,
          )
          .bind(now(), id),
        voidWhere(OWNER_IN_RANGE, prefixRange(workspacePrefix(id))),
        db.prepare(`DELETE FROM api_share_credentials WHERE share_id IN (${shares})`).bind(id),
        db.prepare(`DELETE FROM api_share_delegations WHERE share_id IN (${shares})`).bind(id),
        db.prepare('DELETE FROM api_workspace_shares WHERE workspace_id = ?').bind(id),
        db.prepare('DELETE FROM api_workspace_members WHERE workspace_id = ?').bind(id),
        db.prepare('DELETE FROM api_workspaces WHERE id = ?').bind(id),
      ];
    },

    // --- Members ----------------------------------------------------------------------------

    async member(workspaceId: string, subject: string): Promise<WorkspaceMember | null> {
      const row = await db
        .prepare('SELECT * FROM api_workspace_members WHERE workspace_id = ? AND subject = ?')
        .bind(workspaceId, subject)
        .first<MemberRow>();
      return row ? toMember(row) : null;
    },

    async members(workspaceId: string): Promise<WorkspaceMember[]> {
      const { results } = await db
        .prepare('SELECT * FROM api_workspace_members WHERE workspace_id = ? ORDER BY subject LIMIT ?')
        .bind(workspaceId, SHARING_LIMITS.maxMembersPerWorkspace)
        .all<MemberRow>();
      return results.map(toMember);
    },

    /** Add a member, while the workspace has room and the subject is not a member yet. */
    addMember(workspaceId: string, subject: string, roles: readonly WorkspaceRole[], addedBy: string): SqlStatement {
      const at = now();
      return db
        .prepare(
          `INSERT INTO api_workspace_members (workspace_id, subject, roles, added_by, created_at, updated_at)
           SELECT ?, ?, ?, ?, ?, ?
           WHERE (SELECT COUNT(*) FROM api_workspace_members WHERE workspace_id = ?) < ?
           ON CONFLICT (workspace_id, subject) DO NOTHING`,
        )
        .bind(
          workspaceId,
          subject,
          storedRoles(roles),
          addedBy,
          at,
          at,
          workspaceId,
          SHARING_LIMITS.maxMembersPerWorkspace,
        );
    },

    setRoles(workspaceId: string, subject: string, roles: readonly WorkspaceRole[]): SqlStatement {
      return db
        .prepare('UPDATE api_workspace_members SET roles = ?, updated_at = ? WHERE workspace_id = ? AND subject = ?')
        .bind(storedRoles(roles), now(), workspaceId, subject);
    },

    /**
     * Statements that take a right away from a member at once (ADR 0039, prompt revocation): with
     * `removed`, the member row, their credentials for the workspace's shares, delegations made for
     * them and the shares of their own connections (with those shares' credentials and delegations)
     * go; in every case their held calls in the workspace are voided, and so is every approval they
     * decided as an approver that nobody has used yet when they lose `approver`.
     */
    revokeMember(
      workspaceId: string,
      subject: string,
      change: { removed: boolean; lostCaller: boolean; lostApprover: boolean },
    ): SqlStatement[] {
      const statements: SqlStatement[] = [];
      const range = prefixRange(workspacePrefix(workspaceId));
      if (change.removed || change.lostCaller) {
        statements.push(voidWhere('owner = ?', [workspaceApprovalOwner(workspaceId, subject)]));
      }
      if (change.removed || change.lostApprover) {
        statements.push(
          db
            .prepare(
              `UPDATE approvals SET expires_at = ?, args_sealed = NULL
               WHERE ${OWNER_IN_RANGE} AND decided_by_subject = ? AND status = 'approved' AND expires_at > ?`,
            )
            .bind(now() - 1, ...range, subject, now() - 1),
        );
      }
      if (change.removed) {
        const shares = 'SELECT id FROM api_workspace_shares WHERE workspace_id = ?';
        const owned = 'SELECT id FROM api_workspace_shares WHERE workspace_id = ? AND owner = ?';
        statements.push(
          db
            .prepare(`DELETE FROM api_share_credentials WHERE member = ? AND share_id IN (${shares})`)
            .bind(subject, workspaceId),
          db
            .prepare(`DELETE FROM api_share_delegations WHERE member = ? AND share_id IN (${shares})`)
            .bind(subject, workspaceId),
          db.prepare(`DELETE FROM api_share_credentials WHERE share_id IN (${owned})`).bind(workspaceId, subject),
          db.prepare(`DELETE FROM api_share_delegations WHERE share_id IN (${owned})`).bind(workspaceId, subject),
          voidWhere(
            `${OWNER_IN_RANGE} AND connection_id IN
               (SELECT connection_id FROM api_workspace_shares WHERE workspace_id = ? AND owner = ?)`,
            [...range, workspaceId, subject],
          ),
          db
            .prepare('DELETE FROM api_workspace_shares WHERE workspace_id = ? AND owner = ?')
            .bind(workspaceId, subject),
          db
            .prepare('DELETE FROM api_workspace_members WHERE workspace_id = ? AND subject = ?')
            .bind(workspaceId, subject),
        );
      }
      return statements;
    },

    // --- Shares -----------------------------------------------------------------------------

    async shares(workspaceId: string): Promise<WorkspaceShare[]> {
      const { results } = await db
        .prepare('SELECT * FROM api_workspace_shares WHERE workspace_id = ? ORDER BY name LIMIT ?')
        .bind(workspaceId, SHARING_LIMITS.maxSharesPerWorkspace)
        .all<ShareRow>();
      return results.map(toShare);
    },

    async share(workspaceId: string, id: string): Promise<WorkspaceShare | null> {
      const row = await db
        .prepare('SELECT * FROM api_workspace_shares WHERE workspace_id = ? AND id = ?')
        .bind(workspaceId, id)
        .first<ShareRow>();
      return row ? toShare(row) : null;
    },

    /** Share the owner's REST connection, while the workspace has room and the owner is an admin. */
    insertShare(share: WorkspaceShare): SqlStatement {
      return db
        .prepare(
          `INSERT INTO api_workspace_shares (id, workspace_id, owner, connection_id, name, operations, pinned, limits,
             created_at, updated_at)
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
           WHERE (SELECT COUNT(*) FROM api_workspace_shares WHERE workspace_id = ?) < ?
             AND EXISTS (SELECT 1 FROM upstream_connections WHERE id = ? AND owner = ? AND kind = 'rest')
             AND EXISTS (SELECT 1 FROM api_workspace_members m WHERE m.workspace_id = ? AND m.subject = ? AND ${ROLE_SQL('m')})`,
        )
        .bind(
          share.id,
          share.workspaceId,
          share.owner,
          share.connectionId,
          share.name,
          storedNameList(share.operations),
          storedNameList(share.pinned),
          JSON.stringify(share.limits),
          share.createdAt,
          share.updatedAt,
          share.workspaceId,
          SHARING_LIMITS.maxSharesPerWorkspace,
          share.connectionId,
          share.owner,
          share.workspaceId,
          share.owner,
          roleNeedle('admin'),
        );
    },

    updateShare(
      share: WorkspaceShare,
      fields: { operations?: string[] | null; pinned?: string[]; limits?: ShareLimits },
    ): SqlStatement {
      return db
        .prepare(
          'UPDATE api_workspace_shares SET operations = ?, pinned = ?, limits = ?, updated_at = ? WHERE id = ? AND workspace_id = ?',
        )
        .bind(
          storedNameList(fields.operations === undefined ? share.operations : fields.operations),
          storedNameList(fields.pinned ?? share.pinned),
          JSON.stringify(fields.limits ?? share.limits),
          now(),
          share.id,
          share.workspaceId,
        );
    },

    /** A share withdrawn: its credentials, delegations and every held call on it voided. */
    deleteShare(share: WorkspaceShare): SqlStatement[] {
      return [
        voidWhere(`${OWNER_IN_RANGE} AND connection_id = ?`, [
          ...prefixRange(workspacePrefix(share.workspaceId)),
          share.connectionId,
        ]),
        db.prepare('DELETE FROM api_share_credentials WHERE share_id = ?').bind(share.id),
        db.prepare('DELETE FROM api_share_delegations WHERE share_id = ?').bind(share.id),
        db
          .prepare('DELETE FROM api_workspace_shares WHERE id = ? AND workspace_id = ?')
          .bind(share.id, share.workspaceId),
      ];
    },

    // --- Member access (live) -------------------------------------------------------------

    /**
     * The share a member names by its server name, with the member's current rights, in one query;
     * null when the subject is not a member, the workspace, share or connection is gone, or the
     * share's owner is no longer an admin of the workspace.
     */
    async resolve(subject: string, slug: string, shareName: string): Promise<MemberShare | null> {
      const row = await db
        .prepare(`${MEMBER_SHARE_SELECT} WHERE w.slug = ? AND s.name = ?`)
        .bind(subject, slug, shareName)
        .first<MemberShareRow>();
      return row ? toMemberShare(row) : null;
    },

    /** Every share the member reaches, with their rights (bounded). */
    async memberShares(subject: string): Promise<MemberShare[]> {
      const { results } = await db
        .prepare(`${MEMBER_SHARE_SELECT} ORDER BY w.slug, s.name LIMIT ?`)
        .bind(subject, SHARING_LIMITS.maxSharesPerMember)
        .all<MemberShareRow>();
      return results.map(toMemberShare);
    },

    /**
     * The shares of a connection on which the subject holds `role` (an editor editing, an approver
     * approving a changed definition), whatever their name.
     */
    async sharesOfConnection(subject: string, connectionId: string, role: WorkspaceRole): Promise<MemberShare[]> {
      const { results } = await db
        .prepare(`${MEMBER_SHARE_SELECT} WHERE s.connection_id = ? AND ${ROLE_SQL('m')} LIMIT ?`)
        .bind(subject, connectionId, roleNeedle(role), SHARING_LIMITS.maxSharesPerMember)
        .all<MemberShareRow>();
      return results.map(toMemberShare);
    },

    /**
     * Whether the member still holds `caller` on the share and its owner is still an admin of the
     * workspace, in one query: checked again before each further page of a member's call.
     */
    async callerStillHolds(shareId: string, workspaceId: string, member: string): Promise<boolean> {
      const row = await db
        .prepare(
          `SELECT 1 AS x FROM api_workspace_shares s
           JOIN api_workspace_members m ON m.workspace_id = s.workspace_id AND m.subject = ? AND ${ROLE_SQL('m')}
           JOIN api_workspace_members o ON o.workspace_id = s.workspace_id AND o.subject = s.owner AND ${ROLE_SQL('o')}
           WHERE s.id = ? AND s.workspace_id = ?`,
        )
        .bind(member, roleNeedle('caller'), roleNeedle('admin'), shareId, workspaceId)
        .first();
      return row !== null;
    },

    // --- Member credentials ---------------------------------------------------------------

    async memberCredential(
      shareId: string,
      member: string,
      environmentId: string,
    ): Promise<{ sealed: EncryptedCredential; origin: string | null } | null> {
      const row = await db
        .prepare(
          'SELECT key_id, iv, ciphertext, origin FROM api_share_credentials WHERE share_id = ? AND member = ? AND environment_id = ?',
        )
        .bind(shareId, member, environmentId)
        .first<{ key_id: string; iv: string; ciphertext: string; origin: string | null }>();
      return row ? { sealed: { keyId: row.key_id, iv: row.iv, ciphertext: row.ciphertext }, origin: row.origin } : null;
    },

    /** The environments the member's own credentials are for; not one that has moved to another host since. */
    async memberCredentialEnvironments(shareId: string, member: string): Promise<string[]> {
      const { results } = await db
        .prepare(
          `SELECT c.environment_id, c.origin, e.base_url FROM api_share_credentials c
           JOIN api_environments e ON e.id = c.environment_id WHERE c.share_id = ? AND c.member = ? LIMIT 20`,
        )
        .bind(shareId, member)
        .all<{ environment_id: string; origin: string | null; base_url: string }>();
      return results.filter((row) => keyFits(row.origin, row.base_url)).map((row) => row.environment_id);
    },

    /** Store a member's credential for the host of `environment` as the caller read it (ADR 0034). */
    putMemberCredential(
      shareId: string,
      member: string,
      environment: { id: string; baseUrl: string },
      sealed: EncryptedCredential,
    ) {
      return db
        .prepare(
          `INSERT INTO api_share_credentials (share_id, member, environment_id, key_id, iv, ciphertext, created_at, origin)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (share_id, member, environment_id)
             DO UPDATE SET key_id = excluded.key_id, iv = excluded.iv, ciphertext = excluded.ciphertext,
               created_at = excluded.created_at, origin = excluded.origin`,
        )
        .bind(
          shareId,
          member,
          environment.id,
          sealed.keyId,
          sealed.iv,
          sealed.ciphertext,
          now(),
          originOf(environment.baseUrl),
        );
    },

    deleteMemberCredential(shareId: string, member: string, environmentId: string): SqlStatement {
      return db
        .prepare('DELETE FROM api_share_credentials WHERE share_id = ? AND member = ? AND environment_id = ?')
        .bind(shareId, member, environmentId);
    },

    /** The member's own held calls on the share's connection, voided when their credential changes. */
    voidMemberApprovals(workspaceId: string, member: string, connectionId: string): SqlStatement {
      return voidWhere('owner = ? AND connection_id = ?', [workspaceApprovalOwner(workspaceId, member), connectionId]);
    },

    // --- Delegations ----------------------------------------------------------------------

    async delegations(shareId: string): Promise<Delegation[]> {
      const { results } = await db
        .prepare('SELECT * FROM api_share_delegations WHERE share_id = ? ORDER BY created_at DESC LIMIT ?')
        .bind(shareId, SHARING_LIMITS.maxDelegationsPerShare)
        .all<DelegationRow>();
      return results.map(toDelegation);
    },

    insertDelegation(delegation: Delegation, clientId: string): SqlStatement {
      return db
        .prepare(
          `INSERT INTO api_share_delegations (id, share_id, owner, environment_id, member, operations, expires_at,
             created_at, created_by_client, revoked_at)
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL
           WHERE (SELECT COUNT(*) FROM api_share_delegations WHERE share_id = ?) < ?
             AND EXISTS (SELECT 1 FROM api_workspace_shares WHERE id = ? AND owner = ?)`,
        )
        .bind(
          delegation.id,
          delegation.shareId,
          delegation.owner,
          delegation.environmentId,
          delegation.member,
          storedNameList(delegation.operations),
          delegation.expiresAt,
          delegation.createdAt,
          clientId,
          delegation.shareId,
          SHARING_LIMITS.maxDelegationsPerShare,
          delegation.shareId,
          delegation.owner,
        );
    },

    /** Revoke one delegation; the held calls of the share's members that it could serve are voided too. */
    revokeDelegation(share: WorkspaceShare, id: string): SqlStatement[] {
      return [
        db
          .prepare(
            'UPDATE api_share_delegations SET revoked_at = ? WHERE id = ? AND share_id = ? AND owner = ? AND revoked_at IS NULL',
          )
          .bind(now(), id, share.id, share.owner),
        voidWhere(`${OWNER_IN_RANGE} AND connection_id = ?`, [
          ...prefixRange(workspacePrefix(share.workspaceId)),
          share.connectionId,
        ]),
      ];
    },

    /**
     * The delegation of the owner's credential that covers this member, environment and operation
     * now: not revoked, not expired, for this member or every member, for this operation or all.
     */
    async activeDelegation(
      shareId: string,
      environmentId: string,
      member: string,
      operation: string,
    ): Promise<Delegation | null> {
      const row = await db
        .prepare(
          `SELECT * FROM api_share_delegations
           WHERE share_id = ? AND environment_id = ? AND revoked_at IS NULL AND expires_at > ?
             AND (member IS NULL OR member = ?) AND (operations IS NULL OR instr(operations, ?) > 0)
           ORDER BY expires_at DESC LIMIT 1`,
        )
        .bind(shareId, environmentId, now(), member, `,${operation},`)
        .first<DelegationRow>();
      return row ? toDelegation(row) : null;
    },
  };
}

export type SharingStore = ReturnType<typeof createSharingStore>;
