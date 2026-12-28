import type { Principal } from '../../auth/verifier.js';
import {
  claimCatalogRefresh,
  deferCatalogRefresh,
  purgeOrphanedRefreshState,
  releaseCatalogRefresh,
} from '../../catalog/refresh-state.js';
import { MAX_SCHEDULED_REFRESH_LIMIT } from '../../config.js';
import { logFailure } from '../../observability/log-line.js';
import { type ConnectionRow, toConnection, type UpstreamConnection } from '../../upstream/connection-model.js';
import { OAUTH_LEASE_WAIT_MS, OAUTH_LEASE_WAITS } from '../../upstream/connection-store.js';
import { OAUTH_TIMEOUT_MS } from '../../upstream/oauth-http.js';
import type { GatewayContext } from './context.js';
import type { RunCost } from './run-budget.js';
import { storedHostContext } from './service-access.js';
import { SERVICE_TENANT_REFRESH_IDLE_MS } from './service-tenants.js';
import { auditRefresh, isRenewalBusy, refreshConnection } from './upstream-ops.js';

/**
 * Scheduled catalog refresh. A runtime timer (the Workers cron trigger, or the Node adapter's
 * interval) calls the gateway module's `runScheduled`, which runs {@link refreshStaleCatalogs}: it
 * re-reads the tool lists of due connections through the same discovery and drift-quarantine path
 * as a manual refresh.
 *
 * A connection is due when it is enabled, not waiting for its owner to fix authentication, its
 * catalog is marked stale or was last refreshed before `now - maxAgeMs` (or never), and it is not
 * backing off after consecutive failures (15 minutes doubling per failure, at most a day). A
 * service principal tenant not seen for a day is not due at all: its client may have been revoked,
 * and refreshing for it would spend upstream traffic and credentials nobody uses. Due connections
 * are taken fairly across owners, all the service tenants of one service owner counting as one
 * owner: each owner's oldest due connection first, then each owner's second, and so on, ordered
 * within a round by the later of the last successful refresh and the last scheduled attempt.
 *
 * Catalog-change signals: the upstream client opens a fresh session per operation and closes it as
 * soon as the operation returns, and it registers no notification handler, so in practice it never
 * observes `notifications/tools/list_changed` (servers send that on the standalone stream, which
 * such a short session does not keep open). Change detection therefore rests on this periodic
 * refresh, the stored stale mark (`markCatalogStale`, set by any failed refresh and available to a
 * future change-signal handler) and the manual `POST /api/v1/connections/:id/refresh`.
 *
 * Budget: each connection may make at most `maxRequests` upstream HTTP requests (default 4:
 * initialize, initialized, the SDK's standalone stream GET and one `tools/list` page; a stored era
 * that no longer answers costs one refused request instead of the GET, which a session opened after
 * an era fallback does not send), may receive
 * at most {@link SCHEDULED_MAX_RESPONSE_BYTES} across them, redirects are refused and an old-key
 * credential is not re-sealed. The allowance grows by one request for each optional list the
 * upstream advertises in its capabilities (`prompts/list`, `resources/list` and
 * `resources/templates/list`, first page only, at most 3), whose items are written in the same
 * catalog batch. So a connection costs at most 7 D1 queries (claim, credential read, catalog read,
 * catalog batch, connection update, bookkeeping, audit) and 3 × (`maxRequests` + 3) outbound fetches
 * (each request plus its DNS-over-HTTPS A and AAAA lookups; 21 by default), whatever its upstream
 * does. An upstream that needs more requests (more pages, a redirect) fails with `budget_exceeded`,
 * and one that sends more bytes fails with `too_large`; either backs off.
 *
 * OAuth renewal: an `oauth` connection whose access token is expired or about to expire is renewed
 * before listing, outside the upstream request allowance, because otherwise the cron could never
 * refresh a connection with short-lived tokens. A renewal takes the connection's refresh lease (one
 * write), makes exactly one token request to the grant's stored token endpoint (redirects refused,
 * so 3 outbound fetches with its DNS lookups) and stores the renewed grant with one write that also
 * releases the lease. While another runtime holds the lease the run waits, at most 2 pauses of 1 s,
 * each after a refused lease write and a re-read (4 queries in all), then uses the grant that
 * runtime stored, takes the lease once it is free, or gives up with `renewal_busy`. That is no
 * failure of the connection: the claim is undone (no status, error or backoff change) and the
 * connection counts as deferred (`renewalBusy`), due again on the next run. A re-authorization racing the store costs at most 4 more (a second compare-and-swap round, then a
 * read of the winner). A stored renewal also writes its `gateway.connection.renew` audit row (one
 * insert, best effort), which fits inside that allowance: the store that writes it won a
 * compare-and-swap round, so it never pays the final read of a winner, and the most it costs is two
 * writes, a read and the row (4 more), against two writes and two reads before the final read (5).
 * So an OAuth connection costs at most 17 D1 queries and 24 outbound fetches.
 * A renewal the authorization server refuses for good (`invalid_grant` and the like) moves the
 * connection to `auth_required`, as a manual refresh does. A token the upstream rejects with 401 is
 * not renewed and retried within the run (that would double the request allowance): the connection
 * moves to `auth_required`, and its next use renews it.
 *
 * On Workers Free an invocation may make 50 external subrequests (the fetches) and, separately, 50
 * D1 queries. Cloudflare's D1 limits page (https://developers.cloudflare.com/d1/platform/limits/,
 * section "Batch limits", checked 2026-12-04) states: "The Queries per Worker invocation limit is
 * an exception: a `db.batch()` call counts as a single query against it, not one query per
 * statement." This budget nevertheless counts every statement of the run's own batches as a query,
 * so it holds even if that rule changed. The one exception is the catalog batch, counted as one
 * query on the assumption that the documented rule holds: its statement count follows the
 * upstream's lists, at most one per listed tool (the client refuses more than 1,000), one per stored
 * tool it marks stale, and up to 153 for prompts and resources (per list, one stale mark and at most
 * 50 items). Counted that way, the refresh step adds 3 D1 queries of its own (orphan cleanup,
 * selection, summary; {@link SCHEDULED_REFRESH_STEP_COST}) and each connection at most
 * {@link SCHEDULED_CONNECTION_QUERIES} queries and 3 × (`maxRequests` + 3 + 1) fetches
 * ({@link scheduledConnectionCost}: 17 and 24 by default). With `MCP_EVENTS_ENABLED` the event a
 * refresh may commit adds its {@link SCHEDULED_EVENT_QUERIES} statements, counted each: 19 queries.
 *
 * The scheduled maintenance run spends one run budget (`run-budget.ts`, 45 queries and 50 fetches on
 * Workers Free) across its steps in order: purge, idle service tenants, this refresh, durable jobs,
 * then MCP Events retention and delivery. The refresh takes as many connections as `limit` allows
 * and the budget still affords at their worst case ({@link capRefreshLimit}), and none when not even
 * one fits: the due connections stay due for the next run. At the default `limit` of 1 a run makes
 * at most 28 D1 queries and 24 fetches with the purge (30 with events on), even when its connection
 * waits for a lease, renews under a race and advertises every optional list, and at most 45 queries
 * and 36 fetches after work on an idle service tenant. With events on, a run that worked on an idle
 * tenant cannot afford a connection (7 + 1 + 17 + 3 + 19 = 47) and defers the refresh to the next
 * run. Throughput comes from the cron instead: every run takes the next due connection in the fair
 * rotation above, so the queue moves one connection per tick. A `limit` of 2 fits only without
 * tenant work and with events off (45 queries and 48 fetches); a larger `limit` takes effect only
 * with a larger run budget (`SCHEDULED_RUN_BUDGET=paid` on Workers Paid, or Node's unbounded one).
 *
 * Connections are refreshed one at a time, so a run holds at most one claim: if the platform kills
 * the invocation (a CPU or memory limit), only the connection in flight is charged with the failure
 * and later connections are never claimed. A connection is started only while its whole time
 * budget still fits before the run deadline; the rest are deferred unclaimed.
 *
 * Safe to run concurrently or retry: each connection is claimed with a lease before it is
 * refreshed, the catalog replacement itself is race-safe, and nothing is retried within a run.
 */

