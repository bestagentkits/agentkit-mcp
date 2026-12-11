import type { Principal } from '../auth/principal.js';
import { batchChanges, type SqlDatabase } from '../store/sql.js';
import type { SubscriptionRefreshOutcome, SubscriptionRefreshPort } from './refresh-port.js';
import { type AccessResult, authorizeAccount, type SubscriptionAccessContext } from './subscription-access.js';
import { newSubscriptionId } from './subscription-store.js';

/**
 * Bounded, coalesced refresh of an account's quota over an outbound transport
 * ([ADR 0027](../../../../docs/adr/0027-subscriptions-v1-and-quota-storage.md#device-pairing-ingestion-and-refresh-76)).
 * The gateway never connects to a device: a refresh is one row per account that the account's
 * paired devices see when they poll their device grant, and answer by submitting a snapshot. An
 * account holds at most one open request; asking again while it is open returns it (`coalesced`).
 * The next request may be made {@link REFRESH_MIN_INTERVAL_SECONDS} after an answered one was made;
 * after one closes unanswered the next waits {@link REFRESH_MIN_INTERVAL_SECONDS} from its close,
 * doubling for each request in a row no device answered up to {@link REFRESH_MAX_BACKOFF_SECONDS}
 * (backoff), so a client cannot make an offline device's account a write hot spot. When no paired
 * device has polled recently the request is still queued but answered `offline`: the caller falls
 * back to the stored figures, which read as `stale` or `expired`. An account no device reports for
 * gets no request at all (`unsupported`). A read never triggers a refresh, and nothing here runs on
 * the scheduled path.
 */

/** How long a refresh request stays open for devices to answer. */
export const REFRESH_TTL_SECONDS = 120;
/** The least time between two refresh requests of one account, and the first backoff after a miss. */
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
 * - `expired`: the last request closed unanswered and the next may not be made yet;
 * - `unsupported`: no binding of the account is linked, so no device could answer: nothing is
 *   queued and the caller reads the stored figures.
 */
export type RefreshStatus = 'pending' | 'offline' | 'fulfilled' | 'expired' | 'unsupported';

export interface RefreshRequest {
  /** The request, or null when none was made (`unsupported`). */
  requestId: string | null;
  accountId: string;
  status: RefreshStatus;
  /** True when an existing request answered instead of a new one. */
  coalesced: boolean;
  requestedAt: string | null;
  expiresAt: string | null;
  /** Seconds until a new request may be made, or null when one may be made now. */
  retryAfterSeconds: number | null;
  /** Linked bindings of the account, those whose device polled recently, and those that answered. */
  devices: { linked: number; online: number; answered: number };
}

