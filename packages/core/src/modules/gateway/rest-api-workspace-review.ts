import type { Hono } from 'hono';
import type { RestOperation } from '../../apivault/model.js';
import { createWorkspaceApprovals, workspaceApprovalView } from '../../apivault/sharing-approvals.js';
import type { WorkspaceShare } from '../../apivault/sharing-model.js';
import { createApiVaultStore } from '../../apivault/store.js';
import { durableCommit, recordWithChange } from '../../audit/audit.js';
import { canDecideApprovals } from '../../auth/principal.js';
import { batchRows } from '../../store/sql.js';
import type { UpstreamConnection } from '../../upstream/connection-model.js';
import { OperationApproveBody, WorkspaceApprovalQuery } from './api-sharing-schemas.js';
import { openApprovalArguments } from './approval-continuation.js';
import {
  checkOperation,
  commit,
  editorOf,
  linkPrefixRefusal,
  OperationReplaceBody,
  operationView,
  rebuild,
} from './rest-api-vault.js';
import { hasRole, refuseRole, type WorkspaceAccess, workspaceAccess } from './rest-api-workspaces.js';
import { DecisionBody } from './rest-approvals.js';
import { type ApiContext, type ApiEnv, apiError, pageParams, parseBody, readBody } from './rest-helpers.js';
import { refusedReview, reviewOperation } from './rest-operation-review.js';
import { UPDATE_FAILURES } from './rest-tools.js';
import { toolDetail } from './views.js';

/**
 * Editing, approving and deciding in a workspace (ADR 0039), each a separate role: an `editor`
 * changes the definitions of shared operations (never their environments, destinations or
 * credentials, which stay the owner's), an `approver` approves a changed definition someone else
 * made and decides the members' held calls (never their own). Each change is recorded under the
 * person who made it, so the owner's history and versions say which member edited what.
 */

interface SharedCollection extends WorkspaceAccess {
  share: WorkspaceShare;
  connection: UpstreamConnection;
}

/** The share named by `:share` with the owner's REST collection, or the refusal. */
async function sharedCollection(c: ApiContext): Promise<SharedCollection | Response> {
  const access = await workspaceAccess(c);
  if (access instanceof Response) return access;
  const share = await access.store.share(access.workspace.id, c.req.param('share') ?? '');
  if (!share) return apiError(c, 404, 'not_found', 'No such share');
  const connection = await c.var.gateway.connections.get(share.owner, share.connectionId);
  if (connection?.kind !== 'rest') return apiError(c, 404, 'not_found', 'No such share');
  return { ...access, share, connection };
}

const covers = (share: WorkspaceShare, name: string) => share.operations === null || share.operations.includes(name);

