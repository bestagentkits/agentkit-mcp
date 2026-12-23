import type { CallToolResult, ServerContext } from '@modelcontextprotocol/server';
import { logFailure } from '../../observability/log-line.js';
import type { Approval, ContinuationOutcome } from '../../policy/approvals.js';
import { envelopeOf } from '../../tools/error-envelope.js';
import type { GatewayContext } from './context.js';
import { lostResult, openHeldCall, sealKeptResult } from './held-call.js';
import { invokeTool, isUpstreamAnswer } from './invoke-tool.js';

/**
 * How long a decision waits for the approved call before it is answered. Most calls finish within it,
 * so the person sees the result; a longer one goes on after the answer.
 */
export const DECISION_WAIT_MS = 4_000;
/** Longest one approved call may take; within the time a Worker may outlive its response. */
const RUN_TIMEOUT_MS = 30_000;

/** The request an approved call runs under: no caller is connected, so nothing is asked or notified. */
function detachedRequest(signal: AbortSignal): ServerContext {
  // Justified cast: the invocation path reads only these fields, and treats the rest as absent.
  return {
    mcpReq: { signal, requestState: () => undefined, notify: async () => undefined },
  } as unknown as ServerContext;
}

function outcomeOf(result: CallToolResult): ContinuationOutcome {
  if (!result.isError) return 'success';
  if (isUpstreamAnswer(result)) return 'error';
  const text = result.content?.find((item) => item.type === 'text');
  try {
    const envelope = text?.type === 'text' ? envelopeOf(JSON.parse(text.text)) : null;
    return envelope?.details?.outcome === 'unknown' ? 'unknown' : 'error';
  } catch {
    return 'error';
  }
}

/**
 * Send the call a person just approved, once, and keep its answer for the agent (ADR 0053). It takes
 * the same path as the agent's own repeat ({@link invokeTool}): the policy, the tool's definition, the
 * arguments, the destination and the credential are read again, and only then is the approval used up.
 * A call refused before that leaves the approval for the agent, whose repeat gets the reason. Returns
 * the approval with how the call ended, or null when the gateway did not send it. Never throws.
 */
export async function runApprovedCall(
  ctx: GatewayContext,
  owner: string,
  approvalId: string,
): Promise<Approval | null> {
  try {
    const sealed = await ctx.approvals.sealedCall(owner, approvalId);
    const held = sealed === null ? null : await openHeldCall(ctx, owner, sealed);
    if (!held) return null;
    let result: CallToolResult;
    try {
      result = await invokeTool(
        ctx,
        held.principal,
        { ...held.input, approvalId },
        detachedRequest(AbortSignal.timeout(RUN_TIMEOUT_MS)),
        // The call the agent made already counted toward its limit.
        { continued: true, limitConsumed: true },
      );
    } catch (error) {
      logFailure('gateway.approval', 'approved_call_failed', error, { approvalId });
      result = lostResult();
    }
    const kept = await sealKeptResult(ctx, owner, approvalId, result, isUpstreamAnswer(result));
    return await ctx.approvals.keepResult(owner, approvalId, kept, outcomeOf(result));
  } catch (error) {
    logFailure('gateway.approval', 'approved_call_not_kept', error, { approvalId });
    return null;
  }
}
