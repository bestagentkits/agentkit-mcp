import type { AuthInfo } from '@modelcontextprotocol/server';
import { OAuthError, OAuthErrorCode } from '@modelcontextprotocol/server';
import { TokenVerificationUnavailableError } from '../auth/verifier.js';
import type { GatewayConfig } from '../config.js';
import { ensureSchema, type SqlDatabase } from '../store/sql.js';
import { mayUse } from './config.js';
import { createSigninStore } from './store.js';

export const ACCESS_PREFIX = 'akmg_';
export const REFRESH_PREFIX = 'akmr_';
const ACCESS_TOKEN = new RegExp(`^${ACCESS_PREFIX}[A-Za-z0-9_-]{43}$`);

export function isSigninAccessToken(token: string): boolean {
  return ACCESS_TOKEN.test(token);
}

const invalidToken = () =>
  new OAuthError(OAuthErrorCode.InvalidToken, 'Access token is invalid, expired or not issued for this server');

/**
 * Verifies a community access token with one lookup, so removing a person from
 * `SIGNIN_ALLOWED_USERS` or revoking the grant ends it at the next request.
 */
export function createSigninTokenVerifier(db: SqlDatabase, config: GatewayConfig, now: () => number = Date.now) {
  const store = createSigninStore(db, now);
  return async function verifySigninAccessToken(token: string): Promise<AuthInfo> {
    const signin = config.signin;
    if (!signin || !isSigninAccessToken(token)) throw invalidToken();
    let grant: Awaited<ReturnType<typeof store.accessGrant>>;
    try {
      await ensureSchema(db);
      grant = await store.accessGrant(token);
    } catch (error) {
      console.error('sign-in token lookup failed', error instanceof Error ? error.name : 'unknown');
      throw new TokenVerificationUnavailableError('Sign-in storage is unavailable');
    }
    if (!grant || !mayUse(signin, grant.owner, grant.email)) throw invalidToken();
    if (config.ownerSubject !== undefined && grant.owner !== config.ownerSubject) {
      console.warn('owner pin refused a token');
      throw invalidToken();
    }
    return {
      token,
      clientId: grant.clientId,
      scopes: grant.scopes,
      expiresAt: Math.floor(grant.expiresAt / 1000),
      resource: new URL(config.resourceUrl),
      extra: { subject: grant.owner, grantId: grant.id },
    };
  };
}
