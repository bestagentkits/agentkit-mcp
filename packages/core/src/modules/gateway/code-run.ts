import type { CallToolResult, ServerContext } from '@modelcontextprotocol/server';
import type { Principal } from '../../auth/verifier.js';
import { codeRuntime } from '../../codemode/runtime-provider.js';
import type { BrokerStop, SandboxOutcome } from '../../codemode/sandbox-model.js';
import { jsonResult } from '../../tools/tool-results.js';
import type { BackgroundTurn } from './background-code.js';
import { openChain } from './call-chain.js';
import { codeRunLimits, gatewayBroker, MAX_TIMEOUT_MS, sandboxOwner } from './code-mode-broker.js';
import type { GatewayContext } from './context.js';
import { releaseToolCall } from './rate-limit.js';

/** One run of `mcp_run_code` (ADR 0042), within its request or in the background (ADR 0067). */

export interface CodeRun {
  runId: string;
  code: string;
  limits: { timeoutMs: number; maxCalls: number; maxResultBytes: number };
  /** The most time a caller may ask for, when that is more than a request has. */
  longest?: number;
}

/**
 * The answer of a failed run: the error envelope, plus what the code logged before it stopped and
 * what became of each call it made (never arguments or results), so the caller can tell which
 * writes were answered, which were held for approval and which may have reached the upstream.
 */
function runFailure(runId: string, error: BrokerStop, outcome: SandboxOutcome | null): CallToolResult {
  const retryable = error.code === 'rate_limited' || error.code === 'runtime_busy';
  const body = {
    error: {
      code: error.code,
      message: error.message,
      ...(error.remediation ? { remediation: error.remediation } : {}),
      retryable,
      ...(error.details ? { details: error.details } : {}),
    },
    runId,
    ...(outcome ? { logs: outcome.logs, usage: outcome.usage, calls: outcome.calls } : {}),
  };
  return { content: [{ type: 'text', text: JSON.stringify(body) }], isError: true };
}

const MORE_TIME = (longest: number) =>
  `What the calls below did stays done. For more time give timeoutMs, up to ${longest}: over ${MAX_TIMEOUT_MS} the run goes on in the background.`;

/** Run the code for the caller, record it, and answer as `mcp_run_code` does. */
export async function runCode(
  ctx: GatewayContext,
  principal: Principal,
  request: ServerContext,
  { runId, code, limits, longest }: CodeRun,
  background?: BackgroundTurn,
): Promise<CallToolResult> {
  const data = { database: false };
  // Every SDK call of the run shares one trace id and nests under the run's span (ADR 0046).
  const chain = openChain(request, 'code_run', runId);
  let outcome: SandboxOutcome;
  try {
    do {
      outcome = await codeRuntime().run({
        source: code,
        limits: codeRunLimits(limits),
        broker: gatewayBroker(ctx, principal, chain.request, runId, data, background),
        signal: request.mcpReq.signal,
        owner: sandboxOwner(ctx, principal, background !== undefined),
      });
    } while (outcome.status === 'error' && outcome.error.code === 'runtime_busy' && (await background?.waitForRoom()));
  } catch (error) {
    chain.end('error', 'error');
    throw error;
  }
  chain.end(outcome.status === 'ok' ? 'ok' : 'error', outcome.status === 'ok' ? 'success' : outcome.error.code);
  if (outcome.status === 'error' && outcome.error.code === 'runtime_busy') {
    // Nothing ran: the charge is given back, and the refusal is recorded as one.
    if (!background) await releaseToolCall(ctx, principal);
    background?.nothingRan();
    const reason = background && request.mcpReq.signal.aborted ? 'cancelled' : 'runtime_busy';
    await ctx.audit.record(principal, {
      action: 'gateway.code.run',
      outcome: 'denied',
      target: runId,
      detail: { runId, reason, calls: 0, ...(background ? { background: 'true' } : {}) },
    });
    return runFailure(runId, outcome.error, null);
  }
  const detail = {
    runId,
    // The chain's trace id: the run's SDK calls record the same one (ADR 0046).
    traceId: chain.chain.traceId,
    sourceChars: code.length,
    calls: outcome.usage.calls,
    wallMs: outcome.usage.wallMs,
    cpuTicks: outcome.usage.cpuTicks,
    ...(background ? { background: 'true' } : {}),
    ...(outcome.status === 'error' ? { code: outcome.error.code } : {}),
  };
  await ctx.audit.record(principal, {
    action: 'gateway.code.run',
    outcome:
      outcome.status === 'ok' ? 'success' : outcome.error.code === 'approval_required' ? 'approval_required' : 'error',
    target: runId,
    detail,
    // The source of a run that called a database may name what it read or looked up.
    ...(data.database ? {} : { payload: { code } }),
  });
  if (outcome.status === 'error') {
    const { error } = outcome;
    const more = error.code === 'timeout' && longest !== undefined;
    return runFailure(runId, more ? { ...error, remediation: MORE_TIME(longest) } : error, outcome);
  }
  return jsonResult({
    runId,
    result: JSON.parse(outcome.result) as unknown,
    logs: outcome.logs,
    usage: outcome.usage,
  });
}
