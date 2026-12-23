import { type CallToolResult, inputRequired, inputResponse, type ServerContext } from '@modelcontextprotocol/server';
import { principalDigest } from '../../artifacts/artifact-intents.js';
import { artifactPrincipal } from '../../artifacts/artifact-service.js';
import { scrubCredentialText } from '../../audit/audit.js';
import type { Principal } from '../../auth/verifier.js';
import { canonicalJson } from '../../policy/canonical-json.js';
import type { EncryptedCredential } from '../../upstream/credential-vault.js';
import type { GatewayContext } from './context.js';

/**
 * Approval continuation: how a held call reaches the person who decides it and comes back.
 *
 * Every `approval_required` answer links the approval page (`APPROVAL_PAGE_URL`), where a person
 * signed in on a client of their own decides. A 2026-07-28 client that declares URL elicitation
 * gets that link in-band instead: an `input_required` result with one URL elicitation and a sealed
 * `requestState`. Its retry carries the state back, which names the approval and binds it to the
 * caller, the tool, its fingerprint and the argument digest; the call then consumes the approval
 * through the same single-use check an `approvalId` retry uses.
 */

/** The `inputRequests` key of the approval elicitation. */
export const APPROVAL_INPUT_KEY = 'approval';
/** Longest wait on a retry for a decision that has not been made yet. */
export const APPROVAL_WAIT_MS = 15_000;
/** How often that wait reads the approval again. */
export const APPROVAL_POLL_MS = 1_000;
/** Longest gap between those reads. */
export const APPROVAL_MAX_POLL_MS = 4_000;

/** Largest argument object (canonical JSON, UTF-8) kept for the approval page; larger ones show only the digest. */
export const MAX_APPROVAL_ARGUMENT_BYTES = 16 * 1024;

const ARGS_PURPOSE = 'gateway.approval_arguments';
const ARGS_BINDING = 'approval-arguments';
const STATE_PURPOSE = 'gateway.approval_state';
const STATE_BINDING = 'approval-continuation';
const MAX_STATE_CHARS = 4096;
const MIN_PROTOCOL_VERSION = '2026-07-28';
const PROTOCOL_VERSION_KEY = 'io.modelcontextprotocol/protocolVersion';
const CLIENT_CAPABILITIES_KEY = 'io.modelcontextprotocol/clientCapabilities';

