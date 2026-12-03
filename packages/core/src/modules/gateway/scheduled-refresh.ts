import type { Principal } from '../../auth/verifier.js';
import { claimCatalogRefresh, purgeOrphanedRefreshState, releaseCatalogRefresh } from '../../catalog/refresh-state.js';
import { type ConnectionRow, toConnection, type UpstreamConnection } from '../../upstream/connection-model.js';
import type { GatewayContext } from './context.js';
import { auditRefresh, refreshConnection } from './upstream-ops.js';

/**
 * Scheduled catalog refresh. A runtime timer (the Workers cron trigger; a Node interval later)
 * calls {@link refreshStaleCatalogs}, which re-reads the tool lists of due connections through the
 * same discovery and drift-quarantine path as a manual refresh.
 *
 * A connection is due when it is enabled, not waiting for its owner to fix authentication, and its
 * catalog is marked stale or was last refreshed before `now - maxAgeMs` (or never). Due connections
 * are taken oldest first, ordered by the later of the last successful refresh and the last
 * scheduled attempt, so an upstream that keeps failing rotates behind the others.
 *
 * Catalog-change signals: the upstream client opens a fresh session per operation and closes it as
 * soon as the operation returns, and it registers no notification handler, so in practice it never
 * observes `notifications/tools/list_changed` (servers send that on the standalone stream, which
 * such a short session does not keep open). Change detection therefore rests on this periodic
 * refresh, the stored stale mark ({@link markCatalogStale}, set by any failed refresh and available
 * to a future change-signal handler) and the manual `POST /api/v1/connections/:id/refresh`.
 *
 * Safe to run concurrently or retry: each connection is claimed with a lease before it is
 * refreshed, the catalog replacement itself is race-safe, and nothing is retried within a run.
 */

export const SCHEDULED_REFRESH_DEFAULTS = {
  /** Most connections refreshed per run. */
  limit: 10,
  /** Connections refreshed at once. */
  concurrency: 5,
  /** Budget for one connection: connect plus every `tools/list` page. */
  timeoutMs: 10_000,
  /** A catalog older than this is due even without a stale mark. */
  maxAgeMs: 60 * 60_000,
} as const;

const BOUNDS = {
  limit: [1, 100],
  concurrency: [1, 20],
  timeoutMs: [1_000, 120_000],
  maxAgeMs: [60_000, 30 * 24 * 60 * 60_000],
} as const;

/** Extra lease time past the per-connection budget, covering credential decryption and the catalog write. */
const LEASE_MARGIN_MS = 60_000;

/** Client id recorded on audit events a scheduled run writes on an owner's behalf. */
export const SCHEDULER_CLIENT_ID = 'agentkit-mcp-scheduler';

export interface ScheduledRefreshOptions {
  /** Run time in Unix milliseconds; defaults to the context clock. */
  now?: number;
  limit?: number;
  concurrency?: number;
  timeoutMs?: number;
  maxAgeMs?: number;
}

export interface ScheduledRefreshResult {
  /** Due connections read for this run (at most `limit`). */
  selected: number;
  refreshed: number;
  failed: number;
  /** Claimed by an overlapping run, or no longer due once claimed. */
  skipped: number;
  /** Tools quarantined across the refreshed catalogs (drifted or awaiting first approval). */
  quarantined: number;
  /** Bookkeeping rows of removed connections deleted. */
  orphansDeleted: number;
}

type Resolved = Required<Omit<ScheduledRefreshOptions, 'now'>> & { now: number };

function resolveOptions(ctx: GatewayContext, options: ScheduledRefreshOptions): Resolved {
  const resolved = { ...SCHEDULED_REFRESH_DEFAULTS, ...options, now: options.now ?? ctx.now() };
  for (const [key, [min, max]] of Object.entries(BOUNDS) as [keyof typeof BOUNDS, readonly [number, number]][]) {
    const value = resolved[key];
    if (!Number.isSafeInteger(value) || value < min || value > max) {
      throw new RangeError(`${key} must be an integer from ${min} to ${max}`);
    }
  }
  if (!Number.isSafeInteger(resolved.now) || resolved.now < 0) {
    throw new RangeError('now must be a Unix time in milliseconds');
  }
  return resolved;
}

