import { type GatewayConfig, isLoopback } from '../config.js';
import { BodyTooLargeError, readBoundedText } from '../net/bounded-body.js';
import type { Principal } from './verifier.js';

/**
 * RFC 8693 delegated token exchange for first-party modules: the gateway, as a confidential client
 * of the AgentKit authorization server, trades the caller's AgentKit MCP access token for a
 * short-lived token whose audience is one first-party API, narrowed to named scopes the caller's
 * token already holds. The token endpoint comes from the authorization server's RFC 8414 metadata.
 *
 * Tokens and the client secret are never logged, put in an error, or written to storage: delegated
 * tokens live only in this isolate's memory, keyed by subject, client, grant, audience and scopes,
 * and are reused only while both they and the subject token are valid.
 */

export const TOKEN_EXCHANGE_GRANT = 'urn:ietf:params:oauth:grant-type:token-exchange';
export const ACCESS_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:access_token';
/** Budget for one authorization server request (metadata or token). */
export const TOKEN_EXCHANGE_TIMEOUT_MS = 10_000;
/** How long discovered authorization server metadata is reused. */
export const AS_METADATA_TTL_MS = 60 * 60 * 1000;
/** A delegated token is never reused for longer than this, whatever `expires_in` says. */
export const MAX_DELEGATED_TOKEN_CACHE_SECONDS = 300;
/** A cached delegated token is reused only while it has at least this many seconds left. */
export const DELEGATED_TOKEN_REUSE_MARGIN_SECONDS = 5;
/** Delegated tokens one isolate keeps; past it expired entries go first, then the oldest. */
export const MAX_CACHED_DELEGATED_TOKENS = 1_000;
/** Largest authorization server response read. */
const MAX_AS_RESPONSE_BYTES = 64 * 1024;

export type TokenExchangeErrorCode =
  /** The operator has not configured the gateway's exchange client. */
  | 'exchange_not_configured'
  /** The authorization server could not be reached, refused the client, or answered unusably. */
  | 'exchange_unavailable'
  /** The subject token or its grant is no longer accepted; the user signs in again. */
  | 'auth_required'
  /** The caller's grant lacks a scope the operation needs. */
  | 'insufficient_scope'
  /** The authorization server refused this delegation for the account. */
  | 'access_denied'
  /** The owner stopped every agent (ADR 0061); nothing was exchanged or sent. */
  | 'stopped_by_owner';

/** A refused or failed exchange. Messages are written by the gateway and never carry a token. */
export class TokenExchangeError extends Error {
  override name = 'TokenExchangeError';
  constructor(
    readonly code: TokenExchangeErrorCode,
    message: string,
    /** What the caller should do next. */
    readonly remediation: string,
    /** Whether repeating the same call later can succeed without any change. */
    readonly retryable = false,
  ) {
    super(message);
  }
}

export interface DelegatedToken {
  accessToken: string;
  /** Scopes the delegated token carries: a subset of those requested. */
  scopes: string[];
  /** Unix seconds after which the gateway stops using it. */
  expiresAt: number;
}

export interface TokenExchangeRequest {
  /** The caller's verified AgentKit MCP access token. */
  subjectToken: string;
  /** The verified principal of `subjectToken`: keys the cache and bounds its lifetime. */
  principal: Principal;
  /** The first-party API audience (`resource`). */
  audience: string;
  /** Scopes to request; each must already be in the principal's token. */
  scopes: readonly string[];
  /**
   * Told how the delegated token cache answered: `hit` (a cached token was reused), `shared` (an
   * exchange already in flight for the same key was joined) or `miss` (a new exchange started). For
   * tracing only; it never sees a token.
   */
  onCache?: (result: 'hit' | 'shared' | 'miss') => void;
}

export interface TokenExchanger {
  /** Whether the exchange client is configured; `exchange` refuses with `exchange_not_configured` otherwise. */
  readonly configured: boolean;
  exchange(request: TokenExchangeRequest): Promise<DelegatedToken>;
}

export interface TokenExchangerOptions {
  /** Underlying fetch (tests inject a fake authorization server). */
  fetch?: typeof fetch;
  /** Clock in Unix milliseconds. */
  now?: () => number;
  /** Cache bound; defaults to {@link MAX_CACHED_DELEGATED_TOKENS}. */
  maxEntries?: number;
}

const notConfigured = () =>
  new TokenExchangeError(
    'exchange_not_configured',
    'Delegated token exchange is not configured on this gateway',
    'The operator must set AGENTKIT_MCP_GATEWAY_CLIENT_ID and the AGENTKIT_MCP_GATEWAY_CLIENT_SECRET secret.',
  );

const unavailable = (message: string, retryable = true) =>
  new TokenExchangeError(
    'exchange_unavailable',
    message,
    retryable ? 'Retry shortly.' : 'The operator must check the gateway token-exchange configuration.',
    retryable,
  );

