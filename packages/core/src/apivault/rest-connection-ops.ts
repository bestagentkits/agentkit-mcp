import type { RefreshSummary } from '../catalog/catalog-store.js';
import { toolFingerprint } from '../catalog/fingerprint.js';
import { resetRefreshFailures, settleCatalogRefresh } from '../catalog/refresh-state.js';
import type { GatewayContext } from '../modules/gateway/context.js';
import { assertPublicDestination } from '../net/destination-policy.js';
import { SafeFetchError } from '../net/errors.js';
import { logFailure } from '../observability/log-line.js';
import type { UpstreamConnection } from '../upstream/connection-model.js';
import type { UpstreamCredential } from '../upstream/credential.js';
import { placementOf, routeBinding, secretFits } from './device/device-model.js';
import { createDeviceStore } from './device/device-store.js';
import { credentialFits, keyFits, missingCredential } from './key-host.js';
import type { RestEnvironment } from './model.js';
import { type CredentialPlacement, credentialPlacement, restCatalog } from './rest-catalog.js';
import {
  connectionSecretRef,
  createApiVaultStore,
  environmentCredentialBinding,
  environmentSecretRef,
} from './store.js';

/**
 * The credential the environment's secret reference names (ADR 0034): the connection's own sealed
 * credential (`connection:<id>`), or the environment's own slot (`environment:<id>`), opened under
 * the owner, connection and environment. Null when that secret is not stored, or the reference is
 * one this release cannot resolve; it never falls back to another secret. Null too when that secret
 * was entered for another host than the environment's: the host is read with the sealed secret itself,
 * so no change of the environment or the secret in between can pair a key with another host. Throws when a stored
 * secret cannot be opened. `reseal` re-encrypts a credential sealed under an old key, the
 * connection's or the environment's own (ADR 0002 §3: rotation re-seals on read), so an operator
 * can retire an old data key once every credential was used.
 */
export async function readEnvironmentCredential(
  ctx: GatewayContext,
  store: ReturnType<typeof createApiVaultStore>,
  owner: string,
  connectionId: string,
  environment: RestEnvironment,
  options: { reseal?: boolean } = {},
): Promise<UpstreamCredential | null> {
  if (environment.secretRef === connectionSecretRef(connectionId)) {
    const credential = await (options.reseal
      ? ctx.connections.getCredential(owner, connectionId, { reseal: true })
      : ctx.connections.peekCredential(owner, connectionId));
    if (!credential) return null;
    return credentialFits(credential, ctx.connections.credentialOrigins(credential), environment.baseUrl)
      ? credential
      : null;
  }
  if (environment.secretRef !== environmentSecretRef(environment.id)) return null;
  const stored = await store.environmentCredential(owner, connectionId, environment.id);
  if (!stored || !keyFits(stored.origin, environment.baseUrl)) return null;
  const { sealed } = stored;
  const binding = environmentCredentialBinding(owner, connectionId, environment.id);
  const credential = await ctx.vault.decrypt(sealed, binding);
  if (options.reseal && ctx.vault.needsRotation(sealed)) {
    // Compare-and-set on the IV that was read: a credential replaced meanwhile is left as it is.
    // Best effort: a failed re-seal leaves the old sealing, which the next read tries again.
    try {
      const resealed = await ctx.vault.encrypt(credential, binding);
      await store.resealEnvironmentCredential(owner, connectionId, environment.id, sealed.iv, resealed).run();
    } catch (error) {
      logFailure('gateway.apivault', 'credential_reseal_failed', error, { connectionId });
    }
  }
  return credential;
}

/** Whether the environment names its own slot, and nothing is stored there. */
const emptySlot = (environment: RestEnvironment) =>
  environment.secretRef === environmentSecretRef(environment.id) && !environment.hasCredential;

