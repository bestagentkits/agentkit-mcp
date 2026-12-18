import { type AuditEvent, type AuditSink, AuditWriteError, durableCommit } from '../audit/audit.js';
import type { Principal } from '../auth/principal.js';
import { hasScope, SCOPES, type Scope, SUBSCRIPTION_SCOPES } from '../auth/scopes.js';
import type { SqlDatabase } from '../store/sql.js';
import { DEFAULT_FRESH_SECONDS } from './snapshot.js';
import {
  createIntent,
  decideIntent,
  getIntent,
  type IntentKind,
  publicIntent,
  type SubscriptionIntent,
} from './subscription-intents.js';
import {
  type AccountUsage,
  deleteAccount,
  type GrantAccess,
  getAccount,
  getActiveGrant,
  hasActiveGrant,
  linkBinding,
  listBindings,
  listClientGrants,
  listGrantedAccounts,
  MAX_PAGE,
  type Page,
  readUsage,
  revokeClientGrants,
  revokeGrant,
  type SubscriptionAccount,
  type SubscriptionBinding,
  type SubscriptionGrant,
  SubscriptionStoreInputError,
  unlinkBinding,
} from './subscription-store.js';

/**
 * The one door to subscription data for every surface (MCP tools, REST, resources, the dashboard):
 * the owner, client and account intersection of epic #73, enforced here so no surface re-implements
 * it ([ADR 0027 addendum](../../../../docs/adr/0027-subscriptions-v1-and-quota-storage.md#addendum-grants-consent-and-revocation-75)).
 *
 * - Nothing is served while `SUBSCRIPTIONS_ENABLED` is off (`disabled`).
 * - Only a person (`user`) or an agent acting for one (`delegated`) is served; service and
 *   enterprise principals are refused (`principal_not_allowed`), whatever their token says.
 * - A read, refresh or diagnosis of an account needs the operation's scope **and** an active grant
 *   of that access to the caller's client and session (the token's `grant_id`) on that account.
 *   Anything else, another owner's id included, is `not_found`: a denial says nothing about the
 *   account. A session revoked at the authorization server loses access when its last token
 *   expires, and signing in again starts a new session that holds no grant until the owner
 *   approves one.
 * - Grants are written only by the owner deciding a client's consent intent from a trusted surface:
 *   a person holding `subscriptions:manage` and no scope that reads, refreshes or diagnoses quota
 *   or invokes tools, from another client than the one that asked (and, when the deployment pins
 *   them, one of its decider clients). A client never grants itself. The same surface revokes
 *   another client's grants; a client only gives up its own.
 * - Revocation, unlinking and account deletion commit with their audit evidence and take effect on
 *   the next call: there is no cache between a grant and a read.
 *
 * Changes commit with durable audit evidence (`AuditWriteError` when it cannot be stored); reads
 * and refusals are recorded best effort. Records carry ids, kinds and counts, never an alias, a
 * redirect target, a session id or a snapshot's figures.
 */

export interface SubscriptionAccessContext {
  db: SqlDatabase;
  audit: AuditSink;
  /** `SUBSCRIPTIONS_ENABLED`. */
  enabled: boolean;
  /**
   * `SUBSCRIPTION_SCHEDULING_ENABLED`: the advisory scheduling operations of `scheduling-access.ts`
   * (ADR 0028). Absent means off; it never affects the other operations.
   */
  schedulingEnabled?: boolean;
  now(): number;
  /**
   * The OAuth clients a trusted decision surface signs in with (the console's
   * `CONSOLE_OAUTH_CLIENT_ID`, the dashboard's client). When non-empty, deciding, linking,
   * unlinking, deleting and revoking another client's grants also need the token's `client_id` to
   * be one of them; empty keeps the token-shape rule alone.
   */
  deciderClientIds?: readonly string[];
  /**
   * Connect a device pairing as soon as the person's own device sign-in asks for it, with no second
   * approval on the console (`autoConnect` in `device-grants.ts`). The gateway always sets it;
   * absent keeps every pairing pending for a decision, which the store's own tests exercise.
   */
  autoConnectDevices?: boolean;
  /**
   * The gateway's own origins (its console and dashboard), which an intent's redirect target may
   * name besides a loopback address (`validRedirectUri` in `subscription-intents.ts`).
   */
  gatewayOrigins?: readonly string[];
  /**
   * Whether a refusal a caller can repeat at will with any id (an unknown or inactive device grant)
   * may be recorded now: true for the first per caller and `key` in the window. The gateway answers
   * it from its rate limiter (once a minute); absent, every refusal is recorded.
   */
  firstRefusal?: (principal: Principal, key: string) => Promise<boolean>;
}

