import {
  createLocalJWKSet,
  decodeJwt,
  decodeProtectedHeader,
  errors,
  type JSONWebKeySet,
  type JWTPayload,
  jwtVerify,
} from 'jose';
import { BodyTooLargeError, readBoundedText } from '../net/bounded-body.js';
import {
  EMA_POLICY_SCOPES,
  type EmaIssuer,
  type EmaOrg,
  ID_JAG_CLOCK_TOLERANCE_SECONDS,
  ID_JAG_MAX_LIFETIME_SECONDS,
  ID_JAG_TYP,
  isIdJagType,
} from './ema-model.js';

/**
 * Validation of an Identity Assertion JWT Authorization Grant (ID-JAG) presented to the gateway's
 * EMA token endpoint, following draft-ietf-oauth-identity-assertion-authz-grant-06 section 4.4.1.
 * Every refusal is an {@link IdJagError} whose `reason` is for audit only; the token endpoint
 * answers the client with the OAuth error code and one fixed message, so a refusal never says which
 * check failed.
 */

/** Claims of an ID-JAG this gateway reads. */
export interface IdJagClaims extends JWTPayload {
  client_id?: unknown;
  scope?: unknown;
  resource?: unknown;
  tenant?: unknown;
  cnf?: unknown;
}

export type IdJagFailure =
  | 'malformed'
  | 'wrong_type'
  | 'untrusted_issuer'
  | 'bad_signature'
  | 'expired'
  | 'audience_mismatch'
  | 'lifetime_too_long'
  | 'missing_claim'
  | 'client_mismatch'
  | 'proof_of_possession_unsupported'
  | 'resource_mismatch';

export class IdJagError extends Error {
  override name = 'IdJagError';
  constructor(readonly reason: IdJagFailure) {
    super(`ID-JAG refused: ${reason}`);
  }
}

/** Raised when an issuer's keys cannot be fetched; the token endpoint answers 503, not invalid_grant. */
export class IdJagKeysUnavailableError extends Error {
  override name = 'IdJagKeysUnavailableError';
}

/** The issuer and tenant an ID-JAG names before its signature is checked, to find who trusts it. */
export interface IdJagRouting {
  issuer: string;
  tenant: string;
}

const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value !== '' && value.length <= 1024;

/**
 * Read the unverified header and claims only to route the assertion to the one organization that
 * trusts its issuer (and tenant). Nothing read here is trusted: the signature, issuer and everything
 * else are checked by {@link verifyIdJag} against that organization's configuration.
 */
export function routeIdJag(assertion: string): IdJagRouting {
  if (assertion.length > 16_384) throw new IdJagError('malformed');
  let header: ReturnType<typeof decodeProtectedHeader>;
  let claims: IdJagClaims;
  try {
    header = decodeProtectedHeader(assertion);
    claims = decodeJwt(assertion) as IdJagClaims;
  } catch {
    throw new IdJagError('malformed');
  }
  // An ID token or access token presented as an ID-JAG is refused by its type before any lookup.
  if (!isIdJagType(header.typ)) throw new IdJagError('wrong_type');
  if (!nonEmpty(claims.iss)) throw new IdJagError('malformed');
  if (claims.tenant !== undefined && !nonEmpty(claims.tenant)) throw new IdJagError('malformed');
  return { issuer: claims.iss, tenant: claims.tenant ?? '' };
}

/** What a verified ID-JAG grants: who, through which client, asking for which scopes. */
export interface VerifiedIdJag {
  subject: string;
  clientId: string;
  jti: string;
  /** Requested scopes, or null when the ID-JAG carries none (the role's scopes then apply). */
  scopes: string[] | null;
  expiresAt: number;
}

export interface VerifyContext {
  org: EmaOrg;
  issuer: EmaIssuer;
  /** The client the token request authenticated as. */
  clientId: string;
  /** This gateway's MCP resource identifier, the only resource an EMA token can be for. */
  resource: string;
  keys: JwksCache;
  /** Clock in Unix milliseconds. */
  now: () => number;
}

const TOKEN_ERRORS = [
  errors.JWTClaimValidationFailed,
  errors.JWTInvalid,
  errors.JWSInvalid,
  errors.JWSSignatureVerificationFailed,
  errors.JOSEAlgNotAllowed,
  errors.JOSENotSupported,
  errors.JWKSNoMatchingKey,
  errors.JWKSMultipleMatchingKeys,
];

