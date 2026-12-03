import { SafeFetchError } from '../net/errors.js';

/**
 * Shared plumbing for the gateway's OAuth client: a typed error whose messages are always written
 * by the gateway (never copied from a response body, which could echo a token), and a bounded JSON
 * reader. Every request goes through the SSRF-safe fetch the caller injects.
 */
export type OAuthFlowErrorCode =
  | 'discovery_failed'
  | 'unsupported_server'
  | 'client_registration_failed'
  | 'client_required'
  | 'invalid_state'
  | 'issuer_mismatch'
  | 'authorization_denied'
  | 'token_request_failed'
  | 'invalid_grant'
  | 'invalid_client'
  | 'unauthorized_client'
  | 'too_many_pending'
  | 'blocked_destination';

export class OAuthFlowError extends Error {
  override name = 'OAuthFlowError';
  constructor(
    readonly code: OAuthFlowErrorCode,
    message: string,
  ) {
    super(message);
  }
}

/** Largest OAuth metadata or token response the gateway reads. */
export const MAX_OAUTH_RESPONSE_BYTES = 256 * 1024;
/** Per-request budget for one OAuth HTTP exchange. */
export const OAUTH_TIMEOUT_MS = 15_000;

/** A short OAuth `error` code such as `invalid_grant`, safe to echo; anything else is dropped. */
export function safeErrorCode(value: unknown): string | null {
  return typeof value === 'string' && /^[a-z0-9_.-]{1,64}$/i.test(value) ? value : null;
}

/** `scheme://host` of a URL, the most a gateway message ever names. */
export function describeEndpoint(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return 'an invalid URL';
  }
}

export interface JsonResponse {
  status: number;
  headers: Headers;
  body: unknown;
}

/**
 * Fetch and parse a JSON response. A refused destination becomes `blocked_destination`, any other
 * transport failure `failCode`; a body that is not JSON is `body: undefined` so the caller decides.
 */
export async function fetchJson(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  failCode: OAuthFlowErrorCode,
  what: string,
): Promise<JsonResponse> {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      ...init,
      headers: { accept: 'application/json', ...(init.headers as Record<string, string> | undefined) },
    });
  } catch (error) {
    throw transportError(error, failCode, what, url);
  }
  let text: string;
  try {
    text = await response.text();
  } catch (error) {
    throw transportError(error, failCode, what, url);
  }
  let body: unknown;
  try {
    body = text.length > 0 ? JSON.parse(text) : undefined;
  } catch {
    body = undefined;
  }
  return { status: response.status, headers: response.headers, body };
}

function transportError(error: unknown, failCode: OAuthFlowErrorCode, what: string, url: string): OAuthFlowError {
  if (error instanceof SafeFetchError) {
    // The guard's messages name at most scheme://host.
    if (error.code === 'blocked_destination' || error.code === 'insecure_scheme' || error.code === 'dns_failed') {
      return new OAuthFlowError('blocked_destination', `${what} refused (${error.code}): ${error.message}`);
    }
    return new OAuthFlowError(failCode, `${what} at ${describeEndpoint(url)} failed (${error.code})`);
  }
  return new OAuthFlowError(failCode, `${what} at ${describeEndpoint(url)} could not be reached`);
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function randomToken(bytes = 32): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(bytes)));
}

export async function sha256Base64Url(value: string): Promise<string> {
  return toBase64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))));
}
