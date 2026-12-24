import type { CallToolResult } from '@modelcontextprotocol/server';
import type { Principal } from '../../auth/principal.js';
import { CALL_START_WINDOW_MS, type Job } from '../../tasks/job-store.js';
import { toolError } from '../../tools/tool-results.js';
import { MAX_CODE_IN_FLIGHT } from './code-mode-broker.js';
import type { GatewayContext } from './context.js';
import { MAX_BACKGROUND_CODE_MS, MINUTE_MS } from './limits.js';

/**
 * What is known of a Code Mode run or function call in the background that left no answer (ADR 0067): its
 * runtime stopped, or it was cancelled. Every call it made has its audit row, written as the call ended.
 */

/** Rows read at most: more than the calls a run may make, and its own. */
const MAX_ROWS = 100;
/** No call of the run is recorded later than this after the run was handed over: it may start late, and wait. */
const RECORDED_WITHIN_MS = 2 * CALL_START_WINDOW_MS + MAX_BACKGROUND_CODE_MS + 5 * MINUTE_MS;

/** One call the run made; never its arguments or its result. */
interface MadeCall {
  connectionId: string | null;
  tool: string | null;
  /** `write` when it may have changed something. */
  effect: string | null;
  /** `unknown` when it was sent and its answer never came. */
  outcome: string;
  code: string | null;
}

interface RunRecords {
  calls: MadeCall[];
  /** Calls the code made, by the run's own record; null when the run left none. */
  made: number | null;
}

const isFunction = (job: Job): boolean => job.params.tool === 'mcp_call_function';

async function recordsOf(ctx: GatewayContext, job: Job): Promise<RunRecords> {
  const [run, call, own] = isFunction(job)
    ? ['gateway.function.call', '$.functionCall', '$.callId']
    : ['gateway.code.run', '$.codeRun', '$.runId'];
  const { results } = await ctx.db
    .prepare(
      `SELECT action, outcome, json_extract(detail, '$.connectionId') AS connectionId,
         json_extract(detail, '$.tool') AS tool, json_extract(detail, '$.effect') AS effect,
         json_extract(detail, '$.code') AS code, json_extract(detail, '$.reason') AS reason,
         json_extract(detail, '$.outcomeUnknown') AS lost, json_extract(detail, '$.calls') AS made
       FROM audit_events WHERE subject = ? AND at BETWEEN ? AND ? AND action IN ('gateway.tool.invoke', '${run}')
         AND json_extract(detail, CASE action WHEN '${run}' THEN '${own}' ELSE '${call}' END) = ?
       ORDER BY at LIMIT ?`,
    )
    .bind(job.owner, job.createdAt, job.createdAt + RECORDED_WITHIN_MS, String(job.params.codeRun), MAX_ROWS)
    .all<MadeCall & { action: string; reason: string | null; lost: unknown; made: number | null }>();
  const calls = results
    .filter(({ action }) => action !== run)
    .map(({ connectionId, tool, effect, outcome, code, reason, lost }) => ({
      connectionId,
      tool,
      effect,
      outcome: lost ? 'unknown' : outcome,
      // Why a call that went through was allowed says nothing here.
      code: code ?? (outcome === 'success' ? null : reason),
    }));
  return { calls, made: results.find(({ action }) => action === run)?.made ?? null };
}

/** Whether the cancelled run had made no call yet, so that a repeat of it does nothing twice. */
export async function endedBeforeItsCalls(ctx: GatewayContext, job: Job): Promise<boolean> {
  if (job.status !== 'cancelled') return false;
  return job.attempts === 0 || madeNone(await recordsOf(ctx, job));
}

const madeNone = ({ made, calls }: RunRecords): boolean => made === 0 && calls.length === 0;

/** Why a run ended without an answer, and the calls it had made. */
async function whyStopped(ctx: GatewayContext, job: Job) {
  const cancelled = job.status === 'cancelled';
  if (cancelled && job.attempts === 0) {
    return { code: 'cancelled', message: 'The run was cancelled before it started', remediation: 'Nothing ran.' };
  }
  // Unread, it says so instead of saying that there were none.
  const records = await recordsOf(ctx, job).catch(() => null);
  if (cancelled && records && madeNone(records)) {
    return {
      code: 'cancelled',
      message: 'The run was cancelled before it made a call',
      remediation: 'Nothing was sent.',
    };
  }
  const calls = records?.calls;
  const atOnce = isFunction(job) ? 1 : MAX_CODE_IN_FLIGHT;
  // Those that ended with the run were on their way with any that has no record.
  const ended = calls?.filter(({ code }) => code === 'cancelled').length ?? 0;
  const unnamed =
    records?.made == null ? atOnce : Math.max(0, Math.min(atOnce - ended, records.made - records.calls.length));
  const more = unnamed === 0 ? '' : unnamed === 1 ? ', and one more' : `, and up to ${unnamed} more`;
  return {
    code: cancelled ? 'cancelled' : 'outcome_unknown',
    message: cancelled ? 'The run was cancelled while its code ran' : 'The run was cut off while its code ran',
    remediation: calls
      ? `What the calls below did stays done; one with the outcome unknown${more} may have taken effect. Check that before you run it again.`
      : 'What its calls did stays done, and they could not be read now. Ask again, or check what they changed, before you run it again.',
    details: { outcome: 'unknown', retryable: false, runId: String(job.params.codeRun), ...(calls ? { calls } : {}) },
  };
}

/** The answer of a run that ended without one: why, and the calls it had made. */
export async function stoppedCode(ctx: GatewayContext, job: Job): Promise<CallToolResult> {
  const { code, message, remediation, details } = await whyStopped(ctx, job);
  return toolError(code, message, remediation, details);
}

/** The same for a client that reads the run as an MCP task. */
export async function stoppedTask(ctx: GatewayContext, job: Job): Promise<Job> {
  const { code, message, remediation, details } = await whyStopped(ctx, job);
  const told = `${message}. ${remediation}`;
  if (job.status === 'cancelled') {
    // A cancelled task has no place for data.
    const calls = details?.calls?.map(({ tool, outcome }) => `${tool ?? 'an unknown tool'} (${outcome})`).join(', ');
    return { ...job, statusMessage: calls === undefined ? told : `${told} Calls: ${calls || 'none recorded'}.` };
  }
  return { ...job, error: { code: job.error?.code ?? -32603, message: told, data: { ...details, reason: code } } };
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
