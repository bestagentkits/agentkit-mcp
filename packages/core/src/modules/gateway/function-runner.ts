import type { CallToolResult, ServerContext } from '@modelcontextprotocol/server';
import type { Principal } from '../../auth/verifier.js';
import { declares, FUNCTION_LIMITS, type FunctionDefinition } from '../../functions/model.js';
import {
  type BrokerCall,
  type BrokerError,
  type BrokerResult,
  defaultFunctionRuntime,
  type FunctionRuntime,
} from '../../functions/runtime.js';
import { createFunctionStore } from '../../functions/store.js';
import { argsDigest } from '../../policy/approvals.js';
import { envelopeOf } from '../../tools/error-envelope.js';
import type { GatewayContext } from './context.js';
import { invokeTool, isUpstreamAnswer } from './invoke-tool.js';
import { runBudgetFor } from './run-budget.js';
import { validateArguments } from './schema-validate.js';
import { authorityLapsed, stepRequest } from './workflow-runner.js';

/**
 * Running a function version (ADR 0043). The runtime evaluates the source; this module is the
 * broker its code calls and the checks around the run:
 *
 * - the input is validated against the version's input schema before the code starts, and the
 *   output against its output schema before anything is answered;
 * - every nested call is one call through {@link invokeTool}, the path of `mcp_call_tool`, with the
 *   caller's own principal: the same rate limit, resolution, discover filter, workspace membership,
 *   device route, `invoke` policy, argument validation, approval and audit as a direct call;
 * - before each nested call the broker also refuses a tool the version did not declare, a call past
 *   the version's `maxToolCalls` or the deployment's D1 budget, a caller whose authority lapsed
 *   (`token_expired`, `grant_revoked`), and a version that is no longer approved (`function_revoked`);
 * - a nested call held for approval stops the run: no later call is made, and the caller gets the
 *   approval ids to hand back once a person decided them.
 *
 * A test run (`dry`) evaluates the same source with a broker that sends nothing: each call is checked
 * against the declared tools and answered from the caller's stubs, so a management token can test a
 * function without being able to invoke a tool.
 */

/**
 * D1 queries of one nested call, measured with `countingDatabase` and pinned in
 * `gateway-functions-budget.test.ts`: the governed call plus the still-approved check, at most 13 (a
 * read of an MCP tool takes 11, a write held for approval 13). A call that consumes an offered
 * approval also reads the approval first: 14.
 */
export const FUNCTION_NESTED_CALL_QUERIES = 13;
export const FUNCTION_APPROVED_CALL_QUERIES = 14;
/** D1 queries of a function call apart from its nested calls (resolve, charge, audit), pinned in the same test. */
export const FUNCTION_CALL_OVERHEAD_QUERIES = 4;

/** One nested call as the caller sees it: never argument or result values. */
export interface CallReport {
  server: string;
  tool: string;
  status: 'ok' | 'error' | 'approval_required' | 'refused' | 'dry';
  code?: string;
  invocationId?: string;
  approvalId?: string;
  argsDigest?: string;
}

/** A stub answer for a test run: the first unused stub of the server and tool answers a call. */
export interface DryStub {
  server: string;
  tool: string;
  result?: { structuredContent?: unknown; content?: unknown[] };
  error?: { code: string; message?: string };
}

export type RunOutcome =
  | { status: 'completed'; output: Record<string, unknown>; calls: CallReport[] }
  | { status: 'approval_required'; calls: CallReport[]; approvals: HeldCall[] }
  | { status: 'failed'; code: string; message: string; remediation?: string; calls: CallReport[] };

export interface HeldCall {
  server: string;
  tool: string;
  approvalId: string;
  approvalUrl?: string;
}

export interface RunTarget {
  functionId: string;
  version: number;
  definition: FunctionDefinition;
}

export interface RunOptions {
  /** The id recorded as `functionCall` on every nested call's audit rows. */
  callId: string;
  /** Approval ids, from an earlier `approval_required` answer, the nested calls may consume. */
  approvals?: readonly string[];
  /** A test run: nothing is sent, calls are answered from these stubs. */
  dry?: { stubs: readonly DryStub[] };
}

/** Stop codes that end the run before its next nested call. */
const STOPPING = new Set(['token_expired', 'grant_revoked', 'function_revoked', 'approval_pending']);

function refused(code: string, message: string, remediation?: string): BrokerResult {
  return {
    ok: false,
    error: { code, message, retryable: false, ...(remediation === undefined ? {} : { remediation }) },
  };
}

