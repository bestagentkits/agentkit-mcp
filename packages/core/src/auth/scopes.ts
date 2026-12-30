import type { Principal } from './principal.js';

/**
 * OAuth scopes this gateway understands. A scope is advertised in protected resource metadata
 * only once the module that enforces it is enabled.
 */
export const SCOPES = {
  sshDiscover: 'ssh:discover',
  sshRun: 'ssh:run',
  sshRead: 'ssh:files:read',
  sshWrite: 'ssh:files:write',
  sshExport: 'ssh:files:export',
  sshManage: 'ssh:manage',
  sshApprove: 'ssh:approve',
  /** Read skills (native Skills over MCP and the compatibility tools). */
  skillsRead: 'skills:read',
  /** Search and inspect the caller's authorized upstream tool catalog. */
  mcpDiscover: 'mcp:discover',
  /** Invoke an authorized, enabled upstream tool. */
  mcpInvoke: 'mcp:invoke',
  /**
   * Manage upstream connections, tool enablement and approvals. Never a default scope. A token that
   * also holds `mcp:invoke` can only read the management API: separation of duties.
   */
  mcpManage: 'mcp:manage',
  /**
   * Read the caller's own diagnostics: audit records, error groups, connection health and the
   * telemetry exporter status, through `/api/v1/observability` and the `observability_*` tools.
   * Read only, never a default scope, and it grants no management or invocation right.
   */
  observabilityRead: 'observability:read',
  /**
   * Read an enterprise organization's diagnostics: what the organization's grants did for its linked
   * members (overview and Audit Explorer), through `/api/v1/observability/tenant` and the
   * `observability_tenant_*` tools. Only for a person signed in directly who registered the
   * organization and is named in `EMA_ADMIN_SUBJECTS`. Read only, never a default scope, and it
   * grants nothing of `observability:read`: the admin's own diagnostics stay behind that scope.
   */
  observabilityTenant: 'observability:tenant',
  /**
   * Read instance-wide diagnostic aggregates (activity counts, error groups, exact per-process
   * recording and exporter health) through `/api/v1/observability/operator` and the
   * `observability_operator_*` tools. Only for a person signed in directly who is named in
   * `OBSERVABILITY_OPERATOR_SUBJECTS`. Read only, never a default scope, and never any one owner's
   * records.
   */
  observabilityOperator: 'observability:operator',
  /**
   * Read the caller's Build with AK listings, blocks, media and analytics through the
   * `build_with_ak` module. Exchanged for a Build with AK API token, never forwarded.
   */
  buildWithAkRead: 'build-with-ak:read',
  /** Create and change Build with AK listings, blocks and media, and submit a listing for review. */
  buildWithAkWrite: 'build-with-ak:write',
  /**
   * Read the caller's own account overview, entitlements, orders, update windows and referral
   * summary through the `account` module. Like every account and contributor scope, it is
   * exchanged for an Account or Contributor API token, never forwarded.
   */
  accountRead: 'account:read',
  /** Read the caller's licenses (masked key preview only) and downloadable kit versions. */
  accountLicensesRead: 'account:licenses:read',
  /**
   * Read money: commissions, payouts, loyalty offers and upgrades, and the amount and revenue fields
   * the Account and Contributor APIs leave out without it.
   */
  accountFinancialRead: 'account:financial:read',
  /** Create a binding product upgrade quote (also needs `account:financial:read`). Never pays it. */
  accountUpgradesWrite: 'account:upgrades:write',
  /** Read the teams the caller owns or belongs to, their capacity and seats. */
  accountTeamsRead: 'account:teams:read',
  /** Create and rename the caller's teams, invite members and remove seats (owner only, confirmed). */
  accountTeamsManage: 'account:teams:manage',
  /** Read the caller's devices, CLI sessions, API key metadata and connected apps. */
  accountSecurityRead: 'account:security:read',
  /** Revoke a device, CLI session or connected app of the caller (confirmed). */
  accountSecurityManage: 'account:security:manage',
  /** Read the caller's Contributor Program status, policy, contributions, missions and publications. */
  contributorRead: 'contributor:read',
  /** Propose a mission, submit a publication for review and withdraw one (confirmed). */
  contributorWrite: 'contributor:write',
  /**
   * Find, describe and run the read-only operations of the AgentKit website API that the caller's
   * own account may use, through the `agentkit_api` module. Exchanged for a website API token,
   * never forwarded.
   */
  siteRead: 'site:read',
  /**
   * Run website operations that change something for the caller's own account. Destructive ones are
   * confirmed first; money and privilege changes are only prepared, and a person runs them.
   */
  siteWrite: 'site:write',
  /**
   * Run read-only admin operations of the website API. The website still checks the caller's admin
   * role on every call. Never advertised: a client asks for it when an admin operation needs it.
   */
  siteAdminRead: 'site:admin:read',
  /** Run changing admin operations, with the same role check and tiers. Never advertised. */
  siteAdminWrite: 'site:admin:write',
  /** Preview a Swarm run and read the caller's own runs, events, results and channel messages (`SWARM_ENABLED`). */
  swarmRead: 'swarm:read',
  /** Start or control runs, link them in channels, send messages and lower a limit. */
  swarmRun: 'swarm:run',
  /**
   * Decide what Swarm may spend and stop it: approve a run past a limit, raise the limit of a run,
   * answer its approval requests, stop an app or everything. For a person on the console only; never with `swarm:run`.
   */
  swarmManage: 'swarm:manage',
  /**
   * Read the quota of the subscription accounts the owner granted this client `read` access to, from
   * stored snapshots (never a refresh), and list those accounts. Without a grant it reads nothing.
   * Grants no inference, shell, tool invocation or management right.
   */
  subscriptionsRead: 'subscriptions:read',
  /** Ask for a bounded refresh of the accounts the owner granted this client `refresh` access to. */
  subscriptionsRefresh: 'subscriptions:refresh',
  /** Read binding and source health of the accounts the owner granted this client `diagnose` access to. */
  subscriptionsDiagnose: 'subscriptions:diagnose',
  /**
   * Ask the owner to connect a subscription, and, on a trusted surface whose token holds none of the
   * other subscription scopes, decide consent, link and unlink bindings and delete accounts. Person
   * only; it never grants itself access to quota.
   */
  subscriptionsManage: 'subscriptions:manage',
  /**
   * A paired device's own calls: ask to pair, report snapshots for its binding, read its own grant's
   * status and give the grant up. Person only and never a default scope; the `ak` CLI asks for it
   * alone. A token holding it never decides anything (a decider must not hold it), reads no quota and
   * reaches no tool.
   */
  subscriptionsReport: 'subscriptions:report',
  /**
   * Ask for advisory scheduling recommendations: rank the pools of the accounts the owner granted
   * this client `read` access to by device availability, model, freshness, remaining quota and the
   * owner's scheduling policy. Advisory only: it never dispatches work, and execution on a device
   * needs a separate device execution grant from the owner (ADR 0028). Served only with
   * `SUBSCRIPTION_SCHEDULING_ENABLED`.
   */
  subscriptionsSchedule: 'subscriptions:schedule',
  /**
   * An enrolled device's own calls of the API Vault device route (ADR 0041): enroll its key, poll
   * for HTTP grants, confirm and answer them, rotate its key and give itself up. Person only and
   * never a default scope; the `ak` CLI's device runner asks for it alone. A token holding it never
   * approves a device or a tool, manages nothing and reaches no tool. Served and advertised only with
   * `API_VAULT_DEVICE_ENABLED`.
   */
  apiVaultDevice: 'api-vault:device',
} as const;

