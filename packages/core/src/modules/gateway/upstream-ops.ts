import type { Principal } from '../../auth/verifier.js';
import type { RefreshSummary } from '../../catalog/index.js';
import type { UpstreamConnection } from '../../upstream/connection-model.js';
import { describeCredential } from '../../upstream/credential.js';
import { listAllTools, testConnection, type UpstreamTarget } from '../../upstream/upstream-client.js';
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
export async function targetFor(ctx: GatewayContext, connection: UpstreamConnection): Promise<UpstreamTarget> {
  const credential = await ctx.connections.getCredential(connection.owner, connection.id);
  if (!credential) throw new UpstreamError('auth_required', 'The connection has no stored credential; set one');
  return { url: connection.url, credential, fetch: ctx.upstreamFetch(describeCredential(credential).headerNames) };
}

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

/** Read every upstream tool and replace the connection's catalog atomically. */
export async function refreshConnection(ctx: GatewayContext, connection: UpstreamConnection): Promise<RefreshOutcome> {
  try {
    const listed = await listAllTools(await targetFor(ctx, connection));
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
    return { ok: true, connection: updated ?? connection, summary };
  } catch (error) {
    const failure = describeFailure(error);
    return { ok: false, connection: await recordFailure(ctx, connection, failure), error: failure };
  }
}

/** Audit a refresh outcome without credentials or tool content. */
export async function auditRefresh(ctx: GatewayContext, principal: Principal, outcome: RefreshOutcome): Promise<void> {
  await ctx.audit.record(principal, {
    action: 'gateway.connection.refresh',
    outcome: outcome.ok ? 'success' : 'error',
    target: outcome.connection.id,
    detail: outcome.ok
      ? { total: outcome.summary.total, changed: outcome.summary.changed, quarantined: outcome.summary.quarantined }
      : { code: outcome.error.code },
  });
}
