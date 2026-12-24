import type { AuthInfo } from '@modelcontextprotocol/server';
import { OAuthError, OAuthErrorCode } from '@modelcontextprotocol/server';
import { createRemoteJWKSet, errors, type JWTPayload, type JWTVerifyGetKey, jwtVerify } from 'jose';
import type { GatewayConfig } from '../config.js';
import {
  type AgentAccess,
  type EnterpriseGrantRef,
  effectiveScopes,
  isTokenPrincipalKind,
  MAX_AGENT_HOSTS,
  type Principal,
  type PrincipalKind,
  type ServiceOwner,
} from './principal.js';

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
  /** The owner's permission mode for a service client: `automatic` or `review`. */
  agent_mode?: unknown;
  /** The only upstream hosts a service client may call. */
  agent_hosts?: unknown;
  /** The name the owner gave a service client. */
  client_name?: unknown;
  grant_id?: string;
  /** RFC 8693 actor: who carries the subject's authority. May nest to name earlier actors. */
  act?: unknown;
}

export type { Principal, PrincipalKind, ServiceOwner } from './principal.js';

/**
 * The bearer token each principal was verified from, kept beside the principal rather than on it so
 * serializing, logging or auditing a principal never carries the token.
 */
const BEARER_TOKENS = new WeakMap<Principal, string>();

/**
 * The verified bearer token behind `principal`, for a delegated exchange that trades it (for
 * example the paid kit entitlement lease). Undefined for a principal not built by {@link principalOf}
 * from auth info that carried a token. Never log, store or forward it.
 */
