import { durableCommit } from '../audit/audit.js';
import type { Principal } from '../auth/principal.js';
import { SCOPES } from '../auth/scopes.js';
import { logFailure } from '../observability/log-line.js';
import { batchChanges, type SqlDatabase, type SqlStatement } from '../store/sql.js';
import { historyPruneStatement, historyStatement } from './history-store.js';
import { DEVICE_POLL_SECONDS, type RefreshDirective, refreshDirective } from './refresh.js';
import {
  ACCOUNT_KEY,
  ACCOUNT_KEY_PREFIX,
  MAX_CLOCK_SKEW_SECONDS,
  OPAQUE_REF,
  parseSnapshot,
  SLUG,
  type SnapshotErrorCode,
  type SnapshotStatus,
  SubscriptionSnapshotError,
} from './snapshot.js';
import {
  type Denial,
  deciderGate,
  deny,
  gate,
  note,
  type SubscriptionAccessContext,
  type SubscriptionAccessError,
  sessionOf,
} from './subscription-access.js';
import {
  type BindingStatus,
  type ChangeCondition,
  isReservedDeviceId,
  newSubscriptionId,
  type Page,
  planDeviceLink,
  recordSnapshot,
  registerBinding,
  unlinkStatements,
} from './subscription-store.js';

/**
 * Device pairing and snapshot ingestion
 * ([ADR 0027](../../../../docs/adr/0027-subscriptions-v1-and-quota-storage.md#device-pairing-ingestion-and-refresh-76)).
 *
 * A device reuses its signed-in identity: the person's own token on that device (a `user`
 * principal with `subscriptions:report`, the `ak` CLI's session). It asks to pair one provider
 * integration; the owner approves the pairing on a trusted surface under the same rules as consent
 * intents (a person holding `subscriptions:manage` and no quota, report or invoke scope, from
 * another client, the pinned decider client). Approving registers and links the
 * device's binding and activates a **write-only device grant**: bound to the owner, the requesting
 * client and session (the token's grant id), and one binding. It lets that session submit
 * snapshots for that binding, read the binding's own status and the refresh it should answer, move
 * the binding to the account the device is now signed in to, and give the grant up. It never
 * reads quota, lists accounts, grants clients or reaches a tool: those need the quota grants and
 * scopes of the access service, which a device grant is not.
 *
 * A snapshot is at most 16 KiB before it is parsed, must be a valid `subscriptions/v1` document,
 * observed at most {@link MAX_SNAPSHOT_AGE_SECONDS} before and {@link MAX_CLOCK_SKEW_SECONDS} after
 * the gateway receives it, and name the binding's current generation; a retry of the stored
 * observation answers `duplicate` and changes nothing, an older one is `stale_snapshot`.
 * Submissions are paced at one per {@link MIN_SUBMIT_INTERVAL_SECONDS} per grant.
 */

/** How long a pairing waits for the owner's decision. */
export const PAIRING_TTL_SECONDS = 600;
/** Most undecided, unexpired pairings one owner may hold at once. */
export const MAX_PENDING_PAIRINGS = 20;
/** Most undecided, unexpired pairings one client may hold for one owner. */
export const MAX_PENDING_PAIRINGS_PER_CLIENT = 5;
/** How long a pairing that will never be active (expired, denied or revoked) is kept for its device to read. */
export const PAIRING_RETENTION_SECONDS = 24 * 60 * 60;
/** The least time between two snapshot submissions of one device grant. */
export const MIN_SUBMIT_INTERVAL_SECONDS = 5;
/**
 * The oldest observation a device may submit: older than the longest freshness window a reader may
 * ask for (a day), it would read as stale under every window, so it is refused rather than stored.
 */
export const MAX_SNAPSHOT_AGE_SECONDS = 86_400;
/** A poll records the device as seen at most this often. */
export const SEEN_WRITE_INTERVAL_SECONDS = 30;
/**
 * Most bindings an owner may hold for a device's own request to create one: past it, a pairing for
 * a new device waits for the owner on the console, so a report token cannot fill their console.
 */
export const MAX_AUTO_CONNECT_BINDINGS = 64;
/** Most accounts of one provider an owner may hold for a device's own request to create one. */
export const MAX_AUTO_CONNECT_ACCOUNTS_PER_PROVIDER = 16;

export const DEVICE_GRANT_STATUSES = ['pending', 'active', 'denied', 'revoked', 'expired'] as const;
export type DeviceGrantStatus = (typeof DEVICE_GRANT_STATUSES)[number];

/** A device grant id: `sd_` and 128 random bits, base64url. */
export const DEVICE_GRANT_ID = /^sd_[A-Za-z0-9_-]{22}$/;

/** Device pairing refusals on top of the access service's. */
export type DeviceAccessError =
  | SubscriptionAccessError
  | 'too_many_pairings'
  | 'device_grant_inactive'
  | 'rate_limited'
  | 'invalid_snapshot'
  | 'snapshot_too_old'
  | 'clock_skew'
  | 'stale_snapshot'
  | 'generation_mismatch'
  | 'source_mismatch';

export type DeviceResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      error: DeviceAccessError;
      scopes?: Denial['scopes'];
      field?: string;
      /** Seconds to wait (`rate_limited`). */
      retryAfter?: number;
      /** The binding's current generation (`generation_mismatch`). */
      generation?: number;
      /** The validator's refusal (`invalid_snapshot`): its code and JSON Pointer, never a value. */
      snapshotError?: { code: SnapshotErrorCode; pointer: string };
      /** The gateway's clock (`clock_skew`, `snapshot_too_old`), so the device can correct its own. */
      serverTime?: string;
    };

type DeviceDenial = Extract<DeviceResult<never>, { ok: false }>;

