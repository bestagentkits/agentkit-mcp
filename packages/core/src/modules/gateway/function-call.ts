import type { CallToolResult, ServerContext } from '@modelcontextprotocol/server';
import type { Principal } from '../../auth/verifier.js';
import { createFunctionStore, type VersionPin } from '../../functions/store.js';
import { jsonResult, toolError } from '../../tools/tool-results.js';
import type { BackgroundTurn } from './background-code.js';
import { openChain } from './call-chain.js';
import type { GatewayContext } from './context.js';
import { CONTINUATION_TTL_MS } from './function-continuation.js';
import { type CallReport, functionRuntimeOf, runFunction } from './function-runner.js';
import { releaseToolCall } from './rate-limit.js';

/**
 * One call of a reusable function (ADR 0043), within its request or in the background (ADR 0067): the
 * version it runs, the run itself, its audit row and its answer.
 */

/** What `mcp_call_function` takes. */
export interface FunctionCall {
  name: string;
  version?: number | undefined;
  major?: number | undefined;
  input: Record<string, unknown>;
  approvals?: string[] | undefined;
  continuation?: string | undefined;
}

type Callable = NonNullable<Awaited<ReturnType<ReturnType<typeof createFunctionStore>['callable']>>>;

export interface FunctionToCall {
  fn: Callable['fn'];
  version: NonNullable<Callable['version']>;
}

type AuditOutcome = 'success' | 'denied' | 'error' | 'approval_required';
type AuditDetail = Record<string, string | number | boolean | null>;

const auditCall = (
  ctx: GatewayContext,
  principal: Principal,
  callId: string,
  functionId: string | null,
  outcome: AuditOutcome,
  detail: AuditDetail,
) =>
  ctx.audit.record(principal, {
    action: 'gateway.function.call',
    outcome,
    ...(functionId === null ? {} : { target: functionId }),
    detail: { callId, ...detail },
  });

/** The version a call or a description picks: exact, latest of a major, or the latest approved. */
export function pinOf(input: { version?: number | undefined; major?: number | undefined }): VersionPin {
  if (input.version !== undefined) return { version: input.version };
  if (input.major !== undefined) return { major: input.major };
  return {};
}

export const notFound = () =>
  toolError('function_not_found', 'No function with that name', 'List your functions with mcp_list_functions.', {
    retryable: false,
  });

export const noVersion = (pinned: boolean) =>
  toolError(
    'version_not_found',
    pinned ? 'No approved version matches that pin' : 'The function has no approved version yet',
    pinned
      ? 'Describe the function with mcp_describe_function and pin an approved version or major.'
      : 'A person approves the waiting version, or in Automatic mode save one that runs at once with mcp_propose_function.',
    { retryable: false },
  );

/** A failed call's tool error: the envelope, with the function, version and nested calls in `details`. */
function failure(
  code: string,
  message: string,
  remediation: string | undefined,
  details: Record<string, unknown>,
): CallToolResult {
  const body = {
    // Only a busy sandbox is worth repeating as is: nothing ran.
    error: { code, message, retryable: code === 'runtime_busy', ...(remediation ? { remediation } : {}), details },
  };
  return { content: [{ type: 'text', text: JSON.stringify(body) }], isError: true };
}

/** The approved version a call names, or its audited refusal. */
export async function functionToCall(
  ctx: GatewayContext,
  principal: Principal,
  callId: string,
  input: FunctionCall,
): Promise<{ ok: true; found: FunctionToCall } | { ok: false; refusal: CallToolResult }> {
  const pinned = input.version !== undefined || input.major !== undefined;
  const found = await createFunctionStore(ctx.db, ctx.now).callable(principal.subject, input.name, pinOf(input));
  if (!found) {
    await auditCall(ctx, principal, callId, null, 'denied', { reason: 'function_not_found' });
    return { ok: false, refusal: notFound() };
  }
  const { fn, version } = found;
  if (!version) {
    await auditCall(ctx, principal, callId, fn.id, 'denied', { reason: 'version_not_found', name: fn.name });
    return { ok: false, refusal: noVersion(pinned) };
  }
  return { ok: true, found: { fn, version } };
}

