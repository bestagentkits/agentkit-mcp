import { SCOPES } from './scopes.js';

/**
 * Who a verified token stands for:
 * - `user`: a person, acting through the OAuth client named by `clientId`;
 * - `delegated`: a person's authority carried by another actor, named in the token's RFC 8693 `act`
 *   chain (`actors`);
 * - `service`: a machine principal authenticated with OAuth client credentials (RFC 6749 section
 *   4.4). Its `subject` is its own client ID, never a person, and it inherits nothing from the
 *   account or team that owns it;
 * - `system`: the gateway itself acting on stored rows (the catalog scheduler, an upstream OAuth
 *   callback). Never produced from a token.
 */
export type PrincipalKind = 'user' | 'delegated' | 'service' | 'system';

/** The account or team a service client belongs to, as its token names it. */
export interface ServiceOwner {
  type: 'user' | 'team';
  id: string;
}

export interface Principal {
  /**
   * Stable tenant key: the AgentKit user id, or for a service principal its client ID. Every stored
   * row is scoped by it, so a service principal never reads its owner's rows.
   */
  subject: string;
  clientId: string;
  /** Effective scopes: the token's scopes narrowed by {@link effectiveScopes}. */
  scopes: string[];
  grantId?: string;
  /** Unix seconds. */
  expiresAt: number;
  kind: PrincipalKind;
  /** Delegation chain from the token's `act` claim, nearest actor first. Only on `delegated`. */
  actors?: string[];
  /**
   * Only on `service`, when the token names one. It grants nothing; it only groups the owner's
   * service clients under one shared budget (see {@link budgetOwner}).
   */
  serviceOwner?: ServiceOwner;
}

/** A service owner as stored and audited: `user:<id>` or `team:<id>`. */
export function serviceOwnerLabel(owner: ServiceOwner): string {
  return `${owner.type}:${owner.id}`;
}

/**
 * The service owner whose clients share one budget, or null when the principal is budgeted alone.
 * A service principal's per-owner limits (rate limits, connection, policy and profile caps) count
 * every client of the account or team that owns it, so minting more clients never multiplies them.
 * The owner's own personal tenant is budgeted separately.
 */
export function budgetOwner(principal: Principal): string | null {
  return principal.kind === 'service' && principal.serviceOwner ? serviceOwnerLabel(principal.serviceOwner) : null;
}

/**
 * The key a principal's rate limits are counted under: its subject, or for a service principal its
 * owner's shared key. The prefix keeps a service owner apart from any user subject.
 */
export function rateLimitKey(principal: Principal): string {
  const owner = budgetOwner(principal);
  return owner === null ? principal.subject : `service-owner:${owner}`;
}

/**
 * The gateway scopes a service principal may exercise. These are the scopes the AgentKit
 * authorization server grants a client credentials token for this gateway's resource that this
 * gateway enforces. Account, contributor, financial and Build with AK scopes are never on the list:
 * those modules act on a person's data through delegated exchange, which a machine principal cannot
 * obtain, so a service token carrying one (leaked, misissued or from another issuer) is narrowed
 * here rather than trusted.
 */
export const SERVICE_PRINCIPAL_SCOPES: readonly string[] = [
  SCOPES.skillsRead,
  SCOPES.mcpDiscover,
  SCOPES.mcpInvoke,
  SCOPES.mcpManage,
];

/** Effective rights: the token's scopes, narrowed to {@link SERVICE_PRINCIPAL_SCOPES} for a service principal. */
export function effectiveScopes(kind: PrincipalKind, tokenScopes: readonly string[]): string[] {
  const unique = [...new Set(tokenScopes)];
  if (kind === 'user' || kind === 'delegated') return unique;
  if (kind === 'service') return unique.filter((scope) => SERVICE_PRINCIPAL_SCOPES.includes(scope));
  return [];
}

/**
 * Whether the principal may decide a human approval. Only a person acting directly does: a service
 * principal has no human behind it, and a delegated actor is by definition not the person.
 */
export function canDecideApprovals(principal: Principal): boolean {
  return principal.kind === 'user';
}

/** Whether `value` names a principal kind a verifier may report (never `system`). */
export function isTokenPrincipalKind(value: unknown): value is Exclude<PrincipalKind, 'system'> {
  return value === 'user' || value === 'delegated' || value === 'service';
}
