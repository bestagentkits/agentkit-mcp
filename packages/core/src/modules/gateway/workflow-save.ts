import type { CallToolResult } from '@modelcontextprotocol/server';
import { durableCommit } from '../../audit/audit.js';
import { type Principal, rateLimitKey } from '../../auth/principal.js';
import { logFailure } from '../../observability/log-line.js';
import { type Approval, argsDigest, HELD_CALL_TTL_MS } from '../../policy/approvals.js';
import { canonicalJson } from '../../policy/canonical-json.js';
import { jsonResult, toolError } from '../../tools/tool-results.js';
import { approvalPageUrl, sealApprovalArguments } from './approval-continuation.js';
import type { GatewayContext } from './context.js';
import { pendingApprovalsFull } from './limits.js';
import { refuseStopped } from './owner-stop.js';
import { worksAutomatically } from './permission-service.js';
import { profileAllowsTool } from './profile-store.js';
import { auditRateLimited, rateLimitMessage } from './rate-limit.js';
import { validateBody } from './rest-helpers.js';
import { MAX_WORKFLOWS_PER_OWNER } from './workflow-limits.js';
import {
  allSteps,
  type CheckedDefinition,
  checkDefinition,
  entrySteps,
  isGroup,
  WorkflowBody,
  type WorkflowDefinition,
  type WorkflowEntry,
  type WorkflowInput,
  type WorkflowStep,
} from './workflow-model.js';
import {
  createWorkflow,
  dropProposal,
  getProposal,
  getWorkflowByName,
  listWorkflows,
  replaceWorkflow,
  type StoredWorkflow,
  saveProposal,
  type WorkflowFields,
  type WorkflowWriteResult,
} from './workflow-store.js';

/**
 * Saving a workflow from chat (ADR 0088, `mcp_save_workflow`). A definition passes the same checks as
 * through the management API. It is stored at once only in Automatic mode, and only as a new workflow
 * or over one an agent wrote without making it do more; everything else waits for a person, on the
 * approval page every held call uses, and is stored when they approve. Saving never runs a step, and a
 * run checks each step again.
 */

/** The approval `connection_id` of a waiting workflow change; no connection id contains a colon. */
export const WORKFLOW_APPROVAL_PREFIX = 'workflow:';
const APPROVAL_TOOL = 'mcp_save_workflow';

export interface WorkflowRefusal {
  ok: false;
  code: 'invalid_name' | 'invalid_workflow' | 'credential_in_definition' | 'invalid_target';
  message: string;
}

interface Target {
  /** The connection's id, or `name:<server>` for a step whose connection is gone. */
  key: string;
  name: string;
}

/**
 * Every save-time check of a definition: the rules of `checkDefinition`, then that every step names
 * one of the owner's connections (by name or id) and a tool catalogued on it. `allows` narrows them
 * to what the saving client can see. Messages name paths, never values.
 */
export async function checkWorkflow(
  ctx: GatewayContext,
  owner: string,
  body: WorkflowInput,
  allows: (connectionId: string, tool: string) => boolean = () => true,
): Promise<CheckedDefinition | WorkflowRefusal> {
  const checked = checkDefinition(body);
  if (!checked.ok) return checked;
  const connections = await ctx.connections.list(owner);
  const invalid = (message: string): WorkflowRefusal => ({ ok: false, code: 'invalid_target', message });
  for (const step of allSteps(checked.definition)) {
    const connection = connections.find((candidate) =>
      step.connectionId === undefined ? candidate.name === step.server : candidate.id === step.connectionId,
    );
    if (!connection || !allows(connection.id, step.tool)) {
      return invalid(`steps.${step.id}: names none of your connections`);
    }
    // A run refuses one (`database_interactive_only`), so a definition never holds it.
    if (connection.kind === 'database') {
      return invalid(`steps.${step.id}: a database tool runs only as a direct call, never in a workflow`);
    }
    if (!(await ctx.catalog.get(owner, connection.id, step.tool))) {
      return invalid(`steps.${step.id}: the tool is not in that connection's catalog; refresh the connection first`);
    }
  }
  return checked;
}

/** What makes two steps the same call: everything but how long it may take and how often it is retried. */
const identity = (step: WorkflowStep, target: Target): string =>
  canonicalJson({
    id: step.id,
    target: target.key,
    tool: step.tool,
    arguments: step.arguments,
    when: step.when ?? null,
    fingerprint: step.fingerprint ?? null,
    independent: step.independent ?? false,
  });

