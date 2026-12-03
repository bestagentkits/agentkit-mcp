import { ProtocolError, SdkError, SdkErrorCode, SdkHttpError, UnauthorizedError } from '@modelcontextprotocol/client';
import { SafeFetchError } from '../net/errors.js';

/**
 * Typed failures of an upstream MCP call. Messages are written by the gateway, never copied from
 * an SDK error (which can embed URLs or response bodies); upstream text is included only after
 * credential values are scrubbed and the text is truncated.
 */
export type UpstreamErrorCode =
  | 'auth_required'
  | 'blocked_destination'
  | 'transport_error'
  | 'timeout'
  | 'cancelled'
  | 'protocol_error'
  | 'too_large'
  | 'tool_error';

export class UpstreamError extends Error {
  override name = 'UpstreamError';
  constructor(
    readonly code: UpstreamErrorCode,
    message: string,
    /** HTTP status or JSON-RPC error code, when one applies. */
    readonly status?: number,
  ) {
    super(message);
  }
}

/** What the fetch wrapper observed about the most recent upstream HTTP response. */
export interface ResponseObservation {
  status?: number;
  challenged?: boolean;
}

export interface ClassifyContext {
  /** Whether the failing operation was `tools/call` (JSON-RPC errors become `tool_error`). */
  toolCall: boolean;
  /** Our own deadline signal and the caller's signal. */
  deadline: AbortSignal;
  callerSignal?: AbortSignal | undefined;
  observed: ResponseObservation;
  secrets: readonly string[];
}

const MAX_UPSTREAM_TEXT = 200;

/**
 * Characters that can hide or reorder text for a reader or a model: C0 and C1 controls, zero-width
 * characters and marks (U+200B-U+200F), line and paragraph separators (U+2028, U+2029), bidi
 * embeddings and overrides (U+202A-U+202E), bidi isolates (U+2066-U+2069) and the BOM (U+FEFF).
 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point.
const HIDDEN_CHARACTERS = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]+/gu;

function base64Utf8(value: string): string {
  let binary = '';
  for (const byte of new TextEncoder().encode(value)) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** A credential value and the encoded forms it commonly travels in (URL-encoded, base64). */
function secretForms(secret: string): string[] {
  const base64 = base64Utf8(secret);
  const forms = [secret, encodeURIComponent(secret), base64, base64.replace(/=+$/, '')];
  // Longest first, so a shorter form never splits a longer one before it is redacted.
  return [...new Set(forms)].filter((form) => form.length >= 4).sort((a, b) => b.length - a.length);
}

/** Replace every occurrence of each credential value, also URL-encoded or base64, with `[redacted]`. */
export function stripSecrets(text: string, secrets: readonly string[]): string {
  let scrubbed = text;
  for (const secret of secrets) {
    for (const form of secretForms(secret)) scrubbed = scrubbed.split(form).join('[redacted]');
  }
  return scrubbed;
}

/** Remove credential values (also URL-encoded or base64) and hidden characters from upstream text, then truncate. */
export function scrubUpstreamText(text: string, secrets: readonly string[]): string {
  let scrubbed = stripSecrets(text, secrets);
  scrubbed = scrubbed.replace(HIDDEN_CHARACTERS, ' ').trim();
  return scrubbed.length > MAX_UPSTREAM_TEXT ? `${scrubbed.slice(0, MAX_UPSTREAM_TEXT)}...` : scrubbed;
}

function httpError(status: number, observed: ResponseObservation): UpstreamError {
  if (status === 401 || (status === 403 && observed.challenged)) {
    return new UpstreamError(
      'auth_required',
      `Upstream server requires authentication (HTTP ${status}); check or replace the stored credential`,
      status,
    );
  }
  return new UpstreamError('transport_error', `Upstream server answered HTTP ${status}`, status);
}

/** The SSRF guard's refusal, if one is anywhere in the error's cause chain (the SDK wraps it). */
function findSafeFetchError(error: unknown): SafeFetchError | undefined {
  for (let current = error, depth = 0; current && depth < 5; depth++) {
    if (current instanceof SafeFetchError) return current;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

function guardError(refusal: SafeFetchError): UpstreamError {
  if (refusal.code === 'timeout') return new UpstreamError('timeout', 'Upstream server did not answer in time');
  if (refusal.code === 'response_too_large') return new UpstreamError('too_large', 'Upstream response was too large');
  // The guard's messages name at most scheme://host, so they are safe to show.
  return new UpstreamError('blocked_destination', `Upstream destination refused (${refusal.code}): ${refusal.message}`);
}

export function classifyUpstreamError(error: unknown, ctx: ClassifyContext): UpstreamError {
  if (error instanceof UpstreamError) return error;
  if (ctx.callerSignal?.aborted) return new UpstreamError('cancelled', 'Upstream request was cancelled');
  const refusal = findSafeFetchError(error);
  if (refusal) return guardError(refusal);
  if (ctx.deadline.aborted) return new UpstreamError('timeout', 'Upstream server did not answer in time');
  if (SdkError.isInstance(error) && error.code === SdkErrorCode.RequestTimeout) {
    return new UpstreamError('timeout', 'Upstream server did not answer in time');
  }
  if (UnauthorizedError.isInstance(error)) return httpError(ctx.observed.status ?? 401, ctx.observed);
  if (SdkHttpError.isInstance(error)) return httpError(error.status, ctx.observed);
  if (ctx.observed.status === 401 || (ctx.observed.status === 403 && ctx.observed.challenged)) {
    return httpError(ctx.observed.status, ctx.observed);
  }
  if (ProtocolError.isInstance(error)) {
    const detail = scrubUpstreamText(error.message, ctx.secrets);
    return ctx.toolCall
      ? new UpstreamError('tool_error', `Upstream rejected the tool call (${error.code}): ${detail}`, error.code)
      : new UpstreamError('protocol_error', `Upstream protocol error (${error.code}): ${detail}`, error.code);
  }
  if (SdkError.isInstance(error)) {
    const transport = String(error.code).startsWith('CLIENT_HTTP') || error.code === SdkErrorCode.ConnectionClosed;
    return transport
      ? new UpstreamError('transport_error', `Upstream transport failed (${error.code})`)
      : new UpstreamError('protocol_error', `Upstream protocol failure (${error.code})`);
  }
  if (error instanceof Error && error.name === 'AbortError') {
    return new UpstreamError('cancelled', 'Upstream request was cancelled');
  }
  return new UpstreamError('transport_error', 'Upstream server could not be reached');
}
