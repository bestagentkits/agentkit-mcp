import type { Hono } from 'hono';
import {
  MemberInput,
  MemberPatch,
  SHARING_LIMITS,
  type Workspace,
  WorkspaceInput,
  type WorkspaceMember,
  WorkspacePatch,
  type WorkspaceRole,
} from '../../apivault/sharing-model.js';
import { createSharingStore, type SharingStore } from '../../apivault/sharing-store.js';
import { recordWithChange } from '../../audit/audit.js';
import { batchChanges } from '../../store/sql.js';
import { memberView, workspaceView } from './api-sharing-schemas.js';
import { type ApiContext, type ApiEnv, apiError, readBody } from './rest-helpers.js';

/**
 * Workspaces and their members (ADR 0039), mounted with `API_VAULT_SHARING_ENABLED` behind the
 * management gate (`mcp:manage`; a change also needs a token without `mcp:invoke`). A workspace
 * answers only its members: anyone else gets the same 404 as for a workspace that does not exist,
 * so one workspace's members learn nothing about another. Every change commits with its audit
 * record, and a right taken away takes effect in the same batch (held calls voided, credentials
 * and the member's shares removed).
 */

export interface WorkspaceAccess {
  workspace: Workspace;
  member: WorkspaceMember;
  store: SharingStore;
}

/** Whether the caller can hold workspace rights at all: a person, or an agent acting for one. */
export function mayUseWorkspaces(c: ApiContext): boolean {
  const kind = c.var.principal.kind;
  return kind === 'user' || kind === 'delegated';
}

/** The workspace named by `:ws` with the caller's membership, or the refusal (404 for non-members). */
export async function workspaceAccess(c: ApiContext): Promise<WorkspaceAccess | Response> {
  if (!mayUseWorkspaces(c)) {
    return apiError(c, 403, 'principal_not_allowed', 'Only a person, or an agent acting for one, uses workspaces');
  }
  const { gateway, principal } = c.var;
  const store = createSharingStore(gateway.db, gateway.now);
  const id = c.req.param('ws') ?? '';
  const [workspace, member] = await Promise.all([store.getWorkspace(id), store.member(id, principal.subject)]);
  if (!workspace || !member) return apiError(c, 404, 'not_found', 'No such workspace');
  return { workspace, member, store };
}

/** The refusal (audited) of a change the caller's roles do not allow. */
export async function refuseRole(c: ApiContext, action: string, target: string, role: WorkspaceRole) {
  await c.var.gateway.audit.record(c.var.principal, {
    action,
    outcome: 'denied',
    target,
    detail: { reason: 'role_required', role },
  });
  return apiError(c, 403, 'role_required', `This needs the ${role} role in the workspace`);
}

/** The refusal of a slug in use, or kept by a deleted workspace for its owner. */
function slugRefusal(c: ApiContext) {
  return apiError(
    c,
    409,
    'name_taken',
    'This slug belongs to a workspace, or to a deleted one that keeps it for its owner; choose another slug',
  );
}

export function hasRole(access: WorkspaceAccess, role: WorkspaceRole): boolean {
  return access.member.roles.includes(role);
}