/**
 * What `next` could do that `current` cannot, as short labels; empty when it can do no more. A version
 * whose steps only read may call any tool the current one calls, with any arguments. One that changes
 * something keeps the inputs and the steps exactly, or only drops steps from the end: a removed or moved
 * check, or new data for an old step, could run a change the owner did not see.
 */
async function widening(
  ctx: GatewayContext,
  owner: string,
  current: WorkflowDefinition,
  next: WorkflowDefinition,
): Promise<string[]> {
  const connections = await ctx.connections.list(owner);
  const targetOf = (step: WorkflowStep): Target => {
    const found = connections.find((candidate) =>
      step.connectionId === undefined ? candidate.name === step.server : candidate.id === step.connectionId,
    );
    const name = step.server ?? step.connectionId ?? '';
    return found ? { key: found.id, name: found.name } : { key: `name:${name}`, name };
  };
  const tool = (step: WorkflowStep) => `${targetOf(step).key}\n${step.tool}`;
  const labels = (steps: WorkflowStep[]) => [...new Set(steps.map((step) => `${targetOf(step).name}.${step.tool}`))];
  let readOnly = true;
  for (const step of allSteps(next)) {
    if ((await ctx.catalog.get(owner, targetOf(step).key, step.tool))?.risk !== 'read') readOnly = false;
  }
  if (readOnly) {
    const called = new Set(allSteps(current).map(tool));
    return labels(allSteps(next).filter((step) => !called.has(tool(step))));
  }
  const entry = (item: WorkflowEntry) =>
    canonicalJson([isGroup(item), entrySteps(item).map((step) => identity(step, targetOf(step)))]);
  const inputs = canonicalJson(current.inputs) === canonicalJson(next.inputs) ? [] : ['inputs'];
  const kept = next.steps.every((item, at) => {
    const before = current.steps[at];
    return before !== undefined && entry(item) === entry(before);
  });
  if (kept) return inputs;
  const known = new Set(allSteps(current).map((step) => identity(step, targetOf(step))));
  const added = labels(allSteps(next).filter((step) => !known.has(identity(step, targetOf(step)))));
  return [...(added.length > 0 ? added : ['order or number of steps']), ...inputs];
}

const sameWorkflow = (a: WorkflowFields, b: WorkflowFields): boolean =>
  canonicalJson({ description: a.description, definition: a.definition }) ===
  canonicalJson({ description: b.description, definition: b.definition });

/**
 * Store a new workflow or the next revision of `base`, with its audit record. `author` sends the
 * change; `agentClientId` is who the stored definition belongs to, null for a person.
 */
function store(
  ctx: GatewayContext,
  principal: Principal,
  fields: WorkflowFields,
  base: Pick<StoredWorkflow, 'id' | 'revision'> | null,
  author: string,
  agentClientId: string | null,
  detail: Record<string, string>,
): Promise<WorkflowWriteResult> {
  const commit = durableCommit(ctx.db, ctx.audit, principal, {
    action: base ? 'gateway.workflow.update' : 'gateway.workflow.add',
    outcome: 'success',
    ...(base ? { target: base.id } : {}),
    detail,
  });
  return base
    ? replaceWorkflow(
        ctx.db,
        principal.subject,
        base.id,
        fields,
        base.revision,
        ctx.now(),
        author,
        commit,
        agentClientId,
      )
    : createWorkflow(ctx.db, principal.subject, fields, ctx.now(), commit, agentClientId);
}

const FAILURES = {
  not_found: 'The workflow is gone',
  name_taken: 'Another of your workflows already has this name',
  limit_reached: `You already have ${MAX_WORKFLOWS_PER_OWNER} workflows, the most allowed`,
  conflict: 'The workflow changed while you were saving it',
} as const;

/** Why a waiting change can no longer be stored, in words for the person deciding it. */
export const WORKFLOW_BLOCKS = {
  workflow_changed:
    'This change can no longer be saved: the workflow changed after it was asked for. Ask your agent to save it again.',
  workflow_deleted:
    'This change can no longer be saved: the workflow was deleted after it was asked for. Ask your agent to save it again.',
  name_taken:
    'This change can no longer be saved: another of your workflows now has this name. Ask your agent to save it under another name.',
  limit_reached: `This change cannot be saved: you already have ${MAX_WORKFLOWS_PER_OWNER} workflows, the most allowed. Delete one you no longer use, then try again.`,
} as const;

export type WorkflowBlock = keyof typeof WORKFLOW_BLOCKS;