export const SCHEDULED_REFRESH_DEFAULTS = {
  /**
   * Most connections refreshed per run: one, which leaves about half of the Workers Free
   * per-invocation budget as headroom in the worst case without idle tenant work, and still fits
   * with it.
   */
  limit: 1,
  /** Budget for one connection: connect plus every `tools/list` page. */
  timeoutMs: 10_000,
  /** A catalog older than this is due even without a stale mark. */
  maxAgeMs: 60 * 60_000,
  /** The run starts no connection whose time budget would end after this long. */
  deadlineMs: 5 * 60_000,
  /**
   * Upstream HTTP requests one connection may make: the MCP handshake plus one `tools/list` page,
   * raised by one per optional list the upstream advertises (at most 3).
   */
  maxRequests: 4,
} as const;

const BOUNDS = {
  limit: [1, MAX_SCHEDULED_REFRESH_LIMIT],
  timeoutMs: [1_000, 120_000],
  maxAgeMs: [60_000, 30 * 24 * 60 * 60_000],
  deadlineMs: [1_000, 10 * 60_000],
  maxRequests: [4, 200],
} as const;

/**
 * Most bytes one connection's upstream may send in a scheduled refresh (handshake, stream and the
 * `tools/list` page). Bounds the parsing and fingerprinting work one tenant's catalog can cost the
 * run; a larger catalog fails fast with `too_large`, charged to its own connection.
 */
