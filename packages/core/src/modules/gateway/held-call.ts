import type { CallToolResult } from '@modelcontextprotocol/server';
import type { Principal } from '../../auth/principal.js';
import { SCOPES } from '../../auth/scopes.js';
import type { ConsumeTuple } from '../../policy/approvals.js';
import { jsonResult, toolError } from '../../tools/tool-results.js';
import type { EncryptedCredential } from '../../upstream/credential-vault.js';
import { APPROVAL_MAX_POLL_MS, APPROVAL_POLL_MS, APPROVAL_WAIT_MS } from './approval-continuation.js';
import type { GatewayContext } from './context.js';
import type { InvokeInput } from './invoke-tool.js';

/**
 * A held call the gateway sends itself once a person approves it (ADR 0053): the exact call sealed
 * with its approval, and the answer kept for the agent that asked. Both are sealed with the data key
 * under the owner. The approval stays the only authority: it is consumed once, by whichever of the
 * gateway and the agent gets there first, so the call is never sent twice.
 */

const CALL_PURPOSE = 'gateway.held_call';
const RESULT_PURPOSE = 'gateway.held_call_result';
const BINDING = 'held-call';

/** Largest answer kept (JSON, UTF-8), so its sealed form fits one D1 row. */
export const MAX_KEPT_RESULT_BYTES = 1_000_000;

/** `_meta` key of an answer given to a repeat that named no approval: when the gateway sent the call. */
export const SENT_AT_KEY = 'best.agentkit/sentAt';

/** The exact call and who asked for it. */
interface HeldCall {
  v: 1;
  input: Pick<InvokeInput, 'server' | 'tool' | 'arguments' | 'rest' | 'idempotencyKey'>;
  requester: Pick<Principal, 'clientId' | 'kind' | 'grantId' | 'actors'>;
}

