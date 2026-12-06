import type { Hono } from 'hono';
import * as z from 'zod/v4';
import { canDecideApprovals } from '../../auth/principal.js';
import type { ApprovalStatus } from '../../policy/approvals.js';
import { openApprovalArguments } from './approval-continuation.js';
import { MAX_POLICIES_PER_OWNER } from './limits.js';
import { type ApiEnv, apiError, pageParams, readBody, refuseServicePrincipal } from './rest-helpers.js';
import { budgetScope, capHolder } from './service-tenants.js';
import { approvalView } from './views.js';

export const APPROVAL_STATUSES: readonly ApprovalStatus[] = ['pending', 'approved', 'denied', 'consumed', 'expired'];
export const DecisionBody = z.object({ decision: z.enum(['approved', 'denied']) }).strict();
export const PolicyBody = z
  .object({
    level: z.enum(['user', 'connection', 'tool']).default('user'),
    target: z.string().min(1).max(200).default('*'),
    action: z.enum(['discover', 'invoke']),
    effect: z.enum(['allow', 'deny', 'approve']),
  })
  .strict();

export const DECISION_FAILURES = {
  not_found: [404, 'No such approval'],
  self_approval: [403, 'The client that requested a call cannot approve it; decide from a different client'],
  principal_not_allowed: [
    403,
    'Only a person signed in directly can decide approvals; a service principal or delegated actor cannot',
  ],
  not_pending: [409, 'The approval was already decided'],
  expired: [409, 'The approval expired; the agent must request it again'],
  not_approved: [409, 'The approval is not approved'],
  mismatch: [409, 'The approval does not match'],
} as const;

interface PolicyRow {
  id: string;
  level: string;
  target: string;
  action: string;
  effect: string;
  created_at: number;
}

const policyView = (row: PolicyRow) => ({
  id: row.id,
  level: row.level,
  target: row.target,
  action: row.action,
  effect: row.effect,
  createdAt: row.created_at,
});