interface RefreshRow {
  id: string;
  requested_at: number;
  expires_at: number;
  /** Requests in a row before this one that no device answered. */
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

/** The interval before the next request after `misses` unanswered ones in a row (60 s doubling to 960 s). */
export function refreshInterval(misses: number): number {
  return Math.min(
    REFRESH_MIN_INTERVAL_SECONDS * 2 ** Math.max(0, Math.min(misses - 1, 16)),
    REFRESH_MAX_BACKOFF_SECONDS,
  );
}

/**
 * When the request after `row` may be made: {@link REFRESH_MIN_INTERVAL_SECONDS} after an answered
 * request was made; after an unanswered one, the backoff counted from its close.
 */
function nextAllowedAt(row: RefreshRow, counts: DeviceCounts): number {
  if (counts.answered > 0) return row.requested_at + REFRESH_MIN_INTERVAL_SECONDS * 1000;
  return row.expires_at + refreshInterval(row.misses + 1) * 1000;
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
  const wait = nextAllowedAt(row, counts) - now;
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

/**
 * Ask for a bounded refresh of `accountId`, for a caller whose client holds a `refresh` grant on it:
 * the authorized entry point (`authorizeAccount(..., 'refresh')`, then {@link openRefreshRequest};
 * anything else is `not_found`).
 */
export async function requestRefresh(
  ctx: SubscriptionAccessContext,
  principal: Principal | undefined,
  accountId: string,
): Promise<AccessResult<RefreshRequest>> {
  const authorized = await authorizeAccount(ctx, principal, accountId, 'refresh');
  if (!authorized.ok) return authorized;
  if (!principal) return { ok: false, error: 'principal_not_allowed' };
  return openRefreshRequest(ctx.db, principal.subject, accountId, ctx.now());
}

/**
 * Ask the devices that report `accountId` of `owner` for a fresh observation, **without any
 * authorization**: the caller has already authorized the account for `refresh` (for example #77's
 * refresh port after its own `authorizeAccount`). An account with no linked binding gets no request
 * and answers `unsupported` with `devices.linked` 0. An open, unanswered request is returned as it
 * is (`coalesced`); before the next one may be made the last one is returned with
 * `retryAfterSeconds`. A new request opens for {@link REFRESH_TTL_SECONDS}; when no paired device
 * polled within {@link DEVICE_ONLINE_SECONDS} it is answered `offline` and the caller reads the
 * stored figures. `conflict` only when a concurrent change removed the row it raced. Never waits for
 * the device and never calls a provider; at most five queries.
 */
export async function openRefreshRequest(
  db: SqlDatabase,
  owner: string,
  accountId: string,
  now: number,
): Promise<AccessResult<RefreshRequest>> {
  const onlineSince = now - DEVICE_ONLINE_SECONDS * 1000;
  const current = await readRequest(db, owner, accountId);
  const counts = await deviceCounts(db, owner, accountId, current?.requested_at ?? now, onlineSince);
  if (counts.linked === 0) {
    return {
      ok: true,
      value: {
        requestId: null,
        accountId,
        status: 'unsupported',
        coalesced: false,
        requestedAt: null,
        expiresAt: null,
        retryAfterSeconds: null,
        devices: counts,
      },
    };
  }
  if (current) {
    const answered = counts.answered > 0;
    if ((!answered && now < current.expires_at) || now < nextAllowedAt(current, counts)) {
      return { ok: true, value: viewOf(accountId, current, counts, now, true) };
    }
  }
  const misses = current && counts.answered === 0 ? current.misses + 1 : 0;
  const next: RefreshRow = {
    id: newSubscriptionId('sr'),
    requested_at: now,
    expires_at: now + REFRESH_TTL_SECONDS * 1000,
    misses,
    // The earliest a following request could be made (an answered request); the backoff after a
    // miss is counted from the close, by nextAllowedAt.
    next_allowed_at: now + REFRESH_MIN_INTERVAL_SECONDS * 1000,
  };
  const written = current
    ? await db
        .prepare(
          `UPDATE subscription_refresh_requests SET id = ?, requested_at = ?, expires_at = ?, misses = ?, next_allowed_at = ?
           WHERE owner = ? AND account_id = ? AND id = ?`,
        )
        .bind(next.id, now, next.expires_at, misses, next.next_allowed_at, owner, accountId, current.id)
        .run()
    : await db
        .prepare(
          `INSERT OR IGNORE INTO subscription_refresh_requests (owner, account_id, id, requested_at, expires_at, misses,
             next_allowed_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(owner, accountId, next.id, now, next.expires_at, misses, next.next_allowed_at)
        .run();
  // A concurrent request won the race: answer with the request it opened.
  const row = batchChanges(written) > 0 ? next : await readRequest(db, owner, accountId);
  if (!row) return { ok: false, error: 'conflict' };
  const fresh = await deviceCounts(db, owner, accountId, row.requested_at, onlineSince);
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

/**
 * The refresh port of `subscription_refresh` and `POST /api/v1/subscriptions/refresh` over this
 * outbound transport. The surfaces authorize each account first (`authorizeAccount(..., 'refresh')`),
 * so the port calls {@link openRefreshRequest}, which authorizes nothing again, and maps its answer:
 *
 * - no linked binding (`devices.linked` 0): `unsupported`, and no row is written;
 * - a new request a paired device is online for (`pending`, or `fulfilled` in the same instant):
 *   `requested`;
 * - no paired device polled recently (`offline`, new or coalesced): `offline`, with
 *   `retryAfterSeconds` when the next request must wait;
 * - an open (`pending`) or answered (`fulfilled`) request returned instead of a new one: `coalesced`;
 * - the last request closed unanswered and the backoff has not passed (`expired`): `rate_limited`;
 * - `conflict` (a concurrent change removed the row it raced): thrown, so the surface answers
 *   `internal_error` for that account alone.
 *
 * At most five queries per account; the per-call account cap keeps a call inside the D1 budget.
 */
export function refreshPort(db: SqlDatabase): SubscriptionRefreshPort {
  return {
    async refresh({ principal, account, now }) {
      const opened = await openRefreshRequest(db, principal.subject, account.id, now);
      if (!opened.ok) throw new Error(`refresh request ${opened.error}`);
      return refreshOutcome(opened.value);
    },
  };
}

/** The port's answer for one {@link RefreshRequest}. */
export function refreshOutcome(request: RefreshRequest): SubscriptionRefreshOutcome {
  const retry = request.retryAfterSeconds !== null ? { retryAfterSeconds: request.retryAfterSeconds } : {};
  if (request.status === 'unsupported') return { status: 'unsupported' };
  if (request.status === 'offline') return { status: 'offline', ...retry };
  if (request.status === 'expired') {
    // Expired is answered only while the backoff runs, so a wait is always known.
    return { status: 'rate_limited', retryAfterSeconds: request.retryAfterSeconds ?? REFRESH_MIN_INTERVAL_SECONDS };
  }
  if (!request.coalesced) return { status: 'requested' };
  return { status: 'coalesced', ...retry };
}