export type SubscriptionAccessError =
  | 'disabled'
  | 'scheduling_disabled'
  | 'principal_not_allowed'
  | 'insufficient_scope'
  | 'separation_of_duties'
  | 'not_found'
  | 'invalid_request'
  | 'too_many_intents'
  | 'expired'
  | 'already_decided'
  | 'self_approval'
  | 'account_required'
  | 'account_mismatch'
  | 'provider_mismatch'
  | 'identity_mismatch'
  | 'device_not_linked'
  | 'conflict';

export type AccessResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      error: SubscriptionAccessError;
      /** The scopes a caller is missing (`insufficient_scope`) or must not hold (`separation_of_duties`). */
      scopes?: Scope[];
      /** The invalid field (`invalid_request`). */
      field?: string;
    };

/** The scope each kind of grant is exercised under. */
export const ACCESS_SCOPES: Readonly<Record<GrantAccess, Scope>> = {
  read: SCOPES.subscriptionsRead,
  refresh: SCOPES.subscriptionsRefresh,
  diagnose: SCOPES.subscriptionsDiagnose,
};

/**
 * Scopes a trusted decision surface must not hold: a token that can use quota access, or invoke
 * tools, is an agent's token and could otherwise approve its own request, and a device's token
 * (`subscriptions:report`, the `ak` CLI's) runs where coding agents run.
 */
export const DECIDER_FORBIDDEN_SCOPES: readonly Scope[] = [
  SCOPES.subscriptionsRead,
  SCOPES.subscriptionsRefresh,
  SCOPES.subscriptionsDiagnose,
  SCOPES.subscriptionsReport,
  SCOPES.subscriptionsSchedule,
  SCOPES.mcpInvoke,
];

/** Largest freshness window a read accepts, in seconds (a day). */
export const MAX_AGE_SECONDS_LIMIT = 86_400;

export type Denial = Extract<AccessResult<never>, { ok: false }>;

export const deny = (error: SubscriptionAccessError, extra: Omit<Denial, 'ok' | 'error'> = {}): Denial => ({
  ok: false,
  error,
  ...extra,
});

/** Record a read or a refusal, best effort: a lost record never changes the answer. */
export async function note(
  ctx: SubscriptionAccessContext,
  principal: Principal | undefined,
  action: string,
  outcome: AuditEvent['outcome'],
  target: string | undefined,
  detail: AuditEvent['detail'],
): Promise<void> {
  try {
    await ctx.audit.record(principal, {
      action: `gateway.subscription.${action}`,
      outcome,
      ...(target ? { target } : {}),
      ...(detail ? { detail } : {}),
    });
  } catch {
    // The sinks log and count their own failures.
  }
}

export async function refuse<T>(
  ctx: SubscriptionAccessContext,
  principal: Principal | undefined,
  action: string,
  denial: Denial,
  target?: string,
): Promise<AccessResult<T>> {
  // `disabled` (and `scheduling_disabled`) is a feature being off, not a decision about the
  // caller: nothing to record.
  if (denial.error !== 'disabled' && denial.error !== 'scheduling_disabled') {
    await note(ctx, principal, action, 'denied', target, {
      reason: denial.error,
      ...(denial.scopes ? { scopes: denial.scopes.join(' ') } : {}),
    });
  }
  return denial;
}

