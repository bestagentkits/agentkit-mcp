import { refreshRestConnection, testRestConnection } from '../../apivault/rest-connection-ops.js';
import { federationLive } from '../../apps/apps-federation.js';
import type { Principal } from '../../auth/verifier.js';
import { catalogItemStatements, MAX_CATALOG_ITEMS_PER_LIST } from '../../catalog/catalog-items.js';
import type { RefreshSummary } from '../../catalog/index.js';
import { resetRefreshFailures, settleCatalogRefresh } from '../../catalog/refresh-state.js';
import { SafeFetchError } from '../../net/errors.js';
import { logFailure } from '../../observability/log-line.js';
import { accountIsAutomatic, accountValue } from '../../policy/index.js';
import { startUpstreamSpan, traceStep } from '../../telemetry/instrument.js';
import type { Span, Trace } from '../../telemetry/tracer.js';
import type { UpstreamConnection } from '../../upstream/connection-model.js';
import { credentialSecrets, describeCredential, type UpstreamCredential } from '../../upstream/credential.js';
import type { OAuthGrant } from '../../upstream/oauth-grant.js';
import {
  type CallOptions,
  exceededResponseCap,
  listAllTools,
  testConnection,
  type UpstreamTarget,
  upstreamFailureCausedBy,
} from '../../upstream/upstream-client.js';
import { UpstreamError } from '../../upstream/upstream-error.js';
import type { GatewayContext } from './context.js';
import { checkRunner, runnerTransport, validRunnerCredential } from './database.js';
import { DIRECT_DATABASE_URL } from './database-runtime.js';
import { CALL_MAX_REDIRECTS, CALL_MAX_REQUESTS } from './limits.js';
import { managedTransport, testManagedSource } from './managed-runner.js';
import { assertReadableToolList } from './monitoring-refresh.js';

/** A gateway-written, credential-free failure description. */
export interface OpFailure {
  code: string;
  message: string;
}

export type RefreshOutcome =
  | { ok: true; connection: UpstreamConnection; summary: RefreshSummary }
  | { ok: false; connection: UpstreamConnection; error: OpFailure };

/**
 * Upstream target for one connection: stored credential, the SSRF-safe fetch and the revision the
 * upstream last negotiated (its cached era). Never the caller's token.
 */
export async function targetFor(
  ctx: GatewayContext,
  connection: UpstreamConnection,
  budget?: RequestBudget,
  /** Whose request this is, recorded on a renewal of the connection's OAuth grant it causes. */
  by?: Principal,
  /** The request's trace and the upstream span, so a grant renewal is an `oauth renew` span under it. */
  observe?: { trace: Trace | undefined; parent: Span | undefined },
  /** Longest one HTTP exchange may take, when the operation has more time than the guard allows. */
  timeoutMs?: number,
): Promise<UpstreamTarget> {
  // A REST connection (ADR 0033) has no MCP server behind it: every MCP operation on it (a call,
  // listing, content read or health check through this path) fails closed before anything is sent.
  if (connection.kind !== 'mcp' && connection.kind !== 'database') {
    throw new UpstreamError(
      'protocol_error',
      'A REST connection has no MCP server; it is called through its operations',
    );
  }
  const trace = observe?.trace;
  const credential = await ctx.connections.getCredential(connection.owner, connection.id, {
    reseal: budget?.reseal ?? true,
    ...(by ? { by } : {}),
    ...(trace
      ? {
          aroundRenewal: <T>(renew: () => Promise<T>) =>
            traceStep(trace, 'oauth renew', renew, {
              parent: observe?.parent,
              attributes: { 'gateway.oauth.grant': 'refresh_token' },
            }),
        }
      : {}),
  });
  if (!credential) throw new UpstreamError('auth_required', 'The connection has no stored credential; set one');
  const headerNames = describeCredential(credential).headerNames;
  const time = timeoutMs === undefined ? {} : { timeoutMs };
  if (connection.kind === 'database') {
    if (!validRunnerCredential(credential))
      throw new UpstreamError('auth_required', 'A database runner grant is required');
    if ((connection.url === DIRECT_DATABASE_URL) !== !!credential.database) {
      throw new UpstreamError('blocked_destination', 'Invalid database binding');
    }
    const send = credential.database
      ? managedTransport(ctx, connection.owner, credential)
      : ctx.upstreamFetch(headerNames, { maxRedirects: 0, ...time });
    return {
      url: connection.url,
      credential,
      fetch: runnerTransport(budget ? budget.wrap(send) : send),
      protocolVersion: connection.negotiatedVersion,
    };
  }
  if (credential.database) throw new UpstreamError('blocked_destination', 'Invalid database binding');
  const fetch = budget
    ? budget.wrap(ctx.upstreamFetch(headerNames, { maxRedirects: budget.maxRedirects, ...time }))
    : ctx.upstreamFetch(headerNames, time);
  return { url: connection.url, credential, fetch, protocolVersion: connection.negotiatedVersion };
}