/** Run the version for the caller and answer as `mcp_call_function` does. */
export async function callFunction(
  ctx: GatewayContext,
  principal: Principal,
  request: ServerContext,
  call: { callId: string; input: FunctionCall; found: FunctionToCall },
  background?: BackgroundTurn,
): Promise<CallToolResult> {
  const { callId, input } = call;
  const { fn, version } = call.found;
  const audit = (outcome: AuditOutcome, detail: AuditDetail) =>
    auditCall(ctx, principal, callId, fn.id, outcome, {
      ...detail,
      ...(background ? { background: 'true' } : {}),
    });
  const started = Date.now();
  // Every nested call shares one trace id and nests under the function call's span (ADR 0046).
  const chain = openChain(request, 'function_call', callId);
  let outcome: Awaited<ReturnType<typeof runFunction>>;
  try {
    do {
      outcome = await runFunction(
        ctx,
        principal,
        chain.request,
        { functionId: fn.id, version: version.version, definition: version },
        input.input,
        {
          callId,
          ...(input.approvals ? { approvals: input.approvals } : {}),
          ...(input.continuation === undefined ? {} : { continuation: input.continuation }),
          ...(background ? { background } : {}),
        },
      );
    } while (outcome.status === 'failed' && outcome.code === 'runtime_busy' && (await background?.waitForRoom()));
  } catch (error) {
    chain.end('error', 'error');
    throw error;
  }
  chain.end(outcome.status === 'failed' ? 'error' : 'ok', outcome.status);
  if (outcome.status === 'failed' && outcome.code === 'runtime_busy') {
    // Nothing ran: the charge is given back, and the refusal is recorded as one.
    if (!background) await releaseToolCall(ctx, principal);
    background?.nothingRan();
    const reason = background && request.mcpReq.signal.aborted ? 'cancelled' : 'runtime_busy';
    await audit('denied', { reason, calls: 0, name: fn.name, version: version.version });
    return failure(outcome.code, outcome.message, outcome.remediation, {
      function: fn.name,
      version: version.version,
      major: version.major,
      calls: [],
    });
  }
  const facts = {
    name: fn.name,
    version: version.version,
    major: version.major,
    digest: version.digest,
    runtime: functionRuntimeOf(ctx).id,
    // One still on its way when the run was stopped has no report.
    calls: Math.max(outcome.calls.length, background?.calls ?? 0),
    invocations: outcome.calls
      .map((call: CallReport) => call.invocationId)
      .filter((id): id is string => id !== undefined)
      .join(','),
    durationMs: Date.now() - started,
    traceId: chain.chain.traceId,
  };
  const pin = { function: fn.name, version: version.version, major: version.major };
  if (outcome.status === 'completed') {
    await audit('success', facts);
    return jsonResult({ status: 'completed', ...pin, output: outcome.output, calls: outcome.calls });
  }
  if (outcome.status === 'approval_required') {
    await audit('approval_required', {
      ...facts,
      approvals: outcome.approvals.map((held) => held.approvalId).join(','),
    });
    const resend =
      outcome.continuation === undefined
        ? ''
        : outcome.continuationComplete === false
          ? ' Some completed calls were too large to keep in the continuation; those and later ones are sent again, so check that repeating them is safe.'
          : '';
    return jsonResult({
      status: 'approval_required',
      ...pin,
      approvals: outcome.approvals,
      calls: outcome.calls,
      ...(outcome.continuation === undefined ? {} : { continuation: outcome.continuation }),
      message:
        'A human must approve each held call at its approvalUrl; then call this function again with the same input, approvals: [approvalId, ...] and this continuation' +
        (background ? ', and a new idempotencyKey if you gave one. ' : '. ') +
        (outcome.approvals.some((held) => held.running)
          ? 'One marked running is approved already: call again in a few seconds for its answer. '
          : '') +
        `The calls that completed before the hold are answered from the continuation instead of being sent again, for ${CONTINUATION_TTL_MS / 60_000} minutes.${resend}`,
    });
  }
  const denied = ['invalid_arguments', 'token_expired', 'grant_revoked', 'function_revoked'].includes(outcome.code);
  await audit(denied ? 'denied' : 'error', { ...facts, code: outcome.code });
  return failure(outcome.code, outcome.message, outcome.remediation, { ...pin, calls: outcome.calls });
}
