import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { hasScope, SCOPES } from '../../auth/scopes.js';
import type { Principal } from '../../auth/verifier.js';
import { jsonResult, toolError } from '../../tools/tool-results.js';
import type { GatewayContext } from './context.js';
import { DISCOVERY_ANNOTATIONS, guarded } from './meta-shared.js';
import { MAX_WORKFLOWS_PER_OWNER } from './workflow-limits.js';
import { entrySteps, isGroup } from './workflow-model.js';
import { resumeWorkflow, runWorkflow } from './workflow-runner.js';
import { listWorkflows } from './workflow-store.js';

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
 * The workflow meta-tools (ADR 0030), registered only with `GATEWAY_WORKFLOWS_ENABLED`:
 * `mcp_list_workflows` for a caller holding `mcp:discover` and `mcp_run_workflow` for one holding
 * `mcp:invoke`. Definitions are managed only through the management API (`mcp:manage` without
 * `mcp:invoke`), so an agent can run the workflows a person saved but never write one.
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
          return jsonResult({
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
