import type { CallToolResult } from '@modelcontextprotocol/server';
import type { Principal } from '../../auth/principal.js';
import type { Job } from '../../tasks/job-store.js';
import { toolError } from '../../tools/tool-results.js';
import type { GatewayContext } from './context.js';
import { MAX_BACKGROUND_CODE_MS, MINUTE_MS } from './limits.js';

/**
 * What is known of a Code Mode run or function call in the background that left no answer (ADR 0067): its
 * runtime stopped, or it was cancelled. Every call it made has its audit row, written as the call ended.
 */

/** Rows read at most: more than the calls a run may make. */
const MAX_ROWS = 100;
/** No call of the run is recorded later than this after the run was handed over. */
const RECORDED_WITHIN_MS = MAX_BACKGROUND_CODE_MS + 20 * MINUTE_MS;

/** One call the run made; never its arguments or its result. */
interface MadeCall {
  connectionId: string | null;
  tool: string | null;
  /** `write` when it may have changed something. */
  effect: string | null;
  outcome: string;
  code: string | null;
}

const isFunction = (job: Job): boolean => job.params.tool === 'mcp_call_function';

async function madeCalls(ctx: GatewayContext, job: Job): Promise<MadeCall[]> {
  const { results } = await ctx.db
    .prepare(
      `SELECT outcome, json_extract(detail, '$.connectionId') AS connectionId, json_extract(detail, '$.tool') AS tool,
         json_extract(detail, '$.effect') AS effect,
         COALESCE(json_extract(detail, '$.code'), json_extract(detail, '$.reason')) AS code
       FROM audit_events WHERE subject = ? AND at BETWEEN ? AND ? AND action = 'gateway.tool.invoke'
         AND json_extract(detail, '$.${isFunction(job) ? 'functionCall' : 'codeRun'}') = ? ORDER BY at LIMIT ?`,
    )
    .bind(job.owner, job.createdAt, job.createdAt + RECORDED_WITHIN_MS, String(job.params.codeRun), MAX_ROWS)
    .all<MadeCall>();
  return results;
}

/** The answer of a run that ended without one: why, and the calls it had made. */
export async function stoppedCode(ctx: GatewayContext, job: Job): Promise<CallToolResult> {
  const cancelled = job.status === 'cancelled';
  if (cancelled && job.attempts === 0) {
    return toolError('cancelled', 'The run was cancelled before it started', 'Nothing ran.');
  }
  // Unread, it says so instead of saying that there were none.
  const calls = await madeCalls(ctx, job).catch(() => null);
  return toolError(
    cancelled ? 'cancelled' : 'outcome_unknown',
    cancelled ? 'The run was cancelled while its code ran' : 'The run was cut off while its code ran',
    calls === null
      ? 'What its calls did stays done, and they could not be read now. Ask again, or check what they changed, before you run it again.'
      : 'What the calls below did stays done, and one more may have been on its way. Check that before you run it again.',
    { outcome: 'unknown', retryable: false, runId: String(job.params.codeRun), ...(calls ? { calls } : {}) },
  );
}

/** The run's own record, when it could not write it. */
export async function recordCutOff(ctx: GatewayContext, principal: Principal, job: Job): Promise<void> {
  const id = String(job.params.codeRun);
  const detail = { code: 'outcome_unknown', outcomeUnknown: true, background: 'true' };
  await ctx.audit.record(
    principal,
    isFunction(job)
      ? {
          action: 'gateway.function.call',
          outcome: 'error',
          detail: { callId: id, name: String(job.params.function), ...detail },
        }
      : { action: 'gateway.code.run', outcome: 'error', target: id, detail: { runId: id, ...detail } },
  );
}
