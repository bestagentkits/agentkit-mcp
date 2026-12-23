import type { Principal } from '../../auth/verifier.js';
import type { BrokerResult } from '../../functions/runtime.js';
import { argsDigest, HELD_CALL_TTL_MS } from '../../policy/approvals.js';
import type { EncryptedCredential } from '../../upstream/credential-vault.js';
import { callerDigest } from './approval-continuation.js';
import type { GatewayContext } from './context.js';

/**
 * Resuming a function call after approval (ADR 0043). When a nested call is held for a person's
 * approval, the answer carries a sealed continuation: the results of the nested calls that already
 * completed, in order. The retry hands it back with the approvals, and each of those calls is
 * answered from the continuation instead of being sent again, as long as the code makes the same
 * call (server, tool and argument digest) at the same position. So a function that creates a record
 * and then makes a write that needs approval does not create the record twice.
 *
 * The continuation is sealed with the deployment's data keys under the owner, so the caller can
 * neither read the recorded results nor forge them, and it is bound to the function version, the
 * input digest and the caller (owner, client and grant), and expires after
 * {@link CONTINUATION_TTL_MS}. Results beyond {@link MAX_CONTINUATION_RESULT_CHARS} are not kept:
 * those calls, and every call after them, are sent again on the retry, as the answer says.
 */

/** How long a continuation can be used: a little longer than a held call waits for a person. */
export const CONTINUATION_TTL_MS = HELD_CALL_TTL_MS + 5 * 60 * 1000;
/** JSON characters of recorded results one continuation keeps. */
export const MAX_CONTINUATION_RESULT_CHARS = 48 * 1024;
/** Longest sealed continuation a retry may hand back. */
export const MAX_CONTINUATION_CHARS = 96 * 1024;

const PURPOSE = 'gateway.function_continuation';
const BINDING = 'function-continuation';

/** One completed nested call: where the code made it, what it was, and what it answered. */
export interface ReplayEntry {
  /** 0-based position among the nested calls the code made. */
  index: number;
  server: string;
  tool: string;
  argsDigest: string;
  result: BrokerResult;
  invocationId?: string;
}

interface ContinuationState {
  v: 1;
  functionId: string;
  version: number;
  inputDigest: string;
  principal: string;
  exp: number;
  calls: ReplayEntry[];
}

export interface ContinuationTarget {
  functionId: string;
  version: number;
  input: Record<string, unknown>;
}

/** The sealed continuation, and whether it kept every completed call. */
export async function sealContinuation(
  ctx: GatewayContext,
  principal: Principal,
  target: ContinuationTarget,
  completed: readonly ReplayEntry[],
): Promise<{ token: string; complete: boolean }> {
  const calls: ReplayEntry[] = [];
  let chars = 0;
  for (const entry of [...completed].sort((a, b) => a.index - b.index)) {
    chars += JSON.stringify(entry).length;
    if (chars > MAX_CONTINUATION_RESULT_CHARS) break;
    calls.push(entry);
  }
  const state: ContinuationState = {
    v: 1,
    functionId: target.functionId,
    version: target.version,
    inputDigest: await argsDigest(target.input),
    principal: await callerDigest(principal),
    exp: ctx.now() + CONTINUATION_TTL_MS,
    calls,
  };
  const sealed = await ctx.vault.sealData(state, { owner: principal.subject, connectionId: BINDING }, PURPOSE);
  return { token: btoa(JSON.stringify(sealed)), complete: calls.length === completed.length };
}

/**
 * The recorded calls of a continuation, when it opens under this owner and is bound to exactly this
 * function version, input and caller and has not expired; null otherwise.
 */
export async function openContinuation(
  ctx: GatewayContext,
  principal: Principal,
  target: ContinuationTarget,
  token: string,
): Promise<ReplayEntry[] | null> {
  if (token.length > MAX_CONTINUATION_CHARS) return null;
  let state: Partial<ContinuationState> | null;
  try {
    const envelope = JSON.parse(atob(token)) as EncryptedCredential;
    state = (await ctx.vault.openData(
      envelope,
      { owner: principal.subject, connectionId: BINDING },
      PURPOSE,
    )) as Partial<ContinuationState> | null;
  } catch {
    return null;
  }
  if (
    state?.v !== 1 ||
    state.functionId !== target.functionId ||
    state.version !== target.version ||
    typeof state.exp !== 'number' ||
    state.exp <= ctx.now() ||
    !Array.isArray(state.calls) ||
    state.inputDigest !== (await argsDigest(target.input)) ||
    state.principal !== (await callerDigest(principal))
  ) {
    return null;
  }
  return state.calls;
}
