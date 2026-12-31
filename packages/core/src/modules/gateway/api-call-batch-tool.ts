import type { CallToolResult, McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { EnvironmentControl, PageControl, ProjectionControl } from '../../apivault/call-controls.js';
import type { Principal } from '../../auth/verifier.js';
import { type ErrorEnvelope, envelopeOf } from '../../tools/error-envelope.js';
import { jsonResult, toolError } from '../../tools/tool-results.js';
import { openChain } from './call-chain.js';
import type { GatewayContext } from './context.js';
import { invokeTool, isUpstreamAnswer } from './invoke-tool.js';
import {
  BATCH_DATABASE_APPROVED_ITEM_QUERIES,
  BATCH_DATABASE_ITEM_QUERIES,
  BATCH_ITEM_QUERIES,
  CALL_WAIT_MS,
} from './limits.js';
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

/** Most calls in one batch, whatever the deployment's budget. */
export const MAX_BATCH_CALLS = 10;

export { BATCH_ITEM_QUERIES };
export const BATCH_APPROVED_ITEM_QUERIES = 19;
/** Most D1 queries one item adds while it waits for room in the rate limit: a few more tries, 3 at most each. */
export const BATCH_WAIT_QUERIES = 12;

/** The worst-case D1 cost of `calls`, charged before any item runs. */
export function batchQueryCost(calls: readonly { approvalId?: string | undefined }[]): number {
  return calls.reduce(
    (sum, call) => sum + (call.approvalId === undefined ? BATCH_ITEM_QUERIES : BATCH_APPROVED_ITEM_QUERIES),
    0,
  );
}

/** Most items without an `approvalId` that fit `queryBudget` (at least one, at most {@link MAX_BATCH_CALLS}). */
export function batchCallLimit(queryBudget: number): number {
  return Math.max(1, Math.min(MAX_BATCH_CALLS, Math.floor(queryBudget / BATCH_ITEM_QUERIES)));
}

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
    calls: z.array(BatchItem).min(1).max(MAX_BATCH_CALLS).describe('Items take the fields of mcp_call_tool'),
    stopOnError: z.boolean().optional().describe('Skip the rest after a failure\n\nDefault: run them all.'),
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
          message:
            structured.running === true
              ? 'A person approved this call and the gateway is running it now. Send it again with this approvalId in a few seconds for its answer.'
              : 'A person must approve this exact call at approvalUrl; then send it again with this approvalId.',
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

/**
 * `queryBudget` is the D1 queries one request may spend on its items: the deployment's
 * per-invocation budget (`SCHEDULED_RUN_BUDGET`: 45 on Workers Free, 900 on Workers Paid). A batch
 * whose worst-case cost ({@link batchQueryCost}) exceeds it is refused before any item runs, so a
 * batch never fails partway on the platform's query limit with its earlier items committed.
 */
export function registerCallBatchTool(
  server: McpServer,
  principal: Principal,
  load: () => Promise<GatewayContext>,
  queryBudget: number,
): void {
  const limit = batchCallLimit(queryBudget);
  server.registerTool(
    'api_call_batch',
    {
      title: 'Call several tools in one request',
      description:
        `Run up to ${limit} mcp_call_tool calls in order; each is checked, approved and answered on its own.\n\n` +
        'A database read works here and is stored nowhere. Each item is a REST operation or MCP tool call exactly like its own mcp_call_tool: each is rate limited, checked against policy and approved on its own, and each answers its own result or error {code, message, remediation, retryable}. ' +
        'An item that needs approval answers status approval_required with its own approvalId and approvalUrl: ask a person to approve it, then send that item again (alone or in a later batch) with its approvalId. ' +
        'An approval never covers another item. stopOnError skips the rest after the first item that does not succeed; a skipped item is not retryable as part of the same batch, since sending the batch again re-runs the items before it: send only the skipped items again. ' +
        `Each item costs this gateway up to ${BATCH_ITEM_QUERIES} database queries (${BATCH_APPROVED_ITEM_QUERIES} with an approvalId) out of ${queryBudget} per request; a batch that could cost more is refused before any item runs, so split it.`,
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
        const cost = batchQueryCost(input.calls);
        if (cost > queryBudget) {
          return toolError(
            'invalid_request',
            `This batch could cost ${cost} database queries; this gateway allows ${queryBudget} per request (up to ${BATCH_ITEM_QUERIES} per item, ${BATCH_APPROVED_ITEM_QUERIES} with an approvalId)`,
            `Send at most ${limit} items without an approvalId per batch, fewer with approvals, and split the rest into later batches.`,
          );
        }
        const ctx = await load();
        // A database read costs a few queries more than the other items are charged for.
        let spare = queryBudget - cost;
        // The items share one wait for the rate limit, and wait only when the queries that adds still fit.
        const waits = cost + input.calls.length * BATCH_WAIT_QUERIES <= queryBudget;
        const patienceEnds = ctx.now() + (waits ? (ctx.callWaitMs ?? CALL_WAIT_MS) : 0);
        const items: ItemResult[] = [];
        let stopped = false;
        // Every item shares the batch's trace id and nests under its span (ADR 0046).
        const chain = openChain(request, 'batch', crypto.randomUUID(), { 'gateway.batch.items': input.calls.length });
        try {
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
                      remediation:
                        'Send only the skipped items again once the failed item is resolved; sending the whole batch again re-runs the items before it, which may already have written.',
                      retryable: false,
                    }
                  : {
                      code: 'cancelled',
                      message: 'The request was cancelled before this item ran',
                      remediation:
                        'Send only the items that did not run again; sending the whole batch again re-runs the items before them.',
                      retryable: false,
                    },
              });
              continue;
            }
            // Each item sees the caller's signal but none of its continuation state, input responses,
            // client capabilities or progress channel: an item is always its own plain call.
            const result = await invokeTool(
              { ...ctx, callWaitMs: Math.max(0, patienceEnds - ctx.now()) },
              principal,
              { ...invoke, rest: { environment, projection, page } },
              stepRequest(chain.request, request.mcpReq.signal),
              {
                batchItem: true,
                databaseRoom: () => {
                  const extra =
                    call.approvalId === undefined
                      ? BATCH_DATABASE_ITEM_QUERIES - BATCH_ITEM_QUERIES
                      : BATCH_DATABASE_APPROVED_ITEM_QUERIES - BATCH_APPROVED_ITEM_QUERIES;
                  if (extra > spare) return false;
                  spare -= extra;
                  return true;
                },
              },
            );
            const item = itemOf(index, call, result);
            items.push(item);
            if (input.stopOnError && item.status !== 'ok') stopped = true;
          }
        } catch (error) {
          // A thrown item still closes the batch span with an outcome.
          chain.end('error', 'error');
          throw error;
        }
        const count = (status: ItemStatus) => items.filter((item) => item.status === status).length;
        chain.end(count('error') > 0 ? 'error' : 'ok');
        return jsonResult({
          items,
          summary: {
            total: items.length,
            ok: count('ok'),
            error: count('error'),
            approvalRequired: count('approval_required'),
            skipped: count('skipped'),
          },
          // The ids that find every item's history rows and records (observability_get_api_chain).
          batch: { id: chain.chain.id, traceId: chain.chain.traceId },
        });
      }),
  );
}
