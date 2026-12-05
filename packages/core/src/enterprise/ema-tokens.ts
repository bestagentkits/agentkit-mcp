import type { AuthInfo } from '@modelcontextprotocol/server';
import { OAuthError, OAuthErrorCode } from '@modelcontextprotocol/server';
import { TokenVerificationUnavailableError } from '../auth/verifier.js';
import type { GatewayConfig } from '../config.js';
import { ensureSchema, type SqlDatabase } from '../store/sql.js';
import { randomToken, sha256Base64Url } from '../upstream/oauth-http.js';
import { EMA_ACCESS_TOKEN_PREFIX } from './ema-model.js';
import { createEmaStore } from './ema-store.js';

/**
 * EMA access tokens: opaque, random 256-bit values the gateway's EMA token endpoint issues for an
 * accepted ID-JAG. Only their SHA-256 hash is stored, next to the grant, so revoking a grant, a
 * membership change, unlinking or a key rotation ends a token at its next request instead of at its
 * expiry. They are never forwarded anywhere: upstreams are reached with the linked user's own
 * stored upstream credentials, exactly as for an AgentKit token.
 */

const ACCESS_TOKEN = new RegExp(`^${EMA_ACCESS_TOKEN_PREFIX}[A-Za-z0-9_-]{43}$`);

/** The `grantId` an enterprise principal's rows are bound to: its link, stable across token refreshes. */
export function enterpriseBinding(linkId: string): string {
  return `ema-link:${linkId}`;
}

/** Whether a bearer value has the shape of an EMA access token. */
export function isEmaAccessToken(token: string): boolean {
  return ACCESS_TOKEN.test(token);
}

/** A new EMA access token. Called per issuance, never at module load. */
export function mintEmaAccessToken(): string {
  return `${EMA_ACCESS_TOKEN_PREFIX}${randomToken(32)}`;
}

/** A new link confirmation code or client secret (256 random bits, base64url). */
export function mintSecret(prefix: string): string {
  return `${prefix}${randomToken(32)}`;
}

/** The stored form of an access token, link code or client secret. */
export function hashSecret(value: string): Promise<string> {
  return sha256Base64Url(value);
}

/** Constant-time comparison of two hashes of equal length. */
export function sameHash(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let index = 0; index < a.length; index++) diff |= a.charCodeAt(index) ^ b.charCodeAt(index);
  return diff === 0;
}

function invalidToken(): OAuthError {
  return new OAuthError(OAuthErrorCode.InvalidToken, 'Access token is invalid, expired or not issued for this server');
}

/**
 * Resource-server verification of an EMA access token: one indexed lookup of its hash and the live
 * grant behind it (see `findLiveGrant`). The principal it yields is an `enterprise` principal whose
 * subject is the linked AgentKit user and whose scopes are the grant's. With `GATEWAY_OWNER_SUBJECT`
 * set, a grant for any other user is refused like every other token. A storage failure answers 503.
 */
export function createEmaTokenVerifier(db: SqlDatabase, config: GatewayConfig, now: () => number = Date.now) {
  const store = createEmaStore(db, now);
  return async function verifyEmaAccessToken(token: string): Promise<AuthInfo> {
    if (!isEmaAccessToken(token)) throw invalidToken();
    let grant: Awaited<ReturnType<typeof store.findLiveGrant>>;
    try {
      await ensureSchema(db);
      grant = await store.findLiveGrant(await hashSecret(token));
    } catch (error) {
      console.error('ema token lookup failed', error instanceof Error ? error.name : 'unknown');
      throw new TokenVerificationUnavailableError('Enterprise grant storage is unavailable');
    }
    if (!grant) throw invalidToken();
    if (config.ownerSubject !== undefined && grant.agentkitSubject !== config.ownerSubject) {
      console.warn('owner pin refused a token');
      throw invalidToken();
    }
    return {
      token,
      clientId: grant.clientId,
      scopes: grant.scopes,
      expiresAt: Math.floor(grant.expiresAt / 1000),
      resource: new URL(config.resourceUrl),
      extra: {
        subject: grant.agentkitSubject,
        principalKind: 'enterprise',
        // Jobs and other rows bound to a grant are bound to the link instead: one stable value for
        // every token the link is issued, so they survive the client's next token (the grant behind
        // each request is still audited through `enterprise.grantId`).
        grantId: enterpriseBinding(grant.linkId),
        enterprise: { orgId: grant.orgId, linkId: grant.linkId, grantId: grant.grantId },
      },
    };
  };
}