export const SCHEDULED_MAX_RESPONSE_BYTES = 1024 * 1024;

/** The refresh step's own queries whatever it refreshes: orphan cleanup, the selection and the summary. */
export const SCHEDULED_REFRESH_STEP_COST: RunCost = { queries: 3, fetches: 0 };

/**
 * D1 queries one connection costs at worst (see the module comment): 7 for the refresh itself, a
 * refused lease write and a re-read before each of the `OAUTH_LEASE_WAITS` pauses, the lease and
 * the write storing the renewed grant, and 4 more for a lost compare-and-swap round (or, when the
 * second round stores the grant, its read, write and renewal audit row): 17.
 */
export const SCHEDULED_CONNECTION_QUERIES = 7 + 2 * OAUTH_LEASE_WAITS + 2 + 4;

/**
 * D1 statements an MCP Events producer adds to one connection's refresh with `MCP_EVENTS_ENABLED`:
 * the outbox insert and the fan-out of a `mcp.tool.schema_changed` in the catalog batch, or of a
 * `mcp.server.disconnected` in a failed refresh's status write (never both).
 */
export const SCHEDULED_EVENT_QUERIES = 2;

/**
 * Worst case of one scheduled connection: {@link SCHEDULED_CONNECTION_QUERIES} queries, plus
 * {@link SCHEDULED_EVENT_QUERIES} when `events` are on, and each of its `maxRequests` requests, the
 * 3 optional lists and the token request with their two DNS lookups. A `maxRequests` outside its
 * bounds costs as the default, for the option check to refuse.
 */
export function scheduledConnectionCost(
  maxRequests: number = SCHEDULED_REFRESH_DEFAULTS.maxRequests,
  events = false,
): RunCost {
  const [min, max] = BOUNDS.maxRequests;
  const requests =
    Number.isSafeInteger(maxRequests) && maxRequests >= min && maxRequests <= max
      ? maxRequests
      : SCHEDULED_REFRESH_DEFAULTS.maxRequests;
  return {
    queries: SCHEDULED_CONNECTION_QUERIES + (events ? SCHEDULED_EVENT_QUERIES : 0),
    fetches: 3 * (requests + 3 + 1),
  };
}

/** The refresh limit `limit` asks for (the default when unset), or undefined when out of range. */
export function validRefreshLimit(limit: number | undefined): number | undefined {
  const value = limit ?? SCHEDULED_REFRESH_DEFAULTS.limit;
  return Number.isSafeInteger(value) && value >= 1 && value <= MAX_SCHEDULED_REFRESH_LIMIT ? value : undefined;
}

