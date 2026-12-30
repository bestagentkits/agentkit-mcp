import { SCOPES } from '../auth/scopes.js';
import { isLoopback } from '../config.js';
import { BodyTooLargeError, readBoundedText } from '../net/bounded-body.js';
import { base64Url } from './session.js';

/**
 * The console as a public OAuth client (`token_endpoint_auth_method: none`) of the AgentKit
 * authorization server: authorization code with PKCE (S256), refresh, and revocation on sign-out.
 * Endpoints come from the server's RFC 8414 metadata. Tokens are never logged or put in an error.
 */

/** Budget for one authorization server request. */
export const CONSOLE_AS_TIMEOUT_MS = 10_000;
/** Budget for the best-effort revocation on sign-out, which must never hold sign-out up for long. */
export const CONSOLE_REVOKE_TIMEOUT_MS = 3_000;
/** How long discovered metadata is reused. */
const METADATA_TTL_MS = 60 * 60 * 1000;
/** Largest authorization server response read. */
const MAX_RESPONSE_BYTES = 64 * 1024;
/** Longest refresh token accepted; the sealed cookie must stay within one cookie. */
const MAX_REFRESH_TOKEN_LENGTH = 2048;
/** Longest access token read from a token response; the session applies its own tighter bound. */
const MAX_ACCESS_TOKEN_LENGTH = 16_384;

/** The scopes the console asks for: management and diagnostics reads, never `mcp:invoke`. */
export const CONSOLE_OAUTH_SCOPES = ['mcp:manage', 'observability:read'] as const;

/**
 * The console's scope request. With `SUBSCRIPTIONS_ENABLED` it adds `subscriptions:manage`, so the
 * console is the owner's trusted decision surface for subscriptions; it never asks for a quota
 * scope (`subscriptions:read`, `:refresh`, `:diagnose`), `subscriptions:report` or `mcp:invoke`,
 * any of which would make the decider gate refuse its decisions. With `SWARM_ENABLED` it adds
 * `swarm:manage` for the same reason, and never `swarm:run`.
 */
export function consoleOAuthScopes(subscriptionsEnabled: boolean, swarmEnabled = false, sshEnabled = false): string[] {
  return [
    ...CONSOLE_OAUTH_SCOPES,
    ...(subscriptionsEnabled ? ['subscriptions:manage'] : []),
    ...(swarmEnabled ? ['swarm:manage'] : []),
    ...(sshEnabled ? [SCOPES.sshManage, SCOPES.sshApprove] : []),
  ];
}

export type ConsoleAuthorizationErrorKind =
  /** The server could not be reached, answered 5xx, or its metadata is unusable. */
  | 'unavailable'
  /** The server refused the grant (expired or reused code, revoked refresh token, ...). */
  | 'refused';

/** A failed authorization server step. The message is written by the gateway and never carries a token. */
export class ConsoleAuthorizationError extends Error {
  override name = 'ConsoleAuthorizationError';
  constructor(
    readonly kind: ConsoleAuthorizationErrorKind,
    message: string,
  ) {
    super(message);
  }
}

export interface ConsoleTokens {
  accessToken: string;
  /** Absent when the server issued none (or, on refresh, did not rotate it). */
  refreshToken?: string;
}

export interface ConsoleAuthorizationClient {
  /** The authorization request URL for a started sign-in. */
  authorizeUrl(params: { state: string; codeChallenge: string }): Promise<string>;
  /** Trades an authorization code (and the PKCE verifier) for tokens. */
  exchangeCode(params: { code: string; verifier: string }): Promise<ConsoleTokens>;
  /** Trades a refresh token for a new access token (and possibly a rotated refresh token). */
  refresh(refreshToken: string): Promise<ConsoleTokens>;
  /** Best-effort revocation of a refresh token; never throws. */
  revoke(refreshToken: string): Promise<void>;
}

export interface ConsoleAuthorizationClientOptions {
  issuer: string;
  clientId: string;
  /** `${resource origin}/console/callback`. */
  redirectUri: string;
  /** The gateway's resource (RFC 8707 `resource`), so the token is issued for this audience. */
  resource: string;
  /** The scopes to ask for; {@link CONSOLE_OAUTH_SCOPES} when unset. */
  scopes?: readonly string[];
  fetch?: typeof fetch;
  /** Unix milliseconds. */
  now?: () => number;
}

