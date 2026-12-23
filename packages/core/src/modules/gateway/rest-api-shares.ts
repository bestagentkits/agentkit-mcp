import type { Hono } from 'hono';
import { sameHost } from '../../apivault/key-host.js';
import { operationInputSchema } from '../../apivault/rest-catalog.js';
import { readEnvironmentCredential } from '../../apivault/rest-connection-ops.js';
import { parseRestCredential } from '../../apivault/rest-credential.js';
import { memberCredentialProblem } from '../../apivault/sharing-credential.js';
import {
  checkLimits,
  SHARING_LIMITS,
  type ShareLimits,
  SharingInputError,
  type WorkspaceShare,
} from '../../apivault/sharing-model.js';
import { type Delegation, memberCredentialBinding } from '../../apivault/sharing-store.js';
import { createApiVaultStore } from '../../apivault/store.js';
import { recordWithChange } from '../../audit/audit.js';
import { canDecideApprovals } from '../../auth/principal.js';
import { batchChanges } from '../../store/sql.js';
import { CredentialError, type UpstreamCredential } from '../../upstream/credential.js';
import {
  DelegationInput,
  delegationView,
  MemberCredentialBody,
  ShareInput,
  SharePatch,
  shareView,
} from './api-sharing-schemas.js';
import { HOST_CHANGED } from './rest-api-vault.js';
import { hasRole, refuseRole, type WorkspaceAccess, workspaceAccess } from './rest-api-workspaces.js';
import { type ApiContext, type ApiEnv, apiError, readBody } from './rest-helpers.js';

/**
 * Shares of REST collections into a workspace, members' own credentials and the owner's explicit
 * credential delegations (ADR 0039). A share carries definitions only. A member who calls binds
 * their own credential per environment, sealed under the member; the owner's credential is used for
 * a member only under a delegation the owner (a person) granted for that share, environment and,
 * optionally, member and operations, with an expiry, revocable at any time and audited.
 */

interface ShareAccess extends WorkspaceAccess {
  share: WorkspaceShare;
}

async function shareAccess(c: ApiContext): Promise<ShareAccess | Response> {
  const access = await workspaceAccess(c);
  if (access instanceof Response) return access;
  const share = await access.store.share(access.workspace.id, c.req.param('share') ?? '');
  if (!share) return apiError(c, 404, 'not_found', 'No such share');
  return { ...access, share };
}

/** Validate a share's operation list, pins and limits against the owner's collection. */
async function checkShareFields(
  c: ApiContext,
  owner: string,
  connectionId: string,
  fields: { operations: string[] | null; pinned: string[]; limits: ShareLimits },
): Promise<Response | null> {
  const store = createApiVaultStore(c.var.gateway.db, c.var.gateway.now);
  const operations = await store.listOperations(owner, connectionId);
  const existing = new Set(operations.map((operation) => operation.name));
  const unknown = (fields.operations ?? []).find((name) => !existing.has(name));
  if (unknown !== undefined) {
    return apiError(c, 400, 'invalid_share', `operations names "${unknown}", which the collection does not have`);
  }
  const shared = (name: string) =>
    existing.has(name) && (fields.operations === null || fields.operations.includes(name));
  const loose = fields.pinned.find((name) => !shared(name));
  if (loose !== undefined) return apiError(c, 400, 'invalid_share', `pinned names "${loose}", which is not shared`);
  // Each parameter constraint is checked against the input schema of the shared operation it names.
  const schemas = new Map(
    operations.filter((operation) => shared(operation.name)).map((op) => [op.name, operationInputSchema(op)] as const),
  );
  try {
    checkLimits(fields.limits, schemas);
  } catch (error) {
    if (error instanceof SharingInputError) return apiError(c, 400, 'invalid_limits', error.message);
    throw error;
  }
  return null;
}