const BLOCK_OF = {
  conflict: 'workflow_changed',
  not_found: 'workflow_deleted',
  name_taken: 'name_taken',
  limit_reached: 'limit_reached',
} as const;

/** The waiting change's name, or null for an approval of anything else. */
const proposedName = (connectionId: string): string | null =>
  connectionId.startsWith(WORKFLOW_APPROVAL_PREFIX) ? connectionId.slice(WORKFLOW_APPROVAL_PREFIX.length) : null;

/** Why approving `approval`, still undecided, would store nothing; null when it would be stored. */
export async function workflowBlock(
  ctx: GatewayContext,
  owner: string,
  approval: Pick<Approval, 'id' | 'connectionId'>,
): Promise<WorkflowBlock | null> {
  const name = proposedName(approval.connectionId);
  if (name === null) return null;
  const proposal = await getProposal(ctx.db, owner, name);
  if (proposal?.approvalId !== approval.id) return 'workflow_changed';
  const current = await getWorkflowByName(ctx.db, owner, name);
  if (current && sameWorkflow(current, proposal)) return null;
  if (proposal.baseId === null) {
    if (current) return 'name_taken';
    const { items } = await listWorkflows(ctx.db, owner, { limit: MAX_WORKFLOWS_PER_OWNER, offset: 0 });
    return items.length >= MAX_WORKFLOWS_PER_OWNER ? 'limit_reached' : null;
  }
  if (!current) return 'workflow_deleted';
  return current.id === proposal.baseId && current.revision === proposal.baseRevision ? null : 'workflow_changed';
}

/**
 * Store what a person just approved, once: only the change bound to this approval, and only while the
 * workflow is still the one it was written against. Answers why an approved change was not stored;
 * such an approval is never marked used. Nothing happens for any other approval.
 */
export async function applyWorkflowApproval(
  ctx: GatewayContext,
  principal: Principal,
  approval: Approval,
): Promise<WorkflowBlock | null> {
  const name = proposedName(approval.connectionId);
  if (name === null) return null;
  const owner = principal.subject;
  const proposal = await getProposal(ctx.db, owner, name);
  if (proposal?.approvalId !== approval.id) {
    // Stored by another request meanwhile (used), or replaced before it could be.
    const now = await ctx.approvals.get(owner, approval.id);
    return now?.status === 'approved' ? 'workflow_changed' : null;
  }
  if (approval.status === 'denied') await dropProposal(ctx.db, owner, name, approval.id);
  if (approval.status !== 'approved') return null;
  const current = await getWorkflowByName(ctx.db, owner, name);
  // Another request may have stored exactly this change since the decision: that is success.
  const stored = current !== null && sameWorkflow(current, proposal);
  const unchanged = (current?.id ?? null) === proposal.baseId && (current?.revision ?? 0) === proposal.baseRevision;
  // What a person wrote stays theirs, so the next change to it waits for them too.
  const agentClientId = current && current.agentClientId === null ? null : proposal.clientId;
  const result: WorkflowWriteResult | null = stored
    ? null
    : unchanged
      ? await store(ctx, principal, proposal, current, proposal.clientId, agentClientId, {
          approvalId: approval.id,
          proposedBy: proposal.clientId,
        })
      : { ok: false, reason: current ? 'conflict' : 'not_found' };
  if (result && !result.ok) {
    await ctx.audit.record(principal, {
      action: 'gateway.workflow.propose',
      outcome: 'denied',
      detail: { approvalId: approval.id, reason: result.reason },
    });
    await dropProposal(ctx.db, owner, name, approval.id);
    return proposal.baseId === null && current ? 'name_taken' : BLOCK_OF[result.reason];
  }
  await ctx.approvals.consumeApproval(approval.id, owner, {
    connectionId: approval.connectionId,
    toolName: approval.toolName,
    fingerprint: approval.fingerprint,
    argsDigest: approval.argsDigest,
    requesterClientId: approval.requesterClientId,
  });
  await dropProposal(ctx.db, owner, name, approval.id);
  return null;
}

/**
 * What an approval page shows for a waiting workflow change, in place of a connection and a catalogued
 * tool; null for any other approval. `current` says whether the workflow is still at the revision the
 * change was written against, and `blocked` why approving it now would store nothing.
 */