/**
 * Verify an ID-JAG against the organization that trusts its issuer:
 * 1. JOSE `typ` `oauth-id-jag+jwt` (or `application/oauth-id-jag+jwt`, case-insensitively, which jose
 *    normalizes the same way) and one of the issuer's configured algorithms;
 * 2. signature against the issuer's JWKS (fetched through the SSRF-safe fetch, cached, refetched once
 *    for an unknown key id so a rotated key is picked up);
 * 3. `iss` exactly the trusted issuer, `aud` exactly the organization's audience (this gateway's EMA
 *    issuer identifier), a single string or a one-element array;
 * 4. `sub`, `client_id`, `jti`, `iat` and `exp` present, not expired, not issued in the future and a
 *    lifetime of at most {@link ID_JAG_MAX_LIFETIME_SECONDS};
 * 5. a multi-tenant issuer's `tenant` exactly the configured one;
 * 6. `client_id` exactly the client the token request authenticated as (client binding);
 * 7. no `cnf`: proof-of-possession is not supported, so a sender-constrained ID-JAG is refused rather
 *    than accepted unbound;
 * 8. every `resource` exactly this gateway's MCP resource identifier.
 */
export async function verifyIdJag(assertion: string, context: VerifyContext): Promise<VerifiedIdJag> {
  const { issuer, org } = context;
  const nowSeconds = Math.floor(context.now() / 1000);
  let payload: IdJagClaims;
  try {
    ({ payload } = await jwtVerify<IdJagClaims>(assertion, (header) => context.keys.key(issuer.jwksUrl, header), {
      issuer: issuer.issuer,
      audience: org.audience,
      algorithms: issuer.algorithms,
      typ: ID_JAG_TYP,
      requiredClaims: ['sub', 'exp', 'iat', 'jti'],
      clockTolerance: ID_JAG_CLOCK_TOLERANCE_SECONDS,
      currentDate: new Date(context.now()),
    }));
  } catch (error) {
    if (error instanceof IdJagKeysUnavailableError) throw error;
    if (error instanceof errors.JWTExpired) throw new IdJagError('expired');
    if (error instanceof errors.JWTClaimValidationFailed) {
      if (error.claim === 'aud') throw new IdJagError('audience_mismatch');
      if (error.claim === 'iss') throw new IdJagError('untrusted_issuer');
      throw new IdJagError('missing_claim');
    }
    if (TOKEN_ERRORS.some((type) => error instanceof type)) throw new IdJagError('bad_signature');
    throw new IdJagKeysUnavailableError('ID-JAG keys are unavailable');
  }
  if (Array.isArray(payload.aud) && payload.aud.length !== 1) throw new IdJagError('audience_mismatch');
  const { sub, jti, iat, exp } = payload;
  if (!nonEmpty(sub) || !nonEmpty(jti) || typeof iat !== 'number' || typeof exp !== 'number') {
    throw new IdJagError('missing_claim');
  }
  if (iat > nowSeconds + ID_JAG_CLOCK_TOLERANCE_SECONDS) throw new IdJagError('missing_claim');
  if (exp - iat > ID_JAG_MAX_LIFETIME_SECONDS) throw new IdJagError('lifetime_too_long');
  if ((payload.tenant ?? '') !== issuer.tenant) throw new IdJagError('untrusted_issuer');
  if (!nonEmpty(payload.client_id)) throw new IdJagError('missing_claim');
  if (payload.client_id !== context.clientId) throw new IdJagError('client_mismatch');
  if (payload.cnf !== undefined) throw new IdJagError('proof_of_possession_unsupported');
  if (payload.resource !== undefined) {
    const resources = typeof payload.resource === 'string' ? [payload.resource] : payload.resource;
    if (
      !Array.isArray(resources) ||
      resources.length === 0 ||
      resources.some((resource) => resource !== context.resource)
    ) {
      throw new IdJagError('resource_mismatch');
    }
  }
  let scopes: string[] | null = null;
  if (payload.scope !== undefined) {
    if (typeof payload.scope !== 'string') throw new IdJagError('malformed');
    scopes = [...new Set(payload.scope.split(' ').filter(Boolean))];
  }
  return { subject: sub, clientId: payload.client_id, jti, scopes, expiresAt: exp };
}

/**
 * The scopes a grant gets: the role's scopes, narrowed to what the ID-JAG (and the token request's
 * own `scope`, when given) asked for, and always to the enterprise principal scopes. Empty when
 * nothing requested is grantable.
 */
