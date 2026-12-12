import { durableCommit } from '../audit/audit.js';
import type { Principal } from '../auth/principal.js';
import { SCOPES } from '../auth/scopes.js';
import { DEVICE_ONLINE_SECONDS } from './refresh.js';
import { RANKING, type RankResult, rankPools, type SchedulingCandidate } from './scheduling.js';
import {
  createExecutionGrant,
  DEFAULT_EXECUTION_GRANT_SECONDS,
  type ExecutionGrant,
  getSchedulingPolicy,
  listSchedulableAccounts,
  listValidExecutionGrants,
  MAX_EXECUTION_GRANT_SECONDS,
  readAccountPools,
  readDeviceAvailability,
  readDispatchFacts,
  readExecutionGrantRow,
  revokeExecutionGrant,
  type SchedulingPolicy,
  setSchedulingPolicy,
} from './scheduling-store.js';
import { DEFAULT_FRESH_SECONDS, LABEL, OPAQUE_REF, SLUG } from './snapshot.js';
import {
  type AccessResult,
  type Denial,
  deciderGate,
  deny,
  gate,
  MAX_AGE_SECONDS_LIMIT,
  note,
  refuse,
  type SubscriptionAccessContext,
  sessionOf,
} from './subscription-access.js';
import { SubscriptionStoreInputError } from './subscription-store.js';

/**
 * Advisory quota context for Hybrid Runtime and Mesh scheduling
 * ([ADR 0028](../../../../docs/adr/0028-advisory-quota-scheduling-context.md)), behind
 * `SUBSCRIPTIONS_ENABLED` **and** `SUBSCRIPTION_SCHEDULING_ENABLED`.
 *
 * - {@link recommendSchedule} ranks the pools of the accounts the caller's client and session hold a
 *   `read` grant on, for one provider and optionally one model group, and explains every
 *   recommendation and exclusion. It needs `subscriptions:schedule` and `subscriptions:read`, reads
 *   stored figures only and changes nothing. Its answer is always advisory.
 * - The owner's scheduling policy (opt-in, excluded accounts) is read and written only on the
 *   trusted decision surface ({@link deciderGate}); until the owner opts in, no recommendation is
 *   made and no quota is read for it.
 * - A device execution grant is a separate permission the owner gives one client and session for
 *   one binding of one account, for at most a day. It is never inferred from a read, refresh or
 *   diagnose grant, and only the trusted decision surface writes one.
 * - {@link checkDispatch} is the recheck a runtime makes at dispatch time: it re-reads the grant,
 *   the binding, the read grant, the device's presence and the owner's policy on every call. Actual
 *   execution is not enabled ({@link EXECUTION_ENABLED}), so even a passing recheck answers
 *   `allowed: false` with `execution_not_enabled` until a separate runtime approval turns it on.
 */

/**
 * Whether dispatching work to a device is enabled. False: execution is gated on a separate runtime
 * approval (ADR 0028), so every dispatch recheck refuses with `execution_not_enabled`.
 */
export const EXECUTION_ENABLED = false;

export interface ScheduleRequest {
  provider: string;
  model?: string | null;
  maxAgeSeconds?: number;
}

export interface ScheduleAnswer extends RankResult {
  /** Always `advisory`: nothing is dispatched. */
  mode: 'advisory';
  /** Whether a runtime may dispatch on a recommendation: `not_enabled` until a runtime approval. */
  dispatch: 'not_enabled';
  provider: string;
  model: string | null;
  maxAgeSeconds: number;
  evaluatedAt: string;
  ranking: string;
  policy: { optedIn: boolean };
  /** True when the caller holds more granted accounts of the provider than one answer considers. */
  truncated: boolean;
  /**
   * True when an account held more window samples than one answer reads for it. Its pools are then
   * excluded as `quota_unknown`: a window left out could be stale or exhausted.
   */
  quotaTruncated: boolean;
}

const iso = (ms: number) => new Date(ms).toISOString();
/** A token's grant id as an execution grant names its session: printable ASCII, at most 255 characters. */
const SESSION_ID = /^[\x21-\x7e]{1,255}$/;

/** The caller-level gate of the scheduling operations: both flags, then {@link gate}. */
function schedulingGate(
  ctx: SubscriptionAccessContext,
  principal: Principal | undefined,
  scopes: Parameters<typeof gate>[2],
): Denial | null {
  if (!ctx.enabled) return deny('disabled');
  if (!ctx.schedulingEnabled) return deny('scheduling_disabled');
  return gate(ctx, principal, scopes);
}