/** Log why an exchange step failed: a reason, an HTTP status and a registered error code only. */
function logFailure(reason: string, status?: number, oauthError?: unknown): void {
  const error = typeof oauthError === 'string' && /^[a-z_]{1,64}$/.test(oauthError) ? oauthError : undefined;
  console.error(JSON.stringify({ event: 'token_exchange_failed', reason, status, error }));
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** An https URL (http only for a loopback host) without credentials or fragment, else null. */
function endpointUrl(value: unknown): URL | null {
  if (typeof value !== 'string') return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  const secure = url.protocol === 'https:' || (url.protocol === 'http:' && isLoopback(url.hostname));
  return secure && !url.username && !url.password && !url.hash ? url : null;
}

/**
 * One authorization server request, without following redirects and with a bounded JSON body. It
 * is bounded by its own timeout, not a caller's signal: concurrent callers share one exchange, so one
 * caller cancelling must not fail the others.
 */
async function requestJson(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
): Promise<{ status: number; body: unknown }> {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      ...init,
      // A redirect is answered, never followed: the request body carries the client secret.
      redirect: 'manual',
      signal: AbortSignal.timeout(TOKEN_EXCHANGE_TIMEOUT_MS),
    });
  } catch {
    logFailure('network_error');
    throw unavailable('The authorization server could not be reached');
  }
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => undefined);
    logFailure('redirected', response.status);
    throw unavailable('The authorization server answered with a redirect', false);
  }
  let text: string;
  try {
    text = await readBoundedText(response, MAX_AS_RESPONSE_BYTES);
  } catch (error) {
    logFailure(error instanceof BodyTooLargeError ? 'response_too_large' : 'read_failed', response.status);
    throw unavailable('The authorization server response could not be read');
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  return { status: response.status, body };
}

interface CacheEntry {
  token: DelegatedToken;
}

/**
 * The delegated token exchanger for this configuration. Without `config.gatewayClient` it still
 * exists, so a module can report the gap, but every exchange refuses with `exchange_not_configured`.
 */
