import { BodyTooLargeError, readBoundedText } from '../../net/bounded-body.js';
import { scrubUpstreamText, stripSecrets } from '../../upstream/upstream-error.js';

/**
 * A minimal client for the versioned AgentKit Account and Contributor APIs (`/api/v1/account/**`,
 * `/api/v1/contributor/**`). Both share one contract: a bearer token for the API audience, the
 * `{ code, error, ...details }` error body, `Idempotency-Key` on every mutation and the
 * `Idempotent-Replayed` header on a replayed one. Every request carries a delegated token, never
 * follows a redirect (which could carry the token elsewhere), is bounded in time and response size,
 * and has its response scrubbed of the tokens it was given. Failures become
 * {@link FirstPartyApiError} with a gateway error code; API text reaches the caller only scrubbed.
 */

/** Per-request budget. */
export const API_TIMEOUT_MS = 30_000;
/** Largest API response read; a larger one fails with `too_large`. */
export const MAX_API_RESPONSE_BYTES = 1024 * 1024;
/** Largest serialized details object passed on from an API error. */
const MAX_ERROR_DETAILS_BYTES = 4 * 1024;
/** Longest Retry-After passed on. */
const MAX_RETRY_AFTER_SECONDS = 3600;
/** An API error code, or a scope name, as passed on: short and from a safe alphabet. */
const SAFE_CODE = /^[A-Za-z0-9_.:-]{1,64}$/;

export type FirstPartyErrorCode =
  | 'invalid_arguments'
  | 'auth_required'
  | 'forbidden'
  | 'insufficient_scope'
  | 'not_found'
  | 'feature_disabled'
  | 'conflict'
  | 'confirmation_stale'
  | 'expired'
  | 'refused'
  | 'too_large'
  | 'rate_limited'
  | 'upstream_unavailable'
  | 'upstream_error'
  | 'protocol_error'
  | 'transport_error'
  | 'timeout'
  | 'cancelled';

export interface FirstPartyErrorExtra {
  /** HTTP status of the API response, when there was one. */
  status?: number;
  /** The API's own error code (for example `idempotency_conflict`, `upgrade_expired`). */
  apiCode?: string;
  /** The scope the API asked for on `insufficient_scope`. */
  scope?: string;
  /** The rest of the API error body (for example validation `issues`), scrubbed and bounded. */
  details?: unknown;
  retryAfterSeconds?: number;
  retryable?: boolean;
}

export class FirstPartyApiError extends Error {
  override name = 'FirstPartyApiError';
  constructor(
    readonly code: FirstPartyErrorCode,
    message: string,
    readonly remediation: string,
    readonly extra: FirstPartyErrorExtra = {},
  ) {
    super(message);
  }
}

export interface ApiRequest {
  method: 'GET' | 'POST' | 'PATCH';
  /** Path below the API base URL: empty for the base itself, otherwise starting with `/`. */
  path: string;
  query?: Record<string, string | number | undefined>;
  body?: unknown;
  /** Sent as the `Idempotency-Key` header. */
  idempotencyKey?: string;
}

export interface ApiResponse {
  /** The parsed JSON body, scrubbed of the request's tokens; null when empty. */
  body: unknown;
  /** True when the API answered `Idempotent-Replayed: true`: a stored earlier result, nothing ran again. */
  replayed: boolean;
}

export interface ApiCallContext {
  /** Delegated bearer token for the API audience. */
  token: string;
  /** Every token value that must never appear in a result or message (delegated and subject). */
  secrets: readonly string[];
  signal?: AbortSignal | undefined;
}

export interface FirstPartyApiClient {
  call(request: ApiRequest, context: ApiCallContext): Promise<ApiResponse>;
}