/** A device grant as the device that asked for it and the owner's decision surface see it. */
export interface DeviceGrant {
  id: string;
  /** The client the device signed in with; the grant serves only that client and session. */
  clientId: string;
  deviceId: string;
  provider: string;
  integration: string;
  /** Whether the device reports a stable provider identity (its digest is never returned). */
  identity: boolean;
  status: DeviceGrantStatus;
  /** The binding it writes for, once approved. */
  bindingId: string | null;
  createdAt: string;
  expiresAt: string;
  decidedAt: string | null;
  revokedAt: string | null;
  lastSeenAt: string | null;
}

/** What a device reads about its own grant: its state, its binding's and the refresh it should answer. */
export interface DeviceStatus {
  grant: DeviceGrant;
  binding: {
    id: string;
    status: BindingStatus;
    /** Name it with every submission; it grows on every link, unlink and reporter change. */
    generation: number;
    lastStatus: SnapshotStatus | null;
    lastObservedAt: string | null;
    lastReceivedAt: string | null;
  } | null;
  /** The open refresh request this device should answer with a new snapshot, or null. */
  refresh: RefreshDirective | null;
  /** Seconds until the device should poll again. */
  pollAfterSeconds: number;
  serverTime: string;
}

export interface SubmissionResult {
  /** False for a retry of the observation already stored (`duplicate`). */
  accepted: boolean;
  duplicate: boolean;
  bindingId: string;
  generation: number;
  status: SnapshotStatus;
  observedAt: string;
  receivedAt: string;
}

interface GrantRow {
  id: string;
  client_id: string;
  session_id: string;
  device_id: string;
  provider: string;
  integration: string;
  identity_key: string | null;
  binding_id: string | null;
  status: 'pending' | 'active' | 'denied' | 'revoked';
  created_at: number;
  expires_at: number;
  decided_at: number | null;
  revoked_at: number | null;
  last_seen_at: number | null;
  last_submit_at: number | null;
}

const GRANT_COLUMNS =
  'id, client_id, session_id, device_id, provider, integration, identity_key, binding_id, status, created_at, expires_at, decided_at, revoked_at, last_seen_at, last_submit_at';

const iso = (ms: number) => new Date(ms).toISOString();
const isoOrNull = (ms: number | null) => (ms === null ? null : iso(ms));

function statusOf(row: GrantRow, now: number): DeviceGrantStatus {
  return row.status === 'pending' && row.expires_at <= now ? 'expired' : row.status;
}

function grantOf(row: GrantRow, now: number): DeviceGrant {
  return {
    id: row.id,
    clientId: row.client_id,
    deviceId: row.device_id,
    provider: row.provider,
    integration: row.integration,
    identity: row.identity_key !== null,
    status: statusOf(row, now),
    bindingId: row.binding_id,
    createdAt: iso(row.created_at),
    expiresAt: iso(row.expires_at),
    decidedAt: isoOrNull(row.decided_at),
    revokedAt: isoOrNull(row.revoked_at),
    lastSeenAt: isoOrNull(row.last_seen_at),
  };
}

async function readGrant(db: SqlDatabase, owner: string, id: string): Promise<GrantRow | null> {
  if (!DEVICE_GRANT_ID.test(id)) return null;
  return db
    .prepare(`SELECT ${GRANT_COLUMNS} FROM subscription_device_grants WHERE owner = ? AND id = ?`)
    .bind(owner, id)
    .first<GrantRow>();
}

/** Record a refusal best effort and return it. `disabled` records nothing. */
async function refuseDevice<T>(
  ctx: SubscriptionAccessContext,
  principal: Principal | undefined,
  action: string,
  denial: DeviceDenial,
  target?: string,
): Promise<DeviceResult<T>> {
  if (denial.error !== 'disabled') {
    await note(ctx, principal, action, 'denied', target, {
      reason: denial.error,
      ...(denial.scopes ? { scopes: denial.scopes.join(' ') } : {}),
      ...(denial.snapshotError ? { code: denial.snapshotError.code } : {}),
    });
  }
  return denial;
}

/**
 * Record the refusal of an unknown or inactive device grant, which a caller can repeat at will with
 * any id, only as often as {@link SubscriptionAccessContext.firstRefusal} allows (once per caller,
 * refusal and minute on the gateway), so a token cannot flood the audit trail with them.
 */
async function refuseUnknown(
  ctx: SubscriptionAccessContext,
  principal: Principal,
  action: string,
  denial: DeviceDenial,
  target?: string,
): Promise<DeviceDenial> {
  if (ctx.firstRefusal && !(await ctx.firstRefusal(principal, `${action}.${denial.error}`))) return denial;
  return (await refuseDevice(ctx, principal, action, denial, target)) as DeviceDenial;
}

/**
 * Record a gate refusal (`deviceGate` or `deciderGate`: `insufficient_scope`, `principal_not_allowed`,
 * `separation_of_duties`), which any valid token can repeat at will, through the same
 * {@link SubscriptionAccessContext.firstRefusal} limit as {@link refuseUnknown}, so a token without
 * the scope cannot flood the audit trail either. A call without a principal is recorded every time.
 */
async function refuseGate(
  ctx: SubscriptionAccessContext,
  principal: Principal | undefined,
  action: string,
  denied: Denial | null,
  target?: string,
): Promise<DeviceDenial> {
  const denial = denied ?? deny('principal_not_allowed');
  if (principal && denial.error !== 'disabled') return refuseUnknown(ctx, principal, action, denial, target);
  return (await refuseDevice(ctx, principal, action, denial, target)) as DeviceDenial;
}

const fail = (error: DeviceAccessError, extra: Omit<DeviceDenial, 'ok' | 'error'> = {}): DeviceDenial => ({
  ok: false,
  error,
  ...extra,
});