export function createTokenExchanger(
  config: Pick<GatewayConfig, 'issuer' | 'gatewayClient'>,
  options: TokenExchangerOptions = {},
): TokenExchanger {
  const fetchImpl: typeof fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const now = options.now ?? Date.now;
  const maxEntries = options.maxEntries ?? MAX_CACHED_DELEGATED_TOKENS;
  const client = config.gatewayClient;
  const cache = new Map<string, CacheEntry>();
  const inFlight = new Map<string, Promise<DelegatedToken>>();
  let metadata: { tokenEndpoint: string; expiresAt: number } | undefined;
  let metadataPending: Promise<string> | undefined;

  /** The token endpoint from RFC 8414 metadata, reused for {@link AS_METADATA_TTL_MS}. */
  async function tokenEndpoint(): Promise<string> {
    if (metadata && metadata.expiresAt > now()) return metadata.tokenEndpoint;
    metadataPending ??= discover().finally(() => {
      metadataPending = undefined;
    });
    return metadataPending;
  }

  async function discover(): Promise<string> {
    const issuer = new URL(config.issuer);
    const path = issuer.pathname === '/' ? '' : issuer.pathname;
    const url = `${issuer.origin}/.well-known/oauth-authorization-server${path}`;
    const { status, body } = await requestJson(fetchImpl, url, { headers: { accept: 'application/json' } });
    if (status !== 200 || !isObject(body)) {
      logFailure('metadata_unavailable', status);
      throw unavailable('The authorization server metadata is unavailable');
    }
    // RFC 8414 section 3.3: the metadata must name exactly the configured issuer.
    if (body.issuer !== config.issuer) {
      logFailure('metadata_issuer_mismatch', status);
      throw unavailable('The authorization server metadata names another issuer', false);
    }
    const endpoint = endpointUrl(body.token_endpoint);
    // The client secret goes to this endpoint, so it must stay on the issuer's own origin.
    if (!endpoint || endpoint.origin !== issuer.origin) {
      logFailure('metadata_token_endpoint_invalid', status);
      throw unavailable('The authorization server metadata has no usable token endpoint', false);
    }
    const grants = body.grant_types_supported;
    if (Array.isArray(grants) && !grants.includes(TOKEN_EXCHANGE_GRANT)) {
      logFailure('exchange_grant_unsupported', status);
      throw unavailable('The authorization server does not support token exchange', false);
    }
    metadata = { tokenEndpoint: endpoint.href, expiresAt: now() + AS_METADATA_TTL_MS };
    return endpoint.href;
  }

  function remember(key: string, token: DelegatedToken): void {
    if (cache.size >= maxEntries) {
      const nowSeconds = now() / 1000;
      for (const [k, entry] of cache) if (entry.token.expiresAt <= nowSeconds) cache.delete(k);
      while (cache.size >= maxEntries) {
        const oldest = cache.keys().next().value;
        if (oldest === undefined) break;
        cache.delete(oldest);
      }
    }
    cache.set(key, { token });
  }

  async function exchangeOnce(request: TokenExchangeRequest, scopes: string[]): Promise<DelegatedToken> {
    if (!client) throw notConfigured();
    const endpoint = await tokenEndpoint();
    const form = new URLSearchParams({
      grant_type: TOKEN_EXCHANGE_GRANT,
      client_id: client.clientId,
      client_secret: client.clientSecret,
      subject_token: request.subjectToken,
      subject_token_type: ACCESS_TOKEN_TYPE,
      requested_token_type: ACCESS_TOKEN_TYPE,
      resource: request.audience,
      scope: scopes.join(' '),
    });
    const { status, body } = await requestJson(fetchImpl, endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: form.toString(),
    });
    if (status !== 200) throw refusal(status, isObject(body) ? body.error : undefined, scopes);
    return acceptResponse(body, request, scopes);
  }

  function acceptResponse(body: unknown, request: TokenExchangeRequest, scopes: string[]): DelegatedToken {
    const invalid = () => {
      logFailure('invalid_success_response', 200);
      return unavailable('The authorization server returned an unusable exchange response', false);
    };
    if (!isObject(body)) throw invalid();
    const { access_token: accessToken, token_type: tokenType, expires_in: expiresIn } = body;
    // RFC 8693 section 2.2.1: `scope` may be omitted when it is exactly what was requested.
    const granted =
      body.scope === undefined ? scopes : typeof body.scope === 'string' ? body.scope.split(' ').filter(Boolean) : null;
    if (
      typeof accessToken !== 'string' ||
      accessToken.length === 0 ||
      accessToken.length > 16_384 ||
      /\s/.test(accessToken) ||
      accessToken === request.subjectToken ||
      typeof tokenType !== 'string' ||
      tokenType.toLowerCase() !== 'bearer' ||
      typeof expiresIn !== 'number' ||
      !Number.isInteger(expiresIn) ||
      expiresIn <= 0 ||
      'refresh_token' in body ||
      (body.issued_token_type !== undefined && body.issued_token_type !== ACCESS_TOKEN_TYPE) ||
      !granted ||
      granted.some((scope) => !scopes.includes(scope))
    ) {
      throw invalid();
    }
    if (granted.length === 0) {
      throw new TokenExchangeError(
        'insufficient_scope',
        'The authorization server granted none of the requested scopes',
        `Sign in again and approve the ${scopes.join(' ')} scope.`,
      );
    }
    const nowSeconds = Math.floor(now() / 1000);
    const expiresAt = Math.min(
      nowSeconds + Math.min(expiresIn, MAX_DELEGATED_TOKEN_CACHE_SECONDS),
      request.principal.expiresAt > 0 ? request.principal.expiresAt : Number.POSITIVE_INFINITY,
    );
    return { accessToken, scopes: granted, expiresAt };
  }

  return {
    configured: Boolean(client),
    async exchange(request) {
      if (!client) throw notConfigured();
      const scopes = [...new Set(request.scopes)].sort();
      if (scopes.length === 0) throw new RangeError('token exchange needs at least one scope');
      const missing = scopes.filter((scope) => !request.principal.scopes.includes(scope));
      if (missing.length > 0) {
        throw new TokenExchangeError(
          'insufficient_scope',
          `This operation requires the ${missing.join(' ')} scope`,
          `Sign in again and approve the ${missing.join(' ')} scope.`,
        );
      }
      const { subject, clientId, grantId } = request.principal;
      // The grant is part of the key: a token minted from one grant never serves another grant.
      const key = JSON.stringify([subject, clientId, grantId ?? '', request.audience, scopes]);
      const nowSeconds = now() / 1000;
      const cached = cache.get(key);
      if (cached && cached.token.expiresAt - DELEGATED_TOKEN_REUSE_MARGIN_SECONDS > nowSeconds) {
        request.onCache?.('hit');
        return cached.token;
      }
      if (cached) cache.delete(key);
      let pending = inFlight.get(key);
      request.onCache?.(pending ? 'shared' : 'miss');
      if (!pending) {
        pending = exchangeOnce(request, scopes)
          .then((token) => {
            remember(key, token);
            return token;
          })
          .finally(() => inFlight.delete(key));
        inFlight.set(key, pending);
      }
      return pending;
    },
  };
}

/** The typed error for a refused exchange; the response body is never echoed. */
function refusal(status: number, oauthError: unknown, scopes: readonly string[]): TokenExchangeError {
  logFailure('rejected', status, oauthError);
  switch (oauthError) {
    case 'invalid_grant':
    case 'invalid_token':
      return new TokenExchangeError(
        'auth_required',
        'Your AgentKit sign-in is no longer valid for this operation',
        'Sign in to AgentKit MCP again.',
      );
    case 'invalid_scope':
    case 'insufficient_scope':
      return new TokenExchangeError(
        'insufficient_scope',
        'Your AgentKit sign-in does not grant the scope this operation needs',
        `Sign in again and approve the ${scopes.join(' ')} scope.`,
      );
    case 'access_denied':
      return new TokenExchangeError(
        'access_denied',
        'The authorization server refused this delegation',
        'Check that your AgentKit account is eligible for this service.',
      );
    case 'invalid_client':
    case 'unauthorized_client':
    case 'invalid_target':
    case 'unsupported_grant_type':
      return unavailable('The authorization server refused the gateway exchange client', false);
    default:
      return unavailable(`The authorization server could not exchange the token (HTTP ${status})`, status >= 500);
  }
}