/** The decider gate of the scheduling operations: both flags, then {@link deciderGate}. */
function schedulingDeciderGate(ctx: SubscriptionAccessContext, principal: Principal | undefined): Denial | null {
  if (!ctx.enabled) return deny('disabled');
  if (!ctx.schedulingEnabled) return deny('scheduling_disabled');
  return deciderGate(ctx, principal);
}

/**
 * Rank the caller's granted pools of `provider` for one request. Accounts the client and session
 * hold no `read` grant on are not considered and not mentioned. Until the owner opts in nothing is
 * read and nothing recommended. Seven queries at most, whatever the number of accounts.
 */
export async function recommendSchedule(
  ctx: SubscriptionAccessContext,
  principal: Principal | undefined,
  request: ScheduleRequest,
): Promise<AccessResult<ScheduleAnswer>> {
  const action = 'schedule';
  const denied = schedulingGate(ctx, principal, [SCOPES.subscriptionsSchedule, SCOPES.subscriptionsRead]);
  if (denied || !principal) return refuse(ctx, principal, action, denied ?? deny('principal_not_allowed'));
  if (typeof request.provider !== 'string' || !SLUG.test(request.provider)) {
    return deny('invalid_request', { field: 'provider' });
  }
  const model = request.model ?? null;
  if (model !== null && (typeof model !== 'string' || !LABEL.test(model))) {
    return deny('invalid_request', { field: 'model' });
  }
  const maxAgeSeconds = request.maxAgeSeconds ?? DEFAULT_FRESH_SECONDS;
  if (!Number.isInteger(maxAgeSeconds) || maxAgeSeconds < 1 || maxAgeSeconds > MAX_AGE_SECONDS_LIMIT) {
    return deny('invalid_request', { field: 'maxAgeSeconds' });
  }
  const owner = principal.subject;
  const now = ctx.now();
  const base = {
    mode: 'advisory' as const,
    dispatch: 'not_enabled' as const,
    provider: request.provider,
    model,
    maxAgeSeconds,
    evaluatedAt: iso(now),
    ranking: RANKING,
  };
  const policy = await getSchedulingPolicy(ctx.db, owner);
  if (!policy.optedIn) {
    await note(ctx, principal, action, 'allowed', undefined, { optedIn: false, accounts: 0 });
    return {
      ok: true,
      value: {
        ...base,
        policy: { optedIn: false },
        truncated: false,
        quotaTruncated: false,
        recommendations: [],
        excluded: [],
      },
    };
  }
  const listed = await listSchedulableAccounts(ctx.db, owner, {
    clientId: principal.clientId,
    sessionId: sessionOf(principal),
    provider: request.provider,
  });
  const excludedAccountIds = new Set(policy.excludedAccountIds);
  // Owner-excluded accounts are listed without reading their figures.
  const ids = listed.accounts.map((account) => account.id).filter((id) => !excludedAccountIds.has(id));
  const { pools, truncatedAccountIds } = await readAccountPools(ctx.db, owner, ids, now, maxAgeSeconds * 1000);
  const availability = await readDeviceAvailability(ctx.db, owner, ids, now - DEVICE_ONLINE_SECONDS * 1000);
  const grants = await listValidExecutionGrants(
    ctx.db,
    owner,
    { clientId: principal.clientId, sessionId: sessionOf(principal), accountIds: ids },
    now,
  );
  const candidates: SchedulingCandidate[] = listed.accounts.map((account) => ({
    account,
    pools: pools.get(account.id) ?? [],
    quotaTruncated: truncatedAccountIds.has(account.id),
    devices: availability.get(account.id) ?? { online: [] },
    executionGrants: grants.get(account.id) ?? [],
  }));
  const ranked = rankPools({
    model,
    candidates,
    excludedAccountIds,
    maxAgeSeconds,
    onlineSeconds: DEVICE_ONLINE_SECONDS,
  });
  await note(ctx, principal, action, 'allowed', undefined, {
    optedIn: true,
    accounts: listed.accounts.length,
    recommended: ranked.recommendations.length,
    excluded: ranked.excluded.length,
  });
  return {
    ok: true,
    value: {
      ...base,
      policy: { optedIn: true },
      truncated: listed.truncated,
      quotaTruncated: truncatedAccountIds.size > 0,
      ...ranked,
    },
  };
}

