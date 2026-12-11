import type { Principal } from '../auth/principal.js';
import type { SubscriptionAccount } from './subscription-store.js';

/**
 * The seam between the `subscription_refresh` tool (and `POST /api/v1/subscriptions/refresh`) and
 * the bounded refresh service (#76). The surfaces authorize first, through `authorizeAccount(...,
 * 'refresh')` in `subscription-access.ts` (the `subscriptions:refresh` scope **and** an active
 * `refresh` grant to the caller's client and session); only an authorized account reaches the
 * port. With `SUBSCRIPTIONS_ENABLED` the gateway context always holds one, #76's device refresh
 * (`refreshPort` in `refresh.ts`) unless the host supplies another; without one the surfaces answer
 * the whole call `refresh_unavailable`, never one account.
 *
 * The port asks the account's sources for a newer observation and answers at once; it never waits
 * for the observation and never returns figures. New figures arrive through ingestion and are read
 * with `subscription_usage`, as every read is, from stored snapshots only.
 *
 * Contract for an implementation:
 * - Called once per authorized account per call, with the account the caller may refresh and the
 *   caller itself (for its own audit and rate keys). It must scope every read and write to
 *   `principal.subject` and must not re-check grants (the caller just did) or widen them.
 * - Coalesces, rate limits and backs off on its own, and reports that as a status instead of
 *   throwing. A throw is answered `internal_error` for that account (logged by name only).
 * - Never runs on the scheduled path from here, never blocks on a device, and returns within the
 *   request's budget (at most a few queries and no wait).
 */
export interface SubscriptionRefreshPort {
  refresh(request: SubscriptionRefreshRequest): Promise<SubscriptionRefreshOutcome>;
}

export interface SubscriptionRefreshRequest {
  /** The caller, already authorized for `refresh` on `account`. */
  principal: Principal;
  /** The account to refresh: one of `principal.subject`'s accounts. */
  account: SubscriptionAccount;
  /** The gateway clock, in Unix milliseconds. */
  now: number;
}

/**
 * - `requested`: a refresh was asked of at least one source; a newer observation may follow.
 * - `coalesced`: a refresh is already in flight, or an observation is recent enough; nothing new was asked.
 * - `rate_limited`: refused for now; ask again after `retryAfterSeconds`.
 * - `offline`: no source of the account can be reached; stored figures age to `stale`.
 * - `unsupported`: no source of the account can refresh on request.
 */
export const REFRESH_STATUSES = ['requested', 'coalesced', 'rate_limited', 'offline', 'unsupported'] as const;
export type SubscriptionRefreshStatus = (typeof REFRESH_STATUSES)[number];

export interface SubscriptionRefreshOutcome {
  status: SubscriptionRefreshStatus;
  /** Seconds to wait before asking again; set with `rate_limited`, optional otherwise. */
  retryAfterSeconds?: number;
}
