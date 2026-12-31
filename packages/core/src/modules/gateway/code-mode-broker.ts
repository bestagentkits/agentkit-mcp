import type { CallToolResult, ServerContext } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { EnvironmentControl, PageControl, ProjectionControl } from '../../apivault/call-controls.js';
import { rateLimitKey } from '../../auth/principal.js';
import type { Principal } from '../../auth/verifier.js';
import { DEFAULT_RUNS_PER_OWNER, type RunOwner } from '../../codemode/run-admission.js';
import type { Broker, BrokerAnswer, SandboxLimits } from '../../codemode/sandbox-model.js';
import { envelopeOf } from '../../tools/error-envelope.js';
import type { BackgroundTurn } from './background-code.js';
import type { GatewayContext } from './context.js';
import { invokeTool, isUpstreamAnswer } from './invoke-tool.js';
import { BATCH_ITEM_QUERIES, CALL_MAX_REDIRECTS, CALL_MAX_REQUESTS } from './limits.js';
import { affordableUnits, createRunBudget, type RunCost } from './run-budget.js';
import { stepRequest } from './workflow-runner.js';

/**
 * The Code Mode broker (ADR 0042): the only way out of the sandbox. Each SDK call the code makes
 * becomes one call of the one governed path ({@link invokeTool}), exactly as an `api_call_batch`
 * item: charged to the per-owner call limit, resolved against the caller's profile and discover
 * policy, checked against its fingerprint, decided by `invoke` policy, validated, sent with the
 * stored credential, scrubbed and audited on its own, with the run's id on its audit rows. A call
 * carries no approval and no continuation state, so a call a person must approve answers
 * `approval_required` and the broker ends the whole run with it: the code never waits for a
 * person. A device-routed connection refuses it like a batch item, since a device call waits.
 */

/** Most SDK calls one run may make, whatever the deployment's budget. */
export const MAX_CODE_CALLS = 50;
/** SDK calls in flight at once; more wait in the run's queue. */
export const MAX_CODE_IN_FLIGHT = 4;
/**
 * Worst-case D1 queries of one SDK call: a read is 14 and a call held for approval 15, as for a
 * batch item (no SDK call carries an `approvalId`). Pinned in `gateway-code-mode.test.ts`.
 */
export const CODE_CALL_QUERIES = BATCH_ITEM_QUERIES;
/** Worst-case external subrequests of one SDK call: every request it may send, each redirect included. */
export const CODE_CALL_FETCHES = CALL_MAX_REQUESTS * (CALL_MAX_REDIRECTS + 1);
/** What the run costs itself before any SDK call: its call-limit charge, the read of the stop and its audit row. */
export const CODE_RUN_FIXED: RunCost = { queries: 3, fetches: 0 };

/** Most SDK calls a run may make within `budget`, the per-request ceiling (`SCHEDULED_RUN_BUDGET`). */
export function codeRunCallLimit(budget: RunCost): number {
  return affordableUnits(
    createRunBudget(budget),
    CODE_RUN_FIXED,
    { queries: CODE_CALL_QUERIES, fetches: CODE_CALL_FETCHES },
    MAX_CODE_CALLS,
  );
}

/** Longest source a run takes, in characters (the transform runs on the host). */
export const MAX_SOURCE_CHARS = 64 * 1024;
export const DEFAULT_TIMEOUT_MS = 15_000;
export const MAX_TIMEOUT_MS = 30_000;

/** The limits of one run; `timeoutMs` is the caller's, within {@link MAX_TIMEOUT_MS}. */
export function codeRunLimits(input: { timeoutMs: number; maxCalls: number; maxResultBytes: number }): SandboxLimits {
  return {
    timeoutMs: input.timeoutMs,
    // About three seconds of interpreter work on a current server core; counted, so it holds on
    // Workers, where the clock stands still while code runs.
    cpuTicks: 8_000,
    memoryBytes: 32 * 1024 * 1024,
    // Below the WebAssembly stack of the interpreter build, so deep recursion is a catchable
    // RangeError inside the run instead of a trap.
    stackBytes: 256 * 1024,
    maxOutputBytes: Math.min(64 * 1024, input.maxResultBytes),
    maxLogBytes: 16 * 1024,
    maxCalls: input.maxCalls,
    maxInFlight: MAX_CODE_IN_FLIGHT,
    maxInboundBytes: 8 * 1024 * 1024,
  };
}