export function registerShareRoutes(api: Hono<ApiEnv>): void {
  api.get('/api-workspaces/:ws/shares', async (c) => {
    const access = await workspaceAccess(c);
    if (access instanceof Response) return access;
    const shares = await access.store.shares(access.workspace.id);
    return c.json({ items: shares.map((share) => shareView(access.workspace, share)), total: shares.length });
  });

  api.post('/api-workspaces/:ws/shares', async (c) => {
    const action = 'gateway.api_vault.share.create';
    const access = await workspaceAccess(c);
    if (access instanceof Response) return access;
    if (!hasRole(access, 'admin')) return refuseRole(c, action, access.workspace.id, 'admin');
    const body = await readBody(c, ShareInput);
    if (body instanceof Response) return body;
    const { gateway, principal } = c.var;
    // Only the collection's owner shares it: an admin can never share someone else's definitions.
    const connection = await gateway.connections.get(principal.subject, body.connectionId);
    if (!connection) return apiError(c, 404, 'not_found', 'No such connection');
    if (connection.kind !== 'rest') {
      return apiError(c, 409, 'not_rest_connection', 'Only a REST collection can be shared into a workspace');
    }
    const at = gateway.now();
    const share: WorkspaceShare = {
      id: crypto.randomUUID(),
      workspaceId: access.workspace.id,
      owner: principal.subject,
      connectionId: connection.id,
      name: body.name,
      operations: body.operations ?? null,
      pinned: body.pinned ?? [],
      limits: body.limits ?? {},
      createdAt: at,
      updatedAt: at,
    };
    const invalid = await checkShareFields(c, share.owner, share.connectionId, share);
    if (invalid) return invalid;
    let inserted: unknown;
    try {
      [inserted] = await recordWithChange(gateway.db, gateway.audit, principal, {
        statements: [access.store.insertShare(share)],
        event: {
          action,
          outcome: 'success',
          target: access.workspace.id,
          detail: { share: share.id, connectionId: share.connectionId },
        },
        guard: { sql: 'EXISTS (SELECT 1 FROM api_workspace_shares WHERE id = ?)', params: [share.id] },
        applied: (batch) => batchChanges(batch[0]) > 0,
      });
    } catch (error) {
      const taken = (await access.store.shares(access.workspace.id)).some(
        (other) => other.name === share.name || other.connectionId === share.connectionId,
      );
      if (taken) return apiError(c, 409, 'name_taken', 'This name or collection is shared in the workspace already');
      throw error;
    }
    if (batchChanges(inserted) === 0) {
      return apiError(
        c,
        409,
        'limit_reached',
        `A workspace holds at most ${SHARING_LIMITS.maxSharesPerWorkspace} shares, or your admin role was removed`,
      );
    }
    return c.json({ share: shareView(access.workspace, share) }, 201);
  });

  api.get('/api-workspaces/:ws/shares/:share', async (c) => {
    const access = await shareAccess(c);
    if (access instanceof Response) return access;
    return c.json({ share: shareView(access.workspace, access.share) });
  });

  api.patch('/api-workspaces/:ws/shares/:share', async (c) => {
    const action = 'gateway.api_vault.share.update';
    const access = await shareAccess(c);
    if (access instanceof Response) return access;
    if (!hasRole(access, 'admin')) return refuseRole(c, action, access.workspace.id, 'admin');
    const body = await readBody(c, SharePatch);
    if (body instanceof Response) return body;
    const { gateway, principal } = c.var;
    const { share } = access;
    // Which definitions are shared is the owner's choice alone; any admin sets pins and limits.
    if (body.operations !== undefined && principal.subject !== share.owner) {
      return apiError(c, 403, 'role_required', 'Only the collection owner changes which operations are shared');
    }
    const next = {
      operations: body.operations === undefined ? share.operations : body.operations,
      pinned: body.pinned ?? share.pinned,
      limits: body.limits ?? share.limits,
    };
    const invalid = await checkShareFields(c, share.owner, share.connectionId, next);
    if (invalid) return invalid;
    await recordWithChange(gateway.db, gateway.audit, principal, {
      statements: [access.store.updateShare(share, next)],
      event: {
        action,
        outcome: 'success',
        target: access.workspace.id,
        detail: {
          share: share.id,
          operations: body.operations !== undefined,
          pinned: body.pinned !== undefined,
          limits: body.limits !== undefined,
        },
      },
      guard: { sql: 'EXISTS (SELECT 1 FROM api_workspace_shares WHERE id = ?)', params: [share.id] },
    });
    const updated = await access.store.share(access.workspace.id, share.id);
    if (!updated) return apiError(c, 404, 'not_found', 'No such share');
    return c.json({ share: shareView(access.workspace, updated) });
  });

  api.delete('/api-workspaces/:ws/shares/:share', async (c) => {
    const action = 'gateway.api_vault.share.delete';
    const access = await shareAccess(c);
    if (access instanceof Response) return access;
    const { gateway, principal } = c.var;
    if (principal.subject !== access.share.owner && !hasRole(access, 'admin')) {
      return refuseRole(c, action, access.workspace.id, 'admin');
    }
    await recordWithChange(gateway.db, gateway.audit, principal, {
      statements: access.store.deleteShare(access.share),
      event: { action, outcome: 'success', target: access.workspace.id, detail: { share: access.share.id } },
      guard: { sql: 'EXISTS (SELECT 1 FROM api_workspace_shares WHERE id = ?)', params: [access.share.id] },
      before: true,
    });
    return c.body(null, 204);
  });

  registerMemberCredentialRoutes(api);
  registerDelegationRoutes(api);
}