/**
 * A fixed allowance of upstream HTTP requests for one operation, each following at most
 * `maxRedirects` redirects, so the operation's outbound fetches (every hop plus its DNS check) are
 * bounded. A request past the allowance, or one past its redirects, is refused before it is sent. A
 * refused background request (the SDK reconnecting its standalone stream) does not fail the
 * operation by itself, so only a failure caused by a refused request counts as the budget's.
 */
export interface RequestBudget {
  /** Whether the operation failed because this budget refused the failing request. */
  caused(error: unknown): boolean;
  wrap(inner: typeof fetch): typeof fetch;
  /** Requests sent so far; a refused request is not counted. */
  used(): number;
  /** Raise the allowance by `extra` requests (the optional catalog lists an upstream advertises). */
  allow(extra: number): void;
  maxRedirects: number;
  /** Whether reading the credential may re-seal one sealed under an old key (one more write). */
  reseal: boolean;
}

export { CALL_MAX_REDIRECTS, CALL_MAX_REQUESTS };
/**
 * Stream resumes a call in the background may add (ADR 0064): over minutes, a proxy on the way cuts a
 * silent stream more than once, and the SDK reconnects the call's and the standalone one. Without
 * redirects that is 3 fetches each, 48 with the handshake and the call, still inside Workers Free's 50.
 * Past that the platform refuses the next fetch, which ends the call like the budget does.
 */
export const BACKGROUND_CALL_MAX_RESUMES = 12;

/**
 * Era bookkeeping for one call-sized operation under `budget`: pass `options` to the upstream client,
 * then call `store` once the operation ended, whatever its outcome. A stale era's refused request,
 * answered directly, is refunded to the allowance, and a session that opened in the other era stores
 * the revision it negotiated on the connection, the way a refresh would.
 */
export function eraTracking(budget: RequestBudget): {
  options: Pick<CallOptions, 'onEraRefused' | 'onEraChanged'>;
  store(ctx: GatewayContext, connection: UpstreamConnection): Promise<void>;
} {
  let learned: string | undefined;
  return {
    options: {
      onEraRefused: () => budget.allow(1),
      onEraChanged: (negotiatedVersion) => {
        learned = negotiatedVersion;
      },
    },
    async store(ctx, connection) {
      if (learned === undefined || learned === connection.negotiatedVersion) return;
      try {
        await ctx.connections.update(connection.owner, connection.id, { negotiatedVersion: learned });
      } catch (error) {
        // Best effort: the operation's outcome stands, and the next refresh stores the era anyway.
        logFailure('gateway.upstream', 'protocol_era_store_failed', error, { connectionId: connection.id });
      }
    },
  };
}

/** The failure a tool call returns when the upstream needs more requests than one call allows. */
export const CALL_BUDGET_EXCEEDED: OpFailure = {
  code: 'budget_exceeded',
  message: `The upstream needed more HTTP requests than one call allows (${CALL_MAX_REQUESTS} requests, each following at most ${CALL_MAX_REDIRECTS} redirects); the refused request was not sent`,
};

export function requestBudget(
  maxRequests: number,
  options: {
    maxRedirects?: number;
    reseal?: boolean;
    /**
     * Called for each request the budget let through once a final (non-redirect) response
     * arrived. A request refused after redirects only never reached a handler that answers it.
     */
    onAnswer?: (init: RequestInit | undefined) => void;
    /** Resumes of a broken response stream allowed on top of `maxRequests`. */
    maxResumes?: number;
    /** What the calls of one run may resume together, when they share the fetches of an invocation. */
    sharedResumes?: { left: number } | undefined;
  } = {},
): RequestBudget {
  let used = 0;
  let resumes = 0;
  let allowance = maxRequests;
  const refusals = new WeakSet<Error>();
  return {
    allow: (extra) => {
      allowance += extra;
    },
    maxRedirects: options.maxRedirects ?? 0,
    reseal: options.reseal ?? false,
    caused: (error) => upstreamFailureCausedBy(error, (cause) => cause instanceof Error && refusals.has(cause)),
    used: () => used,
    wrap: (inner) => async (input, init) => {
      const shared = options.sharedResumes;
      const mayResume = resumes < (options.maxResumes ?? 0) && (shared === undefined || shared.left > 0);
      const extra = mayResume && new Headers(init?.headers).has('last-event-id');
      if (extra) {
        resumes += 1;
        if (shared) shared.left -= 1;
      } else if (used - resumes >= allowance) {
        const refusal = new Error('upstream request budget exceeded');
        refusals.add(refusal);
        throw refusal;
      }
      used += 1;
      try {
        const response = await inner(input, init);
        options.onAnswer?.(init);
        return response;
      } catch (error) {
        if (error instanceof SafeFetchError && error.code === 'too_many_redirects') refusals.add(error);
        throw error;
      }
    },
  };
}

