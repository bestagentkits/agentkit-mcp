/**
 * The OAuth grant an `oauth` upstream credential holds: which authorization server issued it, for
 * which resource, the client it was issued to and the tokens. The whole grant is sealed by the
 * credential vault; nothing here is ever logged, returned to a caller or written to audit except
 * through {@link describeOAuthGrant}, which carries no secret.
 */
export type TokenEndpointAuthMethod = 'none' | 'client_secret_basic' | 'client_secret_post';

/** How the gateway obtained its client id at this authorization server. */
export type ClientRegistrationKind = 'preregistered' | 'metadata_document' | 'dynamic';

export interface OAuthClient {
  id: string;
  /** Only for confidential clients (dynamic registration or a pre-registered secret). */
  secret?: string;
  authMethod: TokenEndpointAuthMethod;
  registration: ClientRegistrationKind;
  /** When a dynamically registered secret expires (RFC 7591 `client_secret_expires_at`), Unix ms. */
  secretExpiresAt?: number;
}

export interface OAuthGrant {
  /** Validated `issuer` of the authorization server; tokens are only ever sent back to it. */
  issuer: string;
  tokenEndpoint: string;
  revocationEndpoint?: string;
  /** RFC 8707 resource indicator the tokens were requested for. */
  resource: string;
  client: OAuthClient;
  /** Scope granted (or, when the server omitted it, requested). */
  scope?: string;
  accessToken: string;
  refreshToken?: string;
  /** Access token expiry, Unix milliseconds. Absent when the server gave no lifetime. */
  expiresAt?: number;
  /** When these tokens were obtained, Unix milliseconds. */
  obtainedAt: number;
}

/** Secret-free summary of a grant, for views and diagnostics. */
export interface OAuthGrantDescription {
  issuer: string;
  resource: string;
  scope: string | null;
  expiresAt: number | null;
  refreshable: boolean;
  registration: ClientRegistrationKind;
  obtainedAt: number;
}

export const OAUTH_LIMITS = {
  maxTokenLength: 8192,
  maxUrlLength: 2048,
  maxScopeLength: 2048,
  maxClientIdLength: 2048,
  maxClientSecretLength: 1024,
} as const;

/** Visible ASCII without spaces: the characters a bearer token, client id or secret may use. */
const OPAQUE = /^[\x21-\x7e]+$/;
/** RFC 6749 scope: space-separated visible ASCII tokens, excluding `"` and `\`. */
const SCOPE = /^[\x21\x23-\x5b\x5d-\x7e]+( [\x21\x23-\x5b\x5d-\x7e]+)*$/;
const AUTH_METHODS: readonly TokenEndpointAuthMethod[] = ['none', 'client_secret_basic', 'client_secret_post'];
const REGISTRATIONS: readonly ClientRegistrationKind[] = ['preregistered', 'metadata_document', 'dynamic'];

type Fail = (message: string) => Error;

export function isOpaqueValue(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max && OPAQUE.test(value);
}

export function isScope(value: unknown): value is string {
  return typeof value === 'string' && value.length <= OAUTH_LIMITS.maxScopeLength && SCOPE.test(value);
}

function httpUrl(value: unknown, field: string, fail: Fail): string {
  if (typeof value !== 'string' || value.length > OAUTH_LIMITS.maxUrlLength) throw fail(`grant ${field} is invalid`);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw fail(`grant ${field} is invalid`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw fail(`grant ${field} is invalid`);
  return value;
}

/** Validate a stored OAuth client. Messages never carry values. */
export function parseOAuthClient(raw: unknown, fail: Fail): OAuthClient {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw fail('grant client is invalid');
  const { id, secret, authMethod, registration, secretExpiresAt, ...rest } = raw as Record<string, unknown>;
  if (Object.keys(rest).length > 0) throw fail('grant client has unknown fields');
  if (!isOpaqueValue(id, OAUTH_LIMITS.maxClientIdLength)) throw fail('grant client id is invalid');
  if (!AUTH_METHODS.includes(authMethod as TokenEndpointAuthMethod)) throw fail('grant client auth method is invalid');
  if (!REGISTRATIONS.includes(registration as ClientRegistrationKind)) throw fail('grant registration is invalid');
  if (secret !== undefined && !isOpaqueValue(secret, OAUTH_LIMITS.maxClientSecretLength)) {
    throw fail('grant client secret is invalid');
  }
  if (authMethod !== 'none' && secret === undefined) throw fail('grant client needs a secret for its auth method');
  return {
    id,
    ...(secret !== undefined ? { secret } : {}),
    authMethod: authMethod as TokenEndpointAuthMethod,
    registration: registration as ClientRegistrationKind,
    ...(secretExpiresAt !== undefined
      ? { secretExpiresAt: timestamp(secretExpiresAt, 'client secret expiry', fail) }
      : {}),
  };
}

function timestamp(value: unknown, field: string, fail: Fail): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw fail(`grant ${field} is invalid`);
  return value;
}

/** Validate a grant from sealed storage or a fresh token response. Messages never carry values. */
export function parseOAuthGrant(raw: unknown, fail: Fail): OAuthGrant {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw fail('an "oauth" credential needs a grant');
  const {
    issuer,
    tokenEndpoint,
    revocationEndpoint,
    resource,
    client,
    scope,
    accessToken,
    refreshToken,
    expiresAt,
    obtainedAt,
    ...rest
  } = raw as Record<string, unknown>;
  if (Object.keys(rest).length > 0) throw fail('grant has unknown fields');
  if (!isOpaqueValue(accessToken, OAUTH_LIMITS.maxTokenLength)) throw fail('grant access token is invalid');
  if (refreshToken !== undefined && !isOpaqueValue(refreshToken, OAUTH_LIMITS.maxTokenLength)) {
    throw fail('grant refresh token is invalid');
  }
  if (scope !== undefined && !isScope(scope)) throw fail('grant scope is invalid');
  return {
    issuer: httpUrl(issuer, 'issuer', fail),
    tokenEndpoint: httpUrl(tokenEndpoint, 'token endpoint', fail),
    ...(revocationEndpoint !== undefined
      ? { revocationEndpoint: httpUrl(revocationEndpoint, 'revocation endpoint', fail) }
      : {}),
    resource: httpUrl(resource, 'resource', fail),
    client: parseOAuthClient(client, fail),
    ...(scope !== undefined ? { scope } : {}),
    accessToken,
    ...(refreshToken !== undefined ? { refreshToken } : {}),
    ...(expiresAt !== undefined ? { expiresAt: timestamp(expiresAt, 'expiry', fail) } : {}),
    obtainedAt: timestamp(obtainedAt, 'issue time', fail),
  };
}

export function describeOAuthGrant(grant: OAuthGrant): OAuthGrantDescription {
  return {
    issuer: grant.issuer,
    resource: grant.resource,
    scope: grant.scope ?? null,
    expiresAt: grant.expiresAt ?? null,
    refreshable: grant.refreshToken !== undefined,
    registration: grant.client.registration,
    obtainedAt: grant.obtainedAt,
  };
}