interface KeptResult {
  v: 1;
  /** The approval it answers, so a stored answer never opens as another call's. */
  approvalId: string;
  /** Whether it is the upstream tool's own answer rather than one the gateway wrote. */
  upstream: boolean;
  result: CallToolResult;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * The call sealed for the gateway to send, or undefined when only the agent can send it: a service
 * client has no person to approve, and an organization's client is checked against its live grant and
 * policy, which only its own token carries.
 */
export async function sealHeldCall(
  ctx: GatewayContext,
  principal: Principal,
  input: InvokeInput,
): Promise<string | undefined> {
  if (principal.kind !== 'user' && principal.kind !== 'delegated') return undefined;
  const call: HeldCall = {
    v: 1,
    input: {
      server: input.server,
      tool: input.tool,
      arguments: input.arguments,
      ...(input.rest === undefined ? {} : { rest: input.rest }),
      ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
    },
    requester: {
      clientId: principal.clientId,
      kind: principal.kind,
      ...(principal.grantId === undefined ? {} : { grantId: principal.grantId }),
      ...(principal.actors === undefined ? {} : { actors: principal.actors }),
    },
  };
  return JSON.stringify(
    await ctx.vault.sealData(call, { owner: principal.subject, connectionId: BINDING }, CALL_PURPOSE),
  );
}

/** The sealed call and the principal it runs as: who asked, with only the right to call tools. */
export async function openHeldCall(
  ctx: GatewayContext,
  owner: string,
  sealed: string,
): Promise<{ input: InvokeInput; principal: Principal } | null> {
  try {
    const call = (await ctx.vault.openData(
      JSON.parse(sealed) as EncryptedCredential,
      { owner, connectionId: BINDING },
      CALL_PURPOSE,
    )) as Partial<HeldCall> | null;
    const requester = call?.requester;
    if (call?.v !== 1 || !isRecord(call.input) || !isRecord(call.input.arguments) || !requester) return null;
    if (requester.kind !== 'user' && requester.kind !== 'delegated') return null;
    return {
      input: call.input,
      principal: { ...requester, subject: owner, scopes: [SCOPES.mcpInvoke], expiresAt: 0 },
    };
  } catch {
    return null;
  }
}

/** Whether an answer is over what is kept. */
export const isTooLargeToKeep = (result: CallToolResult): boolean =>
  new TextEncoder().encode(JSON.stringify(result)).byteLength > MAX_KEPT_RESULT_BYTES;

/** The answer sealed for the agent; one too large to keep is replaced by a note that the call ran. */
export async function sealKeptResult(
  ctx: GatewayContext,
  owner: string,
  approvalId: string,
  result: CallToolResult,
  upstream: boolean,
): Promise<string> {
  let kept: KeptResult = { v: 1, approvalId, upstream, result };
  if (isTooLargeToKeep(result)) {
    kept = {
      v: 1,
      approvalId,
      upstream: false,
      result: toolError(
        'result_too_large',
        `The call ran, but its answer is over ${MAX_KEPT_RESULT_BYTES} bytes and was not kept`,
        'Do not repeat it if it changes something; read its effect with a smaller call instead.',
      ),
    };
  }
  return JSON.stringify(await ctx.vault.sealData(kept, { owner, connectionId: BINDING }, RESULT_PURPOSE));
}

/** The answer of an approved call whose runtime stopped, or failed, after it may have been sent. */
export const lostResult = (): CallToolResult =>
  toolError(
    'outcome_unknown',
    'The gateway sent this call, but no answer was received',
    'Check whether its effect happened before making it again; if it needed an approval, a repeat needs a new one.',
    { outcome: 'unknown', retryable: false },
  );

/**
 * The answer of the call the gateway sent for this approval, for exactly the call and client that
 * asked; null when it sent none. While the call is still running, waits a little, then says so in the
 * shape of a held call, so every caller that resumes held calls comes back for it. `adopted` when the
 * repeat named no approval: only the first such repeat gets the answer, marked with when it was sent.
 */
export async function keptAnswer(
  ctx: GatewayContext,
  owner: string,
  approvalId: string,
  tuple: ConsumeTuple,
  options: { wait: boolean; adopted: boolean; signal: AbortSignal },
): Promise<{ result: CallToolResult; upstream: boolean; ready: boolean } | null> {
  const waitMs = options.wait ? (ctx.approvalWaitMs ?? APPROVAL_WAIT_MS) : 0;
  const stillRunning = {
    result: jsonResult({
      status: 'approval_required',
      approvalId,
      running: true,
      message:
        'This call was approved and the gateway is running it now. Repeat the exact call with approvalId in a ' +
        'few seconds for its answer; it is not sent again.',
    }),
    upstream: false,
    ready: false,
  };
  let waited = 0;
  let delay = APPROVAL_POLL_MS;
  for (;;) {
    const kept = await ctx.approvals.keptCall(approvalId, owner, tuple, options.adopted);
    if (!kept) return null;
    if (kept.state === 'lost') return { result: lostResult(), upstream: false, ready: true };
    if (kept.state === 'done') {
      const opened = await openKeptResult(ctx, owner, approvalId, kept.sealed);
      const result = opened?.result ?? lostResult();
      return {
        result: options.adopted
          ? { ...result, _meta: { ...result._meta, [SENT_AT_KEY]: new Date(kept.sentAt).toISOString() } }
          : result,
        upstream: opened?.upstream ?? false,
        ready: true,
      };
    }
    if (waited >= waitMs || options.signal.aborted) return stillRunning;
    const step = Math.min(delay, waitMs - waited);
    await (ctx.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))))(step);
    waited += step;
    // The caller left while it slept: reading the answer now would mark it given to nobody.
    if (options.signal.aborted) return stillRunning;
    delay = Math.min(delay * 2, APPROVAL_MAX_POLL_MS);
  }
}

/** The answer kept under `approvalId`: the approval's, or the id of the call's job (ADR 0064). */
export async function openKeptResult(
  ctx: GatewayContext,
  owner: string,
  approvalId: string,
  sealed: string,
): Promise<KeptResult | null> {
  try {
    const kept = (await ctx.vault.openData(
      JSON.parse(sealed) as EncryptedCredential,
      { owner, connectionId: BINDING },
      RESULT_PURPOSE,
    )) as Partial<KeptResult> | null;
    return kept?.v === 1 && kept.approvalId === approvalId && isRecord(kept.result) ? (kept as KeptResult) : null;
  } catch {
    return null;
  }
}
