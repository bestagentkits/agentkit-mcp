import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { hasScope, SCOPES } from '../../auth/scopes.js';
import type { Principal } from '../../auth/verifier.js';
import { jsonResult, toolError } from '../../tools/tool-results.js';
import { approvalPageUrl } from './approval-continuation.js';
import type { GatewayContext } from './context.js';
import { DISCOVERY_ANNOTATIONS, guarded } from './meta-shared.js';
import { MAX_WORKFLOWS_PER_OWNER } from './workflow-limits.js';
import { entrySteps, isGroup, WorkflowBody } from './workflow-model.js';
import { resumeWorkflow, runWorkflow } from './workflow-runner.js';
import { saveWorkflowFromChat } from './workflow-save.js';
import { listWorkflows, waitingProposals } from './workflow-store.js';

const RunInput = z
  .object({
    workflow: z.string().min(1).max(128).optional().describe('Name of a saved workflow from mcp_list_workflows'),
    inputs: z.record(z.string(), z.unknown()).default({}).describe('Inputs matching the workflow inputs schema'),
    runId: z.string().max(64).optional().describe('Resume: the runId a blocked run returned'),
    approvalId: z.string().max(64).optional().describe('Resume: the approvalId the blocked run returned'),
    idempotencyKey: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe('Names a new run, so a repeat never starts it twice'),
  })
  .strict();

/**
 * The workflow meta-tools (ADR 0030, ADR 0088), registered only with `GATEWAY_WORKFLOWS_ENABLED`:
 * `mcp_list_workflows` for a caller holding `mcp:discover`, and `mcp_run_workflow` and
 * `mcp_save_workflow` for one holding `mcp:invoke`. A service client gets no `mcp_save_workflow`: it
 * has no person to review what it writes. Deleting a workflow and reading its earlier definitions stay
 * with the management API.
 */
export function registerWorkflowTools(
  server: McpServer,
  principal: Principal | undefined,
  load: () => Promise<GatewayContext>,
): void {
  if (!principal) return;
  const owner = principal.subject;
  if (hasScope(principal, SCOPES.mcpDiscover)) {
    server.registerTool(
      'mcp_list_workflows',
      {
        title: 'List saved workflows',
        description:
          'List your saved gateway workflows: name, description, inputs schema and the server and tool each step calls. Run one with mcp_run_workflow.',
        inputSchema: z.object({}).strict(),
        annotations: DISCOVERY_ANNOTATIONS,
      },
      () =>
        guarded(async () => {
          const ctx = await load();
          const { items } = await listWorkflows(ctx.db, owner, { limit: MAX_WORKFLOWS_PER_OWNER, offset: 0 });
          const waiting = await waitingProposals(ctx.db, owner, ctx.now());
          return jsonResult({
            ...(waiting.length > 0
              ? {
                  waitingForOwner: waiting.map(({ name, approvalId }) => ({
                    name,
                    approvalUrl: approvalPageUrl(ctx, approvalId),
                  })),
                }
              : {}),
            workflows: items.map((workflow) => ({
              name: workflow.name,
              description: workflow.description,
              revision: workflow.revision,
              inputs: workflow.definition.inputs,
              steps: workflow.definition.steps.map((entry) => {
                const steps = entrySteps(entry).map((step) => ({
                  id: step.id,
                  server: step.server ?? null,
                  connectionId: step.connectionId ?? null,
                  tool: step.tool,
                  conditional: step.when !== undefined,
                }));
                return isGroup(entry) ? { parallel: steps } : steps[0];
              }),
            })),
          });
        }),
    );
  }
  if (hasScope(principal, SCOPES.mcpInvoke) && principal.kind !== 'service') {
    server.registerTool(
      'mcp_save_workflow',
      {
        title: 'Save a workflow',
        description:
          'Save a repeatable task under a name (new, or replacing it) for mcp_run_workflow. ' +
          'steps: [{id, server, tool, arguments}]; an argument may be {"$ref": "inputs.<name>"} or {"$ref": "steps.<id>.structuredContent"}.\n\n' +
          'status "saved": it can run now. status "waiting_for_owner": give the user approvalUrl; it is saved when they approve. ' +
          'That happens with review on, and when a replacement could do more than the current version. ' +
          'Saving runs nothing, and each step passes the normal policy when run. Never put a key or password in a step.',
        inputSchema: WorkflowBody,
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      },
      (input) => guarded(async () => saveWorkflowFromChat(await load(), principal, input)),
    );
  }
  if (hasScope(principal, SCOPES.mcpInvoke)) {
    server.registerTool(
      'mcp_run_workflow',
      {
        title: 'Run a saved workflow',
        description:
          'Run one of your saved workflows: {workflow, inputs}. Each step is a governed tool call (policy, approvals, rate limits, argument checks). ' +
          'If the result has status "blocked", ask a human to approve at approvalUrl, then call again with {runId, approvalId} to continue. ' +
          'If the result has status "running", the run goes on without you: get its result with mcp_get_call_result. ' +
          'If status is "failed" with outcomeUnknown, check whether the failed step took effect before running again.',
        inputSchema: RunInput,
        annotations: { readOnlyHint: false, openWorldHint: true },
      },
      (input, request) =>
        guarded(async () => {
          const resume = input.runId !== undefined || input.approvalId !== undefined;
          if (resume) {
            if (
              input.runId === undefined ||
              input.approvalId === undefined ||
              input.workflow !== undefined ||
              input.idempotencyKey !== undefined
            ) {
              return toolError(
                'invalid_arguments',
                'A resume takes runId and approvalId, and nothing else',
                'Pass exactly the runId and approvalId a blocked run returned.',
              );
            }
            return resumeWorkflow(await load(), principal, request, {
              runId: input.runId,
              approvalId: input.approvalId,
            });
          }
          if (input.workflow === undefined) {
            return toolError(
              'invalid_arguments',
              'Name the workflow to run',
              'List workflows with mcp_list_workflows.',
            );
          }
          return runWorkflow(await load(), principal, request, {
            workflow: input.workflow,
            inputs: input.inputs,
            idempotencyKey: input.idempotencyKey,
          });
        }),
    );
  }
}