/** The result a nested gateway call answered, as the code sees it. */
function brokerResult(result: CallToolResult): BrokerResult {
  const content = result.content as unknown[] | undefined;
  if (!result.isError) {
    return {
      ok: true,
      ...(result.structuredContent === undefined ? {} : { structuredContent: result.structuredContent }),
      ...(content === undefined ? {} : { content }),
    };
  }
  // An upstream tool's own error answer is its content; only a result the gateway wrote has a code.
  if (isUpstreamAnswer(result)) {
    return {
      ok: false,
      error: { code: 'tool_error', message: 'The tool answered with an error', retryable: false },
      ...(content === undefined ? {} : { content }),
    };
  }
  const text = result.content?.find((item) => item.type === 'text');
  let body: unknown = null;
  try {
    body = text?.type === 'text' ? JSON.parse(text.text) : null;
  } catch {
    body = null;
  }
  const envelope = envelopeOf(body);
  const error: BrokerError = envelope
    ? {
        code: envelope.code,
        message: envelope.message,
        retryable: envelope.retryable,
        ...(envelope.remediation === undefined ? {} : { remediation: envelope.remediation }),
      }
    : { code: 'internal_error', message: 'The call failed', retryable: false };
  return { ok: false, error };
}

/** The approval a gateway-written, non-error result holds the call for, or null. */
function heldFor(result: CallToolResult): { approvalId: string; approvalUrl?: string } | null {
  if (result.isError || isUpstreamAnswer(result)) return null;
  const body = result.structuredContent as Record<string, unknown> | undefined;
  if (body?.status !== 'approval_required' || typeof body.approvalId !== 'string') return null;
  return {
    approvalId: body.approvalId,
    ...(typeof body.approvalUrl === 'string' ? { approvalUrl: body.approvalUrl } : {}),
  };
}

/** The runtime functions run on here. */
export function functionRuntimeOf(ctx: GatewayContext): FunctionRuntime {
  return ctx.functionRuntime ?? defaultFunctionRuntime();
}

/** Most nested calls the deployment's D1 budget allows one function call (at least 0). */
export function nestedCallBudget(ctx: GatewayContext): number {
  const budget = runBudgetFor(ctx.config.scheduledRunBudget).queries;
  return Math.max(0, budget - FUNCTION_CALL_OVERHEAD_QUERIES);
}

/**
 * Run `target` for `principal` with `input`. The input is checked first; nothing runs when it is
 * invalid. Never throws for anything the code or a nested call does.
 */