export function grantedScopes(
  roleScopes: readonly string[],
  requested: readonly string[] | null,
  narrowed: readonly string[] | null,
): string[] {
  let granted = roleScopes.filter((scope) => (EMA_POLICY_SCOPES as readonly string[]).includes(scope));
  if (requested !== null) granted = granted.filter((scope) => requested.includes(scope));
  if (narrowed !== null) granted = granted.filter((scope) => narrowed.includes(scope));
  return [...new Set(granted)];
}

/** How long fetched keys are reused before the next fetch. */
export const JWKS_TTL_MS = 10 * 60 * 1000;
/** Shortest interval between two fetches of one JWKS, so unknown key ids cannot force a fetch per request. */
export const JWKS_MIN_REFETCH_MS = 30 * 1000;
/** Largest JWKS document read. */
export const JWKS_MAX_BYTES = 64 * 1024;
/** Most keys one JWKS may hold. */
const JWKS_MAX_KEYS = 20;
/** Most JWKS documents cached per runtime. */
const JWKS_MAX_ENTRIES = 64;
/** Time budget of one JWKS fetch. */
const JWKS_TIMEOUT_MS = 5_000;

type KeyResolver = ReturnType<typeof createLocalJWKSet>;

export interface JwksCache {
  /** The verification key for a JWS header, fetching or refetching the JWKS when needed. */
  key(jwksUrl: string, header: Parameters<KeyResolver>[0]): Promise<CryptoKey | Uint8Array>;
  /** Forget a cached JWKS (after an admin rotates or replaces an issuer). */
  invalidate(jwksUrl: string): void;
}

/**
 * Per-runtime cache of IdP key sets. Keys are fetched with `fetchFn`, the gateway's SSRF-safe fetch
 * with redirects refused, at most {@link JWKS_MAX_BYTES} and {@link JWKS_MAX_KEYS} public keys. A
 * key id the cached set lacks triggers one refetch (rotation), at most every
 * {@link JWKS_MIN_REFETCH_MS}. Created per gateway context, never at module load.
 */
export function createJwksCache(fetchFn: typeof fetch, now: () => number): JwksCache {
  const entries = new Map<string, { resolver: KeyResolver; fetchedAt: number }>();

  async function load(jwksUrl: string): Promise<KeyResolver> {
    let text: string;
    try {
      const response = await fetchFn(jwksUrl, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(JWKS_TIMEOUT_MS),
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new IdJagKeysUnavailableError(`JWKS answered ${response.status}`);
      }
      text = await readBoundedText(response, JWKS_MAX_BYTES);
    } catch (error) {
      if (error instanceof IdJagKeysUnavailableError) throw error;
      throw new IdJagKeysUnavailableError(error instanceof BodyTooLargeError ? 'JWKS too large' : 'JWKS unreachable');
    }
    const jwks = parseJwks(text);
    const resolver = createLocalJWKSet(jwks);
    if (entries.size >= JWKS_MAX_ENTRIES && !entries.has(jwksUrl)) {
      const oldest = entries.keys().next().value;
      if (oldest !== undefined) entries.delete(oldest);
    }
    entries.delete(jwksUrl);
    entries.set(jwksUrl, { resolver, fetchedAt: now() });
    return resolver;
  }

  return {
    async key(jwksUrl, header) {
      const cached = entries.get(jwksUrl);
      const fresh = cached && now() - cached.fetchedAt < JWKS_TTL_MS;
      const resolver = fresh ? cached.resolver : await load(jwksUrl);
      try {
        return await resolver(header);
      } catch (error) {
        const canRefetch = fresh && cached && now() - cached.fetchedAt >= JWKS_MIN_REFETCH_MS;
        if (error instanceof errors.JWKSNoMatchingKey && canRefetch) return (await load(jwksUrl))(header);
        throw error;
      }
    },
    invalidate(jwksUrl) {
      entries.delete(jwksUrl);
    },
  };
}

/** A public JWKS: an object with a `keys` array of at most {@link JWKS_MAX_KEYS} keys without private parts. */
function parseJwks(text: string): JSONWebKeySet {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new IdJagKeysUnavailableError('JWKS is not JSON');
  }
  const keys = (value as { keys?: unknown } | null)?.keys;
  if (!Array.isArray(keys) || keys.length === 0 || keys.length > JWKS_MAX_KEYS) {
    throw new IdJagKeysUnavailableError('JWKS has no usable keys');
  }
  for (const key of keys) {
    if (typeof key !== 'object' || key === null || Array.isArray(key) || 'd' in key || 'k' in key) {
      // A private or symmetric key in a published set is a misconfiguration; never use it.
      throw new IdJagKeysUnavailableError('JWKS holds a non-public key');
    }
  }
  return { keys } as JSONWebKeySet;
}