export function bearerTokenOf(principal: Principal | undefined): string | undefined {
  return principal ? BEARER_TOKENS.get(principal) : undefined;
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
 * Longest lifetime (`exp - iat`, seconds) accepted on a token the authorization server marks
 * `principal_type: service`. The AgentKit authorization server issues them for 60 seconds, and
 * this gateway verifies offline, so the lifetime is what bounds how long a revoked or rotated
 * service client keeps working here. A longer-lived service token is refused rather than trusted.
 */
export const SERVICE_TOKEN_MAX_LIFETIME_SECONDS = 60;

/** Deepest RFC 8693 `act` nesting accepted; a longer delegation chain is refused. */
export const MAX_DELEGATION_DEPTH = 4;

/** Seconds of clock skew allowed on `exp`, `nbf` and `iat`. */
const CLOCK_TOLERANCE_SECONDS = 5;

/** What a verified token resolves to, before the owner pin and the scope narrowing. */
interface TokenIdentity {
  kind: Exclude<PrincipalKind, 'system'>;
  actors?: string[];
  serviceOwner?: ServiceOwner;
  agentAccess?: AgentAccess;
  serviceName?: string;
}

const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value !== '';

/** The `act` chain, nearest actor first, or undefined when it is malformed or too deep. */
function actorChain(act: unknown): string[] | undefined {
  const chain: string[] = [];
  let node: unknown = act;
  while (node !== undefined) {
    if (chain.length >= MAX_DELEGATION_DEPTH || typeof node !== 'object' || node === null || Array.isArray(node)) {
      return undefined;
    }
    const { sub, act: next } = node as { sub?: unknown; act?: unknown };
    if (!nonEmpty(sub)) return undefined;
    chain.push(sub);
    node = next;
  }
  return chain;
}

/**
 * The owner's setting for a service client, or null when its host limit cannot be read: a limit is
 * never dropped, so the token is refused. A mode this gateway does not know reads as `review`.
 */
function agentAccessOf(mode: unknown, hosts: unknown): AgentAccess | null {
  const access: AgentAccess = {};
  if (mode !== undefined) access.mode = mode === 'automatic' ? 'automatic' : 'review';
  if (hosts === undefined) return access;
  if (!Array.isArray(hosts) || hosts.length === 0 || hosts.length > MAX_AGENT_HOSTS) return null;
  if (!hosts.every((host) => nonEmpty(host) && /^[a-z0-9.-]{1,253}$/.test(host))) return null;
  return { ...access, hosts: [...hosts] };
}

/** The name of a service client, or undefined when it is none: a label never makes a token invalid. */
function serviceNameOf(name: unknown): string | undefined {
  const isName = typeof name === 'string' && /^\P{Cc}{1,100}$/u.test(name) && /[\p{L}\p{N}\p{P}\p{S}]/u.test(name);
  return isName ? name : undefined;
}

/**
 * Classify a verified token, or undefined when its shape breaks the contract (refused as
 * `invalid_token`). A client credentials token (RFC 9068 section 2.2) carries the client's own
 * identifier in `sub`. The AgentKit authorization server marks it `principal_type: service`, sets
 * `client_id` equal to `sub`, names the owning account or team in `owner_type` and `owner_id`, and
 * carries no `grant_id` or `act`; such a token must match that shape exactly and live at most
 * {@link SERVICE_TOKEN_MAX_LIFETIME_SECONDS}. A token from an issuer that does not mark service
 * tokens, whose `sub` equals its `client_id`, is also a service principal (with no owner), so it
 * gets the narrower rights rather than a person's. Any other `principal_type` is refused. A token
 * with a well-formed `act` claim is a delegated principal; everything else is a user.
 */
function tokenIdentity(payload: AccessTokenClaims): TokenIdentity | undefined {
  if (!nonEmpty(payload.sub)) return undefined;
  if (payload.principal_type !== undefined) {
    if (payload.principal_type !== 'service') return undefined;
    const { iat, exp, owner_type: ownerType, owner_id: ownerId } = payload;
    if (ownerType !== 'user' && ownerType !== 'team') return undefined;
    const shaped =
      payload.client_id === payload.sub &&
      nonEmpty(ownerId) &&
      payload.grant_id === undefined &&
      payload.act === undefined &&
      typeof iat === 'number' &&
      typeof exp === 'number' &&
      iat <= Date.now() / 1000 + CLOCK_TOLERANCE_SECONDS &&
      exp - iat <= SERVICE_TOKEN_MAX_LIFETIME_SECONDS;
    if (!shaped) return undefined;
    const agentAccess = agentAccessOf(payload.agent_mode, payload.agent_hosts);
    if (!agentAccess) return undefined;
    const serviceName = serviceNameOf(payload.client_name);
    return {
      kind: 'service',
      serviceOwner: { type: ownerType, id: ownerId },
      agentAccess,
      ...(serviceName ? { serviceName } : {}),
    };
  }
  if (payload.client_id !== undefined && payload.sub === payload.client_id) {
    // A host limit counts only on a marked token, so on this one it is refused rather than dropped.
    return payload.act === undefined && payload.agent_hosts === undefined ? { kind: 'service' } : undefined;
  }
  if (payload.act !== undefined) {
    const actors = actorChain(payload.act);
    return actors ? { kind: 'delegated', actors } : undefined;
  }
  return { kind: 'user' };
}

/**
 * The user a verified token acts for. That is `sub` for a user or delegated principal. A service
 * client owned by a user resolves to that user; one owned by a team, or a service principal whose
 * token names no owner, resolves to no owner, because a team's members cannot be checked offline.
 */
function tokenOwner(payload: AccessTokenClaims, identity: TokenIdentity): string | undefined {
  if (identity.kind !== 'service') return payload.sub;
  return identity.serviceOwner?.type === 'user' ? identity.serviceOwner.id : undefined;
}

/**
 * Verifies AgentKit access tokens locally: signature against the issuer JWKS, exact issuer,
 * exact audience (this instance's resource URL, RFC 8707) and expiry. The token is never
 * forwarded upstream. Only ES256 access tokens typed `at+jwt` (RFC 9068) are accepted, matching
 * the AgentKit authorization server. The token is then classified ({@link tokenIdentity}) and its
 * scopes narrowed to the principal's effective rights ({@link effectiveScopes}). With
 * `ownerSubject` configured, a token whose owner ({@link tokenOwner}) is not that subject is
 * refused with the same `invalid_token` answer. There is no introspection: revocation takes effect
 * here when the token expires.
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
          clockTolerance: CLOCK_TOLERANCE_SECONDS,
        }));
      } catch (error) {
        if (!TOKEN_ERRORS.some((type) => error instanceof type)) {
          throw new TokenVerificationUnavailableError('Authorization server keys are unavailable');
        }
        throw invalidToken();
      }
      const identity = tokenIdentity(payload);
      if (!identity) throw invalidToken();
      if (config.ownerSubject !== undefined && tokenOwner(payload, identity) !== config.ownerSubject) {
        // A fixed line with no subject or token data: operators see that the pin works, nothing more.
        console.warn('owner pin refused a token');
        throw invalidToken();
      }
      const tokenScopes = typeof payload.scope === 'string' ? payload.scope.split(' ').filter(Boolean) : [];
      const extra: Record<string, unknown> = { subject: payload.sub, principalKind: identity.kind };
      if (payload.grant_id) extra.grantId = payload.grant_id;
      if (identity.actors) extra.actors = identity.actors;
      if (identity.serviceOwner) extra.serviceOwner = identity.serviceOwner;
      if (identity.agentAccess) extra.agentAccess = identity.agentAccess;
      if (identity.serviceName) extra.serviceName = identity.serviceName;
      return {
        token,
        clientId: payload.client_id ?? String(payload.sub),
        // Every scope check, including the HTTP scope challenges, sees only the effective rights.
        scopes: effectiveScopes(identity.kind, tokenScopes),
        expiresAt: payload.exp,
        resource: new URL(config.resourceUrl),
        extra,
      };
    },
  };
}

function enterpriseRefOf(value: unknown): EnterpriseGrantRef | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { orgId, linkId, grantId } = value as { orgId?: unknown; linkId?: unknown; grantId?: unknown };
  return nonEmpty(orgId) && nonEmpty(linkId) && nonEmpty(grantId) ? { orgId, linkId, grantId } : undefined;
}

function serviceOwnerOf(value: unknown): ServiceOwner | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { type, id } = value as { type?: unknown; id?: unknown };
  return (type === 'user' || type === 'team') && nonEmpty(id) ? { type, id } : undefined;
}

/**
 * The principal kind verified auth info reports. An absent kind is a person (verifiers written
 * before principal kinds existed); a present one must be a token kind, so `system` and unknown
 * values are refused as `invalid_token` and no verifier can mint gateway-internal authority.
 */
export function tokenPrincipalKind(authInfo: AuthInfo): Exclude<PrincipalKind, 'system'> {
  const kind = (authInfo.extra as { principalKind?: unknown } | undefined)?.principalKind;
  if (kind === undefined) return 'user';
  if (!isTokenPrincipalKind(kind)) throw invalidToken();
  return kind;
}

/**
 * Principal view of verified auth info, or undefined for anonymous calls. The kind follows
 * `tokenPrincipalKind`, so auth info naming an unknown or internal kind throws `invalid_token`.
 * The scopes are narrowed again here, so a custom verifier that reports a service principal cannot
 * hand it broader rights.
 */
export function principalOf(authInfo: AuthInfo | undefined): Principal | undefined {
  if (!authInfo) return undefined;
  const extra = (authInfo.extra ?? {}) as {
    subject?: string;
    grantId?: string;
    actors?: unknown;
    serviceOwner?: unknown;
    agentAccess?: unknown;
    serviceName?: unknown;
    enterprise?: unknown;
  };
  const kind = tokenPrincipalKind(authInfo);
  const principal: Principal = {
    subject: extra.subject ?? authInfo.clientId,
    clientId: authInfo.clientId,
    // Spread first, so malformed auth info (scopes not iterable) throws instead of reading as none.
    scopes: effectiveScopes(kind, [...authInfo.scopes]),
    expiresAt: authInfo.expiresAt ?? 0,
    kind,
  };
  if (extra.grantId) principal.grantId = extra.grantId;
  if (typeof authInfo.token === 'string' && authInfo.token.length > 0) BEARER_TOKENS.set(principal, authInfo.token);
  if (kind === 'delegated' && Array.isArray(extra.actors) && extra.actors.every(nonEmpty)) {
    principal.actors = [...extra.actors];
  }
  const owner = kind === 'service' ? serviceOwnerOf(extra.serviceOwner) : undefined;
  if (owner) principal.serviceOwner = owner;
  const serviceName = kind === 'service' ? serviceNameOf(extra.serviceName) : undefined;
  if (serviceName) principal.serviceName = serviceName;
  if (kind === 'service' && extra.agentAccess !== undefined) {
    const { mode, hosts } = (extra.agentAccess ?? {}) as { mode?: unknown; hosts?: unknown };
    const access = agentAccessOf(mode, hosts);
    if (!access) throw invalidToken();
    if (access.mode !== undefined || access.hosts !== undefined) principal.agentAccess = access;
  }
  if (kind === 'enterprise') {
    // An enterprise principal without its grant reference cannot be audited or narrowed: refused.
    const ref = enterpriseRefOf(extra.enterprise);
    if (!ref) throw invalidToken();
    principal.enterprise = ref;
  }
  return principal;
}