/** The caller's own credentials on a share, and the host each environment sends one to. */
async function memberCredentials(c: ApiContext, { share, store }: ShareAccess) {
  const { gateway, principal } = c.var;
  const [environments, all] = await Promise.all([
    store.memberCredentialEnvironments(share.id, principal.subject),
    createApiVaultStore(gateway.db, gateway.now).listEnvironments(share.owner, share.connectionId),
  ]);
  return { environments, destinations: all.map(({ id, name, baseUrl }) => ({ id, name, baseUrl })) };
}

function registerMemberCredentialRoutes(api: Hono<ApiEnv>): void {
  api.get('/api-workspaces/:ws/shares/:share/credentials', async (c) => {
    const access = await shareAccess(c);
    if (access instanceof Response) return access;
    return c.json(await memberCredentials(c, access));
  });

  api.put('/api-workspaces/:ws/shares/:share/credentials/:environment', async (c) => {
    const action = 'gateway.api_vault.share.credential.set';
    const access = await shareAccess(c);
    if (access instanceof Response) return access;
    if (!hasRole(access, 'caller')) return refuseRole(c, action, access.workspace.id, 'caller');
    const { gateway, principal } = c.var;
    const { share } = access;
    const environmentId = c.req.param('environment');
    const vaultStore = createApiVaultStore(gateway.db, gateway.now);
    const environment = await vaultStore.getEnvironment(share.owner, share.connectionId, environmentId);
    if (!environment) return apiError(c, 404, 'not_found', 'No such environment');
    const body = await readBody(c, MemberCredentialBody);
    if (body instanceof Response) return body;
    if (body.baseUrl !== undefined && !sameHost(body.baseUrl, environment.baseUrl)) {
      return apiError(c, HOST_CHANGED.status, HOST_CHANGED.error, HOST_CHANGED.message);
    }
    let credential: UpstreamCredential;
    try {
      credential = parseRestCredential(body.credential, gateway.config.apiVaultProtocols);
    } catch (error) {
      if (error instanceof CredentialError) return apiError(c, 400, error.code, error.message);
      throw error;
    }
    if (credential.type === 'none') {
      return apiError(c, 400, 'invalid_credential', 'Set a bearer, basic or api_key credential; remove it instead');
    }
    // The credential must travel where the collection declares one, checked now and again at
    // every call (the owner may change theirs in between); an environment without one takes none.
    const declared = await readEnvironmentCredential(
      gateway,
      vaultStore,
      share.owner,
      share.connectionId,
      environment,
    ).catch(() => null);
    const problem = memberCredentialProblem(declared, credential, environment);
    if (problem) {
      return apiError(c, problem.code === 'credential_mismatch' ? 400 : 409, problem.code, problem.message);
    }
    const sealed = await gateway.vault.encrypt(
      credential,
      memberCredentialBinding(principal.subject, share.id, environment.id),
    );
    await recordWithChange(gateway.db, gateway.audit, principal, {
      statements: [
        access.store.putMemberCredential(share.id, principal.subject, environment, sealed),
        // A held call was decided for the credential it would have sent.
        access.store.voidMemberApprovals(access.workspace.id, principal.subject, share.connectionId),
      ],
      event: {
        action,
        outcome: 'success',
        target: access.workspace.id,
        detail: { share: share.id, environment: environment.id, authType: credential.type },
      },
      guard: { sql: 'EXISTS (SELECT 1 FROM api_workspace_shares WHERE id = ?)', params: [share.id] },
    });
    return c.json(await memberCredentials(c, access));
  });

  api.delete('/api-workspaces/:ws/shares/:share/credentials/:environment', async (c) => {
    const action = 'gateway.api_vault.share.credential.remove';
    const access = await shareAccess(c);
    if (access instanceof Response) return access;
    const { gateway, principal } = c.var;
    const { share } = access;
    const environmentId = c.req.param('environment');
    const [removed] = await recordWithChange(gateway.db, gateway.audit, principal, {
      statements: [
        access.store.deleteMemberCredential(share.id, principal.subject, environmentId),
        access.store.voidMemberApprovals(access.workspace.id, principal.subject, share.connectionId),
      ],
      event: {
        action,
        outcome: 'success',
        target: access.workspace.id,
        detail: { share: share.id, environment: environmentId },
      },
      guard: {
        sql: 'EXISTS (SELECT 1 FROM api_share_credentials WHERE share_id = ? AND member = ? AND environment_id = ?)',
        params: [share.id, principal.subject, environmentId],
      },
      before: true,
      applied: (batch) => batchChanges(batch[0]) > 0,
    });
    if (batchChanges(removed) === 0)
      return apiError(c, 404, 'not_found', 'No credential of yours for this environment');
    return c.body(null, 204);
  });
}