/**
 * The gate of a device's own calls: the feature is on, a person signed in directly, with
 * `subscriptions:report`. Never `subscriptions:manage`: the device's token runs where coding agents
 * run, so it must never be a decider's token too (a decider must not hold `subscriptions:report`).
 */
function deviceGate(ctx: SubscriptionAccessContext, principal: Principal | undefined): Denial | null {
  return gate(ctx, principal, [SCOPES.subscriptionsReport], true);
}

/** The device's own grant: the owner's, asked for by this client in this session; null otherwise. */
async function ownGrant(ctx: SubscriptionAccessContext, principal: Principal, id: string): Promise<GrantRow | null> {
  const row = await readGrant(ctx.db, principal.subject, id);
  if (!row || row.client_id !== principal.clientId || row.session_id !== (sessionOf(principal) ?? '')) return null;
  return row;
}

export interface PairingRequest {
  /** The device's own opaque, stable id (`[A-Za-z0-9_-]`, at most 128): never a host name or path. */
  deviceId: string;
  provider: string;
  integration: string;
  /** The device's keyed digest of the provider's stable account identity, or null. */
  accountKey: string | null;
}

/**
 * A signed-in device asks its owner to let it report one provider integration. The pairing is
 * bound to the owner, this client and session and the device. With
 * {@link SubscriptionAccessContext.autoConnectDevices} it is connected at once unless `autoConnect`
 * leaves it for the owner (an ambiguous account, a binding the owner unlinked, another client's
 * writer on the binding, or a cap); otherwise it is pending for
 * {@link PAIRING_TTL_SECONDS} and nothing can be written until the owner decides it on a trusted
 * surface. Asking again for the same device, provider, integration and identity while a pairing is
 * pending returns it (and tries the connect again).
 */
export async function requestDevicePairing(
  ctx: SubscriptionAccessContext,
  principal: Principal | undefined,
  input: PairingRequest,
): Promise<DeviceResult<DeviceGrant>> {
  const action = 'device.pair';
  const denied = deviceGate(ctx, principal);
  if (denied || !principal) return refuseGate(ctx, principal, action, denied);
  const field =
    !OPAQUE_REF.test(input.deviceId) || isReservedDeviceId(input.deviceId)
      ? 'deviceId'
      : !SLUG.test(input.provider)
        ? 'provider'
        : !SLUG.test(input.integration)
          ? 'integration'
          : input.accountKey !== null && !ACCOUNT_KEY.test(input.accountKey)
            ? 'accountKey'
            : null;
  if (field) return fail('invalid_request', { field });
  const owner = principal.subject;
  const session = sessionOf(principal) ?? '';
  const now = ctx.now();
  const existing = await ctx.db
    .prepare(
      `SELECT ${GRANT_COLUMNS} FROM subscription_device_grants WHERE owner = ? AND client_id = ? AND session_id = ?
         AND device_id = ? AND provider = ? AND integration = ? AND identity_key IS ? AND status = 'pending'
         AND expires_at > ? ORDER BY created_at DESC LIMIT 1`,
    )
    .bind(owner, principal.clientId, session, input.deviceId, input.provider, input.integration, input.accountKey, now)
    .first<GrantRow>();
  if (existing) return autoConnect(ctx, principal, existing);
  const id = newSubscriptionId('sd');
  await durableCommit(ctx.db, ctx.audit, principal, {
    action: `gateway.subscription.${action}`,
    outcome: 'success',
    target: id,
  })(
    [
      ctx.db
        .prepare(
          `DELETE FROM subscription_device_grants WHERE owner = ? AND status <> 'active'
             AND MAX(expires_at, COALESCE(revoked_at, 0)) < ?`,
        )
        .bind(owner, now - PAIRING_RETENTION_SECONDS * 1000),
      ctx.db
        .prepare(
          `INSERT INTO subscription_device_grants (owner, id, client_id, session_id, device_id, provider, integration,
             identity_key, binding_id, status, created_at, expires_at)
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'pending', ?, ?
           WHERE (SELECT COUNT(*) FROM subscription_device_grants WHERE owner = ? AND status = 'pending' AND expires_at > ?) < ?
             AND (SELECT COUNT(*) FROM subscription_device_grants
                  WHERE owner = ? AND client_id = ? AND status = 'pending' AND expires_at > ?) < ?`,
        )
        .bind(
          owner,
          id,
          principal.clientId,
          session,
          input.deviceId,
          input.provider,
          input.integration,
          input.accountKey,
          now,
          now + PAIRING_TTL_SECONDS * 1000,
          owner,
          now,
          MAX_PENDING_PAIRINGS,
          owner,
          principal.clientId,
          now,
          MAX_PENDING_PAIRINGS_PER_CLIENT,
        ),
    ],
    {
      detail: { provider: input.provider, integration: input.integration, identity: input.accountKey !== null },
      guard: {
        sql: 'EXISTS (SELECT 1 FROM subscription_device_grants WHERE owner = ? AND id = ?)',
        params: [owner, id],
      },
      applied: (batch) => batchChanges(batch[1]) > 0,
    },
  );
  const row = await readGrant(ctx.db, owner, id);
  if (!row) return refuseDevice(ctx, principal, action, fail('too_many_pairings'));
  return autoConnect(ctx, principal, row);
}

/**
 * The person who ran `ak subscriptions connect` signed this device in themselves (a device code they
 * confirmed in their own browser), and running the command is the decision, so the pairing is
 * connected at once, with no second approval on the console. It links to the account of the
 * device's stable identity, else to the binding's account, else creates the owner's first account
 * of the provider, else to their only one. It stays pending for the owner, quietly, when the
 * account is ambiguous (a device without a stable identity and several accounts of the provider),
 * when the owner unlinked the binding, when another client's active grant writes for the binding,
 * or when it would create a binding or account past {@link MAX_AUTO_CONNECT_BINDINGS} or
 * {@link MAX_AUTO_CONNECT_ACCOUNTS_PER_PROVIDER}. A connect that loses to a concurrent change is
 * planned again once. The grant stays write-only quota reporting and the owner can revoke it at any
 * time.
 */
