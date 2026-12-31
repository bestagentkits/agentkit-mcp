import type { Hono } from 'hono';
import * as z from 'zod/v4';
import { CAPPED_POLICY_SQL } from '../../apivault/policy.js';
import { createApiVaultStore } from '../../apivault/store.js';
import { recordWithChange } from '../../audit/audit.js';
import { canDecideApprovals } from '../../auth/principal.js';
import { logFailure } from '../../observability/log-line.js';
import type { ApprovalStatus } from '../../policy/approvals.js';
import { loadPolicies } from '../../policy/evaluate.js';
import { chosenStatement } from '../../policy/permission-choice.js';
import { batchChanges } from '../../store/sql.js';
import { draftTestApprovalView } from './api-draft-service.js';
import { openApprovalArguments } from './approval-continuation.js';
import { DECISION_WAIT_MS, runApprovedCall } from './approved-call.js';
import { runApprovedInBackground } from './background-calls.js';
import { MAX_POLICIES_PER_OWNER } from './limits.js';
import { type ApiEnv, apiError, pageParams, readBody, refuseServicePrincipal } from './rest-helpers.js';
import { keepAlive } from './rest-jobs.js';
import { budgetScope, capHolder } from './service-tenants.js';
import { approvalView } from './views.js';
import {
  applyWorkflowApproval,
  WORKFLOW_APPROVAL_PREFIX,
  WORKFLOW_BLOCKS,
  workflowApprovalView,
  workflowBlock,
} from './workflow-save.js';