export async function workflowApprovalView(ctx: GatewayContext, owner: string, approval: Approval) {
  const name = proposedName(approval.connectionId);
  if (name === null) return null;
  const block = approval.status === 'pending' ? await workflowBlock(ctx, owner, approval) : null;
  const base = Number(approval.fingerprint.slice(WORKFLOW_APPROVAL_PREFIX.length));
  const revision = (await getWorkflowByName(ctx.db, owner, name))?.revision ?? 0;
  return {
    connectionName: 'your saved workflows',
    blocked: block ? WORKFLOW_BLOCKS[block] : null,
    tool: {
      title: `Save workflow "${name}"`,
      description:
        'An agent asks to save this workflow, shown in full in the arguments. Approving stores it; nothing runs now, and every step is checked again when it runs.',
      risk: 'write',
      annotations: null,
      current: revision === base && (block === null || block === 'limit_reached'),
    },
  };
}

function waiting(ctx: GatewayContext, approvalId: string, reason: string, adds: string[]): CallToolResult {
  return jsonResult({
    status: 'waiting_for_owner',
    reason,
    ...(adds.length > 0 ? { adds } : {}),
    approvalId,
    approvalUrl: approvalPageUrl(ctx, approvalId),
    next: 'Give the user approvalUrl. The workflow is saved when they approve; you do not need to save it again. Check with mcp_list_workflows.',
  });
}