/**
 * The caller-level gate: the feature is on, the caller is a person or acts for one (only a person
 * when `personOnly`), and holds every scope in `scopes`. Null when it passes.
 */
export function gate(
  ctx: SubscriptionAccessContext,
  principal: Principal | undefined,
  scopes: readonly Scope[],
  personOnly = false,
): Denial | null {
  if (!ctx.enabled) return deny('disabled');
  if (!principal) return deny('principal_not_allowed');
  if (principal.kind !== 'user' && (personOnly || principal.kind !== 'delegated')) {
    return deny('principal_not_allowed');
  }
  const missing = scopes.filter((scope) => !hasScope(principal, scope));
  return missing.length > 0 ? deny('insufficient_scope', { scopes: missing }) : null;
}

/**
 * The gate of a trusted decision surface (consent, link, unlink, account deletion, revoking another
 * client's grants): a person signed in directly with `subscriptions:manage` and none of
 * {@link DECIDER_FORBIDDEN_SCOPES}, through one of {@link SubscriptionAccessContext.deciderClientIds}
 * when the deployment pins them.
 */
export function deciderGate(ctx: SubscriptionAccessContext, principal: Principal | undefined): Denial | null {
  const denied = gate(ctx, principal, [SCOPES.subscriptionsManage], true);
  if (denied || !principal) return denied ?? deny('principal_not_allowed');
  const forbidden = DECIDER_FORBIDDEN_SCOPES.filter((scope) => hasScope(principal, scope));
  if (forbidden.length > 0) return deny('separation_of_duties', { scopes: forbidden });
  // An empty pin list lets any client decide. A deployment with subscriptions on always pins: the
  // gateway passes the console's client, and `parseConfig` refuses SUBSCRIPTIONS_ENABLED without
  // CONSOLE_OAUTH_CLIENT_ID (`config.test.ts`), so a decision route must pass that pin too.
  const pinned = ctx.deciderClientIds ?? [];
  return pinned.length > 0 && !pinned.includes(principal.clientId) ? deny('separation_of_duties') : null;
}

/** The session a principal's grants are bound to: its token's grant id, or none. */
export const sessionOf = (principal: Principal) => principal.grantId ?? null;

function invalid(error: unknown): Denial {
  if (error instanceof SubscriptionStoreInputError) return deny('invalid_request', { field: error.field });
  throw error;
}

/**
 * Whether the caller may exercise `access` on one of its owner's accounts: the feature is on, the
 * caller is a person or acts for one, holds the access's scope, and its client holds an active
 * grant of that access on the account. The check reads the grant on every call, so a revocation is
 * effective for the next one. For #76's refresh and #77's diagnosis; reads use {@link readGrantedUsage}.
 */
export async function authorizeAccount(
  ctx: SubscriptionAccessContext,
  principal: Principal | undefined,
  accountId: string,
  access: GrantAccess,
): Promise<AccessResult<SubscriptionAccount>> {
  const action = access;
  const denied = gate(ctx, principal, [ACCESS_SCOPES[access]]);
  if (denied || !principal) return refuse(ctx, principal, action, denied ?? deny('principal_not_allowed'), accountId);
  const owner = principal.subject;
  const granted = await hasActiveGrant(ctx.db, owner, {
    accountId,
    clientId: principal.clientId,
    sessionId: sessionOf(principal),
    access,
  });
  const account = granted ? await getAccount(ctx.db, owner, accountId) : null;
  if (!account) return refuse(ctx, principal, action, deny('not_found'), accountId);
  await note(ctx, principal, action, 'allowed', accountId, { access });
  return { ok: true, value: account };
}

/** A page of the owner's accounts the caller's client may read (`subscriptions:read` and a `read` grant). */
export async function listGrantedSubscriptions(
  ctx: SubscriptionAccessContext,
  principal: Principal | undefined,
  options: { limit?: number; offset?: number } = {},
): Promise<AccessResult<Page<SubscriptionAccount>>> {
  const denied = gate(ctx, principal, [SCOPES.subscriptionsRead]);
  if (denied || !principal) return refuse(ctx, principal, 'list', denied ?? deny('principal_not_allowed'));
  const page = await listGrantedAccounts(ctx.db, principal.subject, {
    clientId: principal.clientId,
    sessionId: sessionOf(principal),
    access: 'read',
    ...options,
  });
  await note(ctx, principal, 'list', 'allowed', undefined, { count: page.items.length });
  return { ok: true, value: page };
}