export type Scope = (typeof SCOPES)[keyof typeof SCOPES];

/** The subscription scopes, served and advertised together only with `SUBSCRIPTIONS_ENABLED`. */
export const SUBSCRIPTION_SCOPES: readonly Scope[] = [
  SCOPES.subscriptionsRead,
  SCOPES.subscriptionsRefresh,
  SCOPES.subscriptionsDiagnose,
  SCOPES.subscriptionsManage,
  SCOPES.subscriptionsReport,
];

/**
 * The scheduling scope, served and advertised only with `SUBSCRIPTIONS_ENABLED` and
 * `SUBSCRIPTION_SCHEDULING_ENABLED` (ADR 0028). Kept apart from {@link SUBSCRIPTION_SCOPES} because
 * its flag is separate.
 */
export const SCHEDULING_SCOPES: readonly Scope[] = [SCOPES.subscriptionsSchedule];

/** The Swarm scopes, served only with `SWARM_ENABLED`. */
export const SWARM_SCOPES: readonly Scope[] = [SCOPES.swarmRead, SCOPES.swarmRun, SCOPES.swarmManage];

export function hasScope(principal: Principal | undefined, scope: Scope): principal is Principal {
  return principal?.scopes.includes(scope) === true;
}

/**
 * Thrown when an authenticated caller lacks the scope an operation needs. Anonymous callers never
 * raise it: what they may see is decided by `AUTH_MODE` and by each provider's public content.
 */
export class InsufficientScopeError extends Error {
  override name = 'InsufficientScopeError';
  readonly code = 'insufficient_scope';
  constructor(readonly scope: Scope) {
    super(`This operation requires the ${scope} scope`);
  }

  /** What the caller should do next. */
  get remediation(): string {
    return `Sign in again and approve the ${this.scope} scope.`;
  }
}