/** The caller as a sandbox owner: their share of this instance's runs (`GATEWAY_SANDBOX_RUNS_PER_OWNER`). */
export function sandboxOwner(ctx: GatewayContext, principal: Principal, background = false): RunOwner {
  const maxRuns = ctx.config.gatewaySandboxRunsPerOwner ?? DEFAULT_RUNS_PER_OWNER;
  const key = rateLimitKey(principal);
  // A long run never keeps its owner from running something short meanwhile.
  return background ? { key: `background:${key}`, maxRuns, background } : { key, maxRuns };
}

/** The second argument of an SDK call: `mcp_call_tool`'s fields beyond server, tool and arguments. */
const CallOptions = z
  .object({
    fingerprint: z.string().max(80).optional(),
    environment: EnvironmentControl.optional(),
    projection: ProjectionControl.optional(),
    page: PageControl.optional(),
  })
  .strict();

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const refused = (code: string, message: string): BrokerAnswer => ({
  ok: false,
  error: { code, message, retryable: false },
});

/** What the code sees of one {@link invokeTool} result. */
export function brokerAnswer(
  result: CallToolResult,
  call: { index: number; server: string; tool: string },
): BrokerAnswer {
  const structured = result.structuredContent as Record<string, unknown> | undefined;
  if (!result.isError) {
    if (structured?.status === 'approval_required' && typeof structured.approvalId === 'string') {
      const running = structured.running === true;
      return {
        stop: {
          code: 'approval_required',
          message: running
            ? `Call ${call.index} (${call.server}/${call.tool}) was approved and is still running, so the run was stopped`
            : `Call ${call.index} (${call.server}/${call.tool}) needs a person's approval, so the run was stopped`,
          remediation: running
            ? 'Send that one call with mcp_call_tool and this approvalId in a few seconds for its answer; it is not sent again.'
            : 'Ask a person to approve it at approvalUrl, then send that one call with mcp_call_tool and this approvalId. Code Mode never waits for a person.',
          details: {
            approvalId: structured.approvalId,
            ...(typeof structured.approvalUrl === 'string' ? { approvalUrl: structured.approvalUrl } : {}),
            callIndex: call.index,
            server: call.server,
            tool: call.tool,
          },
        },
      };
    }
    return { ok: true, value: structured ?? { content: result.content } };
  }
  // An upstream's own error answer is its content, never a gateway code.
  if (isUpstreamAnswer(result)) {
    return {
      ok: false,
      error: {
        code: 'tool_error',
        message: 'The tool answered with an error',
        retryable: false,
        result: structured ?? { content: result.content },
      },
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
  const envelope = envelopeOf(parsed);
  return {
    ok: false,
    error: envelope
      ? {
          code: envelope.code,
          message: envelope.message,
          retryable: envelope.retryable,
          ...(envelope.remediation ? { remediation: envelope.remediation } : {}),
        }
      : { code: 'internal_error', message: 'The call failed', retryable: false },
  };
}

/**
 * Whether a run has called a database. From then on nothing the run sends is recorded, since it may
 * carry what was read (ADR 0090).
 */
export interface RunData {
  database: boolean;
}

/** The broker of one run: every call as the caller, on the run's signal, tagged with the run id. */
export function gatewayBroker(
  ctx: GatewayContext,
  principal: Principal,
  request: ServerContext,
  runId: string,
  data: RunData,
  background?: Pick<BackgroundTurn, 'called' | 'resumes'>,
): Broker {
  return {
    async call(call, signal) {
      if (!isPlainObject(call.arguments)) return refused('invalid_arguments', 'Tool arguments must be an object');
      const options = CallOptions.safeParse(call.options);
      if (!options.success) {
        return refused(
          'invalid_arguments',
          'Call options take only fingerprint, environment, projection and page, in the mcp_call_tool shape',
        );
      }
      if (signal.aborted) return refused('cancelled', 'The run was stopped before this call was sent');
      const { fingerprint, environment, projection, page } = options.data;
      const invocationId = crypto.randomUUID();
      background?.called();
      const result = await invokeTool(
        ctx,
        principal,
        {
          server: call.server,
          tool: call.tool,
          arguments: call.arguments,
          fingerprint,
          rest: { environment, projection, page },
        },
        // The call sees the run's signal but none of the caller's continuation state, input
        // responses, client capabilities or progress channel: it is always its own plain call.
        stepRequest(request, signal),
        {
          batchItem: true,
          codeRun: runId,
          invocationId,
          onDatabase: () => {
            data.database = true;
          },
          // Read as the call is made: one already sent cannot carry an answer still on its way.
          ...(data.database ? { holdsDatabaseValues: true as const } : {}),
          ...(background ? { detached: true, sharedResumes: background.resumes } : {}),
        },
      );
      return { ...brokerAnswer(result, call), invocationId };
    },
  };
}
