import { BodyTooLargeError, readBoundedText } from '../../net/bounded-body.js';
import { scrubUpstreamText, stripSecrets } from '../../upstream/upstream-error.js';

/**
 * A minimal client for the Build with AK REST API (`/api/build-with-ak`). Every request carries a
 * delegated bearer token for the API audience, never follows a redirect (which could carry the
 * token elsewhere), is bounded in time and response size, and has its response scrubbed of the
 * tokens it was given. Failures become {@link BuildWithAkApiError} with a gateway error code; API
 * text reaches the caller only scrubbed and truncated.
 */

/** Per-request budget, as in the standalone client. */
export const API_TIMEOUT_MS = 30_000;
/** Largest API response read; a larger one fails with `too_large`. */
export const MAX_API_RESPONSE_BYTES = 1024 * 1024;
/** Largest serialized `details` object passed on from an API error. */
const MAX_ERROR_DETAILS_BYTES = 4 * 1024;
/** Longest Retry-After passed on. */
const MAX_RETRY_AFTER_SECONDS = 3600;

export type BuildWithAkErrorCode =
  | 'invalid_arguments'
  | 'auth_required'
  | 'forbidden'
  | 'insufficient_scope'
  | 'not_found'
  | 'conflict'
  | 'too_large'
  | 'rate_limited'
  | 'upstream_unavailable'
  | 'upstream_error'
  | 'protocol_error'
  | 'transport_error'
  | 'timeout'
  | 'cancelled'
  | 'upload_failed';

export interface BuildWithAkErrorExtra {
  /** HTTP status of the API response, when there was one. */
  status?: number;
  /** The API's own error code (for example `STALE_REVISION`, `LISTING_QUOTA_EXCEEDED`). */
  apiCode?: string;
  /** The API's error details (for example the listing quota and purchase URL), scrubbed and bounded. */
  details?: unknown;
  retryAfterSeconds?: number;
  retryable?: boolean;
  /**
   * The `code` the standalone Build with AK MCP puts in its `{error, code}` body for the same
   * failure, so a client migrating from it can keep its error handling; absent when the standalone
   * server would set none.
   */
  legacyCode?: string;
}

export class BuildWithAkApiError extends Error {
  override name = 'BuildWithAkApiError';
  constructor(
    readonly code: BuildWithAkErrorCode,
    message: string,
    readonly remediation: string,
    readonly extra: BuildWithAkErrorExtra = {},
  ) {
    super(message);
  }
}

export interface ApiRequest {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** Path below the API base URL, starting with `/`. */
  path: string;
  query?: Record<string, string | number | undefined>;
  body?: unknown;
}

export interface ApiCallContext {
  /** Delegated bearer token for the API audience. */
  token: string;
  /** Every token value that must never appear in a result or message (delegated and subject). */
  secrets: readonly string[];
  signal?: AbortSignal | undefined;
}

export interface BuildWithAkApiClient {
  call(request: ApiRequest, context: ApiCallContext): Promise<unknown>;
}