async function autoConnect(
  ctx: SubscriptionAccessContext,
  principal: Principal,
  row: GrantRow,
): Promise<DeviceResult<DeviceGrant>> {
  if (!ctx.autoConnectDevices) return { ok: true, value: grantOf(row, ctx.now()) };
  let result = await connectOnce(ctx, principal, row);
  // A concurrent first connect may have created the account this one planned to create: planned
  // again, it links to that account.
  if (!result.ok && result.error === 'conflict') result = await connectOnce(ctx, principal, row);
  if (result.ok) return result;
  // Left for the owner, or decided concurrently: the pairing as it is now.
  const current = await readGrant(ctx.db, principal.subject, row.id);
  return current ? { ok: true, value: grantOf(current, ctx.now()) } : result;
}

/** One automatic connect: the decision as planned, else the owner's only account of the provider. */
async function connectOnce(
  ctx: SubscriptionAccessContext,
  principal: Principal,
  row: GrantRow,
): Promise<DeviceResult<DeviceGrant>> {
  const action = 'device.connect';
  const result = await applyPairingDecision(ctx, principal, row, { approve: true, accountId: null }, action, true);
  if (result.ok || result.error !== 'account_required') return result;
  const only = await ctx.db
    .prepare('SELECT id FROM subscription_accounts WHERE owner = ? AND provider = ? LIMIT 2')
    .bind(principal.subject, row.provider)
    .all<{ id: string }>();
  const ids = (only.results ?? []).map((account) => account.id);
  if (ids.length !== 1) return result;
  return applyPairingDecision(ctx, principal, row, { approve: true, accountId: ids[0] ?? null }, action, true);
}

/** The status a device reads about its own grant; also records it as seen (at most every 30 s). */
export async function getDeviceStatus(
  ctx: SubscriptionAccessContext,
  principal: Principal | undefined,
  grantId: string,
): Promise<DeviceResult<DeviceStatus>> {
  const action = 'device.status';
  const denied = deviceGate(ctx, principal);
  if (denied || !principal) return refuseGate(ctx, principal, action, denied);
  const row = await ownGrant(ctx, principal, grantId);
  if (!row) return refuseUnknown(ctx, principal, action, fail('not_found'), grantId);
  return { ok: true, value: await statusFor(ctx, principal.subject, row, true) };
}

async function statusFor(
  ctx: SubscriptionAccessContext,
  owner: string,
  row: GrantRow,
  touch: boolean,
): Promise<DeviceStatus> {
  const now = ctx.now();
  const status = statusOf(row, now);
  let binding: DeviceStatus['binding'] = null;
  let refresh: RefreshDirective | null = null;
  if (status === 'active' && row.binding_id !== null) {
    if (touch && (row.last_seen_at === null || row.last_seen_at <= now - SEEN_WRITE_INTERVAL_SECONDS * 1000)) {
      await ctx.db
        .prepare(
          `UPDATE subscription_device_grants SET last_seen_at = ? WHERE owner = ? AND id = ? AND status = 'active'`,
        )
        .bind(now, owner, row.id)
        .run();
      row = { ...row, last_seen_at: now };
    }
    const stored = await ctx.db
      .prepare(
        `SELECT id, status, generation, account_id, last_status, last_observed_at, last_received_at
         FROM subscription_bindings WHERE owner = ? AND id = ?`,
      )
      .bind(owner, row.binding_id)
      .first<{
        id: string;
        status: BindingStatus;
        generation: number;
        account_id: string | null;
        last_status: SnapshotStatus | null;
        last_observed_at: number | null;
        last_received_at: number | null;
      }>();
    if (stored) {
      binding = {
        id: stored.id,
        status: stored.status,
        generation: stored.generation,
        lastStatus: stored.last_status,
        lastObservedAt: isoOrNull(stored.last_observed_at),
        lastReceivedAt: isoOrNull(stored.last_received_at),
      };
      if (stored.status === 'linked' && stored.account_id !== null) {
        refresh = await refreshDirective(ctx.db, owner, stored.account_id, stored.last_received_at, now);
      }
    }
  }
  return {
    grant: grantOf(row, now),
    binding,
    refresh,
    pollAfterSeconds: DEVICE_POLL_SECONDS,
    serverTime: iso(now),
  };
}

/** The device's own active grant, or the refusal. */
async function activeGrant(
  ctx: SubscriptionAccessContext,
  principal: Principal | undefined,
  action: string,
  grantId: string,
): Promise<{ ok: true; row: GrantRow & { binding_id: string }; principal: Principal } | DeviceDenial> {
  const denied = deviceGate(ctx, principal);
  if (denied || !principal) return refuseGate(ctx, principal, action, denied);
  const row = await ownGrant(ctx, principal, grantId);
  if (!row) return refuseUnknown(ctx, principal, action, fail('not_found'), grantId);
  if (statusOf(row, ctx.now()) !== 'active' || row.binding_id === null) {
    return refuseUnknown(ctx, principal, action, fail('device_grant_inactive'), grantId);
  }
  return { ok: true, row: row as GrantRow & { binding_id: string }, principal };
}

/**
 * Adds an accepted snapshot to its owner's quota history (#80), when the owner turned history on:
 * one statement that inserts the allowlisted window fields and, only when it added a sample (at most
 * once per bucket and window), a second that prunes what the retention leaves out. The figures are
 * already stored, so a failure here never refuses the submission; it is logged without a value and
 * the next reading fills the bucket.
 */