/** The owner's scheduling policy, on the trusted decision surface. */
export async function readSchedulingPolicy(
  ctx: SubscriptionAccessContext,
  decider: Principal | undefined,
): Promise<AccessResult<SchedulingPolicy>> {
  const action = 'schedule.policy.read';
  const denied = schedulingDeciderGate(ctx, decider);
  if (denied || !decider) return refuse(ctx, decider, action, denied ?? deny('principal_not_allowed'));
  return { ok: true, value: await getSchedulingPolicy(ctx.db, decider.subject) };
}

/** The owner opts in or out of scheduling and names the accounts to keep out, on the trusted surface. */
export async function updateSchedulingPolicy(
  ctx: SubscriptionAccessContext,
  decider: Principal | undefined,
  input: { optedIn: boolean; excludedAccountIds: readonly string[] },
): Promise<AccessResult<SchedulingPolicy>> {
  const action = 'schedule.policy.update';
  const denied = schedulingDeciderGate(ctx, decider);
  if (denied || !decider) return refuse(ctx, decider, action, denied ?? deny('principal_not_allowed'));
  try {
    const policy = await setSchedulingPolicy(
      ctx.db,
      decider.subject,
      input,
      ctx.now(),
      durableCommit(ctx.db, ctx.audit, decider, { action: `gateway.subscription.${action}`, outcome: 'success' }),
    );
    return { ok: true, value: policy };
  } catch (error) {
    if (error instanceof SubscriptionStoreInputError) return deny('invalid_request', { field: error.field });
    throw error;
  }
}

export interface ExecutionGrantInput {
  accountId: string;
  bindingId: string;
  clientId: string;
  /** The client's session (its token's grant id) the grant is bound to; null for tokens naming none. */
  sessionId: string | null;
  /** Lifetime in seconds, 1 to a day (default an hour). */
  ttlSeconds?: number;
}

/**
 * The owner grants one client and session execution on one binding of one account, on the trusted
 * decision surface. The binding must be linked to the account now; the grant is void as soon as it
 * is relinked or unlinked. `device_not_linked` otherwise. No surface calls this yet: its approval
 * flow ships with the runtime approval that enables execution (ADR 0028).
 */
export async function grantDeviceExecution(
  ctx: SubscriptionAccessContext,
  decider: Principal | undefined,
  input: ExecutionGrantInput,
): Promise<AccessResult<ExecutionGrant>> {
  const action = 'execution.grant';
  const denied = schedulingDeciderGate(ctx, decider);
  if (denied || !decider) return refuse(ctx, decider, action, denied ?? deny('principal_not_allowed'));
  for (const field of ['accountId', 'bindingId'] as const) {
    if (typeof input[field] !== 'string' || !OPAQUE_REF.test(input[field])) return deny('invalid_request', { field });
  }
  if (input.sessionId !== null && (typeof input.sessionId !== 'string' || !SESSION_ID.test(input.sessionId))) {
    return deny('invalid_request', { field: 'sessionId' });
  }
  const ttl = input.ttlSeconds ?? DEFAULT_EXECUTION_GRANT_SECONDS;
  if (!Number.isInteger(ttl) || ttl < 1 || ttl > MAX_EXECUTION_GRANT_SECONDS) {
    return deny('invalid_request', { field: 'ttlSeconds' });
  }
  const now = ctx.now();
  try {
    const granted = await createExecutionGrant(
      ctx.db,
      decider.subject,
      { ...input, expiresAt: now + ttl * 1000 },
      now,
      durableCommit(ctx.db, ctx.audit, decider, {
        action: `gateway.subscription.${action}`,
        outcome: 'success',
        target: input.accountId,
      }),
    );
    return granted
      ? { ok: true, value: granted }
      : refuse(ctx, decider, action, deny('device_not_linked'), input.accountId);
  } catch (error) {
    if (error instanceof SubscriptionStoreInputError) return deny('invalid_request', { field: error.field });
    throw error;
  }
}

/**
 * Revoke one execution grant: the client and session it was given to (holding
 * `subscriptions:schedule`) gives up its own, and the trusted decision surface revokes any. Anything
 * else, a missing id included, is `not_found`. Effective for the next dispatch recheck.
 */