/**
 * One account's quota from stored snapshots, for a caller whose client holds a `read` grant on it.
 * Never refreshes. `maxAgeSeconds` sets when a window turns stale (default 600, at most a day).
 */
export async function readGrantedUsage(
  ctx: SubscriptionAccessContext,
  principal: Principal | undefined,
  accountId: string,
  options: { maxAgeSeconds?: number } = {},
): Promise<AccessResult<AccountUsage>> {
  const denied = gate(ctx, principal, [SCOPES.subscriptionsRead]);
  if (denied || !principal) return refuse(ctx, principal, 'read', denied ?? deny('principal_not_allowed'), accountId);
  const maxAge = options.maxAgeSeconds ?? DEFAULT_FRESH_SECONDS;
  if (!Number.isInteger(maxAge) || maxAge < 1 || maxAge > MAX_AGE_SECONDS_LIMIT) {
    return deny('invalid_request', { field: 'maxAgeSeconds' });
  }
  const owner = principal.subject;
  const now = ctx.now();
  const granted = await hasActiveGrant(ctx.db, owner, {
    accountId,
    clientId: principal.clientId,
    sessionId: sessionOf(principal),
    access: 'read',
  });
  const usage = granted ? await readUsage(ctx.db, owner, accountId, now, maxAge * 1000) : null;
  if (!usage) return refuse(ctx, principal, 'read', deny('not_found'), accountId);
  await note(ctx, principal, 'read', 'allowed', accountId, { pools: usage.pools.length, truncated: usage.truncated });
  return { ok: true, value: usage };
}

export interface AccessRequest {
  kind: IntentKind;
  provider: string;
  accountId?: string | null;
  access: readonly GrantAccess[];
  deviceId?: string | null;
  redirectUri?: string | null;
}

/**
 * A client asks its owner for access: a single-use intent that expires in ten minutes and is bound
 * to the owner, this client and session, and optionally a device and a redirect target. The client
 * must hold the scope of every access it asks for, and `subscriptions:manage` to connect a new
 * subscription (`connect`), so it never asks for more than its token could use. The answer is the
 * intent; nothing is granted until the owner approves it from a trusted surface.
 */
export async function requestAccess(
  ctx: SubscriptionAccessContext,
  principal: Principal | undefined,
  request: AccessRequest,
): Promise<AccessResult<SubscriptionIntent>> {
  const action = 'intent.create';
  if (!Array.isArray(request.access as unknown) || request.access.some((item) => !Object.hasOwn(ACCESS_SCOPES, item))) {
    return deny('invalid_request', { field: 'access' });
  }
  // A disconnect names an account and asks for no access: requestDisconnect.
  if (request.kind === 'disconnect') return deny('invalid_request', { field: 'kind' });
  const scopes = [
    ...new Set([
      ...request.access.map((item) => ACCESS_SCOPES[item]),
      ...(request.kind === 'connect' ? [SCOPES.subscriptionsManage] : []),
    ]),
  ];
  const denied = gate(ctx, principal, scopes);
  if (denied || !principal) return refuse(ctx, principal, action, denied ?? deny('principal_not_allowed'));
  const owner = principal.subject;
  try {
    const created = await createIntent(
      ctx.db,
      owner,
      {
        kind: request.kind,
        clientId: principal.clientId,
        sessionId: sessionOf(principal),
        provider: request.provider,
        accountId: request.accountId ?? null,
        access: request.access,
        deviceId: request.deviceId ?? null,
        redirectUri: request.redirectUri ?? null,
      },
      ctx.now(),
      durableCommit(ctx.db, ctx.audit, principal, { action: `gateway.subscription.${action}`, outcome: 'success' }),
      ctx.gatewayOrigins ?? [],
    );
    if (!created.ok) return refuse(ctx, principal, action, deny(created.error), request.accountId ?? undefined);
    return { ok: true, value: publicIntent(created.intent) };
  } catch (error) {
    return invalid(error);
  }
}

