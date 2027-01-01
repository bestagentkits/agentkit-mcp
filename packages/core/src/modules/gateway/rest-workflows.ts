import type { Hono } from 'hono';
import * as z from 'zod/v4';
import { durableCommit } from '../../audit/audit.js';
import { type ApiContext, type ApiEnv, apiError, pageParams, readBody } from './rest-helpers.js';
import { MAX_WORKFLOWS_PER_OWNER } from './workflow-limits.js';
import { type CheckedDefinition, WorkflowBody, WorkflowReplaceBody, type WorkflowStep } from './workflow-model.js';
import { checkWorkflow } from './workflow-save.js';
import { skillName, workflowSkill } from './workflow-skill.js';
import {
  createWorkflow,
  deleteWorkflow,
  getRun,
  getWorkflow,
  listRevisions,
  listRuns,
  listWorkflows,
  type RunStep,
  replaceWorkflow,
  type StoredWorkflow,
  type WorkflowRun,
  type WorkflowWriteResult,
} from './workflow-store.js';

const timestamp = () => z.number().int().describe('Unix time in milliseconds');

/** A saved workflow as its owner reads it. */
export const WorkflowView = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  revision: z.number().int().describe('Raised by every replacement; send it back to refuse a change on a stale read'),
  inputs: z.record(z.string(), z.unknown()).describe('JSON Schema of the run inputs'),
  steps: z.array(z.unknown()).describe('Steps and parallel groups, as saved'),
  deadlineMs: z.number().int().nullable(),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});
export const WorkflowList = z.object({
  items: z.array(WorkflowView),
  nextOffset: z.number().int().nullable().describe('Offset of the next page, or null on the last page'),
});
export const WorkflowEnvelope = z.object({ workflow: WorkflowView });
export const WorkflowRevisionList = z.object({
  items: z.array(
    z.object({
      revision: z.number().int(),
      name: z.string(),
      description: z.string(),
      inputs: z.record(z.string(), z.unknown()),
      steps: z.array(z.unknown()),
      deadlineMs: z.number().int().nullable(),
      savedAt: timestamp(),
      replacedAt: timestamp(),
      replacedByClientId: z.string().describe('The client whose change replaced this definition'),
    }),
  ),
  nextOffset: z.number().int().nullable().describe('Offset of the next page, or null on the last page'),
});
export const WorkflowSkillExport = z.object({
  name: z.string().describe('Skill name (Agent Skills format) derived from the workflow name'),
  skill: z.string().describe('SKILL.md text describing the workflow for agents; never holds a credential'),
});

const STEP_STATUSES = ['completed', 'skipped', 'denied', 'failed', 'blocked', 'timeout'] as const;
const RUN_STATUSES = ['running', 'completed', 'blocked', 'failed'] as const;

/** One run, redacted: statuses, codes and timing, never inputs or outputs. */
export const WorkflowRunView = z.object({
  id: z.string(),
  workflowId: z.string(),
  workflowRevision: z.number().int(),
  status: z.enum(RUN_STATUSES),
  errorCode: z.string().nullable(),
  failedStep: z.string().nullable(),
  outcomeUnknown: z
    .boolean()
    .describe('The failed step may have taken effect although no result came back; check it before running again'),
  resumable: z.boolean().describe('Blocked and still inside its resume window'),
  resumeExpiresAt: timestamp().nullable(),
  startedAt: timestamp(),
  finishedAt: timestamp().nullable(),
});
/** One step of a run, redacted: never argument or result values. */
export const WorkflowRunStepView = z.object({
  stepId: z.string(),
  position: z.number().int(),
  server: z.string().describe('The connection name or id the step names'),
  tool: z.string(),
  status: z.enum(STEP_STATUSES),
  errorCode: z.string().nullable(),
  outcomeUnknown: z.boolean(),
  attempts: z.number().int(),
  durationMs: z.number().int(),
  fingerprint: z.string().nullable().describe('The tool definition the step called'),
  argsDigest: z.string().nullable().describe('`sha256:` digest of the canonical JSON arguments'),
  invocationId: z.string().nullable().describe('Correlates the step with its `gateway.tool.invoke` audit rows'),
  approvalId: z.string().nullable(),
  finishedAt: timestamp(),
});
export const WorkflowRunList = z.object({
  items: z.array(WorkflowRunView),
  nextOffset: z.number().int().nullable().describe('Offset of the next page, or null on the last page'),
});
export const WorkflowRunDetail = z.object({ run: WorkflowRunView, steps: z.array(WorkflowRunStepView) });