/** Due connections, oldest refresh first, at most `limit`. */
async function selectDue(ctx: GatewayContext, run: Resolved): Promise<UpstreamConnection[]> {
  const { results } = await ctx.db
    .prepare(
      `SELECT c.* FROM upstream_connections c
       LEFT JOIN catalog_refresh_state s ON s.connection_id = c.id AND s.owner = c.owner
       WHERE c.enabled = 1 AND c.status <> 'auth_required'
         AND (s.stale_since IS NOT NULL OR c.last_refreshed_at IS NULL OR c.last_refreshed_at <= ?)
         AND (s.lease_until IS NULL OR s.lease_until <= ?)
       ORDER BY MAX(COALESCE(c.last_refreshed_at, 0), COALESCE(s.attempted_at, 0)), c.id
       LIMIT ?`,
    )
    .bind(run.now - run.maxAgeMs, run.now, run.limit)
    .all<ConnectionRow>();
  return results.map(toConnection);
}

/** The audit principal for a scheduled action: the connection's owner, under the scheduler's client id. */
function schedulerPrincipal(owner: string): Principal {
  return { subject: owner, clientId: SCHEDULER_CLIENT_ID, scopes: [], expiresAt: 0 };
}

type ConnectionResult = 'refreshed' | 'failed' | 'skipped';

async function refreshOne(
  ctx: GatewayContext,
  run: Resolved,
  selected: UpstreamConnection,
  totals: ScheduledRefreshResult,
): Promise<ConnectionResult> {
  const leaseUntil = run.now + run.timeoutMs + LEASE_MARGIN_MS;
  if (!(await claimCatalogRefresh(ctx.db, selected.owner, selected.id, run.now, leaseUntil))) return 'skipped';
  try {
    // Re-read under the claim: the owner may have disabled, re-authenticated or removed it meanwhile.
    const connection = await ctx.connections.get(selected.owner, selected.id);
    if (!connection?.enabled || connection.status === 'auth_required') return 'skipped';
    const outcome = await refreshConnection(ctx, connection, { timeoutMs: run.timeoutMs });
    await auditRefresh(ctx, schedulerPrincipal(connection.owner), outcome, 'scheduled');
    if (!outcome.ok) return 'failed';
    totals.quarantined += outcome.summary.quarantined;
    return 'refreshed';
  } finally {
    await releaseCatalogRefresh(ctx.db, selected.owner, selected.id, leaseUntil);
  }
}

/**
 * Refresh the catalogs of up to `limit` due connections, `concurrency` at a time, each within
 * `timeoutMs`. One connection failing (upstream error, timeout or a storage error) never stops the
 * others; each refresh is audited on the owner's behalf and the run is audited with its totals.
 */
export async function refreshStaleCatalogs(
  ctx: GatewayContext,
  options: ScheduledRefreshOptions = {},
): Promise<ScheduledRefreshResult> {
  const run = resolveOptions(ctx, options);
  const totals: ScheduledRefreshResult = {
    selected: 0,
    refreshed: 0,
    failed: 0,
    skipped: 0,
    quarantined: 0,
    orphansDeleted: await purgeOrphanedRefreshState(ctx.db),
  };
  const due = await selectDue(ctx, run);
  totals.selected = due.length;
  let next = 0;
  const worker = async () => {
    for (let connection = due[next++]; connection; connection = due[next++]) {
      let result: ConnectionResult;
      try {
        result = await refreshOne(ctx, run, connection, totals);
      } catch (error) {
        // Upstream failures are already outcomes; this is storage or bookkeeping. Name only, never detail.
        console.error('scheduled catalog refresh failed', error instanceof Error ? error.name : 'unknown');
        result = 'failed';
      }
      totals[result] += 1;
    }
  };
  await Promise.all(Array.from({ length: Math.min(run.concurrency, due.length) }, worker));
  await ctx.audit.record(undefined, {
    action: 'gateway.catalog.scheduled_refresh',
    outcome: totals.failed > 0 ? 'error' : 'success',
    detail: { ...totals },
  });
  return totals;
}