/**
 * A client asks its owner to disconnect (delete) one of their accounts: a single-use `disconnect`
 * intent with the same binding, expiry and caps as {@link requestAccess}, which needs a person
 * (`user`, never `delegated`) holding `subscriptions:manage` and grants nothing. The account is
 * deleted only when the owner approves the intent from a trusted surface ({@link decideAccessRequest}).
 * The caller's client and session must hold an active grant on the account, of any access: an
 * account it holds none on, another owner's and a missing id are one `not_found`, so the request
 * says nothing (not even the provider) about an account the client was never granted.
 */
export async function requestDisconnect(
  ctx: SubscriptionAccessContext,
  principal: Principal | undefined,
  accountId: string,
  options: { redirectUri?: string | null } = {},
): Promise<AccessResult<SubscriptionIntent>> {
  const action = 'intent.create';
  const denied = gate(ctx, principal, [SCOPES.subscriptionsManage], true);
  if (denied || !principal) return refuse(ctx, principal, action, denied ?? deny('principal_not_allowed'), accountId);
  const owner = principal.subject;
  try {
    const held = await listClientGrants(ctx.db, owner, {
      accountId,
      clientId: principal.clientId,
      sessionId: sessionOf(principal),
    });
    const account = held.length > 0 ? await getAccount(ctx.db, owner, accountId) : null;
    if (!account) return refuse(ctx, principal, action, deny('not_found'), accountId);
    const created = await createIntent(
      ctx.db,
      owner,
      {
        kind: 'disconnect',
        clientId: principal.clientId,
        sessionId: sessionOf(principal),
        provider: account.provider,
        accountId,
        access: [],
        deviceId: null,
        redirectUri: options.redirectUri ?? null,
      },
      ctx.now(),
      durableCommit(ctx.db, ctx.audit, principal, { action: `gateway.subscription.${action}`, outcome: 'success' }),
      ctx.gatewayOrigins ?? [],
    );
    if (!created.ok) return refuse(ctx, principal, action, deny(created.error), accountId);
    return { ok: true, value: publicIntent(created.intent) };
  } catch (error) {
    return invalid(error);
  }
}

/** One account's binding and source health, for a caller whose client holds a `diagnose` grant on it. */
export interface SubscriptionDiagnosis {
  account: SubscriptionAccount;
  /** The bindings (devices or gateway sources) linked to the account, oldest first, at most {@link MAX_PAGE}. */
  bindings: SubscriptionBinding[];
  /** True when the account has more bindings than were returned. */
  truncated: boolean;
}

/**
 * Binding and source health of one account (`subscriptions:diagnose` and a `diagnose` grant):
 * each linked binding's integration, source kind, status, generation and last observation times.
 * Never a figure, an identity digest or a device's local detail; never contacts a device or provider.
 */
export async function diagnoseSubscription(
  ctx: SubscriptionAccessContext,
  principal: Principal | undefined,
  accountId: string,
): Promise<AccessResult<SubscriptionDiagnosis>> {
  const authorized = await authorizeAccount(ctx, principal, accountId, 'diagnose');
  if (!authorized.ok || !principal) return authorized as AccessResult<never>;
  const page = await listBindings(ctx.db, principal.subject, { accountId, limit: MAX_PAGE });
  return {
    ok: true,
    value: { account: authorized.value, bindings: page.items, truncated: page.nextOffset !== null },
  };
}

/**
 * The requesting client reads its intent's state (to learn the decision and, once approved, the
 * account id). Only the same owner, client and session see it; anyone else gets `not_found`.
 */