export async function runFunction(
  ctx: GatewayContext,
  principal: Principal,
  /** The MCP request of a live call; a test run has none and passes its own signal. */
  request: ServerContext | { signal: AbortSignal },
  target: RunTarget,
  input: Record<string, unknown>,
  options: RunOptions,
): Promise<RunOutcome> {
  const { definition } = target;
  const calls: CallReport[] = [];
  const checked = validateArguments(definition.inputSchema, input);
  if (!checked.ok) {
    return {
      status: 'failed',
      code: checked.code === 'invalid_arguments' ? 'invalid_arguments' : 'schema_unsupported',
      message:
        checked.code === 'invalid_arguments'
          ? `Input ${checked.path === '' ? '(root)' : `"${checked.path}"`} is invalid: ${checked.message}`
          : `The input schema cannot be checked: ${checked.message}`,
      remediation: 'Read the input schema with mcp_describe_function and call again with a matching input.',
      calls,
    };
  }
  const runtime = functionRuntimeOf(ctx);
  if (!runtime.languages.includes(definition.language)) {
    const unavailable = runtime.languages.length === 0;
    return {
      status: 'failed',
      code: unavailable ? 'runtime_unavailable' : 'language_unsupported',
      message: unavailable
        ? 'This gateway has no sandbox to run functions'
        : `This gateway's function runtime does not run ${definition.language}`,
      remediation: unavailable
        ? 'This deployment turned function execution off; saving, reviewing and versioning still work.'
        : 'Save a version in a language the runtime supports.',
      calls,
    };
  }

  const owner = principal.subject;
  const store = createFunctionStore(ctx.db, ctx.now);
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), definition.timeoutMs);
  const live = 'mcpReq' in request ? (request as ServerContext) : null;
  const signal = AbortSignal.any([
    live ? live.mcpReq.signal : (request as { signal: AbortSignal }).signal,
    deadline.signal,
  ]);
  const budget = options.dry ? Number.POSITIVE_INFINITY : nestedCallBudget(ctx);
  const stubs = [...(options.dry?.stubs ?? [])];
  const offered = [...(options.approvals ?? [])];
  const held: HeldCall[] = [];
  let spent = 0;
  let count = 0;
  const halt: { error: BrokerError | null } = { error: null };

  const record = (call: BrokerCall, report: Omit<CallReport, 'server' | 'tool'>) =>
    calls.push({ server: call.server, tool: call.tool, ...report });

  /**
   * An offered approval a person approved for exactly this tool and these arguments, used at most
   * once. One still pending is not offered: the call is held again instead of failing.
   */
  const offeredFor = async (call: BrokerCall, digest: string): Promise<string | undefined> => {
    for (const [index, id] of offered.entries()) {
      const approval = await ctx.approvals.get(owner, id);
      if (approval?.status === 'approved' && approval.toolName === call.tool && approval.argsDigest === digest) {
        offered.splice(index, 1);
        return id;
      }
    }
    return undefined;
  };

  const callOne = async (raw: BrokerCall): Promise<BrokerResult> => {
    const call: BrokerCall = {
      server: String(raw?.server ?? ''),
      tool: String(raw?.tool ?? ''),
      arguments:
        raw?.arguments !== null && typeof raw?.arguments === 'object' && !Array.isArray(raw.arguments)
          ? raw.arguments
          : {},
    };
    if (halt.error) {
      record(call, { status: 'refused', code: halt.error.code });
      return { ok: false, error: halt.error };
    }
    if (signal.aborted) {
      record(call, { status: 'refused', code: 'timeout' });
      return refused('timeout', 'The function ran out of time');
    }
    count += 1;
    if (count > definition.maxToolCalls) {
      record(call, { status: 'refused', code: 'call_limit' });
      return refused('call_limit', `This version may make at most ${definition.maxToolCalls} tool calls`);
    }
    if (!declares(definition, call.server, call.tool)) {
      record(call, { status: 'refused', code: 'tool_not_declared' });
      return refused(
        'tool_not_declared',
        'This version did not declare that tool, so it cannot call it',
        'Save a new version that declares the tool; a person reviews the declared tools.',
      );
    }
    let digest: string;
    try {
      digest = await argsDigest(call.arguments);
    } catch {
      record(call, { status: 'refused', code: 'invalid_arguments' });
      return refused('invalid_arguments', 'Arguments must be plain JSON values');
    }
    if (options.dry) {
      const index = stubs.findIndex((stub) => stub.server === call.server && stub.tool === call.tool);
      const stub = index >= 0 ? stubs.splice(index, 1)[0] : undefined;
      record(call, { status: 'dry', argsDigest: digest });
      if (stub?.error) {
        return refused(stub.error.code, stub.error.message ?? 'Stubbed error');
      }
      if (stub?.result) return { ok: true, ...stub.result };
      return refused('dry_run', 'Test runs send nothing; give a stub for this tool to answer it');
    }
    const liveRequest = live;
    if (!liveRequest) return refused('internal_error', 'A live call needs its request');
    const approvalId = offered.length > 0 ? await offeredFor(call, digest) : undefined;
    const cost = approvalId === undefined ? FUNCTION_NESTED_CALL_QUERIES : FUNCTION_APPROVED_CALL_QUERIES;
    if (spent + cost > budget) {
      record(call, { status: 'refused', code: 'budget_exceeded' });
      return refused(
        'budget_exceeded',
        "The function's tool calls exceed this deployment's per-request database budget",
        'Make fewer tool calls in one function call, or split the work across calls.',
      );
    }
    spent += cost;
    // The caller's own authority and the version's approval, as they stand now.
    const lapsed = await authorityLapsed(ctx, principal);
    if (lapsed) {
      halt.error = { code: lapsed, message: 'Your access ended during the function call', retryable: false };
      record(call, { status: 'refused', code: lapsed });
      return { ok: false, error: halt.error };
    }
    if (!(await store.stillApproved(owner, target.functionId, target.version))) {
      halt.error = {
        code: 'function_revoked',
        message: 'This function version is no longer approved, so it makes no more calls',
        retryable: false,
      };
      record(call, { status: 'refused', code: 'function_revoked' });
      return { ok: false, error: halt.error };
    }
    const invocationId = crypto.randomUUID();
    const result = await invokeTool(
      ctx,
      principal,
      {
        server: call.server,
        tool: call.tool,
        arguments: call.arguments,
        ...(approvalId === undefined ? {} : { approvalId }),
      },
      stepRequest(liveRequest, signal),
      { invocationId, functionCall: options.callId },
    );
    const hold = heldFor(result);
    if (hold) {
      held.push({ server: call.server, tool: call.tool, ...hold });
      halt.error = {
        code: 'approval_pending',
        message: 'An earlier call of this function waits for a person',
        retryable: false,
      };
      record(call, { status: 'approval_required', invocationId, approvalId: hold.approvalId, argsDigest: digest });
      return {
        ok: false,
        error: {
          code: 'approval_required',
          message: 'A person must approve this call',
          retryable: false,
          approvalId: hold.approvalId,
          ...(hold.approvalUrl === undefined ? {} : { approvalUrl: hold.approvalUrl }),
        },
      };
    }
    const answer = brokerResult(result);
    record(call, {
      status: answer.ok ? 'ok' : 'error',
      invocationId,
      argsDigest: digest,
      ...(answer.ok ? {} : { code: answer.error.code }),
      ...(approvalId === undefined ? {} : { approvalId }),
    });
    return answer;
  };
  // Nested calls run one at a time, in the order the code makes them, so the checks before each one
  // (limits, budget, a hold that stops the run) see every earlier call settled.
  let queue: Promise<unknown> = Promise.resolve();
  const broker = {
    callTool(raw: BrokerCall): Promise<BrokerResult> {
      const next = queue.then(() => callOne(raw));
      queue = next.catch(() => undefined);
      return next;
    },
  };

  let ran: Awaited<ReturnType<FunctionRuntime['run']>>;
  try {
    ran = await runtime.run({
      language: definition.language,
      source: definition.source,
      input: JSON.parse(JSON.stringify(input)) as Record<string, unknown>,
      broker,
      signal,
      limits: { timeoutMs: definition.timeoutMs, maxOutputBytes: FUNCTION_LIMITS.maxOutputBytes },
    });
  } catch {
    ran = { ok: false, code: 'function_error', message: 'The function runtime failed' };
  } finally {
    clearTimeout(timer);
  }
  if (held.length > 0) return { status: 'approval_required', calls, approvals: held };
  if (halt.error && STOPPING.has(halt.error.code)) {
    return { status: 'failed', code: halt.error.code, message: halt.error.message, calls };
  }
  if (!ran.ok) {
    // The run's deadline aborts the runtime's signal, so a run it ended reports a cancellation or
    // its own timeout; either is the version's timeout. A caller's cancellation stays `cancelled`.
    const code = deadline.signal.aborted && (ran.code === 'cancelled' || ran.code === 'timeout') ? 'timeout' : ran.code;
    const remediation = code === 'timeout' ? undefined : ran.remediation;
    return {
      status: 'failed',
      code,
      message: code === 'timeout' ? `The function did not finish within ${definition.timeoutMs} ms` : ran.message,
      ...(remediation === undefined ? {} : { remediation }),
      calls,
    };
  }
  return checkOutput(definition, ran.output, calls);
}