export const WORKFLOW_WRITE_FAILURES = {
  not_found: [404, 'No such workflow'],
  name_taken: [409, 'Another of your workflows already has this name'],
  limit_reached: [409, `You already have ${MAX_WORKFLOWS_PER_OWNER} workflows, the most allowed; delete one first`],
  conflict: [409, 'The workflow changed since that revision; read it again and retry'],
} as const;

export function workflowView(workflow: StoredWorkflow): z.infer<typeof WorkflowView> {
  return {
    id: workflow.id,
    name: workflow.name,
    description: workflow.description,
    revision: workflow.revision,
    inputs: workflow.definition.inputs,
    steps: workflow.definition.steps,
    deadlineMs: workflow.definition.deadlineMs ?? null,
    createdAt: workflow.createdAt,
    updatedAt: workflow.updatedAt,
  };
}

export function runView(run: WorkflowRun, now: number): z.infer<typeof WorkflowRunView> {
  return {
    id: run.id,
    workflowId: run.workflowId,
    workflowRevision: run.workflowRevision,
    status: run.status,
    errorCode: run.errorCode,
    failedStep: run.failedStep,
    outcomeUnknown: run.outcomeUnknown,
    resumable: run.status === 'blocked' && run.resumeExpiresAt !== null && run.resumeExpiresAt > now,
    resumeExpiresAt: run.resumeExpiresAt,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
  };
}

export function runStepView(step: RunStep): z.infer<typeof WorkflowRunStepView> {
  return { ...step };
}

/** {@link checkWorkflow} for the caller; answers the 400 to send when the definition is refused. */
async function checkBody(c: ApiContext, body: z.infer<typeof WorkflowBody>): Promise<CheckedDefinition | Response> {
  const { gateway, principal } = c.var;
  const checked = await checkWorkflow(gateway, principal.subject, body);
  return checked.ok ? checked : apiError(c, 400, checked.code, checked.message);
}

/** Answer a store write: the workflow, or the matching refusal (audited when a cap or race refused it). */
async function answerWrite(
  c: ApiContext,
  action: string,
  result: WorkflowWriteResult,
  status: 200 | 201,
  target?: string,
): Promise<Response> {
  if (!result.ok) {
    if (result.reason !== 'not_found') {
      await c.var.gateway.audit.record(c.var.principal, {
        action,
        outcome: 'denied',
        ...(target !== undefined ? { target } : {}),
        detail: { reason: result.reason },
      });
    }
    const [code, message] = WORKFLOW_WRITE_FAILURES[result.reason];
    return apiError(c, code, result.reason, message);
  }
  return c.json({ workflow: workflowView(result.workflow) }, status);
}

/**
 * Saved workflow routes (ADR 0030), mounted behind the `mcp:manage` gate only with
 * `GATEWAY_WORKFLOWS_ENABLED`. Owner-scoped; changes need a token without `mcp:invoke` (the shared
 * separation of duties and management rate limits apply) and commit with their audit record. Runs
 * are started over MCP (`mcp_run_workflow`), never here: a management token cannot invoke tools.
 */