export async function getAccessRequest(
  ctx: SubscriptionAccessContext,
  principal: Principal | undefined,
  intentId: string,
): Promise<AccessResult<SubscriptionIntent>> {
  const denied = gate(ctx, principal, []);
  if (denied || !principal) return refuse(ctx, principal, 'intent.read', denied ?? deny('principal_not_allowed'));
  const intent = await getIntent(ctx.db, principal.subject, intentId, ctx.now());
  if (!intent || intent.clientId !== principal.clientId || intent.sessionId !== sessionOf(principal)) {
    return refuse(ctx, principal, 'intent.read', deny('not_found'), intentId);
  }
  const missing = intent.access.map((item) => ACCESS_SCOPES[item]).filter((scope) => !hasScope(principal, scope));
  if (missing.length > 0) return refuse(ctx, principal, 'intent.read', deny('insufficient_scope', { scopes: missing }));
  return { ok: true, value: publicIntent(intent) };
}

/** The owner reviews an intent on a trusted surface before deciding it. */
export async function reviewAccessRequest(
  ctx: SubscriptionAccessContext,
  decider: Principal | undefined,
  intentId: string,
): Promise<AccessResult<SubscriptionIntent>> {
  const denied = deciderGate(ctx, decider);
  if (denied || !decider) return refuse(ctx, decider, 'intent.review', denied ?? deny('principal_not_allowed'));
  const intent = await getIntent(ctx.db, decider.subject, intentId, ctx.now());
  if (!intent) return refuse(ctx, decider, 'intent.review', deny('not_found'), intentId);
  if (intent.clientId === decider.clientId)
    return refuse(ctx, decider, 'intent.review', deny('self_approval'), intentId);
  return { ok: true, value: publicIntent(intent) };
}

/**
 * An approved `disconnect` intent whose account deletion could not be committed: the approval and
 * its record are stored, the account is not deleted. `applied` is true because the decision
 * changed; approving the same intent again finishes the deletion ({@link decideAccessRequest}).
 */
export class DisconnectIncompleteError extends AuditWriteError {
  override name = 'DisconnectIncompleteError';
  constructor(readonly intentId: string) {
    super(true);
    this.message =
      'The disconnect was approved, but the account could not be deleted with its audit record; approve the intent again to finish it';
  }
}

/**
 * The owner approves or denies an intent, once, on a trusted surface. Approving grants the
 * requesting client exactly the access it asked for on the intent's account, or on the account the
 * owner chooses when the intent names none. Deciding a replayed, expired or another owner's intent
 * grants nothing.
 *
 * Approving a `disconnect` intent deletes its account after the decision commits, in a second batch
 * with its own durable record (`account.delete`, naming the intent). When that batch fails the
 * decision stands and this throws {@link DisconnectIncompleteError}; approving the same intent again
 * finds it approved with its account still there and finishes the deletion, so the retry is
 * idempotent: once the account is gone it answers `already_decided`, as any replay does.
 */