const REMEDIATION: Record<WorkflowRefusal['code'], string> = {
  invalid_name: 'Use a short name such as "weekly-report".',
  invalid_workflow: 'Correct the step or input the message names, then save again.',
  credential_in_definition: 'Leave the secret out: the connection authenticates itself.',
  invalid_target: 'Use a server from mcp_list_servers and a tool name from mcp_search_tools.',
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

/**
 * Agents often write `inputs` as the properties alone, such as `{"city": {"type": "string"}}`. That
 * means an object schema with those properties; anything else is left for the definition checks.
 */
function withInputSchema(input: unknown): unknown {
  if (!isObject(input) || !isObject(input.inputs)) return input;
  const { inputs } = input;
  const shorthand =
    typeof inputs.type !== 'string' && !('properties' in inputs) && Object.values(inputs).every(isObject);
  return shorthand ? { ...input, inputs: { type: 'object', properties: inputs } } : input;
}

/** Save `input`, a management API workflow body, for a person or their agent. */
export async function saveWorkflowFromChat(
  ctx: GatewayContext,
  principal: Principal,
  input: unknown,
): Promise<CallToolResult> {
  const owner = principal.subject;
  const action = 'gateway.workflow.save';
  const stopped = await refuseStopped(ctx, principal, { action });
  if (stopped) return stopped;
  const limited = await ctx.rateLimiter.checkAndConsume(rateLimitKey(principal), 'api_mutation');
  if (!limited.ok) {
    await auditRateLimited(ctx.audit, principal, action, limited);
    return toolError('rate_limited', rateLimitMessage(limited), undefined, { retryAfter: limited.retryAfter });
  }
  const denied = async (code: string, message: string, remediation: string): Promise<CallToolResult> => {
    await ctx.audit.record(principal, { action, outcome: 'denied', detail: { reason: code } });
    return toolError(code, message, remediation, { retryable: code === 'conflict' });
  };
  const body = validateBody(WorkflowBody, withInputSchema(input));
  if (!body.ok) return denied('invalid_workflow', body.message, REMEDIATION.invalid_workflow);
  const profile = await ctx.profiles.effective(owner);
  const checked = await checkWorkflow(ctx, owner, body.data, (connectionId, tool) =>
    profileAllowsTool(profile, connectionId, tool),
  );
  if (!checked.ok) return denied(checked.code, checked.message, REMEDIATION[checked.code]);
  await settle(ctx, principal, checked.name);
  const current = await getWorkflowByName(ctx.db, owner, checked.name);
  if (current && sameWorkflow(current, checked)) {
    return jsonResult({ status: 'unchanged', workflow: current.name, revision: current.revision });
  }
  const adds = current ? await widening(ctx, owner, current.definition, checked.definition) : [];
  const reason = !(await worksAutomatically(ctx, principal))
    ? 'review_mode'
    : current && current.agentClientId === null
      ? 'written_by_person'
      : adds.length > 0
        ? 'does_more'
        : null;
  if (reason === null) {
    const result = await store(ctx, principal, checked, current, principal.clientId, principal.clientId, {
      via: 'mcp',
    });
    if (!result.ok) {
      return denied(result.reason, FAILURES[result.reason], 'Read mcp_list_workflows, then save again.');
    }
    // A change still waiting under this name was written against the version just replaced.
    const earlier = await getProposal(ctx.db, owner, checked.name);
    if (earlier) {
      await ctx.approvals.withdraw(owner, earlier.clientId, [earlier.approvalId]);
      await dropProposal(ctx.db, owner, checked.name, earlier.approvalId);
    }
    return jsonResult({
      status: 'saved',
      workflow: result.workflow.name,
      revision: result.workflow.revision,
      next: 'Run it with mcp_run_workflow.',
    });
  }
  return propose(ctx, principal, checked, current, reason, adds);
}

/** Store an approved change that is still waiting, when the decision could not store it itself. */
async function settle(ctx: GatewayContext, principal: Principal, name: string): Promise<void> {
  const proposal = await getProposal(ctx.db, principal.subject, name);
  if (!proposal) return;
  const approval = await ctx.approvals.get(principal.subject, proposal.approvalId);
  if (approval) await applyWorkflowApproval(ctx, principal, approval);
}

async function propose(
  ctx: GatewayContext,
  principal: Principal,
  checked: CheckedDefinition,
  current: StoredWorkflow | null,
  reason: string,
  adds: string[],
): Promise<CallToolResult> {
  const owner = principal.subject;
  const action = 'gateway.workflow.propose';
  const { name, description, definition } = checked;
  const refuse = async (code: string, message: string, remediation: string): Promise<CallToolResult> => {
    await ctx.audit.record(principal, { action, outcome: 'denied', detail: { reason: code } });
    return toolError(code, message, remediation, { retryable: false });
  };
  if (!current) {
    const { items } = await listWorkflows(ctx.db, owner, { limit: MAX_WORKFLOWS_PER_OWNER, offset: 0 });
    if (items.length >= MAX_WORKFLOWS_PER_OWNER) {
      return refuse('limit_reached', FAILURES.limit_reached, 'Ask the user to delete a workflow they no longer use.');
    }
  }
  const earlier = await getProposal(ctx.db, owner, name);
  const shown = {
    saveWorkflow: name,
    ...(current ? { replacesRevision: current.revision } : {}),
    ...(adds.length > 0 ? { newInThisVersion: adds } : {}),
    workflow: { description, ...definition },
  };
  const digest = await argsDigest(shown);
  const pending = earlier ? await ctx.approvals.get(owner, earlier.approvalId) : null;
  const same =
    pending?.status === 'pending' &&
    pending.argsDigest === digest &&
    pending.requesterClientId === principal.clientId &&
    earlier?.baseId === (current?.id ?? null) &&
    earlier.baseRevision === (current?.revision ?? 0);
  if (same) return waiting(ctx, pending.id, reason, adds);
  const full = await pendingApprovalsFull(ctx.db, owner, principal.clientId, ctx.now());
  if (full) return refuse('limit_reached', full, 'Ask the user to answer the waiting requests first.');
  let sealed: string | undefined;
  try {
    sealed = await sealApprovalArguments(ctx, owner, shown, digest);
  } catch (error) {
    logFailure('gateway.workflow', 'seal_failed', error);
  }
  // Nobody is asked to approve what the page cannot show.
  if (sealed === undefined) {
    return refuse(
      'too_large_to_review',
      'The workflow is too large to show the owner for approval (16 KB)',
      'Split it into smaller workflows, or shorten its arguments and descriptions.',
    );
  }
  const approvalId = await ctx.approvals.requestApproval({
    owner,
    requesterClientId: principal.clientId,
    connectionId: `${WORKFLOW_APPROVAL_PREFIX}${name}`,
    toolName: APPROVAL_TOOL,
    fingerprint: `${WORKFLOW_APPROVAL_PREFIX}${current?.revision ?? 0}`,
    argsDigest: digest,
    argsSealed: sealed,
    ttlMs: HELD_CALL_TTL_MS,
  });
  await saveProposal(
    ctx.db,
    owner,
    {
      name,
      description,
      definition,
      baseId: current?.id ?? null,
      baseRevision: current?.revision ?? 0,
      clientId: principal.clientId,
      approvalId,
    },
    ctx.now(),
  );
  // Only one change waits under a name, so the request for the one it replaces can no longer be granted.
  if (earlier && earlier.approvalId !== approvalId) {
    await ctx.approvals.withdraw(owner, earlier.clientId, [earlier.approvalId]);
  }
  await ctx.audit.record(principal, {
    action,
    outcome: 'approval_required',
    ...(current ? { target: current.id } : {}),
    detail: { approvalId, reason },
  });
  return waiting(ctx, approvalId, reason, adds);
}