export interface ApiClientOptions {
  /** Human name used in messages, e.g. `Account API`. */
  label: string;
  baseUrl: string;
  fetch?: typeof fetch;
  maxResponseBytes?: number;
  timeoutMs?: number;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Seconds from a Retry-After header (delta seconds or an HTTP date), bounded, or undefined. */
function retryAfter(header: string | null, now: number): number | undefined {
  if (!header) return undefined;
  const seconds = /^\d{1,7}$/.test(header.trim()) ? Number(header.trim()) : (Date.parse(header) - now) / 1000;
  if (!Number.isFinite(seconds)) return undefined;
  return Math.min(Math.max(0, Math.ceil(seconds)), MAX_RETRY_AFTER_SECONDS);
}

/** An error details object, scrubbed of tokens and dropped when it is empty, large or not JSON-safe. */
function boundedDetails(details: Record<string, unknown>, secrets: readonly string[]): unknown {
  if (Object.keys(details).length === 0) return undefined;
  let text: string;
  try {
    text = stripSecrets(JSON.stringify(details), secrets);
  } catch {
    return undefined;
  }
  if (text.length > MAX_ERROR_DETAILS_BYTES) {
    // A wrapped operation's status must survive even when its answer is too large to repeat.
    return typeof details.httpStatus === 'number'
      ? { httpStatus: details.httpStatus, truncated: text.slice(0, MAX_ERROR_DETAILS_BYTES - 100) }
      : undefined;
  }
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * After a change, an unclear failure (no answer, a 5xx, or an answer the gateway could not read) may
 * follow a change that did commit. The tool error then carries the key it sent (`idempotency.key`, or
 * the quote's `requestId`), so the retry is the same logical request.
 */
const RETRY_CHANGE =
  'For a change, retry with the idempotency.key (or requestId) this error carries, never a new one: the API then replays a change that already ran instead of making it again.';

const REMEDIATION: Record<FirstPartyErrorCode, string> = {
  invalid_arguments: 'Fix the arguments named in the message and repeat the call.',
  auth_required: 'Sign in to AgentKit MCP again.',
  forbidden: 'This account or sign-in may not perform this operation (for example, only a team owner can manage it).',
  insufficient_scope: 'Sign in again and approve the requested scope.',
  not_found:
    'Check the id with the matching list tool. A resource of another account reads as not found, the same as a missing one.',
  feature_disabled: 'This feature is not available on this deployment; do not retry.',
  conflict: 'Read the current state again before retrying.',
  confirmation_stale:
    'Call the tool again without confirmationToken for a fresh preview, show its impact to the person, and confirm with the new token.',
  expired: 'The prepared state expired; prepare it again.',
  refused: 'The message says why the request was refused; do not retry it unchanged.',
  too_large: `Reduce the request or response size and retry. ${RETRY_CHANGE}`,
  rate_limited: 'Wait before retrying.',
  upstream_unavailable: `Retry shortly. ${RETRY_CHANGE}`,
  upstream_error: 'Retry later; if it persists, report it.',
  protocol_error: `Retry later; if it persists, report it. ${RETRY_CHANGE}`,
  transport_error: `Retry shortly. ${RETRY_CHANGE}`,
  timeout: `Retry shortly. ${RETRY_CHANGE}`,
  cancelled: `Repeat the call if it is still needed. ${RETRY_CHANGE}`,
};

/** Remediation for API codes that need more precise guidance than their gateway code. */
const API_CODE_REMEDIATION: Readonly<Record<string, string>> = {
  idempotency_conflict:
    'This idempotencyKey was already used for a different request: use a new key (or omit it) for a new change.',
  idempotency_in_progress: 'The same change is still running: retry shortly with the same idempotencyKey.',
  principal_not_supported: 'This sign-in cannot call this operation; sign in to AgentKit as the account owner.',
  upgrade_expired: 'The upgrade offer expired: create a new quote with account_create_upgrade_quote.',
};

export function apiError(code: FirstPartyErrorCode, message: string, extra: FirstPartyErrorExtra = {}) {
  return new FirstPartyApiError(code, message, REMEDIATION[code], extra);
}

/** The gateway error for an API error response; the body is `{ code, error, ...details }`. */
function responseError(
  label: string,
  status: number,
  envelope: unknown,
  headers: Headers,
  secrets: readonly string[],
): FirstPartyApiError {
  const { code, error, ...rest } = isObject(envelope) ? envelope : {};
  const text = typeof error === 'string' ? scrubUpstreamText(error, secrets) : '';
  const message = text ? `The ${label} answered HTTP ${status}: ${text}` : `The ${label} answered HTTP ${status}`;
  const extra: FirstPartyErrorExtra = { status };
  const apiCode = typeof code === 'string' && SAFE_CODE.test(code) ? code : undefined;
  if (apiCode) extra.apiCode = apiCode;
  const { requiredScope, ...others } = rest;
  if (typeof requiredScope === 'string' && SAFE_CODE.test(requiredScope)) extra.scope = requiredScope;
  const details = boundedDetails(others, secrets);
  if (details !== undefined) extra.details = details;
  const make = (gatewayCode: FirstPartyErrorCode, more: FirstPartyErrorExtra = {}) =>
    new FirstPartyApiError(
      gatewayCode,
      message,
      (apiCode && API_CODE_REMEDIATION[apiCode]) ?? REMEDIATION[gatewayCode],
      { ...extra, ...more },
    );
  if (status === 400) return make('invalid_arguments');
  if (status === 401) return make('auth_required');
  if (status === 403) return make(apiCode === 'insufficient_scope' ? 'insufficient_scope' : 'forbidden');
  if (status === 404) return make(apiCode === 'feature_disabled' ? 'feature_disabled' : 'not_found');
  if (status === 409) {
    if (apiCode === 'confirmation_stale') return make('confirmation_stale');
    if (apiCode === 'idempotency_in_progress') return make('conflict', retryAfterExtra(headers));
    return make('conflict');
  }
  if (status === 410) return make('expired');
  if (status === 413) return make('too_large');
  if (status === 415) return make('protocol_error');
  if (status === 422) return make('refused');
  if (status === 429) return make('rate_limited', retryAfterExtra(headers));
  if (status >= 500) return make('upstream_unavailable', { retryable: true });
  return make('upstream_error');
}

function retryAfterExtra(headers: Headers): FirstPartyErrorExtra {
  const seconds = retryAfter(headers.get('retry-after'), Date.now());
  return { retryable: true, ...(seconds === undefined ? {} : { retryAfterSeconds: seconds }) };
}

function buildUrl(baseUrl: string, request: ApiRequest): string {
  const url = new URL(`${baseUrl.replace(/\/+$/, '')}${request.path}`);
  for (const [key, value] of Object.entries(request.query ?? {})) {
    if (value !== undefined && value !== '') url.searchParams.set(key, String(value));
  }
  return url.href;
}

export function createApiClient(options: ApiClientOptions): FirstPartyApiClient {
  const { label } = options;
  const fetchImpl: typeof fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const maxBytes = options.maxResponseBytes ?? MAX_API_RESPONSE_BYTES;
  const timeoutMs = options.timeoutMs ?? API_TIMEOUT_MS;
  return {
    async call(request, context) {
      const headers: Record<string, string> = { authorization: `Bearer ${context.token}`, accept: 'application/json' };
      if (request.body !== undefined) headers['content-type'] = 'application/json';
      if (request.idempotencyKey !== undefined) headers['idempotency-key'] = request.idempotencyKey;
      const timeout = AbortSignal.timeout(timeoutMs);
      const signal = context.signal ? AbortSignal.any([context.signal, timeout]) : timeout;
      const failed = (fallback: () => FirstPartyApiError) => {
        if (context.signal?.aborted) return apiError('cancelled', `The ${label} request was cancelled`);
        if (timeout.aborted) return apiError('timeout', `The ${label} did not answer in time`, { retryable: true });
        return fallback();
      };
      let response: Response;
      try {
        response = await fetchImpl(buildUrl(options.baseUrl, request), {
          method: request.method,
          headers,
          ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
          redirect: 'manual',
          signal,
        });
      } catch {
        throw failed(() => apiError('transport_error', `The ${label} could not be reached`, { retryable: true }));
      }
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel().catch(() => undefined);
        throw apiError('protocol_error', `The ${label} answered with a redirect (HTTP ${response.status})`);
      }
      let text: string;
      try {
        text = await readBoundedText(response, maxBytes);
      } catch (error) {
        if (error instanceof BodyTooLargeError) {
          throw apiError('too_large', `The ${label} response exceeds ${maxBytes} bytes`, { status: response.status });
        }
        throw failed(() => apiError('transport_error', `The ${label} response could not be read`, { retryable: true }));
      }
      let body: unknown;
      try {
        body = text.length > 0 ? JSON.parse(stripSecrets(text, context.secrets)) : undefined;
      } catch {
        body = undefined;
        if (response.ok) {
          throw apiError('protocol_error', `The ${label} answered with a body that is not JSON`, {
            status: response.status,
          });
        }
      }
      if (!response.ok) throw responseError(label, response.status, body, response.headers, context.secrets);
      return { body: body ?? null, replayed: response.headers.get('idempotent-replayed') === 'true' };
    },
  };
}