export async function decideAccessRequest(
  ctx: SubscriptionAccessContext,
  decider: Principal | undefined,
  intentId: string,
  decision: { approve: boolean; accountId?: string | null },
): Promise<AccessResult<{ intent: SubscriptionIntent; grants: SubscriptionGrant[]; deleted?: boolean }>> {
  const action = decision.approve ? 'consent.approve' : 'consent.deny';
  const denied = deciderGate(ctx, decider);
  if (denied || !decider) return refuse(ctx, decider, action, denied ?? deny('principal_not_allowed'), intentId);
  const owner = decider.subject;
  const now = ctx.now();
  const intent = await getIntent(ctx.db, owner, intentId, now);
  if (!intent) return refuse(ctx, decider, action, deny('not_found'), intentId);
  if (intent.clientId === decider.clientId) return refuse(ctx, decider, action, deny('self_approval'), intentId);
  if (decision.approve && intent.kind === 'disconnect' && intent.status === 'approved' && intent.accountId) {
    // A disconnect approved earlier whose deletion did not commit: finish it.
    const deleted = await deleteDisconnected(ctx, decider, intent.accountId, intentId, now);
    if (!deleted) return refuse(ctx, decider, action, deny('already_decided'), intentId);
    return { ok: true, value: { intent: publicIntent(intent), grants: [], deleted } };
  }
  const decided = await decideIntent(
    ctx.db,
    owner,
    intentId,
    decision,
    now,
    durableCommit(ctx.db, ctx.audit, decider, {
      action: `gateway.subscription.${action}`,
      outcome: 'success',
      target: intentId,
    }),
  );
  if (!decided.ok) return refuse(ctx, decider, action, deny(decided.error), intentId);
  const value = { intent: publicIntent(decided.intent), grants: decided.grants };
  if (!decision.approve || decided.intent.kind !== 'disconnect' || decided.intent.accountId === null) {
    return { ok: true, value };
  }
  // An approved disconnect deletes the account in a second batch with its own durable record. When
  // that batch fails the intent stays approved and the account stays until the decision is repeated.
  // `deleted` is false when the account was already gone.
  let deleted: boolean;
  try {
    deleted = await deleteDisconnected(ctx, decider, decided.intent.accountId, intentId, now);
  } catch (error) {
    if (error instanceof AuditWriteError) throw new DisconnectIncompleteError(intentId);
    throw error;
  }
  return { ok: true, value: { ...value, deleted } };
}

/** Delete the account of an approved disconnect intent with its durable record naming the intent. */
function deleteDisconnected(
  ctx: SubscriptionAccessContext,
  decider: Principal,
  accountId: string,
  intentId: string,
  now: number,
): Promise<boolean> {
  return deleteAccount(
    ctx.db,
    decider.subject,
    accountId,
    now,
    durableCommit(ctx.db, ctx.audit, decider, {
      action: 'gateway.subscription.account.delete',
      outcome: 'success',
      target: accountId,
      detail: { intentId },
    }),
  );
}

/**
 * Revoke one grant. A client gives up a grant of its own with any subscription scope; any other
 * grant needs the trusted decision surface ({@link deciderGate}). Anything else, a missing id
 * included, is `not_found`, so a grant id says nothing about which client holds it. Effective for
 * the next call.
 */
export async function revokeSubscriptionGrant(
  ctx: SubscriptionAccessContext,
  principal: Principal | undefined,
  grantId: string,
): Promise<AccessResult<{ revoked: true }>> {
  const action = 'grant.revoke';
  const denied = gate(ctx, principal, []);
  if (denied || !principal) return refuse(ctx, principal, action, denied ?? deny('principal_not_allowed'), grantId);
  const owner = principal.subject;
  const grant = await getActiveGrant(ctx.db, owner, grantId);
  if (!grant || !mayRevokeFor(ctx, principal, grant.clientId)) {
    return refuse(ctx, principal, action, deny('not_found'), grantId);
  }
  const revoked = await revokeGrant(
    ctx.db,
    owner,
    grantId,
    ctx.now(),
    durableCommit(ctx.db, ctx.audit, principal, {
      action: `gateway.subscription.${action}`,
      outcome: 'success',
      target: grant.accountId,
      detail: { clientId: grant.clientId, access: grant.access },
    }),
  );
  return revoked ? { ok: true, value: { revoked: true } } : refuse(ctx, principal, action, deny('not_found'), grantId);
}

/**
 * Revoke every grant the owner gave one client, in every session (client revocation, apart from
 * device removal and account deletion). A client may name itself with any subscription scope; any
 * other client needs the trusted decision surface ({@link deciderGate}), whose refusal does not
 * depend on the client named, so no caller but that surface learns how many grants a client holds.
 */
export async function revokeSubscriptionClient(
  ctx: SubscriptionAccessContext,
  principal: Principal | undefined,
  clientId: string,
): Promise<AccessResult<{ revoked: number }>> {
  const action = 'client.revoke';
  const denied = gate(ctx, principal, []);
  if (denied || !principal) return refuse(ctx, principal, action, denied ?? deny('principal_not_allowed'));
  if (!ownClient(principal, clientId)) {
    const notDecider = deciderGate(ctx, principal);
    if (notDecider) return refuse(ctx, principal, action, notDecider);
  }
  try {
    const revoked = await revokeClientGrants(
      ctx.db,
      principal.subject,
      clientId,
      ctx.now(),
      durableCommit(ctx.db, ctx.audit, principal, { action: `gateway.subscription.${action}`, outcome: 'success' }),
    );
    return { ok: true, value: { revoked } };
  } catch (error) {
    return invalid(error);
  }
}

