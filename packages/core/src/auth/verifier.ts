import type { AuthInfo } from '@modelcontextprotocol/server';
import { OAuthError, OAuthErrorCode } from '@modelcontextprotocol/server';
import { createRemoteJWKSet, errors, type JWTPayload, type JWTVerifyGetKey, jwtVerify } from 'jose';
import type { GatewayConfig } from '../config.js';

/** Claims the AgentKit authorization server puts on access tokens. */
export interface AccessTokenClaims extends JWTPayload {
  scope?: string;
  client_id?: string;
  /** `service` on a client credentials token, whose `sub` is the client ID. */
  principal_type?: string;
  /** Whether a service client belongs to a `user` or a `team`. */
  owner_type?: string;
  /** The user or team id a service client belongs to. */
  owner_id?: string;
  grant_id?: string;
}

export interface Principal {
  /** Stable subject (AgentKit user id or service principal id). */
  subject: string;
  clientId: string;
  scopes: string[];
  grantId?: string;
  /** Unix seconds. */
  expiresAt: number;
}

/** Raised when the issuer's keys cannot be fetched; the gateway answers 503, not 401. */
export class TokenVerificationUnavailableError extends Error {
  override name = 'TokenVerificationUnavailableError';
}

/** jose errors that mean the token itself is bad, as opposed to the key set being unreachable. */
const TOKEN_ERRORS = [
  errors.JWTExpired,
  errors.JWTClaimValidationFailed,
  errors.JWTInvalid,
  errors.JWSInvalid,
  errors.JWSSignatureVerificationFailed,
  errors.JOSEAlgNotAllowed,
  errors.JOSENotSupported,
  errors.JWKSNoMatchingKey,
  errors.JWKSMultipleMatchingKeys,
];

/** The one answer for every bad token, so a refusal never says which check failed. */
function invalidToken(): OAuthError {
  return new OAuthError(OAuthErrorCode.InvalidToken, 'Access token is invalid, expired or not issued for this server');
}

/**
 * The user a verified token acts for. That is `sub`, including for a client acting on a user's behalf
 * (its `client_id` differs from `sub`, and a delegated token adds an RFC 8693 `act` claim naming the
 * actor). A client credentials token (RFC 9068 section 2.2) carries the client's own identifier in
 * `sub`; the AgentKit authorization server marks it `principal_type: service` and names its owner in
 * `owner_type` and `owner_id`. A service client owned by a user resolves to that user. One owned by a
 * team, or a token whose `sub` is its client ID without a user owner, resolves to no owner, because a
 * team's members cannot be checked offline.
 */
function tokenOwner(payload: AccessTokenClaims): string | undefined {
  if (typeof payload.sub !== 'string' || payload.sub === '') return undefined;
  const service =
    payload.principal_type === 'service' || (payload.client_id !== undefined && payload.sub === payload.client_id);
  if (!service) return payload.sub;
  return payload.owner_type === 'user' && typeof payload.owner_id === 'string' && payload.owner_id !== ''
    ? payload.owner_id
    : undefined;
}

/**
 * Verifies AgentKit access tokens locally: signature against the issuer JWKS, exact issuer,
 * exact audience (this instance's resource URL, RFC 8707) and expiry. The token is never
 * forwarded upstream. Only ES256 access tokens typed `at+jwt` (RFC 9068) are accepted, matching
 * the AgentKit authorization server. With `ownerSubject` configured, a token whose owner
 * ({@link tokenOwner}) is not that subject is refused with the same `invalid_token` answer.
 */
export function createTokenVerifier(config: GatewayConfig, keySet?: JWTVerifyGetKey) {
  const jwks = keySet ?? createRemoteJWKSet(new URL(config.jwksUrl ?? `${config.issuer}/.well-known/jwks.json`));
  return {
    async verifyAccessToken(token: string): Promise<AuthInfo> {
      let payload: AccessTokenClaims;
      try {
        ({ payload } = await jwtVerify<AccessTokenClaims>(token, jwks, {
          issuer: config.issuer,
          audience: config.resourceUrl,
          algorithms: ['ES256'],
          typ: 'at+jwt',
          requiredClaims: ['sub', 'exp'],
          clockTolerance: 5,
        }));
      } catch (error) {
        if (!TOKEN_ERRORS.some((type) => error instanceof type)) {
          throw new TokenVerificationUnavailableError('Authorization server keys are unavailable');
        }
        throw invalidToken();
      }
      if (config.ownerSubject !== undefined && tokenOwner(payload) !== config.ownerSubject) {
        // A fixed line with no subject or token data: operators see that the pin works, nothing more.
        console.warn('owner pin refused a token');
        throw invalidToken();
      }
      const scopes = (payload.scope ?? '').split(' ').filter(Boolean);
      const extra: Record<string, unknown> = { subject: payload.sub };
      if (payload.grant_id) extra.grantId = payload.grant_id;
      return {
        token,
        clientId: payload.client_id ?? String(payload.sub),
        scopes,
        expiresAt: payload.exp,
        resource: new URL(config.resourceUrl),
        extra,
      };
    },
  };
}

/** Principal view of verified auth info, or undefined for anonymous calls. */
export function principalOf(authInfo: AuthInfo | undefined): Principal | undefined {
  if (!authInfo) return undefined;
  const extra = (authInfo.extra ?? {}) as { subject?: string; grantId?: string };
  const principal: Principal = {
    subject: extra.subject ?? authInfo.clientId,
    clientId: authInfo.clientId,
    scopes: [...authInfo.scopes],
    expiresAt: authInfo.expiresAt ?? 0,
  };
  if (extra.grantId) principal.grantId = extra.grantId;
  return principal;
}
