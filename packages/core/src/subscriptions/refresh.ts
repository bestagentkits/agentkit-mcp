import type { Principal } from '../auth/principal.js';
import { batchChanges, type SqlDatabase } from '../store/sql.js';
import { type AccessResult, authorizeAccount, type SubscriptionAccessContext } from './subscription-access.js';
import { newSubscriptionId } from './subscription-store.js';

/**
 * Bounded, coalesced refresh of an account's quota over an outbound transport
 * ([ADR 0027](../../../../docs/adr/0027-subscriptions-v1-and-quota-storage.md#device-pairing-ingestion-and-refresh-76)).
 * The gateway never connects to a device: a refresh is one row per account that the account's
 * paired devices see when they poll their device grant, and answer by submitting a snapshot. An
 * account holds at most one open request; asking again while it is open returns it (`coalesced`).
 * After a request closes the next may be made only after an interval that doubles for each request
 * in a row no device answered (backoff), so a client cannot make an offline device's account a
 * write hot spot. When no paired device has polled recently the request is still queued but
 * answered `offline`: the caller falls back to the stored figures, which read as `stale` or
 * `expired`. A read never triggers a refresh, and nothing here runs on the scheduled path.
 */

/** How long a refresh request stays open for devices to answer. */
export const REFRESH_TTL_SECONDS = 120;
/** The least time between two refresh requests of one account. */
export const REFRESH_MIN_INTERVAL_SECONDS = 60;
/** The longest backoff after refresh requests no device answered. */
export const REFRESH_MAX_BACKOFF_SECONDS = 960;
/** How often a paired device is asked to poll its grant. */
export const DEVICE_POLL_SECONDS = 60;
/** A device that polled within this many seconds counts as online for refresh. */
export const DEVICE_ONLINE_SECONDS = 3 * DEVICE_POLL_SECONDS;

/**
 * - `pending`: open, a paired device is online and has not answered yet;
 * - `offline`: open, but no paired device polled recently: read the stored figures meanwhile;
 * - `fulfilled`: a device of the account submitted a snapshot since the request was made;
 * - `expired`: the last request closed unanswered and the next may not be made yet.
 */
export type RefreshStatus = 'pending' | 'offline' | 'fulfilled' | 'expired';

export interface RefreshRequest {
  requestId: string;
  accountId: string;
  status: RefreshStatus;
  /** True when an existing request answered instead of a new one. */
  coalesced: boolean;
  requestedAt: string;
  expiresAt: string;
  /** Seconds until a new request may be made, or null when one may be made now. */
  retryAfterSeconds: number | null;
  /** Linked bindings of the account, those whose device polled recently, and those that answered. */
  devices: { linked: number; online: number; answered: number };
}

interface RefreshRow {
  id: string;
  requested_at: number;
  expires_at: number;
  misses: number;
  next_allowed_at: number;
}

interface DeviceCounts {
  linked: number;
  online: number;
  answered: number;
}

const iso = (ms: number) => new Date(ms).toISOString();

async function readRequest(db: SqlDatabase, owner: string, accountId: string): Promise<RefreshRow | null> {
  return db
    .prepare(
      `SELECT id, requested_at, expires_at, misses, next_allowed_at FROM subscription_refresh_requests
       WHERE owner = ? AND account_id = ?`,
    )
    .bind(owner, accountId)
    .first<RefreshRow>();
}