export function registerWorkflowRoutes(api: Hono<ApiEnv>): void {
  api.get('/workflows', async (c) => {
    const page = pageParams(c);
    if (page instanceof Response) return page;
    const listed = await listWorkflows(c.var.gateway.db, c.var.principal.subject, page);
    return c.json({ items: listed.items.map(workflowView), nextOffset: listed.nextOffset });
  });

  api.get('/workflows/:id', async (c) => {
    const workflow = await getWorkflow(c.var.gateway.db, c.var.principal.subject, c.req.param('id'));
    return workflow ? c.json({ workflow: workflowView(workflow) }) : apiError(c, 404, 'not_found', 'No such workflow');
  });

  api.post('/workflows', async (c) => {
    const body = await readBody(c, WorkflowBody);
    if (body instanceof Response) return body;
    const checked = await checkBody(c, body);
    if (checked instanceof Response) return checked;
    const { gateway, principal } = c.var;
    const result = await createWorkflow(
      gateway.db,
      principal.subject,
      checked,
      gateway.now(),
      durableCommit(gateway.db, gateway.audit, principal, { action: 'gateway.workflow.add', outcome: 'success' }),
    );
    return answerWrite(c, 'gateway.workflow.add', result, 201);
  });

  api.put('/workflows/:id', async (c) => {
    const id = c.req.param('id');
    const body = await readBody(c, WorkflowReplaceBody);
    if (body instanceof Response) return body;
    const { revision, ...fields } = body;
    const { gateway, principal } = c.var;
    if (!(await getWorkflow(gateway.db, principal.subject, id)))
      return apiError(c, 404, 'not_found', 'No such workflow');
    const checked = await checkBody(c, fields);
    if (checked instanceof Response) return checked;
    const result = await replaceWorkflow(
      gateway.db,
      principal.subject,
      id,
      checked,
      revision,
      gateway.now(),
      principal.clientId,
      durableCommit(gateway.db, gateway.audit, principal, {
        action: 'gateway.workflow.update',
        outcome: 'success',
        target: id,
      }),
    );
    return answerWrite(c, 'gateway.workflow.update', result, 200, id);
  });

  api.delete('/workflows/:id', async (c) => {
    const id = c.req.param('id');
    const { gateway, principal } = c.var;
    const removed = await deleteWorkflow(
      gateway.db,
      principal.subject,
      id,
      durableCommit(gateway.db, gateway.audit, principal, {
        action: 'gateway.workflow.remove',
        outcome: 'success',
        target: id,
      }),
    );
    return removed ? c.body(null, 204) : apiError(c, 404, 'not_found', 'No such workflow');
  });

  // Earlier definitions, so the owner sees what a change replaced; restore one with PUT.
  api.get('/workflows/:id/revisions', async (c) => {
    const page = pageParams(c);
    if (page instanceof Response) return page;
    const { gateway, principal } = c.var;
    const id = c.req.param('id');
    if (!(await getWorkflow(gateway.db, principal.subject, id)))
      return apiError(c, 404, 'not_found', 'No such workflow');
    const listed = await listRevisions(gateway.db, principal.subject, id, page);
    return c.json({
      items: listed.items.map(({ definition, ...revision }) => ({
        ...revision,
        inputs: definition.inputs,
        steps: definition.steps,
        deadlineMs: definition.deadlineMs ?? null,
      })),
      nextOffset: listed.nextOffset,
    });
  });

  api.get('/workflows/:id/skill', async (c) => {
    const { gateway, principal } = c.var;
    const workflow = await getWorkflow(gateway.db, principal.subject, c.req.param('id'));
    if (!workflow) return apiError(c, 404, 'not_found', 'No such workflow');
    // Connection names only: a step that names a connection by id is shown with its current name.
    const names = new Map((await gateway.connections.list(principal.subject)).map((conn) => [conn.id, conn.name]));
    const serverName = (step: WorkflowStep) =>
      step.server ?? names.get(step.connectionId ?? '') ?? `connection ${step.connectionId ?? ''}`;
    return c.json({ name: skillName(workflow.name), skill: workflowSkill(workflow, serverName) });
  });

  api.get('/workflows/:id/runs', async (c) => {
    const page = pageParams(c);
    if (page instanceof Response) return page;
    const { gateway, principal } = c.var;
    const id = c.req.param('id');
    if (!(await getWorkflow(gateway.db, principal.subject, id)))
      return apiError(c, 404, 'not_found', 'No such workflow');
    const listed = await listRuns(gateway.db, principal.subject, id, page);
    const now = gateway.now();
    return c.json({ items: listed.items.map((run) => runView(run, now)), nextOffset: listed.nextOffset });
  });

  api.get('/workflows/:id/runs/:runId', async (c) => {
    const { gateway, principal } = c.var;
    const found = await getRun(gateway.db, principal.subject, c.req.param('runId'));
    if (!found || found.run.workflowId !== c.req.param('id')) return apiError(c, 404, 'not_found', 'No such run');
    return c.json({ run: runView(found.run, gateway.now()), steps: found.steps.map(runStepView) });
  });
}
