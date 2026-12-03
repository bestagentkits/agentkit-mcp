import type { Principal } from '../../auth/verifier.js';
import type { RefreshSummary } from '../../catalog/index.js';
import { settleCatalogRefresh } from '../../catalog/refresh-state.js';
import { SafeFetchError } from '../../net/errors.js';
import type { UpstreamConnection } from '../../upstream/connection-model.js';
import { describeCredential } from '../../upstream/credential.js';
import { type CallOptions, listAllTools, testConnection, type UpstreamTarget } from '../../upstream/upstream-client.js';
import { UpstreamError } from '../../upstream/upstream-error.js';
import type { GatewayContext } from './context.js';

/** A gateway-written, credential-free failure description. */
export interface OpFailure {
  code: string;
  message: string;
}

export type RefreshOutcome =
  | { ok: true; connection: UpstreamConnection; summary: RefreshSummary }
  | { ok: false; connection: UpstreamConnection; error: OpFailure };

/** Upstream target for one connection: stored credential and the SSRF-safe fetch. Never the caller's token. */
export async function targetFor(
  ctx: GatewayContext,
  connection: UpstreamConnection,
  budget?: RequestBudget,
): Promise<UpstreamTarget> {
  const credential = await ctx.connections.getCredential(connection.owner, connection.id, { reseal: !budget });
  if (!credential) throw new UpstreamError('auth_required', 'The connection has no stored credential; set one');
  const headerNames = describeCredential(credential).headerNames;
  const fetch = budget
    ? budget.wrap(ctx.upstreamFetch(headerNames, { maxRedirects: 0 }))
    : ctx.upstreamFetch(headerNames);
  return { url: connection.url, credential, fetch };
}

/**
 * A fixed allowance of upstream HTTP requests for one refresh, with redirects refused, so each
 * request costs exactly one fetch plus its DNS check. Going past it, or meeting a redirect, marks
 * the budget exceeded and fails the request.
 */
interface RequestBudget {
  readonly exceeded: boolean;
  wrap(inner: typeof fetch): typeof fetch;
}

function requestBudget(maxRequests: number): RequestBudget {
  let used = 0;
  let exceeded = false;
  return {
    get exceeded() {
      return exceeded;
    },
    wrap: (inner) => async (input, init) => {
      if (used >= maxRequests) {
        exceeded = true;
        throw new Error('scheduled refresh request budget exceeded');
      }
      used += 1;
      try {
        return await inner(input, init);
      } catch (error) {
        if (error instanceof SafeFetchError && error.code === 'too_many_redirects') exceeded = true;
        throw error;
      }
    },
  };
}

/** The failure a refresh records when it would need more upstream requests than its budget. */
const BUDGET_EXCEEDED: OpFailure = {
  code: 'budget_exceeded',
  message:
    'The upstream needs more requests than one scheduled refresh allows (more tools/list pages, or a redirect); refresh it manually',
};

/** Map any failure to a safe code and message. UpstreamError messages are already scrubbed. */
export function describeFailure(error: unknown): OpFailure {
  if (error instanceof UpstreamError) return { code: error.code, message: error.message };
  console.error('gateway upstream operation failed', error instanceof Error ? error.name : 'unknown');
  return { code: 'internal_error', message: 'The upstream operation failed unexpectedly' };
}

/** Record a failed upstream operation on the connection and return the updated row. */
export async function recordFailure(
  ctx: GatewayContext,
  connection: UpstreamConnection,
  failure: OpFailure,
): Promise<UpstreamConnection> {
  const updated = await ctx.connections.update(connection.owner, connection.id, {
    status: failure.code === 'auth_required' ? 'auth_required' : 'error',
    lastError: failure.message,
  });
  return updated ?? connection;
}

/** Health-check a connection (initialize plus one tools/list page; never invokes a tool). */
export async function testUpstream(
  ctx: GatewayContext,
  connection: UpstreamConnection,
): Promise<
  { ok: true; connection: UpstreamConnection } | { ok: false; connection: UpstreamConnection; error: OpFailure }