export async function revokeDeviceExecution(
  ctx: SubscriptionAccessContext,
  principal: Principal | undefined,
  grantId: string,
): Promise<AccessResult<{ revoked: true }>> {
  const action = 'execution.revoke';
  if (!ctx.enabled) return deny('disabled');
  if (!ctx.schedulingEnabled) return deny('scheduling_disabled');
  const denied = gate(ctx, principal, []);
  if (denied || !principal) return refuse(ctx, principal, action, denied ?? deny('principal_not_allowed'), grantId);
  const owner = principal.subject;
  const row = await readExecutionGrantRow(ctx.db, owner, grantId);
  const own =
    row !== null &&
    row.client_id === principal.clientId &&
    row.session_id === (sessionOf(principal) ?? '') &&
    schedulingGate(ctx, principal, [SCOPES.subscriptionsSchedule]) === null;
  if (!row || row.revoked_at !== null || !(own || deciderGate(ctx, principal) === null)) {
    return refuse(ctx, principal, action, deny('not_found'), grantId);
  }
  const revoked = await revokeExecutionGrant(
    ctx.db,
    owner,
    grantId,
    ctx.now(),
    durableCommit(ctx.db, ctx.audit, principal, {
      action: `gateway.subscription.${action}`,
      outcome: 'success',
      target: row.account_id,
    }),
  );
  return revoked ? { ok: true, value: { revoked: true } } : refuse(ctx, principal, action, deny('not_found'), grantId);
}

export const DISPATCH_REFUSALS = [
  'execution_revoked',
  'execution_expired',
  'binding_changed',
  'read_grant_missing',
  'device_offline',
  'not_opted_in',
  'excluded_by_owner',
  'execution_not_enabled',
] as const;
export type DispatchRefusal = (typeof DISPATCH_REFUSALS)[number];

export interface DispatchCheck {
  grantId: string;
  accountId: string;
  bindingId: string;
  /** True only when no refusal applies; never true while {@link EXECUTION_ENABLED} is false. */
  allowed: boolean;
  /** Every reason dispatch is refused now, in a fixed order. */
  refusals: DispatchRefusal[];
}

/**
 * The dispatch-time recheck of one execution grant for the caller (the client and session it was
 * given to, holding `subscriptions:schedule` and `subscriptions:read`): re-reads the grant (revoked,
 * expired), its account, the binding (still linked to the account at the granted generation), the
 * caller's `read` grant on the account, whether the binding's paired device polled recently, and
 * the owner's policy (opted in, account not excluded). Once the account is gone or the caller's
 * `read` grant on it is, the answer is `read_grant_missing` either way (and
 * `execution_not_enabled`): not whether the account was deleted, nor anything about the grant,
 * binding, device or policy of an account the caller may no longer read. A grant of
 * another client, session or owner, or a missing one, is `not_found`. At most three reads plus the
 * best-effort audit write (`dispatch.check`).
 */
export async function checkDispatch(
  ctx: SubscriptionAccessContext,
  principal: Principal | undefined,
  grantId: string,
): Promise<AccessResult<DispatchCheck>> {
  const action = 'dispatch.check';
  const denied = schedulingGate(ctx, principal, [SCOPES.subscriptionsSchedule, SCOPES.subscriptionsRead]);
  if (denied || !principal) return refuse(ctx, principal, action, denied ?? deny('principal_not_allowed'), grantId);
  const owner = principal.subject;
  const now = ctx.now();
  const row = await readExecutionGrantRow(ctx.db, owner, grantId);
  if (!row || row.client_id !== principal.clientId || row.session_id !== (sessionOf(principal) ?? '')) {
    return refuse(ctx, principal, action, deny('not_found'), grantId);
  }
  const facts = await readDispatchFacts(ctx.db, owner, row, now - DEVICE_ONLINE_SECONDS * 1000);
  const refusals: DispatchRefusal[] = [];
  if (!facts.accountExists || !facts.readGranted) {
    // Access to the account is gone: one answer whether the account was deleted or the read grant
    // revoked, and nothing else about it.
    refusals.push('read_grant_missing');
  } else {
    const policy = await getSchedulingPolicy(ctx.db, owner);
    if (row.revoked_at !== null) refusals.push('execution_revoked');
    if (row.expires_at <= now) refusals.push('execution_expired');
    if (!facts.bindingCurrent) refusals.push('binding_changed');
    if (!facts.deviceOnline) refusals.push('device_offline');
    if (!policy.optedIn) refusals.push('not_opted_in');
    if (policy.excludedAccountIds.includes(row.account_id)) refusals.push('excluded_by_owner');
  }
  if (!EXECUTION_ENABLED) refusals.push('execution_not_enabled');
  const check: DispatchCheck = {
    grantId,
    accountId: row.account_id,
    bindingId: row.binding_id,
    allowed: refusals.length === 0,
    refusals,
  };
  await note(ctx, principal, action, check.allowed ? 'allowed' : 'denied', row.account_id, {
    refusals: refusals.join(' '),
  });
  return { ok: true, value: check };
}
