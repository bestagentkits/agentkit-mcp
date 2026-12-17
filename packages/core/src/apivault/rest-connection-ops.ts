import type { RefreshSummary } from '../catalog/catalog-store.js';
import { resetRefreshFailures, settleCatalogRefresh } from '../catalog/refresh-state.js';
import type { GatewayContext } from '../modules/gateway/context.js';
import { assertPublicDestination } from '../net/destination-policy.js';
import { SafeFetchError } from '../net/errors.js';
import { logFailure } from '../observability/log-line.js';
import type { UpstreamConnection } from '../upstream/connection-model.js';
import type { RestEnvironment } from './model.js';
import { restCatalog } from './rest-catalog.js';
import {
  connectionSecretRef,
  createApiVaultStore,
  environmentCredentialBinding,
  environmentSecretRef,
} from './store.js';

/**
 * Whether the secret the environment's reference names is stored and opens: the connection's own
 * credential, or the environment's own slot (ADR 0034). Any other reference has none.
 */
async function hasSecret(
  ctx: GatewayContext,
  store: ReturnType<typeof createApiVaultStore>,
  connection: UpstreamConnection,
  environment: RestEnvironment,
): Promise<boolean> {
  if (environment.secretRef === connectionSecretRef(connection.id)) {
    return (await ctx.connections.peekCredential(connection.owner, connection.id)) !== null;
  }
  if (environment.secretRef !== environmentSecretRef(environment.id)) return false;
  const sealed = await store.environmentCredential(connection.owner, connection.id, environment.id);
  if (!sealed) return false;
  await ctx.vault.decrypt(sealed, environmentCredentialBinding(connection.owner, connection.id, environment.id));
  return true;
}

/** A gateway-written, credential-free failure (the shape `upstream-ops` reports). */
interface Failure {
  code: string;
  message: string;
}

export const API_VAULT_DISABLED: Failure = {
  code: 'api_vault_disabled',
  message: 'REST connections are turned off on this gateway (API_VAULT_ENABLED)',
};

/**
 * The health check of a `rest` connection (ADR 0033). It sends nothing: a REST API has no
 * side-effect-free request the gateway could choose for it. It checks what a call would need: the
 * instance flag, an active environment whose base URL is an allowed destination now (DNS included),
 * and a readable credential. Success marks the connection `connected`; a failure is recorded like an
 * upstream failure, except a turned-off flag, which changes nothing.
 */
export async function testRestConnection(
  ctx: GatewayContext,
  connection: UpstreamConnection,
): Promise<
  { ok: true; connection: UpstreamConnection } | { ok: false; connection: UpstreamConnection; error: Failure }
> {
  if (!ctx.config.apiVaultEnabled) return { ok: false, connection, error: API_VAULT_DISABLED };
  const failure = await restReadiness(ctx, connection);
  if (failure) {
    const updated = await ctx.connections.recordFailure(connection.owner, connection.id, {
      status: failure.code === 'auth_required' ? 'auth_required' : 'error',
      lastError: failure.message,
      lastErrorCode: failure.code,
    });
    return { ok: false, connection: updated ?? connection, error: failure };
  }
  const updated = await ctx.connections.update(connection.owner, connection.id, {
    status: 'connected',
    lastError: null,
  });
  await resetRefreshFailures(ctx.db, connection.owner, connection.id);
  return { ok: true, connection: updated ?? connection };
}

async function restReadiness(ctx: GatewayContext, connection: UpstreamConnection): Promise<Failure | null> {
  const store = createApiVaultStore(ctx.db, ctx.now);
  const environment = await store.activeEnvironment(connection.owner, connection.id);
  if (!environment) return { code: 'no_environment', message: 'The REST connection has no active environment' };
  try {
    await assertPublicDestination(environment.baseUrl, ctx.destinationPolicy);
  } catch (error) {
    if (error instanceof SafeFetchError) {
      return { code: 'blocked_destination', message: `Upstream destination refused (${error.code}): ${error.message}` };
    }
    throw error;
  }
  try {
    if (!(await hasSecret(ctx, store, connection, environment))) {
      return { code: 'auth_required', message: 'The active environment has no stored credential; set one' };
    }
  } catch (error) {
    logFailure('gateway.apivault', 'credential_unreadable', error, { connectionId: connection.id });
    return { code: 'auth_required', message: 'The stored credential cannot be read; set it again' };
  }
  return null;
}

/**
 * Rebuild a `rest` connection's catalog from its stored operations and active environment, with no
 * network request: the same `catalog.refresh` an MCP listing goes through, so a new operation
 * follows the instance's approval rule, an edited one (or any operation after its environment's base
 * URL, variables, credential placement or secret reference changed) is quarantined until a manager
 * approves its new fingerprint, and a deleted one turns `stale`. The connection is marked
 * `connected` and the refresh settled like an MCP refresh. With the flag off nothing changes.
 */
export async function refreshRestConnection(
  ctx: GatewayContext,
  connection: UpstreamConnection,
  options: { leaseUntil?: number } = {},
): Promise<
  | { ok: true; connection: UpstreamConnection; summary: RefreshSummary }
  | { ok: false; connection: UpstreamConnection; error: Failure }
> {
  if (!ctx.config.apiVaultEnabled) return { ok: false, connection, error: API_VAULT_DISABLED };
  const startedAt = ctx.now();
  const store = createApiVaultStore(ctx.db, ctx.now);
  const [operations, environment] = await Promise.all([
    store.listOperations(connection.owner, connection.id),
    store.activeEnvironment(connection.owner, connection.id),
  ]);
  const { tools, bindings } = restCatalog(operations, environment);
  const summary = await ctx.catalog.refresh(connection.owner, connection.id, tools, {
    requireApprovalForNewTools: ctx.config.upstreamRequireToolApproval,
    bindings,
  });
  const updated = await ctx.connections.update(connection.owner, connection.id, {
    status: 'connected',
    lastError: null,
    lastRefreshedAt: ctx.now(),
  });
  try {
    await settleCatalogRefresh(ctx.db, connection.owner, connection.id, {
      ok: true,
      startedAt,
      leaseUntil: options.leaseUntil,
    });
  } catch (error) {
    logFailure('gateway.catalog', 'refresh_bookkeeping_failed', error, { connectionId: connection.id });
  }
  return { ok: true, connection: updated ?? connection, summary };
}
