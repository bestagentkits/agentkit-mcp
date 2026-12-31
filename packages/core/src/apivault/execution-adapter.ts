import type { CallToolResult } from '@modelcontextprotocol/server';
import type { Principal } from '../auth/principal.js';
import type { CatalogTool } from '../catalog/catalog-model.js';
import type { UpstreamConnection } from '../upstream/connection-model.js';
import type { UpstreamCredential } from '../upstream/credential.js';
import type { RestCallControls } from './call-controls.js';

/**
 * The runtime adapter contract (ADR 0033). `invokeTool` stays the one governed path for every call:
 * profile, discovery filter, fingerprint, policy, argument validation, approvals, the response cache
 * and the audit all run before an adapter is reached, whatever the connection's kind. Only the last
 * step, sending the call, is the adapter's. An adapter runs in two phases so that a call it would
 * refuse is refused before any approval is requested or used up:
 *
 * 1. `prepare` resolves the stored definition, checks it is still the one the caller's catalog row
 *    (and so every policy decision and approval) was bound to, reads the credential and builds the
 *    request, all without touching the network. A refusal here sends nothing.
 * 2. `send` performs the request and maps the answer to an MCP tool result, scrubbing every form of
 *    the credential from it. It throws `UpstreamError`s only, each with a gateway-written message,
 *    and marks those that may have left the upstream acting (`noteToolCallFailure`), so a write is
 *    never reported as safe to repeat.
 *
 * The `cloud` runtime sends the request itself, through the SSRF-guarded upstream fetch. The
 * `device` runtime (ADR 0041) hands one enrolled device of the owner a signed, single-use HTTP
 * grant and waits for its answer; it keeps the same contract: prepare without side effects, the same
 * refusals, the same tracing fields, and never a fallback from one runtime to the other.
 */
export type ExecutionRuntime = 'cloud' | 'device';

/**
 * The tracing contract every adapter honours. The same fields go into the call's audit detail and,
 * when telemetry is on, onto its upstream span; none of them is a secret or an argument value.
 */
export interface ExecutionTrace {
  /** W3C trace id of the request when telemetry is on, else one issued for this invocation (32 hex). */
  traceId: string;
  /** The calling agent: the OAuth client id of the caller's token. */
  agentId: string;
  /** The MCP session the call arrived on, when the client sent one; null for stateless calls. */
  sessionId: string | null;
  /** The server-issued id every record of this invocation carries. */
  invocationId: string;
}

export interface ExecutionInput {
  owner: string;
  /** The caller (an artifact a binary answer is stored as belongs to it). */
  principal: Principal;
  connection: UpstreamConnection;
  /** The catalog row the policy decision and any approval were bound to. */
  tool: CatalogTool;
  /** Arguments already validated against `tool.inputSchema`. */
  arguments: Record<string, unknown>;
  /** The call's environment, projection and page controls (ADR 0034), when it named any. */
  controls?: RestCallControls | undefined;
  /**
   * Set for a member's call of a collection shared into a workspace (ADR 0039): the credential sent
   * is the member's own for the environment, or the owner's only under the owner's live delegation,
   * never the owner's by default.
   */
  share?: SharedCallScope | undefined;
  /** An unattended call keeps no artifact: its answer is returned inline or refused. */
  noArtifacts?: boolean | undefined;
  /** See `PreparedRestCall.allHeaders`. */
  allHeaders?: boolean | undefined;
  /** The digest of the call's arguments and controls, which a device grant binds (ADR 0041). */
  argsDigest?: string | undefined;
}

/** A member's call of a shared collection, as the adapter needs it. */
export interface SharedCallScope {
  shareId: string;
  workspaceId: string;
  /** The calling member's subject. */
  member: string;
  /** The share's cap on the bytes one call may read, when it sets one. */
  maxResponseBytes?: number | undefined;
}

/** Why a call was refused before anything was sent: a tool error code, message and hint. */
export interface PrepareRefusal {
  ok: false;
  code: string;
  message: string;
  hint?: string;
}

export interface SendOptions {
  /** The caller's signal: a cancelled caller aborts the upstream request. */
  signal: AbortSignal;
  /**
   * Wraps the adapter's fetch (the request budget and the upstream span), so the call's request
   * count and timing are recorded the same way as an MCP call's.
   */
  instrument: (
    inner: typeof fetch,
    role?: 'send' | 'page' | 'auth',
  ) => (url: string | URL, init?: RequestInit) => Promise<Response>;
  trace: ExecutionTrace;
  /**
   * Filled while the call runs, for its history row (ADR 0036): response bytes read from the
   * upstream and requests answered (pages), including those of a call that failed later.
   */
  metrics?: SendMetrics;
}

/** What a send read: upstream response bytes and answered requests (pages). Counts only. */
export interface SendMetrics {
  bytes: number;
  pages: number;
}

export interface ExecutionAdapter<Prepared extends { credential: UpstreamCredential }> {
  readonly runtime: ExecutionRuntime;
  prepare(input: ExecutionInput): Promise<{ ok: true; call: Prepared } | PrepareRefusal>;
  send(call: Prepared, options: SendOptions): Promise<CallToolResult>;
}

/** A trace id issued for an invocation recorded without telemetry: 16 random bytes as hex. */
export function issueTraceId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('');
}