export function registerWorkspaceRoutes(api: Hono<ApiEnv>): void {
  api.get('/api-workspaces', async (c) => {
    if (!mayUseWorkspaces(c)) return c.json({ items: [] });
    const { gateway, principal } = c.var;
    const items = await createSharingStore(gateway.db, gateway.now).workspacesOf(principal.subject);
    return c.json({ items: items.map(({ workspace, roles }) => workspaceView(workspace, roles)) });
  });

  api.post('/api-workspaces', async (c) => {
    const action = 'gateway.api_vault.workspace.create';
    if (!mayUseWorkspaces(c)) {
      return apiError(c, 403, 'principal_not_allowed', 'Only a person, or an agent acting for one, owns workspaces');
    }
    const body = await readBody(c, WorkspaceInput);
    if (body instanceof Response) return body;
    const { gateway, principal } = c.var;
    const store = createSharingStore(gateway.db, gateway.now);
    if (await store.slugTaken(body.slug, principal.subject)) return slugRefusal(c);
    const at = gateway.now();
    const workspace: Workspace = {
      id: crypto.randomUUID(),
      owner: principal.subject,
      slug: body.slug,
      name: body.name,
      maxApprovalTtlMs: body.maxApprovalTtlSeconds == null ? null : body.maxApprovalTtlSeconds * 1000,
      createdAt: at,
      updatedAt: at,
    };
    let results: unknown[];
    try {
      results = await recordWithChange(gateway.db, gateway.audit, principal, {
        statements: store.createWorkspace(workspace),
        event: { action, outcome: 'success', target: workspace.id, detail: { slug: workspace.slug } },
        guard: { sql: 'EXISTS (SELECT 1 FROM api_workspaces WHERE id = ?)', params: [workspace.id] },
        applied: (batch) => batchChanges(batch[0]) > 0,
      });
    } catch (error) {
      // Two creations racing for one slug: the unique index refuses the second.
      if (await store.slugTaken(body.slug, principal.subject)) return slugRefusal(c);
      throw error;
    }
    if (batchChanges(results[0]) === 0) {
      // A slug reserved meanwhile (its workspace deleted by another owner) also inserts nothing.
      if (await store.slugTaken(body.slug, principal.subject)) return slugRefusal(c);
      return apiError(
        c,
        409,
        'limit_reached',
        `You own ${SHARING_LIMITS.maxWorkspacesPerOwner} workspaces, the most allowed; delete one first`,
      );
    }
    return c.json({ workspace: workspaceView(workspace, ['admin']) }, 201);
  });

  api.get('/api-workspaces/:ws', async (c) => {
    const access = await workspaceAccess(c);
    if (access instanceof Response) return access;
    return c.json({ workspace: workspaceView(access.workspace, access.member.roles) });
  });

  api.patch('/api-workspaces/:ws', async (c) => {
    const action = 'gateway.api_vault.workspace.update';
    const access = await workspaceAccess(c);
    if (access instanceof Response) return access;
    if (!hasRole(access, 'admin')) return refuseRole(c, action, access.workspace.id, 'admin');
    const body = await readBody(c, WorkspacePatch);
    if (body instanceof Response) return body;
    const { gateway, principal } = c.var;
    const ttl = body.maxApprovalTtlSeconds;
    await recordWithChange(gateway.db, gateway.audit, principal, {
      statements: [
        access.store.updateWorkspace(access.workspace.id, {
          ...(body.name !== undefined ? { name: body.name } : {}),
          ...(ttl !== undefined ? { maxApprovalTtlMs: ttl === null ? null : ttl * 1000 } : {}),
        }),
      ],
      event: {
        action,
        outcome: 'success',
        target: access.workspace.id,
        detail: { ...(ttl !== undefined ? { maxApprovalTtlSeconds: ttl } : {}) },
      },
      guard: { sql: 'EXISTS (SELECT 1 FROM api_workspaces WHERE id = ?)', params: [access.workspace.id] },
    });
    const workspace = await access.store.getWorkspace(access.workspace.id);
    if (!workspace) return apiError(c, 404, 'not_found', 'No such workspace');
    return c.json({ workspace: workspaceView(workspace, access.member.roles) });
  });

  api.delete('/api-workspaces/:ws', async (c) => {
    const action = 'gateway.api_vault.workspace.delete';
    const access = await workspaceAccess(c);
    if (access instanceof Response) return access;
    const { gateway, principal } = c.var;
    if (access.workspace.owner !== principal.subject) {
      await gateway.audit.record(principal, {
        action,
        outcome: 'denied',
        target: access.workspace.id,
        detail: { reason: 'owner_required' },
      });
      return apiError(c, 403, 'role_required', 'Only the workspace owner deletes it');
    }
    await recordWithChange(gateway.db, gateway.audit, principal, {
      statements: access.store.deleteWorkspace(access.workspace.id),
      event: { action, outcome: 'success', target: access.workspace.id },
      guard: { sql: 'EXISTS (SELECT 1 FROM api_workspaces WHERE id = ?)', params: [access.workspace.id] },
      before: true,
    });
    return c.body(null, 204);
  });

  registerMemberRoutes(api);
}

