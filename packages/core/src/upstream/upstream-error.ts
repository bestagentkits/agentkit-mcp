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
 * Characters that can hide or reorder text for a reader or a model: C0 and C1 controls, the soft
 * hyphen (U+00AD), the Mongolian vowel separator (U+180E), zero-width characters and marks
 * (U+200B-U+200F), line and paragraph separators (U+2028, U+2029), bidi embeddings and overrides
 * (U+202A-U+202E), the word joiner and invisible operators (U+2060-U+2064), bidi isolates
 * (U+2066-U+2069), variation selectors (U+FE00-U+FE0F, U+E0100-U+E01EF), the BOM (U+FEFF) and
 * Unicode tag characters (U+E0000-U+E007F), which can smuggle invisible ASCII.
 */
const HIDDEN_CHARACTERS = new RegExp(
  // Built from a string: variation selectors are combining characters, which a class literal flags
  // as misleading even though matching them alone is exactly the intent here.
  '(?:[\\u0000-\\u001f\\u007f-\\u009f\\u00ad\\u180e\\u200b-\\u200f\\u2028-\\u202e\\u2060-\\u2064\\u2066-\\u2069\\ufeff\\u{e0000}-\\u{e007f}]' +
    '|[\\ufe00-\\ufe0f]|[\\u{e0100}-\\u{e01ef}])+',
  'gu',
);

function base64Utf8(value: string): string {
  let binary = '';
  for (const byte of new TextEncoder().encode(value)) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/**
 * Every credential value with the encoded forms it commonly travels in (URL-encoded, base64),
 * longest first so a shorter form never splits a longer one before it is redacted.
 */
function secretForms(secrets: readonly string[]): string[] {
  const forms = new Set<string>();
  for (const secret of secrets) {
    const base64 = base64Utf8(secret);
    for (const form of [secret, encodeURIComponent(secret), base64, base64.replace(/=+$/, '')]) forms.add(form);
  }
  return [...forms].filter((form) => form.length >= 4).sort((a, b) => b.length - a.length);
}

/**
 * Encoded forms per secrets list. Callers pass one list per call (a connection's credential values)
 * to every string they scrub, so the forms are computed once per call, not once per string.
 */
const formsCache = new WeakMap<readonly string[], string[]>();

/** Replace every occurrence of each credential value, also URL-encoded or base64, with `[redacted]`. */
export function stripSecrets(text: string, secrets: readonly string[]): string {
  if (secrets.length === 0) return text;
  let forms = formsCache.get(secrets);
  if (!forms) {
    forms = secretForms(secrets);
    formsCache.set(secrets, forms);
  }
  let scrubbed = text;
  for (const form of forms) scrubbed = scrubbed.split(form).join('[redacted]');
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