> {
  try {
    const result = await testConnection(await targetFor(ctx, connection));
    const updated = await ctx.connections.update(connection.owner, connection.id, {
      status: 'connected',
      lastError: null,
      negotiatedVersion: result.negotiatedVersion,
      serverInfo: result.serverInfo ? { ...result.serverInfo } : null,
    });
    return { ok: true, connection: updated ?? connection };
  } catch (error) {
    const failure = describeFailure(error);
    return { ok: false, connection: await recordFailure(ctx, connection, failure), error: failure };
  }
}

export interface RefreshOptions extends CallOptions {
  /** The scheduler's lease on this connection, released by the same bookkeeping write. */
  leaseUntil?: number;
  /**
   * Most upstream HTTP requests this refresh may make (the scheduled run's per-connection budget).
   * Set, it also refuses redirects and skips re-sealing an old-key credential. A refresh that would
   * go past it fails with `budget_exceeded` and leaves the connection's status alone, since the
   * upstream itself did not fail.
   */
  maxRequests?: number;
}

/**
 * Read every upstream tool and replace the connection's catalog atomically. `options.timeoutMs`
 * bounds connect plus listing (the scheduled refresh passes its per-connection budget).
 *
 * Success clears the stored stale mark (unless a newer one arrived meanwhile) and the failure
 * count; failure sets the mark and counts the failure, so the scheduled refresh retries the
 * connection with backoff instead of waiting for the age limit.
 */
export async function refreshConnection(
  ctx: GatewayContext,
  connection: UpstreamConnection,
  options: RefreshOptions = {},
): Promise<RefreshOutcome> {
  const { leaseUntil, maxRequests, ...callOptions } = options;
  const budget = maxRequests === undefined ? undefined : requestBudget(maxRequests);
  const startedAt = ctx.now();
  let outcome: RefreshOutcome;
  try {
    const listed = await listAllTools(await targetFor(ctx, connection, budget), callOptions);
    const summary = await ctx.catalog.refresh(connection.owner, connection.id, listed.tools, {
      requireApprovalForNewTools: ctx.config.upstreamRequireToolApproval,
    });
    const updated = await ctx.connections.update(connection.owner, connection.id, {
      status: 'connected',
      lastError: null,
      negotiatedVersion: listed.negotiatedVersion,
      serverInfo: listed.serverInfo ? { ...listed.serverInfo } : null,
      lastRefreshedAt: ctx.now(),
    });
    outcome = { ok: true, connection: updated ?? connection, summary };
  } catch (error) {
    if (budget?.exceeded) {
      outcome = { ok: false, connection, error: BUDGET_EXCEEDED };
    } else {
      const failure = describeFailure(error);
      outcome = { ok: false, connection: await recordFailure(ctx, connection, failure), error: failure };
    }
  }
  // The catalog is already replaced (or the failure recorded), so a failed bookkeeping write is
  // logged and the outcome still returned: the caller audits it, and at worst the stale mark is
  // out of date and a scheduler lease expires on its own instead of being released.
  try {
    await settleCatalogRefresh(ctx.db, connection.owner, connection.id, { ok: outcome.ok, startedAt, leaseUntil });
  } catch (error) {
    console.error('catalog refresh bookkeeping failed', error instanceof Error ? error.name : 'unknown');
  }
  return outcome;
}

/** What started a refresh, recorded with its audit event. */
export type RefreshTrigger = 'manual' | 'scheduled';

/** Audit a refresh outcome without credentials or tool content. */
export async function auditRefresh(
  ctx: GatewayContext,
  principal: Principal,
  outcome: RefreshOutcome,
  trigger: RefreshTrigger = 'manual',
): Promise<void> {
  await ctx.audit.record(principal, {
    action: 'gateway.connection.refresh',
    outcome: outcome.ok ? 'success' : 'error',
    target: outcome.connection.id,
    detail: outcome.ok
      ? {
          trigger,
          total: outcome.summary.total,
          changed: outcome.summary.changed,
          quarantined: outcome.summary.quarantined,
        }
      : { trigger, code: outcome.error.code },
  });
}