function registerMemberRoutes(api: Hono<ApiEnv>): void {
  api.get('/api-workspaces/:ws/members', async (c) => {
    const access = await workspaceAccess(c);
    if (access instanceof Response) return access;
    const members = await access.store.members(access.workspace.id);
    return c.json({ items: members.map(memberView), total: members.length });
  });

  api.post('/api-workspaces/:ws/members', async (c) => {
    const action = 'gateway.api_vault.workspace.member.add';
    const access = await workspaceAccess(c);
    if (access instanceof Response) return access;
    if (!hasRole(access, 'admin')) return refuseRole(c, action, access.workspace.id, 'admin');
    const body = await readBody(c, MemberInput);
    if (body instanceof Response) return body;
    const { gateway, principal } = c.var;
    if (await access.store.member(access.workspace.id, body.subject)) {
      return apiError(c, 409, 'name_taken', 'This subject is a member already; change their roles instead');
    }
    const [added] = await recordWithChange(gateway.db, gateway.audit, principal, {
      statements: [access.store.addMember(access.workspace.id, body.subject, body.roles, principal.subject)],
      event: {
        action,
        outcome: 'success',
        target: access.workspace.id,
        detail: { member: body.subject, roles: body.roles.join(',') },
      },
      guard: {
        sql: 'EXISTS (SELECT 1 FROM api_workspace_members WHERE workspace_id = ? AND subject = ? AND added_by = ?)',
        params: [access.workspace.id, body.subject, principal.subject],
      },
      applied: (batch) => batchChanges(batch[0]) > 0,
    });
    if (batchChanges(added) === 0) {
      return apiError(
        c,
        409,
        'limit_reached',
        `A workspace holds at most ${SHARING_LIMITS.maxMembersPerWorkspace} members, or this subject joined meanwhile`,
      );
    }
    const member = await access.store.member(access.workspace.id, body.subject);
    if (!member) return apiError(c, 404, 'not_found', 'No such member');
    return c.json({ member: memberView(member) }, 201);
  });

  api.patch('/api-workspaces/:ws/members/:subject', async (c) => {
    const action = 'gateway.api_vault.workspace.member.update';
    const access = await workspaceAccess(c);
    if (access instanceof Response) return access;
    if (!hasRole(access, 'admin')) return refuseRole(c, action, access.workspace.id, 'admin');
    const body = await readBody(c, MemberPatch);
    if (body instanceof Response) return body;
    const subject = c.req.param('subject');
    const target = await access.store.member(access.workspace.id, subject);
    if (!target) return apiError(c, 404, 'not_found', 'No such member');
    if (subject === access.workspace.owner && !body.roles.includes('admin')) {
      return apiError(c, 409, 'owner_protected', 'The workspace owner keeps the admin role');
    }
    const lost = (role: WorkspaceRole) => target.roles.includes(role) && !body.roles.includes(role);
    const { gateway, principal } = c.var;
    await recordWithChange(gateway.db, gateway.audit, principal, {
      statements: [
        access.store.setRoles(access.workspace.id, subject, body.roles),
        // Prompt revocation: a right taken away voids what it could still be used for.
        ...access.store.revokeMember(access.workspace.id, subject, {
          removed: false,
          lostCaller: lost('caller'),
          lostApprover: lost('approver'),
        }),
      ],
      event: {
        action,
        outcome: 'success',
        target: access.workspace.id,
        detail: { member: subject, roles: body.roles.join(',') },
      },
      guard: {
        sql: 'EXISTS (SELECT 1 FROM api_workspace_members WHERE workspace_id = ? AND subject = ?)',
        params: [access.workspace.id, subject],
      },
    });
    const member = await access.store.member(access.workspace.id, subject);
    if (!member) return apiError(c, 404, 'not_found', 'No such member');
    return c.json({ member: memberView(member) });
  });

  api.delete('/api-workspaces/:ws/members/:subject', async (c) => {
    const action = 'gateway.api_vault.workspace.member.remove';
    const access = await workspaceAccess(c);
    if (access instanceof Response) return access;
    const subject = c.req.param('subject');
    const { gateway, principal } = c.var;
    // A member may always leave; removing anyone else takes the admin role.
    if (subject !== principal.subject && !hasRole(access, 'admin')) {
      return refuseRole(c, action, access.workspace.id, 'admin');
    }
    if (subject === access.workspace.owner) {
      return apiError(c, 409, 'owner_protected', 'The workspace owner cannot leave; delete the workspace instead');
    }
    if (!(await access.store.member(access.workspace.id, subject))) {
      return apiError(c, 404, 'not_found', 'No such member');
    }
    await recordWithChange(gateway.db, gateway.audit, principal, {
      statements: access.store.revokeMember(access.workspace.id, subject, {
        removed: true,
        lostCaller: true,
        lostApprover: true,
      }),
      event: { action, outcome: 'success', target: access.workspace.id, detail: { member: subject } },
      guard: {
        sql: 'EXISTS (SELECT 1 FROM api_workspace_members WHERE workspace_id = ? AND subject = ?)',
        params: [access.workspace.id, subject],
      },
      before: true,
    });
    return c.body(null, 204);
  });
}