function registerDelegationRoutes(api: Hono<ApiEnv>): void {
  api.get('/api-workspaces/:ws/shares/:share/delegations', async (c) => {
    const access = await shareAccess(c);
    if (access instanceof Response) return access;
    if (c.var.principal.subject !== access.share.owner && !hasRole(access, 'admin')) {
      return apiError(c, 403, 'role_required', 'This needs the admin role in the workspace');
    }
    const at = c.var.gateway.now();
    const items = await access.store.delegations(access.share.id);
    return c.json({ items: items.map((item) => delegationView(item, at)) });
  });

  api.post('/api-workspaces/:ws/shares/:share/delegations', async (c) => {
    const action = 'gateway.api_vault.share.delegation.create';
    const access = await shareAccess(c);
    if (access instanceof Response) return access;
    const { gateway, principal } = c.var;
    const { share } = access;
    // Only the owner, a person signed in directly, lends their own credential: never an admin,
    // a delegated agent or a service, and never by default.
    if (principal.subject !== share.owner || !canDecideApprovals(principal)) {
      await gateway.audit.record(principal, {
        action,
        outcome: 'denied',
        target: access.workspace.id,
        detail: { reason: 'owner_required', share: share.id },
      });
      return apiError(
        c,
        403,
        'role_required',
        'Only the collection owner, signed in directly, delegates their own credential',
      );
    }
    const body = await readBody(c, DelegationInput);
    if (body instanceof Response) return body;
    const vault = createApiVaultStore(gateway.db, gateway.now);
    if (!(await vault.getEnvironment(share.owner, share.connectionId, body.environmentId))) {
      return apiError(c, 404, 'not_found', 'No such environment');
    }
    if (body.member != null) {
      const member = await access.store.member(access.workspace.id, body.member);
      if (!member?.roles.includes('caller')) {
        return apiError(c, 400, 'invalid_share', 'member must be a member of the workspace with the caller role');
      }
    }
    const operations = body.operations ?? null;
    const loose = (operations ?? []).find((name) => share.operations !== null && !share.operations.includes(name));
    if (loose !== undefined)
      return apiError(c, 400, 'invalid_share', `operations names "${loose}", which is not shared`);
    const at = gateway.now();
    const delegation: Delegation = {
      id: crypto.randomUUID(),
      shareId: share.id,
      owner: share.owner,
      environmentId: body.environmentId,
      member: body.member ?? null,
      operations,
      expiresAt: at + body.expiresInSeconds * 1000,
      createdAt: at,
      revokedAt: null,
    };
    const [inserted] = await recordWithChange(gateway.db, gateway.audit, principal, {
      statements: [access.store.insertDelegation(delegation, principal.clientId)],
      event: {
        action,
        outcome: 'success',
        target: access.workspace.id,
        detail: {
          share: share.id,
          delegation: delegation.id,
          environment: delegation.environmentId,
          member: delegation.member,
          expiresAt: delegation.expiresAt,
        },
      },
      guard: { sql: 'EXISTS (SELECT 1 FROM api_share_delegations WHERE id = ?)', params: [delegation.id] },
      applied: (batch) => batchChanges(batch[0]) > 0,
    });
    if (batchChanges(inserted) === 0) {
      return apiError(
        c,
        409,
        'limit_reached',
        `A share holds at most ${SHARING_LIMITS.maxDelegationsPerShare} delegations; revoke an old one`,
      );
    }
    return c.json({ delegation: delegationView(delegation, at) }, 201);
  });

  api.post('/api-workspaces/:ws/shares/:share/delegations/:id/revoke', async (c) => {
    const action = 'gateway.api_vault.share.delegation.revoke';
    const access = await shareAccess(c);
    if (access instanceof Response) return access;
    const { gateway, principal } = c.var;
    if (principal.subject !== access.share.owner && !hasRole(access, 'admin')) {
      return refuseRole(c, action, access.workspace.id, 'admin');
    }
    const id = c.req.param('id');
    const [revoked] = await recordWithChange(gateway.db, gateway.audit, principal, {
      statements: access.store.revokeDelegation(access.share, id),
      event: {
        action,
        outcome: 'success',
        target: access.workspace.id,
        detail: { share: access.share.id, delegation: id },
      },
      guard: {
        sql: 'EXISTS (SELECT 1 FROM api_share_delegations WHERE id = ? AND share_id = ? AND revoked_at IS NULL)',
        params: [id, access.share.id],
      },
      before: true,
      applied: (batch) => batchChanges(batch[0]) > 0,
    });
    if (batchChanges(revoked) === 0) return apiError(c, 404, 'not_found', 'No such active delegation');
    const delegation = (await access.store.delegations(access.share.id)).find((item) => item.id === id);
    if (!delegation) return apiError(c, 404, 'not_found', 'No such delegation');
    return c.json({ delegation: delegationView(delegation, gateway.now()) });
  });
}