/**
 * The refresh limit a run uses: the configured or requested `limit`, at most `affordable`
 * connections. A limit that is not a whole number in range is returned unchanged, for the option
 * check to refuse.
 */
export function capRefreshLimit(limit: number | undefined, affordable: number): number {
  const valid = validRefreshLimit(limit);
  return valid === undefined ? (limit ?? SCHEDULED_REFRESH_DEFAULTS.limit) : Math.min(valid, affordable);
}

/**
 * Extra time an `oauth` connection may need before listing: the pauses while another runtime holds
 * its refresh lease, then one token request bounded by the OAuth client's own timeout: 17 s in all.
 * Counted in its lease and when deciding whether it still fits before the run deadline.
 */
const OAUTH_RENEWAL_ALLOWANCE_MS = OAUTH_LEASE_WAITS * OAUTH_LEASE_WAIT_MS + OAUTH_TIMEOUT_MS;

/** The time one connection may take in a scheduled refresh, renewal included. */
function connectionBudgetMs(run: Resolved, connection: UpstreamConnection): number {
  return run.timeoutMs + (connection.authType === 'oauth' ? OAUTH_RENEWAL_ALLOWANCE_MS : 0);
}

/** Extra lease time past the per-connection budget, covering credential decryption and the catalog write. */
const LEASE_MARGIN_MS = 60_000;

/** Backoff after the first consecutive failure, doubling per further failure up to the cap. */
const FAILURE_BACKOFF_BASE_MS = 15 * 60_000;
const FAILURE_BACKOFF_MAX_MS = 24 * 60 * 60_000;
/** 15 min * 2^7 already exceeds the cap; bounding the shift keeps the integer small. */
const FAILURE_BACKOFF_MAX_SHIFT = 7;
/**
 * Tolerance on the age and backoff comparisons: the last refresh and the last attempt are stamped
 * with the wall clock, a little after their run's scheduled time, so without it an hour-old catalog
 * or a 15-minute backoff would slip by a whole extra run.
 */
const SCHEDULE_GRACE_MS = 5 * 60_000;

/** Client id recorded on audit events a scheduled run writes on an owner's behalf. */
export const SCHEDULER_CLIENT_ID = 'agentkit-mcp-scheduler';

export interface ScheduledRefreshOptions {
  /** Run time in Unix milliseconds (the cron's scheduled time); drives the age cutoff and backoff. */
  now?: number;
  limit?: number;
  timeoutMs?: number;
  maxAgeMs?: number;
  /**
   * Overall run budget: a connection whose `timeoutMs` would end past it is not started, so it and
   * the remaining selected connections are deferred. At least `timeoutMs`.
   */
  deadlineMs?: number;
  /** Upstream HTTP requests one connection may make; redirects are refused in a scheduled run. */
  maxRequests?: number;
}

export interface ScheduledRefreshResult {
  /** Due connections read for this run (at most `limit`). */
  selected: number;
  refreshed: number;
  failed: number;
  /** Claimed by an overlapping run, or no longer due once claimed. */
  skipped: number;
  /**
   * Selected but not refreshed, and due again on the next run with its backoff unchanged: not
   * started before the run deadline, or busy (see `renewalBusy`).
   */
  deferred: number;
  /** Of `deferred`, the connections another runtime was renewing the OAuth grant of. */
  renewalBusy: number;
  /** Tools that keep running on their approved definition while a newer compatible one waits. */
  kept: number;
  /** Tools quarantined across the refreshed catalogs (drifted or awaiting first approval). */
  quarantined: number;
  /** Bookkeeping rows of removed connections deleted. */
  orphansDeleted: number;
}

type Resolved = Required<Omit<ScheduledRefreshOptions, 'now'>> & { now: number };

