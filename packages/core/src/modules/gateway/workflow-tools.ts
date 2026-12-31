import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { hasScope, SCOPES } from '../../auth/scopes.js';
import type { Principal } from '../../auth/verifier.js';
import { jsonResult, toolError } from '../../tools/tool-results.js';
import { approvalPageUrl } from './approval-continuation.js';
import { canSaveWorkflow } from './chat-tools.js';
import type { GatewayContext } from './context.js';
import { DISCOVERY_ANNOTATIONS, guarded } from './meta-shared.js';
import { MAX_WORKFLOWS_PER_OWNER } from './workflow-limits.js';
import { entrySteps, isGroup } from './workflow-model.js';
import { resumeWorkflow, runWorkflow } from './workflow-runner.js';
import { saveWorkflowFromChat } from './workflow-save.js';
import { listWorkflows, waitingProposals } from './workflow-store.js';

const RunInput = z
  .object({
    workflow: z.string().min(1).max(128).optional(),
    inputs: z.record(z.string(), z.unknown()).default({}),
    runId: z.string().max(64).optional(),
    approvalId: z.string().max(64).optional(),
    idempotencyKey: z.string().min(1).max(200).optional(),
  })
  .strict();

/**
 * The listed shape of `mcp_save_workflow`, kept small for the tool list (ADR 0047). The handler checks
 * the whole management API body (`WorkflowBody`).
 */
const SaveWorkflowInput = z
  .object({
    name: z.string().max(128),
    description: z.string().optional(),
    inputs: z.record(z.string(), z.unknown()).optional(),
    steps: z.array(z.record(z.string(), z.unknown())),
    deadlineMs: z.number().int().optional(),
  })
  .strict();

/**
 * The workflow meta-tools (ADR 0030, ADR 0088), registered only with `GATEWAY_WORKFLOWS_ENABLED`:
 * `mcp_list_workflows` for a caller holding `mcp:discover`, and `mcp_run_workflow` and
 * `mcp_save_workflow` for one holding `mcp:invoke`. A service or organization client gets no
 * `mcp_save_workflow`: what it writes is never runnable. Deleting a workflow and reading its earlier definitions stay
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
          'List saved workflows.\n\nName, description, inputs schema and the server and tool each step calls. Run one with mcp_run_workflow.',
        inputSchema: z.object({}).strict(),
        annotations: DISCOVERY_ANNOTATIONS,
      },
      () =>
        guarded(async () => {
          const ctx = await load();
          const { items } = await listWorkflows(ctx.db, owner, { limit: MAX_WORKFLOWS_PER_OWNER, offset: 0 });
          const waiting = await waitingProposals(ctx.db, owner, ctx.now());
          return jsonResult({
            ...(items.length === 0 && waiting.length === 0 && canSaveWorkflow(ctx.config, principal)
              ? { next: 'None saved yet. Save steps to rerun with mcp_save_workflow.' }
              : {}),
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
  // Registered only with the workflows flag on (see the module), so the scope and the kind decide.
  if (hasScope(principal, SCOPES.mcpInvoke) && (principal.kind === 'user' || principal.kind === 'delegated')) {
    server.registerTool(
      'mcp_save_workflow',
      {
        title: 'Save a workflow',
        description: 'Save steps [{id,server,tool,arguments}] to rerun; values may be {"$ref":"inputs.q"}.',
        inputSchema: SaveWorkflowInput,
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
          'Run a saved workflow. If blocked, give the user approvalUrl, then call with runId and approvalId.\n\n' +
          'Start it with {workflow, inputs}: workflow is a name from mcp_list_workflows and inputs match its inputs schema; idempotencyKey names a new run, so a repeat never starts it twice. ' +
          'Each step is a governed tool call (policy, approvals, rate limits, argument checks). ' +
          'If the result has status "blocked", ask a human to approve at approvalUrl, then call again with only {runId, approvalId}, both from that result, to continue. ' +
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