export function registerWorkspaceReviewRoutes(api: Hono<ApiEnv>): void {
  api.get('/api-workspaces/:ws/shares/:share/operations', async (c) => {
    const found = await sharedCollection(c);
    if (found instanceof Response) return found;
    const { gateway } = c.var;
    const operations = await createApiVaultStore(gateway.db, gateway.now).listOperations(
      found.share.owner,
      found.connection.id,
    );
    const items = operations.filter((operation) => covers(found.share, operation.name)).map(operationView);
    return c.json({ items, total: items.length, nextOffset: null });
  });

  api.put('/api-workspaces/:ws/shares/:share/operations/:name', async (c) => {
    const action = 'gateway.api_vault.share.operation.update';
    const found = await sharedCollection(c);
    if (found instanceof Response) return found;
    if (!hasRole(found, 'editor')) return refuseRole(c, action, found.workspace.id, 'editor');
    const name = c.req.param('name');
    const { gateway, principal } = c.var;
    const store = createApiVaultStore(gateway.db, gateway.now);
    const { share, connection } = found;
    if (!covers(share, name) || !(await store.getOperation(share.owner, connection.id, name))) {
      return apiError(c, 404, 'not_found', 'No such shared operation');
    }
    const body = await parseBody(c, OperationReplaceBody);
    if (!body.ok) return apiError(c, body.status, body.error, body.message);
    if (body.data.name !== undefined && body.data.name !== name) {
      return apiError(c, 400, 'invalid_operation', 'operation.name cannot change');
    }
    const checked = checkOperation({ ...body.data, name }, 'operation', gateway.config.apiVaultProtocols);
    if ('error' in checked) return apiError(c, checked.status, checked.error, checked.message);
    const operation: RestOperation = checked;
    if (operation.pagination?.style === 'link') {
      const outside = linkPrefixRefusal([operation], await store.listEnvironments(share.owner, connection.id));
      if (outside) return apiError(c, outside.status, outside.error, outside.message);
    }
    // Recorded under the editor (subject and client), so neither they nor their client can approve it.
    await commit(
      c,
      connection,
      [
        ...store.forgetApprovals(share.owner, connection.id, [operation]),
        ...store.replaceOperation(share.owner, connection.id, operation, editorOf(principal)),
      ],
      { action, detail: { operation: name, workspace: found.workspace.id } },
      {
        sql: 'EXISTS (SELECT 1 FROM api_operations WHERE owner = ? AND connection_id = ? AND name = ?)',
        params: [share.owner, connection.id, name],
      },
    );
    const rebuilt = await rebuild(c, connection);
    // The owner's connection view stays the owner's: an editor sees the catalog summary only.
    return c.json({
      operation: operationView(operation),
      ...('catalog' in rebuilt ? { catalog: rebuilt.catalog } : {}),
    });
  });

  api.post('/api-workspaces/:ws/shares/:share/operations/:name/approve', async (c) => {
    const action = 'gateway.api_vault.share.operation.approve';
    const found = await sharedCollection(c);
    if (found instanceof Response) return found;
    if (!hasRole(found, 'approver')) return refuseRole(c, action, found.workspace.id, 'approver');
    const { gateway, principal } = c.var;
    if (!canDecideApprovals(principal)) {
      return apiError(c, 403, 'principal_not_allowed', 'Only a person signed in directly approves definitions');
    }
    const body = await readBody(c, OperationApproveBody);
    if (body instanceof Response) return body;
    const name = c.req.param('name');
    const { share, connection } = found;
    if (!covers(share, name)) return apiError(c, 404, 'not_found', 'No such shared operation');
    const refused = async (reason: keyof typeof UPDATE_FAILURES) => {
      if (reason !== 'separation_of_duties') {
        const [status, message] = UPDATE_FAILURES[reason];
        return apiError(c, status, reason, message);
      }
      await gateway.audit.record(principal, {
        action,
        outcome: 'denied',
        target: `${connection.id}/${name.slice(0, 128)}`,
        detail: { reason },
      });
      return apiError(
        c,
        403,
        reason,
        'You changed this operation since it was last approved; another approver must approve it',
      );
    };
    // Never a change of one's own, through any client.
    const approver = { subject: principal.subject };
    const review = await reviewOperation(c, connection, name, body.fingerprint, approver);
    if (!review.ok) return refused(review.reason);
    const result = await gateway.catalog.update(
      share.owner,
      connection.id,
      name,
      {
        approve: true,
        expectedFingerprint: body.fingerprint,
        ...review.patch,
      },
      durableCommit(gateway.db, gateway.audit, principal, {
        action,
        outcome: 'success',
        target: `${connection.id}/${name}`,
        detail: { workspace: found.workspace.id, approved: true },
      }),
    );
    if (!result.ok) {
      return refused(
        result.reason === 'guard_failed' ? await refusedReview(c, connection, name, approver) : result.reason,
      );
    }
    return c.json({ tool: toolDetail(result.tool) });
  });

  registerHeldCallRoutes(api);
}