async function recordHistory(
  ctx: SubscriptionAccessContext,
  owner: string,
  accountId: string | null,
  snapshot: ReturnType<typeof parseSnapshot>,
  now: number,
): Promise<void> {
  if (!accountId) return;
  const insert = historyStatement(ctx.db, owner, accountId, snapshot);
  if (!insert) return;
  try {
    const [inserted] = await ctx.db.batch([insert]);
    if (batchChanges(inserted) > 0) await ctx.db.batch([historyPruneStatement(ctx.db, owner, now)]);
  } catch (error) {
    logFailure('gateway.subscriptions', 'history_write_failed', error);
  }
}

/**
 * A device submits one serialized `subscriptions/v1` snapshot for its grant's binding at
 * `generation`. The body is parsed first (16 KiB at most, the validator refuses more); a retry of the
 * exact observation the binding stored answers `duplicate` at once, even within the pacing interval,
 * so a device that lost the first answer can stop. Anything else is paced to one submission per
 * {@link MIN_SUBMIT_INTERVAL_SECONDS} before it is refused or stored, and the store applies every
 * binding check (link, generation, provider, source, identity, clock skew, newer than the last).
 */
export async function submitDeviceSnapshot(
  ctx: SubscriptionAccessContext,
  principal: Principal | undefined,
  grantId: string,
  generation: number,
  body: string | Uint8Array,
): Promise<DeviceResult<SubmissionResult>> {
  const action = 'device.submit';
  const active = await activeGrant(ctx, principal, action, grantId);
  if (!active.ok) return active;
  const { row, principal: caller } = active;
  const owner = caller.subject;
  const now = ctx.now();
  const serverTime = iso(now);
  let snapshot: ReturnType<typeof parseSnapshot> | null = null;
  let invalid: SubscriptionSnapshotError | null = null;
  try {
    snapshot = parseSnapshot(body);
  } catch (error) {
    if (!(error instanceof SubscriptionSnapshotError)) throw error;
    invalid = error;
  }
  const current = await ctx.db
    .prepare(
      `SELECT status, generation, provider, source_kind, integration, identity_key, last_observed_at
       FROM subscription_bindings WHERE owner = ? AND id = ?`,
    )
    .bind(owner, row.binding_id)
    .first<{
      status: BindingStatus;
      generation: number;
      provider: string;
      source_kind: string;
      integration: string;
      identity_key: string | null;
      last_observed_at: number | null;
    }>();
  const observedAt = snapshot ? Date.parse(snapshot.observedAt) : Number.NaN;
  const accepted = (duplicate: boolean, value: NonNullable<typeof snapshot>): DeviceResult<SubmissionResult> => ({
    ok: true,
    value: {
      accepted: !duplicate,
      duplicate,
      bindingId: row.binding_id,
      generation,
      status: value.status,
      observedAt: iso(observedAt),
      receivedAt: serverTime,
    },
  });
  // A retry of the observation already stored, for the same binding state and reporter, is answered
  // as done before the pacing, and changes nothing.
  if (
    snapshot &&
    current?.status === 'linked' &&
    current.generation === generation &&
    current.last_observed_at === observedAt &&
    current.provider === snapshot.provider &&
    current.source_kind === snapshot.source.kind &&
    current.integration === snapshot.source.integration &&
    current.identity_key === snapshot.accountKey
  ) {
    return accepted(true, snapshot);
  }
  const paced = await ctx.db
    .prepare(
      `UPDATE subscription_device_grants SET last_submit_at = ?, last_seen_at = ?
       WHERE owner = ? AND id = ? AND status = 'active' AND (last_submit_at IS NULL OR last_submit_at <= ?)`,
    )
    .bind(now, now, owner, row.id, now - MIN_SUBMIT_INTERVAL_SECONDS * 1000)
    .run();
  if (batchChanges(paced) === 0) {
    const wait = (row.last_submit_at ?? now) + MIN_SUBMIT_INTERVAL_SECONDS * 1000 - now;
    return fail('rate_limited', { retryAfter: Math.max(1, Math.ceil(wait / 1000)) });
  }
  if (!snapshot) {
    const error = invalid as SubscriptionSnapshotError;
    return refuseDevice(
      ctx,
      caller,
      action,
      fail('invalid_snapshot', { snapshotError: { code: error.code, pointer: error.path } }),
      row.binding_id,
    );
  }
  if (observedAt < now - MAX_SNAPSHOT_AGE_SECONDS * 1000) {
    return refuseDevice(ctx, caller, action, fail('snapshot_too_old', { serverTime }), row.binding_id);
  }
  const recorded = await recordSnapshot(ctx.db, owner, row.binding_id, generation, snapshot, now);
  if (recorded.ok) {
    await recordHistory(ctx, owner, recorded.binding.accountId, snapshot, now);
    return accepted(false, snapshot);
  }
  const denial: DeviceDenial =
    recorded.error === 'stale'
      ? fail('stale_snapshot')
      : recorded.error === 'skew'
        ? fail('clock_skew', { serverTime })
        : recorded.error === 'generation_mismatch'
          ? fail('generation_mismatch', current ? { generation: current.generation } : {})
          : recorded.error === 'not_linked'
            ? fail('device_not_linked')
            : recorded.error === 'not_found'
              ? fail('device_grant_inactive')
              : fail(recorded.error);
  return refuseDevice(ctx, caller, action, denial, row.binding_id);
}

/**
 * The device's signed-in provider account or integration changed: register the binding's new
 * reporter. A new stable identity moves the binding to the owner's account for it (created on first
 * sight) unless the owner unlinked the binding or linked it by hand; any change grows the
 * generation and deletes the binding's samples, so earlier writes are refused. Answers the new status.
 */