function resolveOptions(ctx: GatewayContext, options: ScheduledRefreshOptions): Resolved {
  // An option passed as undefined (an unset configured limit) keeps its default. The cast covers
  // only the filtered spread; every numeric field is validated just below.
  const defined = Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined));
  const resolved = { ...SCHEDULED_REFRESH_DEFAULTS, ...defined, now: options.now ?? ctx.now() } as Resolved;
  for (const [key, [min, max]] of Object.entries(BOUNDS) as [keyof typeof BOUNDS, readonly [number, number]][]) {
    const value = resolved[key];
    if (!Number.isSafeInteger(value) || value < min || value > max) {
      throw new RangeError(`${key} must be an integer from ${min} to ${max}`);
    }
  }
  if (resolved.deadlineMs < resolved.timeoutMs) {
    throw new RangeError('deadlineMs must be at least timeoutMs');
  }
  if (!Number.isSafeInteger(resolved.now) || resolved.now < 0) {
    throw new RangeError('now must be a Unix time in milliseconds');
  }
  return resolved;
}

/**
 * Due connections, at most `limit`, fair across owners; `rest` ones only while the API Vault is on. Leases are compared with the current
 * clock, not the run's scheduled time, so a late run never takes a connection another run holds.
 */
interface DueConnection {
  connection: UpstreamConnection;
  /** The last scheduled attempt before this run, restored if the claim refreshes nothing. */
  priorAttemptedAt: number | null;
  /** The hosts its service tenant is limited to, as stored (`storedHostContext`). */
  agentHosts: string | null;
}

async function selectDue(ctx: GatewayContext, run: Resolved): Promise<DueConnection[]> {
  const { results } = await ctx.db
    .prepare(
      `SELECT * FROM (
         SELECT c.*, s.attempted_at AS refresh_attempted_at, t.agent_hosts,
           MAX(COALESCE(c.last_refreshed_at, 0), COALESCE(s.attempted_at, 0)) AS due_key,
           ROW_NUMBER() OVER (
             PARTITION BY COALESCE('service-owner:' || t.service_owner, c.owner)
             ORDER BY MAX(COALESCE(c.last_refreshed_at, 0), COALESCE(s.attempted_at, 0)), c.id
           ) AS owner_rank
         FROM upstream_connections c
         LEFT JOIN catalog_refresh_state s ON s.connection_id = c.id AND s.owner = c.owner
         LEFT JOIN service_tenants t ON t.subject = c.owner
         WHERE c.enabled = 1 AND c.status <> 'auth_required'
           AND (? = 1 OR c.kind <> 'rest')
           AND (t.subject IS NULL OR t.last_seen_at > ?)
           AND (s.stale_since IS NOT NULL OR c.last_refreshed_at IS NULL OR c.last_refreshed_at <= ?)
           AND (s.lease_until IS NULL OR s.lease_until <= ?)
           AND (s.failures IS NULL OR s.failures = 0 OR s.attempted_at IS NULL
             OR s.attempted_at <= ? - MIN(? * (1 << MIN(s.failures - 1, ?)), ?))
       )
       ORDER BY owner_rank, due_key, id
       LIMIT ?`,
    )
    .bind(
      // REST connections are not due while API_VAULT_ENABLED is off: their refresh would change
      // nothing and record a failure on every run (the flag gates them, not a fault of theirs).
      ctx.config.apiVaultEnabled ? 1 : 0,
      run.now - SERVICE_TENANT_REFRESH_IDLE_MS,
      run.now + SCHEDULE_GRACE_MS - run.maxAgeMs,
      ctx.now(),
      run.now + SCHEDULE_GRACE_MS,
      FAILURE_BACKOFF_BASE_MS,
      FAILURE_BACKOFF_MAX_SHIFT,
      FAILURE_BACKOFF_MAX_MS,
      run.limit,
    )
    .all<ConnectionRow & { refresh_attempted_at: number | null; agent_hosts: string | null }>();
  return results.map((row) => ({
    connection: toConnection(row),
    priorAttemptedAt: row.refresh_attempted_at ?? null,
    agentHosts: row.agent_hosts,
  }));
}

/** The audit principal for a scheduled action: the connection's owner, under the scheduler's client id. */
export function schedulerPrincipal(owner: string): Principal {
  return { subject: owner, clientId: SCHEDULER_CLIENT_ID, scopes: [], expiresAt: 0, kind: 'system' };
}

type ConnectionResult = 'refreshed' | 'failed' | 'skipped' | 'deferred';