function registerHeldCallRoutes(api: Hono<ApiEnv>): void {
  const approverAccess = async (c: ApiContext, action: string) => {
    const access = await workspaceAccess(c);
    if (access instanceof Response) return access;
    if (!hasRole(access, 'approver')) return refuseRole(c, action, access.workspace.id, 'approver');
    return access;
  };

  api.get('/api-workspaces/:ws/approvals', async (c) => {
    const access = await approverAccess(c, 'gateway.api_vault.workspace.approval.list');
    if (access instanceof Response) return access;
    const page = pageParams(c);
    if (page instanceof Response) return page;
    const query = WorkspaceApprovalQuery.safeParse(c.req.query());
    if (!query.success) return apiError(c, 400, 'invalid_request', 'status is not a known approval status');
    const { gateway } = c.var;
    const result = await createWorkspaceApprovals(gateway.db, gateway.now).list(
      access.workspace.id,
      query.data.status,
      page,
    );
    const at = gateway.now();
    return c.json({
      items: result.items.map((row) => workspaceApprovalView(access.workspace.id, row, at)),
      nextOffset: result.nextOffset,
    });
  });

  // One held call with its arguments while it waits, for a person signed in directly (audited).
  api.get('/api-workspaces/:ws/approvals/:id', async (c) => {
    const access = await approverAccess(c, 'gateway.api_vault.workspace.approval.get');
    if (access instanceof Response) return access;
    const { gateway, principal } = c.var;
    const approvals = createWorkspaceApprovals(gateway.db, gateway.now);
    const id = c.req.param('id');
    const row = await approvals.get(access.workspace.id, id);
    if (!row) return apiError(c, 404, 'not_found', 'No such approval');
    const sealed = canDecideApprovals(principal) ? await approvals.sealedArguments(access.workspace.id, id) : null;
    const args = sealed ? await openApprovalArguments(gateway, sealed.owner, sealed.sealed, row.args_digest) : null;
    if (args) {
      await gateway.audit.record(principal, {
        action: 'gateway.api_vault.workspace.approval.read_arguments',
        outcome: 'success',
        target: id,
        detail: { workspace: access.workspace.id, argsDigest: row.args_digest },
      });
    }
    return c.json({
      approval: {
        ...workspaceApprovalView(access.workspace.id, row, gateway.now()),
        arguments: args?.arguments ?? null,
        argumentsRedacted: args?.redacted ?? false,
      },
    });
  });

  api.post('/api-workspaces/:ws/approvals/:id/decision', async (c) => {
    const action = 'gateway.api_vault.workspace.approval.decide';
    const access = await approverAccess(c, action);
    if (access instanceof Response) return access;
    const { gateway, principal } = c.var;
    if (!canDecideApprovals(principal)) {
      return apiError(c, 403, 'principal_not_allowed', 'Only a person signed in directly decides held calls');
    }
    const body = await readBody(c, DecisionBody);
    if (body instanceof Response) return body;
    const id = c.req.param('id');
    const approvals = createWorkspaceApprovals(gateway.db, gateway.now);
    const decider = { subject: principal.subject, clientId: principal.clientId };
    const condition = approvals.decidable(access.workspace.id, id, decider);
    const [updated] = await recordWithChange(gateway.db, gateway.audit, principal, {
      statements: [approvals.decide(access.workspace.id, id, decider, body.decision)],
      event: {
        action,
        outcome: 'success',
        target: id,
        detail: { workspace: access.workspace.id, decision: body.decision },
      },
      guard: { sql: `EXISTS (SELECT 1 FROM approvals WHERE ${condition.sql})`, params: condition.params },
      before: true,
    });
    const [row] = batchRows<Parameters<typeof workspaceApprovalView>[1]>(updated);
    if (row) return c.json({ approval: workspaceApprovalView(access.workspace.id, row, gateway.now()) });
    // Why it did not apply, for a clear answer; the update itself was authoritative.
    const current = await approvals.get(access.workspace.id, id);
    const reason = !current
      ? 'not_found'
      : current.status !== 'pending'
        ? 'not_pending'
        : current.expires_at <= gateway.now()
          ? 'expired'
          : 'self_approval';
    await gateway.audit.record(principal, {
      action,
      outcome: 'denied',
      target: id,
      detail: { workspace: access.workspace.id, decision: body.decision, reason },
    });
    if (reason === 'not_found') return apiError(c, 404, 'not_found', 'No such approval');
    if (reason === 'self_approval') {
      return apiError(
        c,
        403,
        'self_approval',
        'You cannot decide your own call, nor one requested through your client',
      );
    }
    return apiError(c, 409, reason, reason === 'expired' ? 'The approval expired' : 'The approval was already decided');
  });
}