export async function updateDeviceRegistration(
  ctx: SubscriptionAccessContext,
  principal: Principal | undefined,
  grantId: string,
  input: { integration: string; accountKey: string | null },
): Promise<DeviceResult<DeviceStatus>> {
  const action = 'device.register';
  const active = await activeGrant(ctx, principal, action, grantId);
  if (!active.ok) return active;
  if (!SLUG.test(input.integration)) return fail('invalid_request', { field: 'integration' });
  if (input.accountKey !== null && !ACCOUNT_KEY.test(input.accountKey)) {
    return fail('invalid_request', { field: 'accountKey' });
  }
  const { row, principal: caller } = active;
  const owner = caller.subject;
  const binding = await registerBinding(
    ctx.db,
    owner,
    {
      deviceId: row.device_id,
      provider: row.provider,
      integration: input.integration,
      sourceKind: 'device',
      identityKey: input.accountKey,
    },
    ctx.now(),
  );
  await note(ctx, caller, action, 'allowed', row.binding_id, {
    bindingId: binding.id,
    generation: binding.generation,
    status: binding.status,
  });
  const refreshed = await readGrant(ctx.db, owner, row.id);
  return { ok: true, value: await statusFor(ctx, owner, refreshed ?? row, false) };
}

/**
 * The device gives its grant up (`ak subscriptions disconnect`): the grant is revoked and its
 * binding set back to `pending` (no account) in one batch with their durable audit record, so the
 * device's samples go, a late write is refused and a failed call changes nothing (a retry does it
 * all). It is not the owner's unlink: the person running `ak subscriptions connect` on that device
 * later connects it again at once, while a binding the owner unlinked stays unlinked.
 */
export async function revokeOwnDeviceGrant(
  ctx: SubscriptionAccessContext,
  principal: Principal | undefined,
  grantId: string,
): Promise<DeviceResult<{ revoked: true }>> {
  const action = 'device.disconnect';
  const denied = deviceGate(ctx, principal);
  if (denied || !principal) return refuseGate(ctx, principal, action, denied);
  const row = await ownGrant(ctx, principal, grantId);
  if (!row) return refuseUnknown(ctx, principal, action, fail('not_found'), grantId);
  await revokeRow(ctx, principal, row, action, row.status === 'active' ? row.binding_id : null);
  return { ok: true, value: { revoked: true } };
}

/**
 * Revoke a pending or active grant with its durable audit record, and give `unlink` (the grant's
 * own binding) up in the same batch, back to `pending` unless the owner unlinked it; true when this
 * call revoked it.
 */
async function revokeRow(
  ctx: SubscriptionAccessContext,
  principal: Principal,
  row: GrantRow,
  action: string,
  unlink: string | null = null,
): Promise<boolean> {
  if (row.status !== 'pending' && row.status !== 'active') return false;
  const owner = principal.subject;
  const now = ctx.now();
  const token = crypto.randomUUID();
  const revoked: ChangeCondition = {
    sql: 'EXISTS (SELECT 1 FROM subscription_device_grants WHERE owner = ? AND id = ? AND decision_token = ?)',
    params: [owner, row.id, token],
  };
  const results = await durableCommit(ctx.db, ctx.audit, principal, {
    action: `gateway.subscription.${action}`,
    outcome: 'success',
    target: row.id,
  })(
    [
      ctx.db
        .prepare(
          `UPDATE subscription_device_grants SET status = 'revoked', revoked_at = ?, decision_token = ?
           WHERE owner = ? AND id = ? AND status IN ('pending', 'active')`,
        )
        .bind(now, token, owner, row.id),
      ...(unlink === null ? [] : unlinkStatements(ctx.db, owner, unlink, now, revoked, 'pending')),
    ],
    {
      detail: { bindingId: row.binding_id, previous: row.status, unlink: unlink !== null },
      guard: revoked,
      applied: (batch) => batchChanges(batch[0]) > 0,
    },
  );
  return batchChanges(results[0]) > 0;
}

/** A page of the owner's device grants for the decision surface, newest first, optionally of one status. */
export async function listDevicePairings(
  ctx: SubscriptionAccessContext,
  decider: Principal | undefined,
  options: { status?: 'pending' | 'active'; limit?: number; offset?: number } = {},
): Promise<DeviceResult<Page<DeviceGrant>>> {
  const action = 'device.list';
  const denied = deciderGate(ctx, decider);
  if (denied || !decider) return refuseGate(ctx, decider, action, denied);
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 100);
  const offset = Math.max(Math.trunc(options.offset ?? 0), 0);
  const now = ctx.now();
  const status = options.status ?? null;
  const { results } = await ctx.db
    .prepare(
      `SELECT ${GRANT_COLUMNS} FROM subscription_device_grants
       WHERE owner = ? AND (? IS NULL OR (status = ? AND (? <> 'pending' OR expires_at > ?)))
       ORDER BY created_at DESC, id LIMIT ? OFFSET ?`,
    )
    .bind(decider.subject, status, status, status, now, limit + 1, offset)
    .all<GrantRow>();
  return {
    ok: true,
    value: {
      items: results.slice(0, limit).map((row) => grantOf(row, now)),
      nextOffset: results.length > limit ? offset + limit : null,
    },
  };
}

/** The owner reviews a pairing on the trusted decision surface before deciding it. */
export async function reviewDevicePairing(
  ctx: SubscriptionAccessContext,
  decider: Principal | undefined,
  grantId: string,
): Promise<DeviceResult<DeviceGrant>> {
  const action = 'device.review';
  const denied = deciderGate(ctx, decider);
  if (denied || !decider) return refuseGate(ctx, decider, action, denied);
  const row = await readGrant(ctx.db, decider.subject, grantId);
  if (!row) return refuseDevice(ctx, decider, action, fail('not_found'), grantId);
  if (row.client_id === decider.clientId) return refuseDevice(ctx, decider, action, fail('self_approval'), grantId);
  return { ok: true, value: grantOf(row, ctx.now()) };
}