/** The failure a refresh records when it would need more upstream requests than its budget. */
export const BUDGET_EXCEEDED: OpFailure = {
  code: 'budget_exceeded',
  message:
    'Scheduled refresh budget exceeded: the upstream needs more requests than one scheduled refresh allows (more tools/list pages, or a redirect); refresh it manually',
};

/**
 * The failure a scheduled refresh records when the upstream sends more than the scheduled byte cap.
 * A manual refresh has no such cap, so the owner can still read the catalog by hand.
 */
export const SCHEDULED_TOO_LARGE: OpFailure = {
  code: 'too_large',
  message:
    'Scheduled refresh size limit exceeded: the upstream sent more than the 1 MiB one scheduled refresh accepts; refresh it manually',
};

/** Map any failure to a safe code and message. UpstreamError messages are already scrubbed. */
export function describeFailure(error: unknown): OpFailure {
  if (error instanceof UpstreamError) return { code: error.code, message: error.message };
  logFailure('gateway.upstream', 'operation_failed', error);
  return { code: 'internal_error', message: 'The upstream operation failed unexpectedly' };
}

/**
 * Whether the operation stopped only because another runtime is renewing the connection's OAuth
 * grant (see `renewal_busy`). Nothing is wrong with the connection, so such a failure changes no
 * status, error or backoff; the caller retries shortly.
 */
export function isRenewalBusy(failure: OpFailure): boolean {
  return failure.code === 'renewal_busy';
}

/** Seconds to wait before retrying after `renewal_busy`: the holder's token request is bounded. */
export const RENEWAL_BUSY_RETRY_AFTER_S = 5;

/**
 * Record a failed upstream operation on the connection and return the updated row. `used` is the
 * credential the operation sent: when the upstream rejected an OAuth grant, that grant is recorded
 * as the rejected one, so only it is renewed on the next use (one write either way).
 */
export async function recordFailure(
  ctx: GatewayContext,
  connection: UpstreamConnection,
  failure: OpFailure,
  used?: UpstreamCredential,
): Promise<UpstreamConnection> {
  const rejected = failure.code === 'auth_required' ? used?.oauth : undefined;
  // One batch with the MCP Events outbox when events are on (`mcp.server.disconnected`).
  const updated = await ctx.connections.recordFailure(connection.owner, connection.id, {
    status: failure.code === 'auth_required' ? 'auth_required' : 'error',
    lastError: failure.message,
    lastErrorCode: failure.code,
    ...(rejected ? { rejectedGrantAt: rejected.obtainedAt } : {}),
  });
  return updated ?? connection;
}

/** Health-check a connection (initialize plus one tools/list page; never invokes a tool). */
export async function testUpstream(
  ctx: GatewayContext,
  connection: UpstreamConnection,
  trace?: Trace,
  /** Whose request this is, recorded on a renewal of the connection's OAuth grant it causes. */
  by?: Principal,
): Promise<
  { ok: true; connection: UpstreamConnection } | { ok: false; connection: UpstreamConnection; error: OpFailure }