async function refreshOne(
  ctx: GatewayContext,
  run: Resolved,
  { connection, priorAttemptedAt }: DueConnection,
  totals: ScheduledRefreshResult,
): Promise<ConnectionResult> {
  // The lease starts at the claim, so a connection claimed late in the run gets its full budget.
  const claimedAt = ctx.now();
  const leaseUntil = claimedAt + connectionBudgetMs(run, connection) + LEASE_MARGIN_MS;
  // The claim re-checks ownership, enabled and auth state, so a connection the owner disabled,
  // removed or must re-authenticate since the selection is skipped without another read.
  if (!(await claimCatalogRefresh(ctx.db, connection.owner, connection.id, claimedAt, leaseUntil, priorAttemptedAt)))
    return 'skipped';
  let outcome: Awaited<ReturnType<typeof refreshConnection>>;
  try {
    // The bookkeeping write inside releases the lease.
    outcome = await refreshConnection(ctx, connection, {
      timeoutMs: run.timeoutMs,
      leaseUntil,
      maxRequests: run.maxRequests,
      maxResponseBytes: SCHEDULED_MAX_RESPONSE_BYTES,
      renewedBy: schedulerPrincipal(connection.owner),
    });
  } catch (error) {
    await releaseCatalogRefresh(ctx.db, connection.owner, connection.id, leaseUntil).catch(() => undefined);
    throw error;
  }
  if (!outcome.ok && isRenewalBusy(outcome.error)) {
    // Another runtime is renewing the grant and will store it: not a failure of this connection.
    // The claim is undone, so no status, error or backoff changes, and the next run picks it up.
    await deferCatalogRefresh(ctx.db, connection.owner, connection.id, leaseUntil, priorAttemptedAt);
    totals.renewalBusy += 1;
    return 'deferred';
  }
  await auditRefresh(ctx, schedulerPrincipal(connection.owner), outcome, 'scheduled');
  if (!outcome.ok) return 'failed';
  totals.kept += outcome.summary.kept;
  totals.quarantined += outcome.summary.quarantined;
  return 'refreshed';
}

/**
 * Refresh the catalogs of up to `limit` due connections, one at a time, each within `timeoutMs`,
 * starting none whose `timeoutMs` would end past `deadlineMs`. One connection failing (upstream
 * error, timeout or a storage error) never stops the others; each refresh is audited on the owner's
 * behalf and a run that did anything is audited with its totals.
 */
export async function refreshStaleCatalogs(
  ctx: GatewayContext,
  options: ScheduledRefreshOptions = {},
): Promise<ScheduledRefreshResult> {
  const run = resolveOptions(ctx, options);
  const deadline = ctx.now() + run.deadlineMs;
  const totals: ScheduledRefreshResult = {
    selected: 0,
    refreshed: 0,
    failed: 0,
    skipped: 0,
    deferred: 0,
    renewalBusy: 0,
    kept: 0,
    quarantined: 0,
    orphansDeleted: await purgeOrphanedRefreshState(ctx.db),
  };
  const due = await selectDue(ctx, run);
  totals.selected = due.length;
  // Sequential on purpose: one claim in flight at a time (see the module comment).
  for (const entry of due) {
    if (ctx.now() + connectionBudgetMs(run, entry.connection) > deadline) {
      totals.deferred += 1;
      continue;
    }
    let result: ConnectionResult;
    try {
      result = await refreshOne(storedHostContext(ctx, entry.agentHosts), run, entry, totals);
    } catch (error) {
      // Upstream failures are already outcomes; this is storage or bookkeeping. Name only, never
      // detail.
      logFailure('gateway.scheduled', 'catalog_refresh_failed', error);
      result = 'failed';
    }
    totals[result] += 1;
  }
  // A run that found nothing to do writes no audit row; the runtime log still carries its totals.
  if (totals.selected > 0 || totals.orphansDeleted > 0) {
    await ctx.audit.record(undefined, {
      action: 'gateway.catalog.scheduled_refresh',
      outcome: totals.failed > 0 ? 'error' : 'success',
      detail: { ...totals },
    });
  }
  return totals;
}