/**
 * The owner approves or denies a pairing, once, before it expires, on the trusted decision surface
 * (the same gate as consent intents; never the client that asked). Approving registers the device's
 * binding and links it: to `accountId` when given, else to the account it is linked to or the
 * account of the device's stable identity (created on first sight); a device without either gets
 * the owner's first account of its provider, created here, and needs `accountId` once they have one
 * (`account_required`). The registration, the link, the account creation and the
 * activation commit in one batch with their durable audit record, only while the pairing is still
 * pending and the binding as it was read; the batch revokes any earlier active grant of the same
 * binding, so a binding has one writer.
 */
export async function decideDevicePairing(
  ctx: SubscriptionAccessContext,
  decider: Principal | undefined,
  grantId: string,
  decision: { approve: boolean; accountId?: string | null },
): Promise<DeviceResult<DeviceGrant>> {
  const action = decision.approve ? 'device.approve' : 'device.deny';
  const denied = deciderGate(ctx, decider);
  if (denied || !decider) return refuseGate(ctx, decider, action, denied, grantId);
  const owner = decider.subject;
  const now = ctx.now();
  const row = await readGrant(ctx.db, owner, grantId);
  if (!row) return refuseDevice(ctx, decider, action, fail('not_found'), grantId);
  if (row.client_id === decider.clientId) return refuseDevice(ctx, decider, action, fail('self_approval'), grantId);
  const status = statusOf(row, now);
  if (status === 'expired') return refuseDevice(ctx, decider, action, fail('expired'), grantId);
  if (status !== 'pending') return refuseDevice(ctx, decider, action, fail('already_decided'), grantId);
  const accountId = decision.accountId ?? null;
  if (accountId !== null && !OPAQUE_REF.test(accountId)) return fail('invalid_request', { field: 'accountId' });
  return applyPairingDecision(ctx, decider, row, { approve: decision.approve, accountId }, action);
}

/**
 * Commits a decision on a pending pairing read as `row`: the binding registration, link, account
 * creation and activation (or the denial) in one batch with the durable audit record of `actor`,
 * which names the earlier active grant of the binding it revokes (`replacedGrantId`). An `auto`
 * call (the device's own request, `autoConnect`) answers a refusal without recording it, and leaves
 * the pairing pending, as it reads, when the owner unlinked the binding, another client's active
 * grant writes for it, or it would create past a cap; each also holds in the batch's precondition.
 */
async function applyPairingDecision(
  ctx: SubscriptionAccessContext,
  actor: Principal,
  row: GrantRow,
  decision: { approve: boolean; accountId: string | null },
  action: string,
  auto = false,
): Promise<DeviceResult<DeviceGrant>> {
  const owner = actor.subject;
  const now = ctx.now();
  const grantId = row.id;
  const accountId = decision.accountId;
  const refuse = (denial: DeviceDenial): Promise<DeviceResult<DeviceGrant>> =>
    auto ? Promise.resolve(denial) : refuseDevice(ctx, actor, action, denial, grantId);
  const leftForOwner: DeviceResult<DeviceGrant> = { ok: true, value: grantOf(row, now) };
  const token = crypto.randomUUID();
  const decided: ChangeCondition = {
    sql: 'EXISTS (SELECT 1 FROM subscription_device_grants WHERE owner = ? AND id = ? AND decision_token = ?)',
    params: [owner, grantId, token],
  };
  let statements: SqlStatement[];
  let detail: Record<string, string | number | boolean | null> = { bindingId: null };
  if (decision.approve) {
    // Planned first and committed with the activation, in one batch guarded by it: a pairing that a
    // concurrent deny, revoke or expiry closed, or a binding or target account that changed since it
    // was read (an account deleted, an identity's account registered, the binding unlinked), leaves
    // the binding, the account and the grant exactly as they were.
    const plan = await planDeviceLink(
      ctx.db,
      owner,
      {
        deviceId: row.device_id,
        provider: row.provider,
        integration: row.integration,
        sourceKind: 'device',
        identityKey: row.identity_key,
      },
      accountId,
      now,
      auto
        ? {
            respectUnlinked: true,
            limits: {
              bindings: MAX_AUTO_CONNECT_BINDINGS,
              accountsPerProvider: MAX_AUTO_CONNECT_ACCOUNTS_PER_PROVIDER,
            },
          }
        : {},
    );
    if (!plan.ok) {
      return plan.error === 'unlinked' || plan.error === 'limit_reached' ? leftForOwner : refuse(fail(plan.error));
    }
    // One writer per binding: the batch revokes the earlier active grant of it, the one read here
    // and no other, so the audit record names exactly what it replaced. The device's own request
    // replaces only a grant of its own client (the same `ak` CLI signed in again); another client's
    // writer is the owner's to replace.
    const { results: earlier } = await ctx.db
      .prepare(
        `SELECT id, client_id FROM subscription_device_grants
         WHERE owner = ? AND binding_id = ? AND status = 'active' AND id <> ? ORDER BY id`,
      )
      .bind(owner, plan.bindingId, grantId)
      .all<{ id: string; client_id: string }>();
    if (auto && earlier.some((grant) => grant.client_id !== row.client_id)) return leftForOwner;
    const replaced = earlier.map((grant) => grant.id);
    const writers: ChangeCondition = {
      sql: `NOT EXISTS (SELECT 1 FROM subscription_device_grants WHERE owner = ? AND binding_id = ? AND status = 'active'
              AND id <> ?${replaced.length > 0 ? ` AND id NOT IN (${replaced.map(() => '?').join(', ')})` : ''})`,
      params: [owner, plan.bindingId, grantId, ...replaced],
    };
    detail = {
      bindingId: plan.bindingId,
      accountId: plan.accountId,
      accountCreated: plan.accountCreated,
      linked: plan.changes,
      replacedGrantId: replaced.length > 0 ? replaced.join(',') : null,
    };
    statements = [
      ctx.db
        .prepare(
          `UPDATE subscription_device_grants SET status = 'active', binding_id = ?, decision_token = ?, decided_at = ?
           WHERE owner = ? AND id = ? AND status = 'pending' AND expires_at > ? AND ${plan.precondition.sql}
             AND ${writers.sql}`,
        )
        .bind(plan.bindingId, token, now, owner, grantId, now, ...plan.precondition.params, ...writers.params),
      ctx.db
        .prepare(
          `UPDATE subscription_device_grants SET status = 'revoked', revoked_at = ?
           WHERE owner = ? AND binding_id = ? AND status = 'active' AND id <> ? AND ${decided.sql}`,
        )
        .bind(now, owner, plan.bindingId, grantId, ...decided.params),
      ...plan.statements(decided),
    ];
  } else {
    statements = [
      ctx.db
        .prepare(
          `UPDATE subscription_device_grants SET status = 'denied', decision_token = ?, decided_at = ?
           WHERE owner = ? AND id = ? AND status = 'pending' AND expires_at > ?`,
        )
        .bind(token, now, owner, grantId, now),
    ];
  }
  const results = await durableCommit(ctx.db, ctx.audit, actor, {
    action: `gateway.subscription.${action}`,
    outcome: 'success',
    target: grantId,
  })(statements, {
    detail: { ...detail, clientId: row.client_id, provider: row.provider },
    guard: decided,
    applied: (batch) => batchChanges(batch[0]) > 0,
  });
  if (batchChanges(results[0]) === 0) {
    const current = await readGrant(ctx.db, owner, grantId);
    const error = !current
      ? 'not_found'
      : statusOf(current, now) === 'expired'
        ? 'expired'
        : current.status !== 'pending'
          ? 'already_decided'
          : 'conflict';
    return refuse(fail(error));
  }
  const stored = await readGrant(ctx.db, owner, grantId);
  return stored ? { ok: true, value: grantOf(stored, now) } : fail('conflict');
}