> {
  // A REST connection is checked without a request (ADR 0033).
  if (connection.kind === 'rest') return testRestConnection(ctx, connection);
  let target: UpstreamTarget | undefined;
  const span = startUpstreamSpan(trace, { operation: 'test', connectionId: connection.id });
  try {
    target = await targetFor(ctx, connection, undefined, by, { trace, parent: span.span });
    if (target.credential.database) await testManagedSource(ctx, connection.owner, target.credential.database);
    const result = await testConnection({ ...target, fetch: span.instrumentFetch(target.fetch) });
    if (connection.kind === 'database') checkRunner(result);
    span.end('success');
    const updated = await ctx.connections.update(connection.owner, connection.id, {
      status: 'connected',
      lastError: null,
      negotiatedVersion: result.negotiatedVersion,
      serverInfo: result.serverInfo ? { ...result.serverInfo } : null,
    });
    // The upstream answers again, so earlier refresh failures no longer hold the scheduler back.
    await resetRefreshFailures(ctx.db, connection.owner, connection.id);
    return { ok: true, connection: updated ?? connection };
  } catch (error) {
    const failure = describeFailure(error);
    span.end(failure.code);
    if (isRenewalBusy(failure)) return { ok: false, connection, error: failure };
    return { ok: false, connection: await recordFailure(ctx, connection, failure, target?.credential), error: failure };
  }
}

export interface RefreshOptions extends CallOptions {
  /** The scheduler's lease on this connection, released by the same bookkeeping write. */
  leaseUntil?: number;
  /** Fingerprints of a REST connection's operations this refresh approves (ADR 0056). */
  approves?: ReadonlyMap<string, string>;
  /**
   * Most upstream HTTP requests this refresh may make (the scheduled run's per-connection budget),
   * plus one for each optional catalog list the upstream advertises (`prompts/list`,
   * `resources/list` and `resources/templates/list`, so at most 3 more). Set, it also refuses redirects and skips re-sealing an old-key credential. An `oauth` grant
   * that is expired or about to expire is still renewed first, outside this allowance: one token
   * request to the grant's token endpoint (redirects refused) and the write that stores the
   * renewed grant. A renewal refused for good moves the connection to `auth_required`. A refresh that fails
   * because a request was refused fails with `budget_exceeded`: the connection's status is left
   * alone, since the upstream itself did not fail, and the reason is shown as its `lastError`.
   */
  maxRequests?: number;
  /**
   * Cap on every byte the upstream sends during the refresh (the scheduled run's). Past it the
   * refresh fails with `too_large` and, like `budget_exceeded`, leaves the connection's status
   * alone and shows the reason as its `lastError`.
   */
  maxResponseBytes?: number;
  /** The request's trace, when telemetry is on; the refresh records one upstream span in it. */
  trace?: Trace;
  /** Whose request this is, recorded on a renewal of the connection's OAuth grant it causes. */
  renewedBy?: Principal;
}

/**
 * Read every upstream tool, and the first page of the upstream's prompts, resources and resource
 * templates when it offers them, and replace the connection's catalog atomically (a resource or
 * prompt list that could not be read keeps its stored rows). `options.timeoutMs`
 * bounds connect plus listing (the scheduled refresh passes its per-connection budget).
 *
 * Success clears the stored stale mark (unless a newer one arrived meanwhile) and the failure
 * count; failure sets the mark and counts the failure, so the scheduled refresh retries the
 * connection with backoff instead of waiting for the age limit. A refresh stopped by `renewal_busy`
 * records nothing and leaves a scheduler lease for its caller to release.
 */
