import { SCOPES } from '../auth/scopes.js';

/**
 * Shared constants and shapes of Enterprise-Managed Authorization (EMA). The extension and grant
 * identifiers come from the MCP extension specification (2026-07-28) and
 * draft-ietf-oauth-identity-assertion-authz-grant; see docs/adr/0018-enterprise-managed-authorization.md.
 */

/** The MCP extension identifier. */
export const EMA_EXTENSION_ID = 'io.modelcontextprotocol/enterprise-managed-authorization';
/** The MCP protocol revision whose EMA extension this implementation follows. */
export const EMA_SPEC_REVISION = '2026-07-28';
/** The ID-JAG draft revision the validation follows. */
export const ID_JAG_DRAFT = 'draft-ietf-oauth-identity-assertion-authz-grant-06';
/** RFC 7523 JWT bearer grant type, the only grant the EMA token endpoint accepts. */
export const JWT_BEARER_GRANT = 'urn:ietf:params:oauth:grant-type:jwt-bearer';
/** The ID-JAG authorization grant profile, advertised in authorization server metadata. */
export const ID_JAG_GRANT_PROFILE = 'urn:ietf:params:oauth:grant-profile:id-jag';
/** JOSE `typ` every ID-JAG carries. */
export const ID_JAG_TYP = 'oauth-id-jag+jwt';

/**
 * Whether a JOSE `typ` header names an ID-JAG. RFC 7515 section 4.1.9: media type names are
 * case-insensitive and the `application/` prefix may be omitted, so `application/oauth-id-jag+jwt`
 * is the same type.
 */
export function isIdJagType(typ: unknown): boolean {
  if (typeof typ !== 'string') return false;
  const lower = typ.toLowerCase();
  return (lower.startsWith('application/') ? lower.slice('application/'.length) : lower) === ID_JAG_TYP;
}

/** Lifetime of an EMA access token. No refresh token is issued: the client presents a new ID-JAG. */
export const EMA_ACCESS_TOKEN_TTL_SECONDS = 300;
/** Longest ID-JAG lifetime (`exp - iat`) accepted. */
export const ID_JAG_MAX_LIFETIME_SECONDS = 600;
/** Seconds of clock skew allowed on an ID-JAG's `exp`, `nbf` and `iat`. */
export const ID_JAG_CLOCK_TOLERANCE_SECONDS = 5;
/** How long an unconfirmed link code stays redeemable. */
export const EMA_LINK_CODE_TTL_MS = 24 * 60 * 60 * 1000;
/** How long a grant row outlives its token, for the admin's grant list; then it is purged. */
export const EMA_GRANT_RETENTION_MS = 24 * 60 * 60 * 1000;

export const MAX_EMA_ORGS_PER_ADMIN = 10;
export const MAX_EMA_ISSUERS_PER_ORG = 5;
export const MAX_EMA_CLIENTS_PER_ORG = 20;
export const MAX_EMA_POLICIES_PER_ORG = 50;
export const MAX_EMA_LINKS_PER_ORG = 1000;
export const MAX_EMA_SERVERS_PER_POLICY = 50;

/** Signature algorithms an issuer may be configured with; RS256 is the draft's mandatory one. */
export const EMA_ALGORITHMS = ['RS256', 'ES256', 'PS256'] as const;
export type EmaAlgorithm = (typeof EMA_ALGORITHMS)[number];
export const DEFAULT_EMA_ALGORITHMS: readonly EmaAlgorithm[] = ['RS256', 'ES256'];

/** Scopes an organization's role may grant: the enterprise principal scopes. */
export const EMA_POLICY_SCOPES = [SCOPES.skillsRead, SCOPES.mcpDiscover, SCOPES.mcpInvoke] as const;

/** Prefix of every EMA access token, which tells the resource server to look it up instead of verifying a JWT. */
export const EMA_ACCESS_TOKEN_PREFIX = 'akema_';

export interface EmaOrg {
  id: string;
  name: string;
  audience: string;
  /** When an admin disabled the organization, or null while it is enabled. */
  disabledAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface EmaIssuer {
  id: string;
  orgId: string;
  issuer: string;
  /** Empty for a single-tenant issuer; else the `tenant` claim every ID-JAG must carry. */
  tenant: string;
  jwksUrl: string;
  algorithms: EmaAlgorithm[];
  createdAt: number;
  updatedAt: number;
}

export interface EmaClient {
  id: string;
  orgId: string;
  clientId: string;
  createdAt: number;
  updatedAt: number;
}

export interface EmaPolicy {
  id: string;
  orgId: string;
  role: string;
  scopes: string[];
  /** HTTPS origins of upstream MCP servers the role may reach through the linked user's connections. */
  servers: string[];
  /** The linked user's exposure profile name to use, or null for their default profile. */
  profile: string | null;
  createdAt: number;
  updatedAt: number;
}

export type EmaLinkStatus = 'pending' | 'active';

/**
 * What a person agreed to when confirming a link (or consenting again): the role's scopes, servers
 * and profile at that moment. A grant gets at most the intersection of this and the role's current
 * policy, so an organization widening the policy later grants nothing more until the person consents
 * again; narrowing needs no consent.
 */
export interface EmaConsent {
  scopes: string[];
  servers: string[];
  profile: string | null;
}

export interface EmaLink {
  id: string;
  orgId: string;
  issuerId: string;
  enterpriseSubject: string;
  role: string;
  /** The AgentKit user who confirmed the link; null while pending. */
  agentkitSubject: string | null;
  status: EmaLinkStatus;
  codeExpiresAt: number | null;
  createdAt: number;
  updatedAt: number;
  confirmedAt: number | null;
  /** What the person consented to; null while pending. */
  consent: EmaConsent | null;
}

export interface EmaGrant {
  id: string;
  orgId: string;
  linkId: string;
  issuerId: string;
  agentkitSubject: string;
  clientId: string;
  scopes: string[];
  issuedAt: number;
  expiresAt: number;
  revokedAt: number | null;
  revokedReason: string | null;
}

/** Why grants were revoked; recorded on the grant and in audit. */
export type EmaRevocationReason =
  | 'admin_revoked'
  | 'membership_changed'
  | 'policy_changed'
  | 'unlinked'
  | 'issuer_removed'
  | 'key_rotated'
  | 'client_removed'
  | 'org_disabled'
  | 'org_deleted';

/** A role or organization name: lowercase letters, digits, `_` and `-`, starting with a letter. */
export const EMA_NAME = /^[a-z][a-z0-9_-]{0,31}$/;

/** A role's policy narrowed to a person's consent, as a grant gets it. */
export interface ConsentedPolicy extends EmaPolicy {
  /** False when the role now names another profile than the one consented to: it then exposes nothing. */
  profileConsented: boolean;
}

/**
 * The policy a grant actually gets: the role's current policy narrowed to what the person consented
 * to. Scopes and servers are intersected; a profile other than the consented one exposes nothing
 * (fail closed), since a change of profile cannot be told apart from a widening. Without a recorded
 * consent nothing is granted.
 */
export function consentedPolicy(policy: EmaPolicy, consent: EmaConsent | null): ConsentedPolicy {
  return {
    ...policy,
    scopes: policy.scopes.filter((scope) => consent?.scopes.includes(scope) === true),
    servers: policy.servers.filter((server) => consent?.servers.includes(server) === true),
    profileConsented: consent !== null && consent.profile === policy.profile,
  };
}

/** A stored JSON list of strings; anything malformed reads as empty, which grants nothing. */
export function stringList(json: string | null): string[] {
  if (json === null) return [];
  try {
    const value: unknown = JSON.parse(json);
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}