/** The account's linked bindings, those whose device polled since `onlineSince`, and those that reported since `since`. */
async function deviceCounts(
  db: SqlDatabase,
  owner: string,
  accountId: string,
  since: number,
  onlineSince: number,
): Promise<DeviceCounts> {
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS linked,
         COALESCE(SUM(CASE WHEN b.last_received_at >= ? THEN 1 ELSE 0 END), 0) AS answered,
         COALESCE(SUM(CASE WHEN EXISTS (SELECT 1 FROM subscription_device_grants g WHERE g.owner = b.owner
           AND g.binding_id = b.id AND g.status = 'active' AND g.last_seen_at >= ?) THEN 1 ELSE 0 END), 0) AS online
       FROM subscription_bindings b WHERE b.owner = ? AND b.account_id = ? AND b.status = 'linked'`,
    )
    .bind(since, onlineSince, owner, accountId)
    .first<DeviceCounts>();
  return { linked: Number(row?.linked ?? 0), online: Number(row?.online ?? 0), answered: Number(row?.answered ?? 0) };
}

function viewOf(
  accountId: string,
  row: RefreshRow,
  counts: DeviceCounts,
  now: number,
  coalesced: boolean,
): RefreshRequest {
  const open = now < row.expires_at;
  const status: RefreshStatus =
    counts.answered > 0 ? 'fulfilled' : !open ? 'expired' : counts.online > 0 ? 'pending' : 'offline';
  const wait = Math.max(row.next_allowed_at, counts.answered > 0 || !open ? 0 : row.expires_at) - now;
  return {
    requestId: row.id,
    accountId,
    status,
    coalesced,
    requestedAt: iso(row.requested_at),
    expiresAt: iso(row.expires_at),
    retryAfterSeconds: wait > 0 ? Math.ceil(wait / 1000) : null,
    devices: counts,
  };
}

/** The interval before the next request after `misses` unanswered ones in a row. */
export function refreshInterval(misses: number): number {
  return Math.min(REFRESH_MIN_INTERVAL_SECONDS * 2 ** Math.min(misses, 16), REFRESH_MAX_BACKOFF_SECONDS);
}

/**
 * Ask the devices that report `accountId` for a fresh observation, for a caller whose client holds a
 * `refresh` grant on it (`authorizeAccount(..., 'refresh')`; anything else is `not_found`). An open,
 * unanswered request is returned as it is (`coalesced`); within the interval after the last one the
 * last one is returned with `retryAfterSeconds`. A new request opens for {@link REFRESH_TTL_SECONDS};
 * when no paired device polled within {@link DEVICE_ONLINE_SECONDS} it is answered `offline` and
 * the caller reads the stored figures. Never waits for the device and never calls a provider.
 * At most five queries after the grant check.
 */
export async function requestRefresh(
  ctx: SubscriptionAccessContext,
  principal: Principal | undefined,
  accountId: string,
): Promise<AccessResult<RefreshRequest>> {
  const authorized = await authorizeAccount(ctx, principal, accountId, 'refresh');
  if (!authorized.ok) return authorized;
  if (!principal) return { ok: false, error: 'principal_not_allowed' };
  const owner = principal.subject;
  const now = ctx.now();
  const onlineSince = now - DEVICE_ONLINE_SECONDS * 1000;
  const current = await readRequest(ctx.db, owner, accountId);
  const counts = current ? await deviceCounts(ctx.db, owner, accountId, current.requested_at, onlineSince) : null;
  if (current && counts) {
    const answered = counts.answered > 0;
    if ((!answered && now < current.expires_at) || now < current.next_allowed_at) {
      return { ok: true, value: viewOf(accountId, current, counts, now, true) };
    }
  }
  const misses = current && counts && counts.answered === 0 ? current.misses + 1 : 0;
  const next: RefreshRow = {
    id: newSubscriptionId('sr'),
    requested_at: now,
    expires_at: now + REFRESH_TTL_SECONDS * 1000,
    misses,
    next_allowed_at: now + refreshInterval(misses) * 1000,
  };
  const written = current
    ? await ctx.db
        .prepare(
          `UPDATE subscription_refresh_requests SET id = ?, requested_at = ?, expires_at = ?, misses = ?, next_allowed_at = ?
           WHERE owner = ? AND account_id = ? AND id = ?`,
        )
        .bind(next.id, now, next.expires_at, misses, next.next_allowed_at, owner, accountId, current.id)
        .run()
    : await ctx.db
        .prepare(
          `INSERT OR IGNORE INTO subscription_refresh_requests (owner, account_id, id, requested_at, expires_at, misses,
             next_allowed_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(owner, accountId, next.id, now, next.expires_at, misses, next.next_allowed_at)
        .run();
  // A concurrent request won the race: answer with the request it opened.
  const row = batchChanges(written) > 0 ? next : await readRequest(ctx.db, owner, accountId);
  if (!row) return { ok: false, error: 'conflict' };
  const fresh = await deviceCounts(ctx.db, owner, accountId, row.requested_at, onlineSince);
  return { ok: true, value: viewOf(accountId, row, fresh, now, row.id !== next.id) };
}

/** The refresh a device should answer: open, and made after the device's binding last reported. */
export interface RefreshDirective {
  requestId: string;
  requestedAt: string;
  expiresAt: string;
}

/** The open refresh request of `accountId` a binding last reported at `lastReceivedAt` has not answered, or null. */
export async function refreshDirective(
  db: SqlDatabase,
  owner: string,
  accountId: string,
  lastReceivedAt: number | null,
  now: number,
): Promise<RefreshDirective | null> {
  const row = await readRequest(db, owner, accountId);
  if (!row || now >= row.expires_at) return null;
  if (lastReceivedAt !== null && lastReceivedAt >= row.requested_at) return null;
  return { requestId: row.id, requestedAt: iso(row.requested_at), expiresAt: iso(row.expires_at) };
}