interface Metadata {
  sshSupported: boolean;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  revocationEndpoint?: string;
  expiresAt: number;
}

/** Log why a step failed: a reason, an HTTP status and a registered error code only. */
function logFailure(reason: string, status?: number, oauthError?: unknown): void {
  const error = typeof oauthError === 'string' && /^[a-z_]{1,64}$/.test(oauthError) ? oauthError : undefined;
  console.error(JSON.stringify({ event: 'console_oauth_failed', reason, status, error }));
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** An https URL (http only on loopback) without credentials or fragment, else null. */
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

/** A PKCE pair: a 256-bit verifier and its S256 challenge. */
export async function pkcePair(): Promise<{ verifier: string; challenge: string }> {
  const verifier = base64Url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return { verifier, challenge: base64Url(new Uint8Array(digest)) };
}

/** A random `state` (base64url, 256 bits). */
export function newLoginState(): string {
  return base64Url(crypto.getRandomValues(new Uint8Array(32)));
}

export function createConsoleAuthorizationClient(
  options: ConsoleAuthorizationClientOptions,
): ConsoleAuthorizationClient {
  const fetchImpl: typeof fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const now = options.now ?? Date.now;
  const issuer = new URL(options.issuer);
  let metadata: Metadata | undefined;
  let pending: Promise<Metadata> | undefined;

  async function request(url: string, init: RequestInit, timeoutMs = CONSOLE_AS_TIMEOUT_MS) {
    let response: Response;
    try {
      // A redirect is answered, never followed: token requests carry a code or a refresh token.
      response = await fetchImpl(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    } catch {
      logFailure('network_error');
      throw new ConsoleAuthorizationError('unavailable', 'The authorization server could not be reached');
    }
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      logFailure('redirected', response.status);
      throw new ConsoleAuthorizationError('unavailable', 'The authorization server answered with a redirect');
    }
    let text: string;
    try {
      text = await readBoundedText(response, MAX_RESPONSE_BYTES);
    } catch (error) {
      logFailure(error instanceof BodyTooLargeError ? 'response_too_large' : 'read_failed', response.status);
      throw new ConsoleAuthorizationError('unavailable', 'The authorization server response could not be read');
    }
    let body: unknown;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {
      body = undefined;
    }
    return { status: response.status, body };
  }

  async function discover(): Promise<Metadata> {
    const path = issuer.pathname === '/' ? '' : issuer.pathname;
    const { status, body } = await request(`${issuer.origin}/.well-known/oauth-authorization-server${path}`, {
      headers: { accept: 'application/json' },
    });
    const unusable = (reason: string) => {
      logFailure(reason, status);
      return new ConsoleAuthorizationError('unavailable', 'The authorization server metadata is unusable');
    };
    if (status !== 200 || !isObject(body)) throw unusable('metadata_unavailable');
    // RFC 8414 section 3.3: the metadata must name the configured issuer (which config stores
    // without a trailing slash, so one on either side is not a mismatch).
    if (typeof body.issuer !== 'string' || body.issuer.replace(/\/$/, '') !== options.issuer.replace(/\/$/, '')) {
      throw unusable('metadata_issuer_mismatch');
    }
    const authorization = endpointUrl(body.authorization_endpoint);
    const token = endpointUrl(body.token_endpoint);
    if (!authorization || !token) throw unusable('metadata_endpoint_invalid');
    // Codes and refresh tokens go to the token and revocation endpoints: they stay on the issuer's origin.
    if (token.origin !== issuer.origin) throw unusable('metadata_endpoint_invalid');
    const methods = body.code_challenge_methods_supported;
    if (Array.isArray(methods) && !methods.includes('S256')) throw unusable('pkce_unsupported');
    const grants = body.grant_types_supported;
    if (Array.isArray(grants) && !grants.includes('authorization_code')) throw unusable('code_grant_unsupported');
    const revocation = endpointUrl(body.revocation_endpoint);
    return {
      // Hosted issuers intentionally omit console-only scopes from discovery. The public
      // discovery scope signals SSH support there. Older issuers must still support sign-in.
      sshSupported:
        Array.isArray(body.scopes_supported) &&
        (body.scopes_supported.includes(SCOPES.sshDiscover) ||
          (body.scopes_supported.includes(SCOPES.sshManage) && body.scopes_supported.includes(SCOPES.sshApprove))),
      authorizationEndpoint: authorization.href,
      tokenEndpoint: token.href,
      ...(revocation && revocation.origin === issuer.origin ? { revocationEndpoint: revocation.href } : {}),
      expiresAt: now() + METADATA_TTL_MS,
    };
  }

  async function metadataOf(): Promise<Metadata> {
    if (metadata && metadata.expiresAt > now()) return metadata;
    pending ??= discover()
      .then((found) => {
        metadata = found;
        return found;
      })
      .finally(() => {
        pending = undefined;
      });
    return pending;
  }

  async function tokenRequest(form: Record<string, string>): Promise<ConsoleTokens> {
    const { tokenEndpoint } = await metadataOf();
    const { status, body } = await request(tokenEndpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams({ ...form, client_id: options.clientId, resource: options.resource }).toString(),
    });
    if (status !== 200) {
      logFailure('token_refused', status, isObject(body) ? body.error : undefined);
      // A 4xx is the server's answer about this grant; anything else may pass.
      if (status >= 400 && status < 500 && status !== 429) {
        throw new ConsoleAuthorizationError('refused', 'The authorization server refused the grant');
      }
      throw new ConsoleAuthorizationError('unavailable', 'The authorization server could not issue a token');
    }
    const invalid = () => {
      logFailure('invalid_token_response', status);
      return new ConsoleAuthorizationError('refused', 'The authorization server returned an unusable token response');
    };
    if (!isObject(body)) throw invalid();
    const { access_token: accessToken, token_type: tokenType, refresh_token: refreshToken } = body;
    if (
      typeof accessToken !== 'string' ||
      accessToken.length === 0 ||
      accessToken.length > MAX_ACCESS_TOKEN_LENGTH ||
      /\s/.test(accessToken) ||
      typeof tokenType !== 'string' ||
      tokenType.toLowerCase() !== 'bearer'
    ) {
      throw invalid();
    }
    if (refreshToken === undefined || refreshToken === null) return { accessToken };
    if (
      typeof refreshToken !== 'string' ||
      refreshToken.length === 0 ||
      refreshToken.length > MAX_REFRESH_TOKEN_LENGTH ||
      /\s/.test(refreshToken)
    ) {
      throw invalid();
    }
    return { accessToken, refreshToken };
  }

  return {
    async authorizeUrl({ state, codeChallenge }) {
      const meta = await metadataOf();
      const url = new URL(meta.authorizationEndpoint);
      url.search = new URLSearchParams({
        response_type: 'code',
        client_id: options.clientId,
        redirect_uri: options.redirectUri,
        scope: (options.scopes ?? CONSOLE_OAUTH_SCOPES)
          .filter((scope) => !scope.startsWith('ssh:') || meta.sshSupported)
          .join(' '),
        resource: options.resource,
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
        state,
      }).toString();
      return url.href;
    },
    exchangeCode({ code, verifier }) {
      return tokenRequest({
        grant_type: 'authorization_code',
        code,
        code_verifier: verifier,
        redirect_uri: options.redirectUri,
      });
    },
    refresh(refreshToken) {
      return tokenRequest({ grant_type: 'refresh_token', refresh_token: refreshToken });
    },
    async revoke(refreshToken) {
      // The whole step, discovery included, is bounded: signing out must never wait long.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          logFailure('revoke_timeout');
          resolve();
        }, CONSOLE_REVOKE_TIMEOUT_MS);
      });
      await Promise.race([revokeOnce(refreshToken), deadline]);
      clearTimeout(timer);
    },
  };

  async function revokeOnce(refreshToken: string): Promise<void> {
    try {
      const { revocationEndpoint } = await metadataOf();
      if (!revocationEndpoint) return;
      const { status } = await request(
        revocationEndpoint,
        {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            token: refreshToken,
            token_type_hint: 'refresh_token',
            client_id: options.clientId,
          }).toString(),
        },
        CONSOLE_REVOKE_TIMEOUT_MS,
      );
      if (status !== 200) logFailure('revoke_refused', status);
    } catch {
      // Best effort: the failure is already logged, and signing out must always work.
    }
  }
}