export async function refreshConnection(
  ctx: GatewayContext,
  connection: UpstreamConnection,
  options: RefreshOptions = {},
): Promise<RefreshOutcome> {
  const { leaseUntil, approves, maxRequests, trace, renewedBy, ...callOptions } = options;
  // A REST connection's catalog is built from its stored operations, with no request (ADR 0033).
  if (connection.kind === 'rest') {
    return refreshRestConnection(ctx, connection, {
      ...(leaseUntil === undefined ? {} : { leaseUntil }),
      ...(approves ? { approves } : {}),
    });
  }
  const budget = maxRequests === undefined ? undefined : requestBudget(maxRequests);
  const startedAt = ctx.now();
  let outcome: RefreshOutcome;
  let target: UpstreamTarget | undefined;
  const span = startUpstreamSpan(trace, { operation: 'refresh', connectionId: connection.id });
  try {
    target = await targetFor(ctx, connection, budget, renewedBy, { trace, parent: span.span });
    const listed = await listAllTools(
      { ...target, fetch: span.instrumentFetch(target.fetch) },
      {
        ...callOptions,
        // The allowance never refills, so a refused resume of the refresh's own response stream
        // would leave it waiting out its deadline. Only a certain one ends it: a refused background
        // reconnect must never replace the upstream's real error (an `auth_required` would become a
        // `budget_exceeded` that keeps the connection's status), so an unsure resume, whose id the
        // standalone stream also ended with, waits for the bounded refresh deadline instead.
        ...(budget
          ? {
              resumeFailureIsFinal: (error: unknown) => budget.caused(error),
              resumeFailureScope: 'certain-own' as const,
            }
          : {}),
        catalogLists: { maxItems: MAX_CATALOG_ITEMS_PER_LIST, beforeLists: (count) => budget?.allow(count) },
      },
    );
    if (connection.kind === 'database') checkRunner(listed);
    // Connection monitoring: an unreadable tool list fails the refresh instead of emptying the catalog.
    if (ctx.config.gatewayMonitoringEnabled) assertReadableToolList(listed.tools);
    const items = await catalogItemStatements(
      ctx.db,
      connection.owner,
      connection.id,
      listed,
      ctx.now(),
      credentialSecrets(target.credential),
      // New content waits for approval unless the owner opted this connection in and the deployment
      // does not require approval of every new upstream definition.
      { requireApproval: ctx.config.upstreamRequireToolApproval || !connection.autoApproveContent },
    );
    const summary = await ctx.catalog.refresh(connection.owner, connection.id, listed.tools, {
      requireApprovalForNewTools: connection.kind === 'database' || ctx.config.upstreamRequireToolApproval,
      alsoRun: items,
      // An account in automatic mode keeps an approved tool running through a compatible change (ADR 0054).
      ...(connection.kind === 'database' || ctx.config.upstreamRequireToolApproval
        ? {}
        : {
            keepCompatible: {
              read: accountValue(connection.owner),
              allowed: (value) => accountIsAutomatic(connection.owner, value, ctx.config.permissionPreset, ctx.now()),
            },
          }),
      // Upstream MCP Apps view links (ADR 0026): the instance flag and the owner's opt-in for this connection.
      views: federationLive(ctx.config) && connection.appsFederation,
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
    // A scheduled limit, not the upstream, stopped the refresh: keep the status, show the reason.
    const limit = budget?.caused(error)
      ? BUDGET_EXCEEDED
      : callOptions.maxResponseBytes !== undefined && exceededResponseCap(error)
        ? SCHEDULED_TOO_LARGE
        : undefined;
    if (limit) {
      const updated = await ctx.connections.update(connection.owner, connection.id, {
        lastError: limit.message,
        lastErrorCode: limit.code,
      });
      outcome = { ok: false, connection: updated ?? connection, error: limit };
    } else {
      const failure = describeFailure(error);
      // Another runtime is renewing the grant: nothing is recorded, not even the refresh attempt,
      // so the connection keeps its status and backoff. A scheduled caller releases its own lease.
      if (isRenewalBusy(failure)) {
        span.end(failure.code);
        return { ok: false, connection, error: failure };
      }
      outcome = {
        ok: false,
        connection: await recordFailure(ctx, connection, failure, target?.credential),
        error: failure,
      };
    }
  }
  span.end(outcome.ok ? 'success' : outcome.error.code);
  // The catalog is already replaced (or the failure recorded), so a failed bookkeeping write is
  // logged and the outcome still returned: the caller audits it, and at worst the stale mark is
  // out of date and a scheduler lease expires on its own instead of being released.
  try {
    await settleCatalogRefresh(ctx.db, connection.owner, connection.id, { ok: outcome.ok, startedAt, leaseUntil });
  } catch (error) {
    logFailure('gateway.catalog', 'refresh_bookkeeping_failed', error, { connectionId: connection.id });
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
          kept: outcome.summary.kept,
          quarantined: outcome.summary.quarantined,
        }
      : { trigger, code: outcome.error.code },
  });
}

/** The grant an `oauth` connection holds, without refreshing it; null when it has none or it is unreadable. */
export async function currentGrant(gateway: GatewayContext, owner: string, id: string): Promise<OAuthGrant | null> {
  try {
    return (await gateway.connections.peekCredential(owner, id))?.oauth ?? null;
  } catch {
    // An unreadable credential (for example a retired key) cannot be revoked; deletion still proceeds.
    return null;
  }
}

/**
 * Revoke the connection's current OAuth grant at its authorization server (RFC 7009), best effort.
 * Returns null when the connection holds no grant, else whether the server confirmed revocation.
 */
export async function revokeConnectionGrant(
  gateway: GatewayContext,
  owner: string,
  id: string,
): Promise<boolean | null> {
  const grant = await currentGrant(gateway, owner, id);
  return grant ? gateway.oauth.revoke(grant) : null;
}