export interface ApiClientOptions {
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

/** The API's details object, scrubbed of tokens and dropped when it is large or not JSON-safe. */
function boundedDetails(details: unknown, secrets: readonly string[]): unknown {
  if (details === undefined || details === null) return undefined;
  let text: string;
  try {
    text = stripSecrets(JSON.stringify(details), secrets);
  } catch {
    return undefined;
  }
  if (text.length > MAX_ERROR_DETAILS_BYTES) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

const REMEDIATION: Record<BuildWithAkErrorCode, string> = {
  invalid_arguments: 'Fix the arguments named in the message and repeat the call.',
  auth_required: 'Sign in to AgentKit MCP again.',
  forbidden: 'Check that your AgentKit account is eligible for Build with AK and owns this listing.',
  insufficient_scope: 'Sign in again and approve the requested Build with AK scope.',
  not_found: 'Check the listing, block or asset id; list your listings with build_with_ak_list_listings.',
  conflict:
    'Read the listing again (build_with_ak_get_listing), merge your change, and retry with its current revision.',
  too_large: 'Reduce the request or response size and retry.',
  rate_limited: 'Wait before retrying.',
  upstream_unavailable: 'Retry shortly.',
  upstream_error: 'Retry later; if it persists, report it.',
  protocol_error: 'Retry later; if it persists, report it.',
  transport_error: 'Retry shortly.',
  timeout: 'Retry shortly.',
  cancelled: 'Repeat the call if it is still needed.',
  upload_failed: 'Create a new upload intent and upload again.',
};

export function apiError(code: BuildWithAkErrorCode, message: string, extra: BuildWithAkErrorExtra = {}) {
  return new BuildWithAkApiError(code, message, REMEDIATION[code], extra);
}

/**
 * The standalone server's code for an API error response: its client normalizes 401/403, 404, 422
 * and 429 and defaults a 409 to `STALE_REVISION`; any other status keeps the API's own code.
 */
function legacyResponseCode(status: number, apiCode: string | undefined): string | undefined {
  if (status === 401 || status === 403) return 'AUTH_FAILED';
  if (status === 404) return 'NOT_FOUND';
  if (status === 409) return apiCode ?? 'STALE_REVISION';
  if (status === 422) return 'VALIDATION_ERROR';
  if (status === 429) return 'RATE_LIMITED';
  return apiCode;
}

/** The gateway error for an API error response; the envelope is `{ error, message?, code?, details? }`. */
function responseError(status: number, envelope: unknown, headers: Headers, secrets: readonly string[]) {
  const body = isObject(envelope) ? envelope : {};
  const raw = typeof body.error === 'string' ? body.error : typeof body.message === 'string' ? body.message : '';
  const text = raw ? scrubUpstreamText(raw, secrets) : '';
  const message = text ? `Build with AK answered HTTP ${status}: ${text}` : `Build with AK answered HTTP ${status}`;
  const extra: BuildWithAkErrorExtra = { status };
  // Only a code matching this pattern is passed on, so an arbitrary upstream string is never echoed.
  // A code that fails it is dropped: `legacyCode` then falls back to the status mapping (409 gives
  // `STALE_REVISION`, other unmapped statuses none), where the standalone server passes the raw code
  // through. Every code the API sends today matches.
  if (typeof body.code === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(body.code)) extra.apiCode = body.code;
  const details = boundedDetails(body.details, secrets);
  if (details !== undefined) extra.details = details;
  const legacyCode = legacyResponseCode(status, extra.apiCode);
  if (legacyCode !== undefined) extra.legacyCode = legacyCode;
  const apiCode = extra.apiCode?.toLowerCase();
  if (status === 400 || status === 422) return apiError('invalid_arguments', message, extra);
  if (status === 401) return apiError('auth_required', message, extra);
  if (status === 403)
    return apiError(apiCode === 'insufficient_scope' ? 'insufficient_scope' : 'forbidden', message, extra);
  if (status === 404) return apiError('not_found', message, extra);
  if (status === 409) return apiError('conflict', message, extra);
  if (status === 413) return apiError('too_large', message, extra);
  if (status === 429) {
    const seconds = retryAfter(headers.get('retry-after'), Date.now());
    return apiError('rate_limited', message, {
      ...extra,
      retryable: true,
      ...(seconds === undefined ? {} : { retryAfterSeconds: seconds }),
    });
  }
  if (status >= 500) return apiError('upstream_unavailable', message, { ...extra, retryable: true });
  return apiError('upstream_error', message, extra);
}

function buildUrl(baseUrl: string, request: ApiRequest): string {
  const url = new URL(`${baseUrl.replace(/\/+$/, '')}${request.path}`);
  for (const [key, value] of Object.entries(request.query ?? {})) {
    if (value !== undefined && value !== '') url.searchParams.set(key, String(value));
  }
  return url.href;
}

export function createApiClient(options: ApiClientOptions): BuildWithAkApiClient {
  const fetchImpl: typeof fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const maxBytes = options.maxResponseBytes ?? MAX_API_RESPONSE_BYTES;
  const timeoutMs = options.timeoutMs ?? API_TIMEOUT_MS;
  return {
    async call(request, context) {
      const headers: Record<string, string> = { authorization: `Bearer ${context.token}`, accept: 'application/json' };
      if (request.body !== undefined) headers['content-type'] = 'application/json';
      const timeout = AbortSignal.timeout(timeoutMs);
      const signal = context.signal ? AbortSignal.any([context.signal, timeout]) : timeout;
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
        if (context.signal?.aborted) {
          throw apiError('cancelled', 'The Build with AK request was cancelled', { legacyCode: 'TIMEOUT' });
        }
        if (timeout.aborted) {
          throw apiError('timeout', 'Build with AK did not answer in time', { retryable: true, legacyCode: 'TIMEOUT' });
        }
        throw apiError('transport_error', 'Build with AK could not be reached', {
          retryable: true,
          legacyCode: 'NETWORK_ERROR',
        });
      }
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel().catch(() => undefined);
        throw apiError('protocol_error', `Build with AK answered with a redirect (HTTP ${response.status})`);
      }
      let text: string;
      try {
        text = await readBoundedText(response, maxBytes);
      } catch (error) {
        if (error instanceof BodyTooLargeError) {
          throw apiError('too_large', `The Build with AK response exceeds ${maxBytes} bytes`, {
            status: response.status,
          });
        }
        if (context.signal?.aborted) throw apiError('cancelled', 'The Build with AK request was cancelled');
        if (timeout.aborted) throw apiError('timeout', 'Build with AK did not answer in time', { retryable: true });
        throw apiError('transport_error', 'The Build with AK response could not be read', { retryable: true });
      }
      let body: unknown;
      try {
        body = text.length > 0 ? JSON.parse(stripSecrets(text, context.secrets)) : undefined;
      } catch {
        body = undefined;
        if (response.ok) {
          throw apiError('protocol_error', 'Build with AK answered with a body that is not JSON', {
            status: response.status,
          });
        }
      }
      if (!response.ok) throw responseError(response.status, body, response.headers, context.secrets);
      return body ?? null;
    },
  };
}