/** Approval decisions and the owner's own policy rules; mounted behind the `mcp:manage` gate. */
export function registerApprovalRoutes(api: Hono<ApiEnv>): void {
  api.get('/approvals', async (c) => {
    const page = pageParams(c);
    if (page instanceof Response) return page;
    const status = c.req.query('status');
    if (status !== undefined && !APPROVAL_STATUSES.includes(status as ApprovalStatus)) {
      return apiError(c, 400, 'invalid_request', `status must be one of ${APPROVAL_STATUSES.join(', ')}`);
    }
    const result = await c.var.gateway.approvals.listApprovals(
      c.var.principal.subject,
      status as ApprovalStatus | undefined,
      page,
    );
    return c.json({ items: result.items.map(approvalView), nextOffset: result.nextOffset });
  });

  // One approval with what the person decides on: the connection, the tool and, while it waits for
  // a decision, the exact arguments (when small enough to keep, with credential-like values
  // redacted). Only a principal that may decide sees the arguments, and each such read is audited.
  // The approval page reads this.
  api.get('/approvals/:id', async (c) => {
    const { gateway, principal } = c.var;
    const owner = principal.subject;
    const approval = await gateway.approvals.get(owner, c.req.param('id'));
    if (!approval) return apiError(c, 404, 'not_found', DECISION_FAILURES.not_found[1]);
    const mayDecide = canDecideApprovals(principal);
    const [connection, tool, sealed] = await Promise.all([
      gateway.connections.get(owner, approval.connectionId),
      gateway.catalog.get(owner, approval.connectionId, approval.toolName),
      mayDecide ? gateway.approvals.sealedArguments(owner, approval.id) : Promise.resolve(null),
    ]);
    const args = sealed ? await openApprovalArguments(gateway, owner, sealed, approval.argsDigest) : null;
    if (args) {
      await gateway.audit.record(principal, {
        action: 'gateway.approval.read_arguments',
        outcome: 'success',
        target: approval.id,
        detail: { argsDigest: approval.argsDigest },
      });
    }
    return c.json({
      approval: {
        ...approvalView(approval),
        connectionName: connection?.name ?? null,
        tool: tool
          ? {
              title: tool.title,
              description: tool.description,
              risk: tool.risk,
              annotations: tool.annotations,
              // Whether the tool still has the definition the approval is bound to.
              current: tool.fingerprint === approval.fingerprint,
            }
          : null,
        arguments: args?.arguments ?? null,
        // Whether any credential value was hidden from `arguments`.
        argumentsRedacted: args?.redacted ?? false,
      },
    });
  });

  api.post('/approvals/:id/decision', async (c) => {
    const { gateway, principal } = c.var;
    const body = await readBody(c, DecisionBody);
    if (body instanceof Response) return body;
    const id = c.req.param('id');
    const result = await gateway.approvals.decideApproval(id, principal, body.decision);
    await gateway.audit.record(principal, {
      action: 'gateway.approval.decide',
      outcome: result.ok ? 'success' : 'denied',
      target: id,
      // A refused decision names the approval for correlation only when it exists.
      detail: result.ok
        ? { decision: body.decision }
        : {
            decision: body.decision,
            reason: result.reason,
            ...(result.reason === 'not_found' ? {} : { approvalId: id }),
          },
    });
    if (result.ok) return c.json({ approval: approvalView(result.approval) });
    const [status, message] = DECISION_FAILURES[result.reason];
    return apiError(c, status, result.reason, message);
  });

  api.get('/policies', async (c) => {
    const page = pageParams(c);
    if (page instanceof Response) return page;
    const { results } = await c.var.gateway.db
      .prepare('SELECT * FROM policies WHERE owner = ? ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?')
      .bind(c.var.principal.subject, page.limit + 1, page.offset)
      .all<PolicyRow>();
    return c.json({
      items: results.slice(0, page.limit).map(policyView),
      nextOffset: results.length > page.limit ? page.offset + page.limit : null,
    });
  });

  api.post('/policies', async (c) => {
    const { gateway, principal } = c.var;
    const body = await readBody(c, PolicyBody);
    if (body instanceof Response) return body;
    const owner = principal.subject;
    // A service client can mint a manage-only token and an invoke token for itself, so separation of
    // duties cannot stop it lifting its own controls. It may tighten (deny, approve), never allow.
    if (principal.kind === 'service' && body.effect === 'allow') {
      return refuseServicePrincipal(
        c,
        'gateway.policy.add',
        'A service principal cannot add allow policies; a person or an instance operator must grant them',
        { detail: { effect: body.effect } },
      );
    }
    if (body.level === 'user' && body.target !== '*') {
      return apiError(c, 400, 'invalid_request', 'A user-level policy targets "*"');
    }
    if (body.level !== 'user') {
      const slash = body.target.indexOf('/');
      const connectionId = body.level === 'tool' && slash > 0 ? body.target.slice(0, slash) : body.target;
      const validShape = body.level === 'connection' ? slash === -1 : slash > 0 && slash < body.target.length - 1;
      if (!validShape || !(await gateway.connections.get(owner, connectionId))) {
        return apiError(
          c,
          400,
          'invalid_target',
          'target must be one of your connection ids, or <connectionId>/<toolName> for a tool policy',
        );
      }
    }
    const row: PolicyRow = { id: crypto.randomUUID(), ...body, created_at: gateway.now() };
    // One statement, so concurrent adds cannot pass the cap together; a service principal's cap is
    // shared with every other client of its owner.
    const scope = budgetScope(principal);
    const inserted = await gateway.db
      .prepare(
        `INSERT INTO policies (id, owner, level, target, action, effect, created_at)
         SELECT ?, ?, ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM policies WHERE ${scope.sql}) < ?`,
      )
      .bind(
        row.id,
        owner,
        row.level,
        row.target,
        row.action,
        row.effect,
        row.created_at,
        ...scope.params,
        MAX_POLICIES_PER_OWNER,
      )
      .run();
    if (inserted.meta.changes === 0) {
      await gateway.audit.record(principal, {
        action: 'gateway.policy.add',
        outcome: 'denied',
        detail: { reason: 'limit_reached' },
      });
      return apiError(
        c,
        409,
        'limit_reached',
        `${capHolder(principal)} ${MAX_POLICIES_PER_OWNER} policies, the most allowed; delete one first`,
      );
    }
    await gateway.audit.record(principal, {
      action: 'gateway.policy.add',
      outcome: 'success',
      target: row.id,
      detail: { level: row.level, policyTarget: row.target, policyAction: row.action, effect: row.effect },
    });
    return c.json({ policy: policyView(row) }, 201);
  });

  api.delete('/policies/:id', async (c) => {
    const { gateway, principal } = c.var;
    const id = c.req.param('id');
    const result = await gateway.db
      .prepare('DELETE FROM policies WHERE owner = ? AND id = ?')
      .bind(principal.subject, id)
      .run();
    if (result.meta.changes === 0) return apiError(c, 404, 'not_found', 'No such policy');
    await gateway.audit.record(principal, { action: 'gateway.policy.remove', outcome: 'success', target: id });
    return c.body(null, 204);
  });
}