/** What a sealed approval state carries: the approval and the exact call it was issued for. */
export interface ApprovalState {
  v: 1;
  approvalId: string;
  connectionId: string;
  toolName: string;
  fingerprint: string;
  argsDigest: string;
  /** Digest of the caller's owner, client and grant. */
  principal: string;
  exp: number;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Whether this request's client declared URL-mode elicitation on the 2026-07-28 wire. */
export function clientSupportsUrlElicitation(request: ServerContext): boolean {
  const envelope: unknown = request.mcpReq.envelope;
  if (!isRecord(envelope)) return false;
  const version = envelope[PROTOCOL_VERSION_KEY];
  if (typeof version !== 'string' || version < MIN_PROTOCOL_VERSION) return false;
  const capabilities = envelope[CLIENT_CAPABILITIES_KEY];
  const elicitation = isRecord(capabilities) ? capabilities.elicitation : undefined;
  return isRecord(elicitation) && isRecord(elicitation.url);
}

/** The page where a person decides `approvalId`, naming this gateway's resource. */
export function approvalPageUrl(ctx: GatewayContext, approvalId: string): string {
  const url = new URL(`${ctx.config.approvalPageUrl}/${encodeURIComponent(approvalId)}`);
  url.searchParams.set('resource', ctx.config.resourceUrl);
  return url.href;
}

export function callerDigest(principal: Principal): Promise<string> {
  return principalDigest(artifactPrincipal(principal));
}

export async function sealApprovalState(ctx: GatewayContext, owner: string, state: ApprovalState): Promise<string> {
  const sealed = await ctx.vault.sealData(state, { owner, connectionId: STATE_BINDING }, STATE_PURPOSE);
  return btoa(JSON.stringify(sealed));
}

/** The state when it opens under this owner and has the expected shape; null otherwise. */
export async function openApprovalState(
  ctx: GatewayContext,
  owner: string,
  token: string,
): Promise<ApprovalState | null> {
  if (token.length > MAX_STATE_CHARS) return null;
  try {
    const envelope = JSON.parse(atob(token)) as EncryptedCredential;
    const opened = (await ctx.vault.openData(
      envelope,
      { owner, connectionId: STATE_BINDING },
      STATE_PURPOSE,
    )) as Partial<ApprovalState> | null;
    if (
      opened?.v !== 1 ||
      typeof opened.approvalId !== 'string' ||
      typeof opened.connectionId !== 'string' ||
      typeof opened.toolName !== 'string' ||
      typeof opened.fingerprint !== 'string' ||
      typeof opened.argsDigest !== 'string' ||
      typeof opened.principal !== 'string' ||
      typeof opened.exp !== 'number'
    ) {
      return null;
    }
    return opened as ApprovalState;
  } catch {
    return null;
  }
}

/** How the person answered the approval elicitation on a retry: accepted, declined, or not said. */
export function approvalAnswer(request: ServerContext): 'accept' | 'decline' | 'missing' {
  const answer = inputResponse(request.mcpReq.inputResponses, APPROVAL_INPUT_KEY);
  if (answer.kind !== 'elicit') return 'missing';
  return answer.action === 'accept' ? 'accept' : 'decline';
}

/** The `input_required` result that sends the person to the approval page and carries the state. */
export async function approvalInputRequired(
  ctx: GatewayContext,
  owner: string,
  state: ApprovalState,
  waiting: boolean,
  notice: string | null = null,
): Promise<CallToolResult> {
  const result = inputRequired({
    inputRequests: {
      [APPROVAL_INPUT_KEY]: inputRequired.elicitUrl({
        url: approvalPageUrl(ctx, state.approvalId),
        message:
          (waiting
            ? 'This call is still waiting for your decision. Approve or deny it on the page, then continue.'
            : 'This call needs your approval. Review the exact call on the page, approve or deny it, then continue.') +
          (notice === null ? '' : ` ${notice}`),
      }),
    },
    requestState: await sealApprovalState(ctx, owner, state),
  });
  // Justified cast: an `input_required` result is not a `CallToolResult`; the SDK passes a
  // `resultType` other than "complete" through on tools/call.
  return result as unknown as CallToolResult;
}

/**
 * Wait for a pending approval to be decided, up to {@link APPROVAL_WAIT_MS}. Reads back off from
 * {@link APPROVAL_POLL_MS} to {@link APPROVAL_MAX_POLL_MS} (at most 6 reads over the default wait),
 * and the wait ends early when the caller cancels. Returns the status it last read; `pending` when
 * the wait ran out or was cancelled.
 */
export async function awaitDecision(
  ctx: GatewayContext,
  owner: string,
  approvalId: string,
  signal?: AbortSignal,
  options: { waitMs?: number; pollMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<string | null> {
  const waitMs = options.waitMs ?? ctx.approvalWaitMs ?? APPROVAL_WAIT_MS;
  const sleep = options.sleep ?? ctx.sleep;
  let delay = options.pollMs ?? APPROVAL_POLL_MS;
  let waited = 0;
  for (;;) {
    const approval = await ctx.approvals.get(owner, approvalId);
    if (!approval) return null;
    if (approval.status !== 'pending' || waited >= waitMs || signal?.aborted) return approval.status;
    const step = Math.min(delay, waitMs - waited);
    await (sleep ? sleepUnlessAborted(sleep, step, signal) : abortableTimer(step, signal));
    // A cancelled caller is gone: no further read.
    if (signal?.aborted) return 'pending';
    waited += step;
    delay = Math.min(delay * 2, APPROVAL_MAX_POLL_MS);
  }
}

/** A timer of `ms` that is cleared when `signal` aborts. */
function abortableTimer(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

/** Sleeps `ms`, or less when `signal` aborts first. */
function sleepUnlessAborted(sleep: (ms: number) => Promise<void>, ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return sleep(ms);
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const done = () => {
      signal.removeEventListener('abort', done);
      resolve();
    };
    signal.addEventListener('abort', done, { once: true });
    sleep(ms).then(done, (error: unknown) => {
      signal.removeEventListener('abort', done);
      reject(error);
    });
  });
}

/** What the sealed argument blob holds: the arguments as the page shows them and the call's digest. */
interface SealedArguments {
  argsDigest: string;
  arguments: Record<string, unknown>;
  /** Whether any value was replaced before sealing. */
  redacted: boolean;
}

/** The arguments the approval page shows, and whether any value was hidden from them. */
export interface ApprovalArguments {
  arguments: Record<string, unknown>;
  redacted: boolean;
}

/**
 * Keys whose values the approval page never shows. Narrower than the audit payload rule, which also
 * hides fields such as `private`, `author` or `headers` that a person needs to see to decide: only
 * names that denote a credential.
 */
export const CREDENTIAL_KEY =
  /token$|[-_]token[-_]|secret|passw(or)?d|^pwd$|passphrase|cookie|credential|api[-_]?key|access[-_]?key|private[-_]?key|client[-_]?secret|bearer|jwt|^authorization$|connection[-_ ]?string|^dsn$/i;
const REDACTED_VALUE = '[redacted]';

/**
 * The arguments with credential values hidden: a value under a credential key, the connection's own
 * stored credential values, and credential-shaped strings (bearer and basic credentials, JWTs,
 * URL userinfo or sensitive query values). Nothing is truncated or dropped (the caller bounds the
 * size) and keys stay as written unless one holds a credential, which sets `redacted` too.
 */
export function redactApprovalArguments(args: Record<string, unknown>, secrets: readonly string[]): ApprovalArguments {
  let redacted = false;
  const walk = (node: unknown): unknown => {
    if (typeof node === 'string') {
      const scrubbed = scrubCredentialText(node, secrets);
      if (scrubbed !== node) redacted = true;
      return scrubbed;
    }
    if (node === null || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map(walk);
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node)) {
      const safeKey = walk(key) as string;
      // A key that scrubs to one already present would overwrite it; say that something was hidden.
      if (CREDENTIAL_KEY.test(key) || Object.hasOwn(out, safeKey)) redacted = true;
      // defineProperty keeps a key such as `__proto__` an ordinary entry.
      Object.defineProperty(out, safeKey, {
        value: CREDENTIAL_KEY.test(key) ? REDACTED_VALUE : walk(value),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  };
  const shown = walk(args) as Record<string, unknown>;
  return { arguments: shown, redacted };
}

/**
 * The call's arguments sealed under the owner for the approval page, or undefined when too large.
 * Credential values are hidden first ({@link redactApprovalArguments}, with the connection's own
 * stored credential values as `secrets`), so the page never shows a secret the agent passed; the
 * sealed digest still binds the blob to the exact call.
 */
export async function sealApprovalArguments(
  ctx: GatewayContext,
  owner: string,
  args: Record<string, unknown>,
  digest: string,
  secrets: readonly string[] = [],
): Promise<string | undefined> {
  if (new TextEncoder().encode(canonicalJson(args)).byteLength > MAX_APPROVAL_ARGUMENT_BYTES) return undefined;
  const shown = redactApprovalArguments(args, secrets);
  const blob: SealedArguments = { argsDigest: digest, ...shown };
  return JSON.stringify(await ctx.vault.sealData(blob, { owner, connectionId: ARGS_BINDING }, ARGS_PURPOSE));
}

/**
 * The sealed arguments when they open under this owner and were sealed for the approval's digest,
 * so the page never shows arguments other than the ones the approval is bound to; null otherwise.
 */
export async function openApprovalArguments(
  ctx: GatewayContext,
  owner: string,
  sealed: string,
  digest: string,
): Promise<ApprovalArguments | null> {
  try {
    const opened = await ctx.vault.openData(
      JSON.parse(sealed) as EncryptedCredential,
      { owner, connectionId: ARGS_BINDING },
      ARGS_PURPOSE,
    );
    if (!isRecord(opened) || opened.argsDigest !== digest || !isRecord(opened.arguments)) return null;
    return { arguments: opened.arguments, redacted: opened.redacted === true };
  } catch {
    return null;
  }
}
