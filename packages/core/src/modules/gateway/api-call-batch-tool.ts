import type { CallToolResult, McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { EnvironmentControl, PageControl, ProjectionControl } from '../../apivault/call-controls.js';
import type { Principal } from '../../auth/verifier.js';
import { type ErrorEnvelope, envelopeOf } from '../../tools/error-envelope.js';
import { jsonResult, toolError } from '../../tools/tool-results.js';
import type { GatewayContext } from './context.js';
import { invokeTool, isUpstreamAnswer } from './invoke-tool.js';
import { guarded, ServerRef, ToolRef } from './meta-shared.js';
import { stepRequest } from './workflow-runner.js';

/**
 * `api_call_batch`: up to {@link MAX_BATCH_CALLS} tool calls in one request, for a caller holding
 * `mcp:invoke` (with `API_VAULT_ENABLED`). The batch is only a transport: each item runs, in order,
 * through the one governed call path ({@link invokeTool}) exactly as if it were its own
 * `mcp_call_tool`, so every item is charged to the per-owner call limit, resolved against the
 * caller's profile and discover policy, checked against its fingerprint, decided by `invoke`
 * policy (environment rules included), validated, and audited (with its history row) on its own.
 *
 * No approval crosses items. An approval binds one exact call (connection, tool, fingerprint in
 * its environment, digest of arguments and controls) and is consumed once, so an `approvalId` on
 * one item can never cover another, and two items naming the same approval are refused before
 * anything runs. An item that needs a person's decision answers `approval_required` with its own
 * approval, and the batch never waits: each item's request carries no continuation state and no
 * client capabilities, so no item ever uses the in-band approval flow or another item's state.
 * Every item keeps its own structured result or error envelope.
 */

/**
 * Most calls in one batch. Each REST read costs about 14 D1 queries and up to four upstream
 * requests, so ten reads fit the Workers Paid per-invocation budgets with room to spare; on the
 * Workers Free plan (50 queries per invocation) keep batches to three reads.
 */
export const MAX_BATCH_CALLS = 10;

const BatchItem = z
  .object({
    server: ServerRef,
    tool: ToolRef,
    arguments: z.record(z.string(), z.unknown()).default({}).describe('Arguments matching the tool input schema'),
    fingerprint: z.string().max(80).optional().describe('Refuse this item if the tool changed since you inspected it'),
    approvalId: z
      .string()
      .max(64)
      .optional()
      .describe("This item's own approval, from an earlier approval_required answer for exactly this call"),
    environment: EnvironmentControl.optional(),
    projection: ProjectionControl.optional(),
    page: PageControl.optional(),
  })
  .strict();

export const BatchInput = z
  .object({
    calls: z.array(BatchItem).min(1).max(MAX_BATCH_CALLS),
    stopOnError: z
      .boolean()
      .optional()
      .describe('Skip the remaining items after the first item that does not succeed (default: run them all)'),
  })
  .strict();

type ItemStatus = 'ok' | 'error' | 'approval_required' | 'skipped';

interface ItemResult {
  index: number;
  server: string;
  tool: string;
  status: ItemStatus;
  result?: unknown;
  approvalId?: string;
  approvalUrl?: string;
  error?: ErrorEnvelope;
}

/** One item's answer, read from the result {@link invokeTool} gave it. */
function itemOf(index: number, call: { server: string; tool: string }, result: CallToolResult): ItemResult {
  const base = { index, server: call.server, tool: call.tool };
  const structured = result.structuredContent as Record<string, unknown> | undefined;
  if (!result.isError) {
    if (structured?.status === 'approval_required' && typeof structured.approvalId === 'string') {
      return {
        ...base,
        status: 'approval_required',
        approvalId: structured.approvalId,
        ...(typeof structured.approvalUrl === 'string' ? { approvalUrl: structured.approvalUrl } : {}),
        error: {
          code: 'approval_required',
          message: 'A person must approve this exact call at approvalUrl; then send it again with this approvalId.',
          retryable: false,
        },
      };
    }
    return { ...base, status: 'ok', result: structured ?? { content: result.content } };
  }
  // An upstream's own error answer is its content, never a gateway code.
  if (isUpstreamAnswer(result)) {
    return {
      ...base,
      status: 'error',
      result: structured ?? { content: result.content },
      error: { code: 'tool_error', message: 'The tool answered with an error', retryable: false },
    };
  }
  const text = result.content?.find((item) => item.type === 'text');
  let parsed: unknown = null;
  if (text?.type === 'text') {
    try {
      parsed = JSON.parse(text.text);
    } catch {
      parsed = null;
    }
  }
  return {
    ...base,
    status: 'error',
    error: envelopeOf(parsed) ?? { code: 'internal_error', message: 'The call failed', retryable: false },
  };
}

export function registerCallBatchTool(
  server: McpServer,
  principal: Principal,
  load: () => Promise<GatewayContext>,
): void {
  server.registerTool(
    'api_call_batch',
    {
      title: 'Call several tools in one request',
      description:
        `Run up to ${MAX_BATCH_CALLS} tool calls (REST operations or MCP tools) in order, each exactly like its own mcp_call_tool: ` +
        'each is rate limited, checked against policy and approved on its own, and each answers its own result or error {code, message, remediation, retryable}. ' +
        'An item that needs approval answers status approval_required with its own approvalId and approvalUrl: ask a person to approve it, then send that item again (alone or in a later batch) with its approvalId. ' +
        'An approval never covers another item. stopOnError skips the rest after the first item that does not succeed.',
      inputSchema: BatchInput,
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
    (input, request) =>
      guarded(async () => {
        const approvals = input.calls.flatMap((call) => (call.approvalId === undefined ? [] : [call.approvalId]));
        if (new Set(approvals).size !== approvals.length) {
          return toolError(
            'invalid_request',
            'Two items name the same approvalId; an approval covers exactly one call',
            'Give each approved item its own approvalId, or send the other items without one.',
          );
        }
        const ctx = await load();
        const items: ItemResult[] = [];
        let stopped = false;
        for (const [index, call] of input.calls.entries()) {
          const { environment, projection, page, ...invoke } = call;
          if (stopped || request.mcpReq.signal.aborted) {
            items.push({
              index,
              server: call.server,
              tool: call.tool,
              status: 'skipped',
              error: stopped
                ? {
                    code: 'skipped',
                    message: 'Not run: an earlier item did not succeed (stopOnError)',
                    retryable: true,
                  }
                : { code: 'cancelled', message: 'The request was cancelled before this item ran', retryable: true },
            });
            continue;
          }
          // Each item sees the caller's signal but none of its continuation state, input responses,
          // client capabilities or progress channel: an item is always its own plain call.
          const result = await invokeTool(
            ctx,
            principal,
            { ...invoke, rest: { environment, projection, page } },
            stepRequest(request, request.mcpReq.signal),
          );
          const item = itemOf(index, call, result);
          items.push(item);
          if (input.stopOnError && item.status !== 'ok') stopped = true;
        }
        const count = (status: ItemStatus) => items.filter((item) => item.status === status).length;
        return jsonResult({
          items,
          summary: {
            total: items.length,
            ok: count('ok'),
            error: count('error'),
            approvalRequired: count('approval_required'),
            skipped: count('skipped'),
          },
        });
      }),
  );
}