/**
 * The owner revokes a device's pending or active grant on the trusted decision surface. The binding
 * stays as it is (unlinking it is its own decision); the device can write nothing more.
 */
export async function revokeDevicePairing(
  ctx: SubscriptionAccessContext,
  decider: Principal | undefined,
  grantId: string,
): Promise<DeviceResult<{ revoked: true }>> {
  const action = 'device.revoke';
  const denied = deciderGate(ctx, decider);
  if (denied || !decider) return refuseGate(ctx, decider, action, denied, grantId);
  const row = await readGrant(ctx.db, decider.subject, grantId);
  if (!row || (row.status !== 'pending' && row.status !== 'active')) {
    return refuseDevice(ctx, decider, action, fail('not_found'), grantId);
  }
  const revoked = await revokeRow(ctx, decider, row, action);
  return revoked
    ? { ok: true, value: { revoked: true } }
    : refuseDevice(ctx, decider, action, fail('not_found'), grantId);
}

/** An owner's identity salt: 256 random bits, unpadded base64url (43 characters). */
export const IDENTITY_SALT = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;

/** What a device collector keys its `accountKey` digest with. */
export interface IdentitySalt {
  /** The owner's salt, the HMAC-SHA-256 key of the `accountKey` form `accountKeyPrefix` names. */
  salt: string;
  /** The digest form the salt keys: `akd1_`. */
  accountKeyPrefix: typeof ACCOUNT_KEY_PREFIX;
  createdAt: string;
}

function newIdentitySalt(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

/**
 * The owner's identity salt, for the owner's own device collectors (#124): created on the first
 * call by an insert-if-absent, so concurrent first calls answer the same salt, and stable after.
 * Every device of one owner computes `akd1_` + base64url(HMAC-SHA-256(the salt's 32 bytes, provider ‖
 * 0x00 ‖ providerAccountId)), so the same provider account gets the same key on every device and two
 * owners never share one. The device gate applies (a person with `subscriptions:report`); no other
 * route or scope returns the salt. Its creation commits with a durable audit record naming the
 * row's id, never the salt; reads are not recorded.
 */
export async function getIdentitySalt(
  ctx: SubscriptionAccessContext,
  principal: Principal | undefined,
): Promise<DeviceResult<IdentitySalt>> {
  const action = 'device.identity_salt';
  const denied = deviceGate(ctx, principal);
  if (denied || !principal) return refuseGate(ctx, principal, action, denied);
  const owner = principal.subject;
  const read = () =>
    ctx.db
      .prepare('SELECT salt, created_at FROM subscription_identity_salts WHERE owner = ?')
      .bind(owner)
      .first<{ salt: string; created_at: number }>();
  let row = await read();
  if (!row) {
    const id = newSubscriptionId('ss');
    await durableCommit(ctx.db, ctx.audit, principal, {
      action: `gateway.subscription.${action}`,
      outcome: 'success',
      target: id,
      detail: { created: true },
    })(
      [
        ctx.db
          .prepare(
            `INSERT INTO subscription_identity_salts (owner, id, salt, created_at) VALUES (?, ?, ?, ?)
               ON CONFLICT (owner) DO NOTHING`,
          )
          .bind(owner, id, newIdentitySalt(), ctx.now()),
      ],
      {
        // Recorded only by the call whose row was stored; a concurrent loser records nothing.
        guard: {
          sql: 'EXISTS (SELECT 1 FROM subscription_identity_salts WHERE owner = ? AND id = ?)',
          params: [owner, id],
        },
        applied: (batch) => batchChanges(batch[0]) > 0,
      },
    );
    row = await read();
    if (!row) return fail('conflict');
  }
  return { ok: true, value: { salt: row.salt, accountKeyPrefix: ACCOUNT_KEY_PREFIX, createdAt: iso(row.created_at) } };
}
