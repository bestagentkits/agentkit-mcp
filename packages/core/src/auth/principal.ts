import { SCOPES } from './scopes.js';

/**
 * Who a verified token stands for:
 * - `user`: a person, acting through the OAuth client named by `clientId`;
 * - `delegated`: a person's authority carried by another actor, named in the token's RFC 8693 `act`
 *   chain (`actors`);
 * - `service`: a machine principal authenticated with OAuth client credentials (RFC 6749 section
 *   4.4). Its `subject` is its own client ID, never a person, and it inherits nothing from the
 *   account or team that owns it;
 * - `enterprise`: a person whose enterprise identity provider vouched for them through
 *   Enterprise-Managed Authorization (an ID-JAG exchanged at this gateway). Its `subject` is the
 *   AgentKit user the enterprise identity was explicitly linked to, so it acts only on that user's
 *   own rows, narrowed by the organization's policy;
 * - `system`: the gateway itself acting on stored rows (the catalog scheduler, an upstream OAuth
 *   callback). Never produced from a token.
 */
export type PrincipalKind = 'user' | 'delegated' | 'service' | 'enterprise' | 'system';

/** Which organization, account link and grant an `enterprise` principal's access token came from. */
export interface EnterpriseGrantRef {
  orgId: string;
  linkId: string;
  grantId: string;
}

/** The account or team a service client belongs to, as its token names it. */
export interface ServiceOwner {
  type: 'user' | 'team';
  id: string;
}

/**
 * What the owner of a service client lets it do with connected servers, signed in its token by the
 * authorization server (ADR 0052). Only the owner changes it, on the account page, so nothing the
 * client does here widens it.
 */
export interface AgentAccess {
  /** `automatic` runs calls the risk default would hold; `review`, or none, refuses them. */
  mode?: 'automatic' | 'review';
  /** The only upstream hosts it may call, lower case and exact; absent for any. */
  hosts?: readonly string[];
}

/** The most hosts one token may name; one naming more is refused. */
export const MAX_AGENT_HOSTS = 20;

export interface Principal {
  /**
   * Stable tenant key: the AgentKit user id, or for a service principal its client ID. Every stored
   * row is scoped by it, so a service principal never reads its owner's rows.
   */
  subject: string;
  clientId: string;
  /** Effective scopes: the token's scopes narrowed by {@link effectiveScopes}. */
  scopes: string[];
  /**
   * The authorization grant the token belongs to, when it names one; jobs and artifacts are bound to
   * it. For an `enterprise` principal it is the stable link binding (`ema-link:<linkId>`), not the
   * per-token EMA grant, which `enterprise.grantId` carries.
   */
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
  /** Only on `service`, when its token carries one: the name its owner gave it. A label, never a right. */
  serviceName?: string;
  /** Only on `service`, when its owner chose: the owner's setting for connected servers. */
  agentAccess?: AgentAccess;
  /** Only on `enterprise`: the organization, link and grant behind the token. */
  enterprise?: EnterpriseGrantRef;
}

/** An enterprise grant as audited: `org:<orgId>/link:<linkId>/grant:<grantId>`. */
export function enterpriseLabel(ref: EnterpriseGrantRef): string {
  return `org:${ref.orgId}/link:${ref.linkId}/grant:${ref.grantId}`;
}

/** Whether the owner of this service client chose to let its calls run without asking. */
export const ownerAllowsAutomatic = (principal: Principal): boolean =>
  principal.kind === 'service' && principal.agentAccess?.mode === 'automatic';

/** Whether the principal may call `url`: any server, unless its owner named the only hosts. */
export function mayCallHost(principal: Principal, url: string | URL): boolean {
  const hosts = principal.kind === 'service' ? principal.agentAccess?.hosts : undefined;
  if (hosts === undefined) return true;
  try {
    return hosts.includes(new URL(url).hostname.replace(/\.$/, ''));
  } catch {
    return false;
  }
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

/**
 * The scopes an enterprise principal may exercise: reading skills, discovering and invoking the
 * linked user's governed upstream tools. Never `mcp:manage`: an organization's grant can use the
 * gateway under the controls the user set, but only the user, signed in with AgentKit, changes them.
 * Account, contributor, website and Build with AK scopes need a delegated AgentKit token exchange, which an
 * EMA access token cannot take part in.
 */
export const ENTERPRISE_PRINCIPAL_SCOPES: readonly string[] = [SCOPES.skillsRead, SCOPES.mcpDiscover, SCOPES.mcpInvoke];

/**
 * Scopes only a person acting directly may exercise. `observability:read` shows the person's whole
 * audit trail across every client, `observability:tenant` an organization's activity across its
 * members and `observability:operator` the instance's aggregates, `subscriptions:manage` decides who
 * may see the person's subscription quota and `subscriptions:report` writes the figures of the
 * person's own device, `api-vault:device` lets the person's own device run their REST calls and
 * `swarm:manage` decides what a Swarm run may spend, so a delegated actor (an agent acting for the
 * person) gets none of them; a service or enterprise principal never does either, by the lists above.
 */
export const PERSON_ONLY_SCOPES: readonly string[] = [
  SCOPES.sshDiscover,
  SCOPES.sshRun,
  SCOPES.sshRead,
  SCOPES.sshWrite,
  SCOPES.sshExport,
  SCOPES.sshManage,
  SCOPES.sshApprove,
  SCOPES.observabilityRead,
  SCOPES.observabilityTenant,
  SCOPES.observabilityOperator,
  SCOPES.subscriptionsManage,
  SCOPES.subscriptionsReport,
  SCOPES.apiVaultDevice,
  SCOPES.swarmManage,
];

/**
 * Effective rights: the token's scopes, narrowed to {@link SERVICE_PRINCIPAL_SCOPES} for a service
 * principal and {@link ENTERPRISE_PRINCIPAL_SCOPES} for an enterprise principal, and without
 * {@link PERSON_ONLY_SCOPES} for a delegated principal.
 */
export function effectiveScopes(kind: PrincipalKind, tokenScopes: readonly string[]): string[] {
  const unique = [...new Set(tokenScopes)];
  if (kind === 'user') return unique;
  if (kind === 'delegated') return unique.filter((scope) => !PERSON_ONLY_SCOPES.includes(scope));
  if (kind === 'service') return unique.filter((scope) => SERVICE_PRINCIPAL_SCOPES.includes(scope));
  if (kind === 'enterprise') return unique.filter((scope) => ENTERPRISE_PRINCIPAL_SCOPES.includes(scope));
  return [];
}

/**
 * Whether the principal may decide a human approval, or choose, prove or remove where the person's
 * MCP Events are sent. Only a person acting directly does: a service principal has no human behind
 * it, a delegated actor is by definition not the person, and an enterprise principal is an
 * organization's client acting for its linked user under the organization's policy, not the user.
 */
export function canDecideApprovals(principal: Principal): boolean {
  return principal.kind === 'user';
}

/** Whether `value` names a principal kind a verifier may report (never `system`). */
export function isTokenPrincipalKind(value: unknown): value is Exclude<PrincipalKind, 'system'> {
  return value === 'user' || value === 'delegated' || value === 'service' || value === 'enterprise';
}