/** A client giving up its own grants: the same client, holding any subscription scope. */
function ownClient(principal: Principal, clientId: string): boolean {
  return clientId === principal.clientId && SUBSCRIPTION_SCOPES.some((scope) => hasScope(principal, scope));
}

/** Its own client's grants for any subscription caller; another client's only for the decision surface. */
function mayRevokeFor(ctx: SubscriptionAccessContext, principal: Principal, clientId: string): boolean {
  return ownClient(principal, clientId) || deciderGate(ctx, principal) === null;
}

/** The owner links one of their bindings to one of their accounts on a trusted surface. */
export async function linkSubscriptionBinding(
  ctx: SubscriptionAccessContext,
  decider: Principal | undefined,
  bindingId: string,
  accountId: string,
  options: { expectedGeneration?: number } = {},
): Promise<AccessResult<SubscriptionBinding>> {
  const action = 'binding.link';
  const denied = deciderGate(ctx, decider);
  if (denied || !decider) return refuse(ctx, decider, action, denied ?? deny('principal_not_allowed'), bindingId);
  const linked = await linkBinding(ctx.db, decider.subject, bindingId, accountId, ctx.now(), {
    ...options,
    commit: durableCommit(ctx.db, ctx.audit, decider, {
      action: `gateway.subscription.${action}`,
      outcome: 'success',
      target: bindingId,
    }),
  });
  return linked.ok ? { ok: true, value: linked.binding } : refuse(ctx, decider, action, deny(linked.error), bindingId);
}

/**
 * The owner unlinks a binding (device removal for that provider) on a trusted surface: its samples
 * go and its generation grows, so a late write from the device is refused.
 */
export async function unlinkSubscriptionBinding(
  ctx: SubscriptionAccessContext,
  decider: Principal | undefined,
  bindingId: string,
  options: { expectedGeneration?: number } = {},
): Promise<AccessResult<SubscriptionBinding>> {
  const action = 'binding.unlink';
  const denied = deciderGate(ctx, decider);
  if (denied || !decider) return refuse(ctx, decider, action, denied ?? deny('principal_not_allowed'), bindingId);
  const unlinked = await unlinkBinding(ctx.db, decider.subject, bindingId, ctx.now(), {
    ...options,
    commit: durableCommit(ctx.db, ctx.audit, decider, {
      action: `gateway.subscription.${action}`,
      outcome: 'success',
      target: bindingId,
    }),
  });
  return unlinked.ok
    ? { ok: true, value: unlinked.binding }
    : refuse(ctx, decider, action, deny(unlinked.error), bindingId);
}

/**
 * The owner deletes an account on a trusted surface: its bindings are unlinked, its samples and
 * pools deleted, every grant on it revoked and pending intents naming it denied, in one batch.
 */
export async function deleteSubscriptionAccount(
  ctx: SubscriptionAccessContext,
  decider: Principal | undefined,
  accountId: string,
): Promise<AccessResult<{ deleted: true }>> {
  const action = 'account.delete';
  const denied = deciderGate(ctx, decider);
  if (denied || !decider) return refuse(ctx, decider, action, denied ?? deny('principal_not_allowed'), accountId);
  const deleted = await deleteAccount(
    ctx.db,
    decider.subject,
    accountId,
    ctx.now(),
    durableCommit(ctx.db, ctx.audit, decider, {
      action: `gateway.subscription.${action}`,
      outcome: 'success',
      target: accountId,
    }),
  );
  return deleted ? { ok: true, value: { deleted: true } } : refuse(ctx, decider, action, deny('not_found'), accountId);
}