export const APPROVAL_STATUSES: readonly ApprovalStatus[] = ['pending', 'approved', 'denied', 'consumed', 'expired'];
export const DecisionBody = z.object({ decision: z.enum(['approved', 'denied']) }).strict();
export const PolicyBody = z
  .object({
    level: z.enum(['user', 'connection', 'tool', 'environment']).default('user'),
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
  origin?: string | null;
}

const policyView = (row: PolicyRow) => ({
  id: row.id,
  level: row.level,
  target: row.target,
  action: row.action,
  effect: row.effect,
  origin: row.origin ?? null,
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
    const waiting = mayDecide && approval.status === 'pending';
    const [connection, tool, sealed, rules] = await Promise.all([
      gateway.connections.get(owner, approval.connectionId),
      gateway.catalog.get(owner, approval.connectionId, approval.toolName),
      mayDecide ? gateway.approvals.sealedArguments(owner, approval.id) : Promise.resolve(null),
      waiting ? loadPolicies(gateway.db, owner, 'invoke', approval.connectionId, approval.toolName) : null,
    ]);
    const args = sealed ? await openApprovalArguments(gateway, owner, sealed, approval.argsDigest) : null;
    // A test request of an agent-drafted API (ADR 0037) has no connection or tool; say what it is.
    const draftTest = gateway.config.apiVaultEnabled
      ? await draftTestApprovalView(gateway, owner, approval.connectionId)
      : null;
    if (args) {
      await gateway.audit.record(principal, {
        action: 'gateway.approval.read_arguments',
        outcome: 'success',
        target: approval.id,
        detail: { argsDigest: approval.argsDigest },
      });
    }
    const workflow = await workflowApprovalView(gateway, owner, approval);
    return c.json({
      approval: {
        ...approvalView(approval),
        connectionName: connection?.name ?? workflow?.connectionName ?? null,
        tool: tool
          ? {
              title: tool.title,
              description: tool.description,
              risk: tool.risk,
              annotations: tool.annotations,
              // Whether the tool still has the definition the approval is bound to.
              current: tool.fingerprint === approval.fingerprint,
            }
          : (workflow?.tool ?? null),
        // Why approving a waiting change would store nothing, in words; null otherwise.
        blocked: workflow?.blocked ?? null,
        ...(draftTest ? { draftTest } : {}),
        arguments: args?.arguments ?? null,
        // Whether any credential value was hidden from `arguments`.
        argumentsRedacted: args?.redacted ?? false,
        // The tool policy target an "always allow" adds, when it would settle this call: a rule that
        // asks or refuses outranks an allow, so with one the person changes that rule instead.
        alwaysAllowTarget:
          connection && tool && rules?.every((rule) => rule.effect === 'allow')
            ? `${approval.connectionId}/${approval.toolName}`
            : null,
      },
    });
  });

  api.post('/approvals/:id/decision', async (c) => {
    const { gateway, principal } = c.var;
    const body = await readBody(c, DecisionBody);
    if (body instanceof Response) return body;
    const id = c.req.param('id');
    // A workflow change that can no longer be stored is refused before it is decided: it stays
    // waiting, so the person can deny it (or free a slot and approve it).
    if (body.decision === 'approved' && canDecideApprovals(principal)) {
      const asked = await gateway.approvals.get(principal.subject, id);
      if (asked?.status === 'pending' && asked.requesterClientId !== principal.clientId) {
        const block = await workflowBlock(gateway, principal.subject, asked);
        if (block) {
          await gateway.audit.record(principal, {
            action: 'gateway.approval.decide',
            outcome: 'denied',
            target: id,
            detail: { decision: body.decision, reason: block, approvalId: id },
          });
          return apiError(c, 409, block, WORKFLOW_BLOCKS[block]);
        }
      }
    }
    // A decision commits only with its audit record; a refused one is recorded best effort.
    const result = await gateway.approvals.decideApproval(id, principal, body.decision, {
      sink: gateway.audit,
      event: { action: 'gateway.approval.decide', outcome: 'success', target: id, detail: { decision: body.decision } },
    });
    if (!result.ok) {
      await gateway.audit.record(principal, {
        action: 'gateway.approval.decide',
        outcome: 'denied',
        target: id,
        // A refused decision names the approval for correlation only when it exists.
        detail: {
          decision: body.decision,
          reason: result.reason,
          ...(result.reason === 'not_found' ? {} : { approvalId: id }),
        },
      });
    }
    if (result.ok) {
      // A workflow an agent saved is stored (or dropped) by the decision itself (ADR 0088).
      if (result.approval.connectionId.startsWith(WORKFLOW_APPROVAL_PREFIX)) {
        // The decision stands either way; a change that could not be stored now is stored by the next save.
        const block = await applyWorkflowApproval(gateway, principal, result.approval).catch((error: unknown) => {
          logFailure('gateway.approval', 'workflow_not_saved', error, { approvalId: id });
          return null;
        });
        // It changed between the check and the save: never answer as if it were stored.
        if (block) return apiError(c, 409, block, WORKFLOW_BLOCKS[block]);
        const approval = (await gateway.approvals.get(principal.subject, id)) ?? result.approval;
        return c.json({ approval: approvalView(approval) });
      }
      if (body.decision === 'denied') return c.json({ approval: approvalView(result.approval) });
      // The gateway sends the approved call itself (ADR 0053), past this answer when it takes longer.
      const background = await runApprovedInBackground(gateway, principal, result.approval);
      if (background) return c.json({ approval: approvalView(background.approval ?? result.approval) });
      const run = runApprovedCall(gateway, principal.subject, id);
      keepAlive(c)(undefined, () => run);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const wait = new Promise<'waiting'>((resolve) => {
        timer = setTimeout(() => resolve('waiting'), DECISION_WAIT_MS);
      });
      const finished = await Promise.race([run, wait]);
      clearTimeout(timer);
      // Still running, sent by the agent first, or left to it: the approval as it is now.
      const sent = finished === 'waiting' ? null : finished;
      const approval = sent ?? (await gateway.approvals.get(principal.subject, id)) ?? result.approval;
      return c.json({ approval: approvalView(approval) });
    }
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
      const connectionId = body.level !== 'connection' && slash > 0 ? body.target.slice(0, slash) : body.target;
      const validShape = body.level === 'connection' ? slash === -1 : slash > 0 && slash < body.target.length - 1;
      const connection = validShape ? await gateway.connections.get(owner, connectionId) : null;
      // An environment rule names an environment of one of the owner's REST connections (ADR 0036).
      const validEnvironment =
        body.level !== 'environment' ||
        (connection?.kind === 'rest' &&
          gateway.config.apiVaultEnabled &&
          (await createApiVaultStore(gateway.db, gateway.now).getEnvironment(
            owner,
            connectionId,
            body.target.slice(slash + 1),
          )) !== null);
      if (!connection || !validEnvironment) {
        return apiError(
          c,
          400,
          'invalid_target',
          'target must be one of your connection ids, <connectionId>/<toolName> for a tool policy, or ' +
            '<connectionId>/<environmentId> of a REST connection for an environment policy',
        );
      }
    }
    const row: PolicyRow = { id: crypto.randomUUID(), ...body, created_at: gateway.now() };
    // One statement, so concurrent adds cannot pass the cap together; a service principal's cap is
    // shared with every other client of its owner.
    const scope = budgetScope(principal);
    // One statement, committed with its audit record: the record is written only when the row was
    // (the cap may skip it), and a policy whose record cannot be stored is not added.
    const [inserted] = await recordWithChange(gateway.db, gateway.audit, principal, {
      statements: [
        gateway.db
          .prepare(
            `INSERT INTO policies (id, owner, level, target, action, effect, created_at)
             SELECT ?, ?, ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM policies WHERE (${scope.sql}) AND ${CAPPED_POLICY_SQL}) < ?`,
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
          ),
        // An account-wide allow or approve rule is a choice of mode (ADR 0050): once it is removed the
        // account asks, instead of falling back to the preset. A deny is a stop, not a mode.
        ...(row.level === 'user' && row.action === 'invoke' && row.effect !== 'deny' && principal.kind !== 'service'
          ? [
              chosenStatement(gateway.db, owner, gateway.now(), {
                sql: 'EXISTS (SELECT 1 FROM policies WHERE id = ? AND owner = ?)',
                params: [row.id, owner],
              }),
            ]
          : []),
      ],
      event: {
        action: 'gateway.policy.add',
        outcome: 'success',
        target: row.id,
        detail: { level: row.level, policyTarget: row.target, policyAction: row.action, effect: row.effect },
      },
      guard: { sql: 'EXISTS (SELECT 1 FROM policies WHERE id = ? AND owner = ?)', params: [row.id, owner] },
      applied: (results) => batchChanges(results[0]) > 0,
    });
    if (batchChanges(inserted) === 0) {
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
    return c.json({ policy: policyView(row) }, 201);
  });

  api.delete('/policies/:id', async (c) => {
    const { gateway, principal } = c.var;
    const id = c.req.param('id');
    const owner = principal.subject;
    // The record goes first, guarded on the row existing, so it is written exactly when the delete
    // removes it; a removal whose record cannot be stored is not applied.
    const [removed] = await recordWithChange(gateway.db, gateway.audit, principal, {
      statements: [gateway.db.prepare('DELETE FROM policies WHERE owner = ? AND id = ?').bind(owner, id)],
      event: { action: 'gateway.policy.remove', outcome: 'success', target: id },
      guard: { sql: 'EXISTS (SELECT 1 FROM policies WHERE owner = ? AND id = ?)', params: [owner, id] },
      before: true,
      applied: (results) => batchChanges(results[0]) > 0,
    });
    if (batchChanges(removed) === 0) return apiError(c, 404, 'not_found', 'No such policy');
    return c.body(null, 204);
  });
}
