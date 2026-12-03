import type { AuthInfo } from '@modelcontextprotocol/server';
import { OAuthError, OAuthErrorCode } from '@modelcontextprotocol/server';
import { createRemoteJWKSet, type JWTPayload, type JWTVerifyGetKey, jwtVerify } from 'jose';
import type { GatewayConfig } from '../config.js';

/** Claims the AgentKit authorization server puts on access tokens. */
export interface AccessTokenClaims extends JWTPayload {
  scope?: string;
  client_id?: string;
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

/**
 * Verifies AgentKit access tokens locally: signature against the issuer JWKS, exact issuer,
 * exact audience (this instance's resource URL, RFC 8707) and expiry. The token is never
 * forwarded upstream.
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
          requiredClaims: ['sub', 'exp'],
          clockTolerance: 5,
        }));
      } catch {
        throw new OAuthError(
          OAuthErrorCode.InvalidToken,
          'Access token is invalid, expired or not issued for this server',
        );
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