/** The output, checked against the output schema and size cap. */
function checkOutput(definition: FunctionDefinition, output: unknown, calls: CallReport[]): RunOutcome {
  let text: string | undefined;
  try {
    text = JSON.stringify(output);
  } catch {
    text = undefined;
  }
  if (text === undefined || output === null || typeof output !== 'object' || Array.isArray(output)) {
    return {
      status: 'failed',
      code: 'invalid_output',
      message: 'The function must return a plain JSON object',
      calls,
    };
  }
  if (new TextEncoder().encode(text).byteLength > FUNCTION_LIMITS.maxOutputBytes) {
    return {
      status: 'failed',
      code: 'output_too_large',
      message: `The output exceeds ${FUNCTION_LIMITS.maxOutputBytes} bytes`,
      calls,
    };
  }
  const plain = JSON.parse(text) as Record<string, unknown>;
  const checked = validateArguments(definition.outputSchema, plain);
  if (!checked.ok) {
    return {
      status: 'failed',
      code: 'invalid_output',
      message:
        checked.code === 'invalid_arguments'
          ? `Output ${checked.path === '' ? '(root)' : `"${checked.path}"`} does not match the output schema: ${checked.message}`
          : `The output schema cannot be checked: ${checked.message}`,
      remediation: 'The function returned an output its own schema refuses; fix the source in a new version.',
      calls,
    };
  }
  return { status: 'completed', output: plain, calls };
}