/** Where an environment's credential travels, for the fingerprint; null when unreadable. */
export async function activePlacement(
  ctx: GatewayContext,
  store: ReturnType<typeof createApiVaultStore>,
  connection: UpstreamConnection,
  environment: RestEnvironment | null,
): Promise<CredentialPlacement | null> {
  if (!environment) return null;
  try {
    return credentialPlacement(
      await readEnvironmentCredential(ctx, store, connection.owner, connection.id, environment),
    );
  } catch (error) {
    // Bound as "no credential": the operations stay catalogued, and every call is refused at prepare.
    logFailure('gateway.apivault', 'credential_unreadable', error, { connectionId: connection.id });
    return null;
  }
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
  const route = await createDeviceStore(ctx.db).getRoute(connection.owner, connection.id);
  if (route) {
    // The credential lives in AK Vault on the device; the gateway checks only what it can see.
    if (!ctx.config.apiVaultDeviceEnabled) {
      return {
        code: 'device_route_disabled',
        message: 'The connection is routed to a device, which this gateway does not serve now',
      };
    }
    const secret = route.environments[environment.id];
    if (!secret) {
      return {
        code: 'device_secret_missing',
        message: 'The device route declares no secret for the active environment',
      };
    }
    if (!secretFits(secret, environment)) {
      return {
        code: 'device_route_stale',
        message:
          'The active environment changed where its credential goes after the device route was set; set the route again',
      };
    }
    const device = await createDeviceStore(ctx.db).getDevice(connection.owner, route.deviceId);
    if (device?.status !== 'active') {
      return { code: 'device_unavailable', message: 'The device the connection is routed to is not active' };
    }
    return null;
  }
  try {
    if (!(await readEnvironmentCredential(ctx, store, connection.owner, connection.id, environment))) {
      return { code: 'auth_required', message: `${missingCredential(environment)}; set one for this host` };
    }
  } catch (error) {
    logFailure('gateway.apivault', 'credential_unreadable', error, { connectionId: connection.id });
    return { code: 'auth_required', message: 'The stored credential cannot be read; set it again' };
  }
  return null;
}

/** The catalog a `rest` connection's stored definitions give now (of one operation with `name`). */
async function storedCatalog(ctx: GatewayContext, connection: UpstreamConnection, name?: string) {
  const store = createApiVaultStore(ctx.db, ctx.now);
  const one = async (wanted: string) => {
    const operation = await store.getOperation(connection.owner, connection.id, wanted);
    return operation ? [operation] : [];
  };
  const [operations, environment, route] = await Promise.all([
    name === undefined ? store.listOperations(connection.owner, connection.id) : one(name),
    store.activeEnvironment(connection.owner, connection.id),
    createDeviceStore(ctx.db).getRoute(connection.owner, connection.id),
  ]);
  // A device-routed connection (ADR 0041) binds the route and the placement of the environment's
  // AK Vault secret, read whatever API_VAULT_DEVICE_ENABLED says: with the flag off its calls are
  // refused, never moved to the cloud by a rebuild.
  const placement = route
    ? placementOf(environment ? route.environments[environment.id] : undefined)
    : await activePlacement(ctx, store, connection, environment);
  const binding = route ? routeBinding(route, environment?.id ?? null) : undefined;
  return {
    ...restCatalog(operations, environment, placement, binding),
    // A stored credential that cannot be read, or was entered for another host, is bound as none; an
    // environment whose own slot is empty has none.
    showsCredential: placement !== null || (environment !== null && emptySlot(environment)),
  };
}

/**
 * The fingerprint the stored definitions give one operation now, and whether it shows the credential
 * they send; null when it is not stored.
 */
export async function currentFingerprint(
  ctx: GatewayContext,
  connection: UpstreamConnection,
  name: string,
): Promise<{ fingerprint: string; showsCredential: boolean } | null> {
  const { tools, bindings, showsCredential } = await storedCatalog(ctx, connection, name);
  const tool = tools[0];
  if (!tool) return null;
  const fingerprint = await toolFingerprint({ ...tool, view: null, binding: bindings.get(name)?.binding });
  return { fingerprint, showsCredential };
}

/**
 * Rebuild a `rest` connection's catalog from its stored operations and active environment, with no
 * network request: the same `catalog.refresh` an MCP listing goes through, except that a new
 * operation starts quarantined until a person approves it (unless `approves` names its fingerprint, ADR
 * 0056), an edited one (or any operation after its environment's base
 * URL, variables, credential placement or secret reference changed) is quarantined until a manager
 * approves its new fingerprint, and a deleted one turns `stale`. The connection is marked
 * `connected` and the refresh settled like an MCP refresh. With the flag off nothing changes.
 */
export async function refreshRestConnection(
  ctx: GatewayContext,
  connection: UpstreamConnection,
  options: { leaseUntil?: number; approves?: ReadonlyMap<string, string> } = {},
): Promise<
  | { ok: true; connection: UpstreamConnection; summary: RefreshSummary }
  | { ok: false; connection: UpstreamConnection; error: Failure }
> {
  if (!ctx.config.apiVaultEnabled) return { ok: false, connection, error: API_VAULT_DISABLED };
  const startedAt = ctx.now();
  const { tools, bindings } = await storedCatalog(ctx, connection);
  // A REST tool is its editor's own text, not an upstream's listing, so a new one always waits for a
  // person's approval of its fingerprint, whatever UPSTREAM_REQUIRE_TOOL_APPROVAL says (ADR 0033), unless
  // the write that caused this refresh settled that fingerprint itself.
  const summary = await ctx.catalog.refresh(connection.owner, connection.id, tools, {
    requireApprovalForNewTools: true,
    bindings,
    ...(options.approves ? { approves: options.approves } : {}),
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
