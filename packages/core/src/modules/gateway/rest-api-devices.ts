import type { Hono } from 'hono';
import * as z from 'zod/v4';
import {
  type ApiDevice,
  type DeviceEnvironmentSecret,
  type DeviceRoute,
  devicePlacement,
  RouteInput,
  secretFits,
} from '../../apivault/device/device-model.js';
import { createDeviceStore } from '../../apivault/device/device-store.js';
import { originOf, sameHost } from '../../apivault/key-host.js';
import type { RestEnvironment } from '../../apivault/model.js';
import { createSharingStore } from '../../apivault/sharing-store.js';
import { type ApiVaultStore, createApiVaultStore } from '../../apivault/store.js';
import { recordWithChange } from '../../audit/audit.js';
import { SCOPES } from '../../auth/scopes.js';
import { batchChanges } from '../../store/sql.js';
import { dryRunAnswer, dryRunParam } from './api-vault-dry-run.js';
import { commit, editorOf, HOST_CHANGED, rebuild, refuse, restConnection, StaleCollection } from './rest-api-vault.js';
import { type ApiContext, type ApiEnv, apiError, parseBody } from './rest-helpers.js';

/**
 * The owner's management of the API Vault device route (ADR 0041), behind the management gate
 * (`mcp:manage`; a change also needs a token without `mcp:invoke`), mounted with
 * `API_VAULT_DEVICE_ENABLED`:
 *
 * - devices: list, read, decide an enrollment (approve only with the key id the device printed, from
 *   another client than the one that enrolled it, by a person's token without `api-vault:device`),
 *   revoke, and remove a revoked device or an expired enrollment (a person, same token rule);
 * - a REST connection's route: read it, or set exactly one route (`cloud`, or one active device with
 *   its secret scope and per-environment AK Vault references). Setting it changes every fingerprint
 *   of the connection, so its operations are quarantined until another client approves them again
 *   (and returning to an earlier route needs that fresh review too, ADR 0034).
 *
 * Every change takes `?dryRun=true` (ADR 0038 §4): all checks run, nothing is written, and the answer
 * is a `DryRunResult` naming the effects.
 */

export function deviceView(device: ApiDevice, now: number) {
  return {
    id: device.id,
    name: device.name,
    status: device.status === 'pending' && device.expiresAt <= now ? 'expired' : device.status,
    keyId: device.keyId,
    createdAt: new Date(device.createdAt).toISOString(),
    ...(device.status === 'pending' ? { expiresAt: new Date(device.expiresAt).toISOString() } : {}),
    decidedAt: device.decidedAt === null ? null : new Date(device.decidedAt).toISOString(),
    revokedAt: device.revokedAt === null ? null : new Date(device.revokedAt).toISOString(),
    rotatedAt: device.rotatedAt === null ? null : new Date(device.rotatedAt).toISOString(),
    lastSeenAt: device.lastSeenAt === null ? null : new Date(device.lastSeenAt).toISOString(),
  };
}

/**
 * A route as the API shows it. `staleEnvironments` lists the environments whose credential
 * placement no longer matches the environment's `credentialQuery` (it changed after the route was
 * set): their calls are refused (`device_route_stale`) until the route is set again.
 */
export function routeView(route: DeviceRoute | null, environments?: readonly RouteEnvironment[]) {
  if (!route) return { runtime: 'cloud' as const };
  const stale = environments === undefined ? [] : staleEnvironments(route, environments);
  return {
    runtime: 'device' as const,
    deviceId: route.deviceId,
    secretScope: route.secretScope,
    workspaceId: route.workspaceId,
    vaultId: route.vaultId,
    environments: route.environments,
    ...(stale.length > 0 ? { staleEnvironments: stale } : {}),
    updatedAt: new Date(route.updatedAt).toISOString(),
  };
}

type RouteEnvironment = Pick<RestEnvironment, 'id' | 'name' | 'baseUrl' | 'credentialQuery'>;

/** The names of the environments whose stored placement or host drifted from their `credentialQuery` or base URL. */
function staleEnvironments(route: DeviceRoute, environments: readonly RouteEnvironment[]): string[] {
  return environments
    .filter((environment) => {
      const secret = route.environments[environment.id];
      return secret !== undefined && !secretFits(secret, environment);
    })
    .map((environment) => environment.name)
    .sort();
}

export const DecisionBody = z
  .object({
    approve: z.boolean(),
    keyId: z
      .string()
      .regex(/^[A-Za-z0-9_-]{43}$/)
      .optional()
      .describe('The enrollment code the device printed (its key id); required to approve'),
  })
  .strict();

export function registerDeviceRoutes(api: Hono<ApiEnv>): void {
  const devicesOf = (c: ApiContext) => createDeviceStore(c.var.gateway.db);

  api.get('/api-devices', async (c) => {
    const now = c.var.gateway.now();
    const items = await devicesOf(c).listDevices(c.var.principal.subject);
    return c.json({ items: items.map((device) => deviceView(device, now)), total: items.length });
  });

  api.get('/api-devices/:deviceId', async (c) => {
    const device = await devicesOf(c).getDevice(c.var.principal.subject, c.req.param('deviceId'));
    if (!device) return apiError(c, 404, 'not_found', 'No such device');
    return c.json({ device: deviceView(device, c.var.gateway.now()) });
  });

  api.post('/api-devices/:deviceId/decision', async (c) => {
    const action = 'gateway.api_vault.device.decide';
    const { gateway, principal } = c.var;
    const id = c.req.param('deviceId');
    const dryRun = dryRunParam(c);
    if (dryRun instanceof Response) return dryRun;
    const body = await parseBody(c, DecisionBody);
    if (!body.ok) return refuse(c, action, body, id);
    // A person decides, on a token that is not a device's, from another client than the device's.
    const personOnly = personRefusal(principal, 'Only a person decides a device enrollment');
    if (personOnly) return refuse(c, action, personOnly, id);
    const devices = devicesOf(c);
    const device = await devices.getDevice(principal.subject, id);
    const now = gateway.now();
    if (device?.status !== 'pending')
      return refuse(c, action, { status: 404, error: 'not_found', message: 'No pending enrollment with this id' }, id);
    if (device.expiresAt <= now)
      return refuse(
        c,
        action,
        {
          status: 410,
          error: 'enrollment_expired',
          message:
            'The enrollment expired; remove it (DELETE /api-devices/{id}) or let it lapse, and enroll the device again',
        },
        id,
      );
    if (device.enrollClient === principal.clientId) {
      return refuse(
        c,
        action,
        {
          status: 403,
          error: 'self_approval',
          message: 'The client that enrolled the device cannot decide it; use another client, such as the console',
        },
        id,
      );
    }
    if (dryRun && (!body.data.approve || body.data.keyId === device.keyId)) {
      return dryRunAnswer(c, {
        action,
        effects: [body.data.approve ? 'device_approved' : 'device_denied'],
        preview: {
          device: { ...deviceView(device, now), status: body.data.approve ? 'active' : 'denied' },
        },
      });
    }
    if (!body.data.approve) {
      await recordWithChange(gateway.db, gateway.audit, principal, {
        statements: [devices.deny(principal.subject, id)],
        event: { action, outcome: 'success', target: id, detail: { approve: false } },
      });
      return c.json({ device: { ...deviceView(device, now), status: 'denied' } });
    }
    if (body.data.keyId !== device.keyId) {
      return refuse(
        c,
        action,
        {
          status: 409,
          error: 'key_mismatch',
          message: 'The enrollment code does not match the key this device enrolled with; nothing was approved',
        },
        id,
      );
    }
    const [result] = await recordWithChange(gateway.db, gateway.audit, principal, {
      statements: [devices.approve(principal.subject, id, device.keyId, now)],
      guard: {
        sql: "EXISTS (SELECT 1 FROM api_devices WHERE owner = ? AND id = ? AND status = 'active' AND decided_at = ?)",
        params: [principal.subject, id, now],
      },
      event: { action, outcome: 'success', target: id, detail: { approve: true, keyId: device.keyId } },
    });
    if (batchChanges(result) !== 1)
      return refuse(
        c,
        action,
        {
          status: 409,
          error: 'version_stale',
          message: 'The enrollment changed while it was being decided; read it again',
        },
        id,
      );
    const approved = await devices.getDevice(principal.subject, id);
    return c.json({ device: deviceView(approved ?? device, now) });
  });

  api.post('/api-devices/:deviceId/revoke', async (c) => {
    const action = 'gateway.api_vault.device.revoke';
    const { gateway, principal } = c.var;
    const id = c.req.param('deviceId');
    const dryRun = dryRunParam(c);
    if (dryRun instanceof Response) return dryRun;
    const devices = devicesOf(c);
    const device = await devices.getDevice(principal.subject, id);
    if (!device) return refuse(c, action, { status: 404, error: 'not_found', message: 'No such device' }, id);
    const now = gateway.now();
    if (dryRun) {
      return dryRunAnswer(c, {
        action,
        effects: device.status === 'revoked' ? [] : ['device_revoked'],
        preview: { device: { ...deviceView(device, now), status: 'revoked' } },
      });
    }
    if (device.status === 'revoked') return c.json({ device: deviceView(device, now) });
    const results = await recordWithChange(gateway.db, gateway.audit, principal, {
      statements: devices.revoke(principal.subject, id, now),
      event: { action, outcome: 'success', target: id, detail: { by: 'owner' } },
    });
    const revoked = await devices.getDevice(principal.subject, id);
    return c.json({
      device: deviceView(revoked ?? device, now),
      endedUnsent: batchChanges(results[1]),
      endedUnknown: batchChanges(results[2]),
    });
  });

  // A revoked device or an expired enrollment is removed by a person, as a decision is made: never
  // by a device's token, so a token on a device can neither clear the owner's list nor hide a device.
  api.delete('/api-devices/:deviceId', async (c) => {
    const action = 'gateway.api_vault.device.remove';
    const { gateway, principal } = c.var;
    const id = c.req.param('deviceId');
    const dryRun = dryRunParam(c);
    if (dryRun instanceof Response) return dryRun;
    const personOnly = personRefusal(principal, 'Only a person removes a device');
    if (personOnly) return refuse(c, action, personOnly, id);
    const devices = devicesOf(c);
    const device = await devices.getDevice(principal.subject, id);
    if (!device) return refuse(c, action, { status: 404, error: 'not_found', message: 'No such device' }, id);
    const now = gateway.now();
    const expired = device.status === 'pending' && device.expiresAt <= now;
    if (device.status !== 'revoked' && !expired) {
      return refuse(
        c,
        action,
        {
          status: 409,
          error: 'device_in_use',
          message:
            device.status === 'active'
              ? 'Revoke the device before removing it'
              : 'Deny the enrollment instead; it is still waiting for a decision',
        },
        id,
      );
    }
    if (dryRun) {
      return dryRunAnswer(c, { action, effects: ['device_removed'], preview: { device: deviceView(device, now) } });
    }
    const results = await recordWithChange(gateway.db, gateway.audit, principal, {
      statements: devices.remove(principal.subject, id, now),
      event: { action, outcome: 'success', target: id, detail: { status: expired ? 'expired' : 'revoked' } },
    });
    if (batchChanges(results[2]) !== 1)
      return refuse(
        c,
        action,
        { status: 409, error: 'version_stale', message: 'The device changed meanwhile; read it again' },
        id,
      );
    return c.body(null, 204);
  });

  api.get('/connections/:id/route', async (c) => {
    const connection = await restConnection(c, 'gateway.api_vault.route.read');
    if (connection instanceof Response) return connection;
    const route = await devicesOf(c).getRoute(connection.owner, connection.id);
    const environments = route
      ? await createApiVaultStore(c.var.gateway.db, c.var.gateway.now).listEnvironments(connection.owner, connection.id)
      : [];
    return c.json({ route: routeView(route, environments) });
  });

  api.put('/connections/:id/route', async (c) => {
    const action = 'gateway.api_vault.route.set';
    const connection = await restConnection(c, action);
    if (connection instanceof Response) return connection;
    const dryRun = dryRunParam(c);
    if (dryRun instanceof Response) return dryRun;
    const body = await parseBody(c, RouteInput);
    if (!body.ok) return refuse(c, action, body, connection.id);
    const { gateway, principal } = c.var;
    const devices = devicesOf(c);
    const store: ApiVaultStore = createApiVaultStore(gateway.db, gateway.now);
    const before = await devices.getRoute(connection.owner, connection.id);
    let route: DeviceRoute | null = null;
    if (body.data.runtime === 'device') {
      const planned = await planRoute(c, body.data, connection.owner, connection.id, store);
      if ('error' in planned) return refuse(c, action, planned, connection.id);
      route = planned;
    }
    if (before === null && route === null) {
      if (dryRun) return dryRunAnswer(c, { action, effects: [], preview: { route: routeView(null) } });
      return c.json({ route: routeView(null), unchanged: true });
    }
    if (dryRun) {
      // What the commit below does: the route row, the voided approvals, and a rebuild that
      // quarantines every operation of the connection until another client approves it again.
      return dryRunAnswer(c, {
        action,
        effects: ['route_changed', 'approvals_voided', 'operations_quarantined', 'catalog_rebuilt'],
        preview: { route: routeView(route) },
      });
    }
    // The route joins every fingerprint (ADR 0041), so every approval of the connection is voided
    // and forgotten in the same batch, and this client becomes the editor: another client approves.
    try {
      await commit(
        c,
        connection,
        [
          route
            ? devices.putRoute(connection.owner, connection.id, route)
            : devices.deleteRoute(connection.owner, connection.id),
          store.voidApprovals(connection.owner, connection.id),
          ...store.markEdited(connection.owner, connection.id, editorOf(principal), ['route']),
          store.forgetEnvironmentApprovals(connection.owner, connection.id),
        ],
        {
          action,
          detail: {
            runtime: route ? 'device' : 'cloud',
            deviceId: route?.deviceId ?? null,
            secretScope: route?.secretScope ?? null,
            workspaceId: route?.workspaceId ?? null,
            environments: route ? Object.keys(route.environments).length : 0,
          },
        },
      );
    } catch (error) {
      if (error instanceof StaleCollection)
        return apiError(c, 409, 'version_stale', 'The connection changed meanwhile; read it again and retry');
      throw error;
    }
    return c.json({ route: routeView(route), ...(await rebuild(c, connection)) });
  });
}

type Planned = DeviceRoute | { status: 400 | 403 | 404 | 409; error: string; message: string };

/**
 * The refusal of a device decision or removal by anything but a person on a non-device token: a
 * service or enterprise principal (`principal_not_allowed`), or a token that also holds
 * `api-vault:device` (`separation_of_duties`), so a device's own token never approves or clears devices.
 */
function personRefusal(principal: ApiContext['var']['principal'], message: string) {
  if (principal.kind !== 'user') return { status: 403 as const, error: 'principal_not_allowed', message };
  if (principal.scopes.includes(SCOPES.apiVaultDevice)) {
    return {
      status: 403 as const,
      error: 'separation_of_duties',
      message: `${message}; a device token cannot, so use the console or another management client`,
    };
  }
  return null;
}

/**
 * Validate a device route against what is stored: the device is the owner's and active, every
 * environment it names exists (by name) with a valid AK Vault reference and placement, and an
 * organization route names a workspace the owner administers and a shared vault; a personal route
 * names neither.
 */
async function planRoute(
  c: ApiContext,
  input: Extract<RouteInput, { runtime: 'device' }>,
  owner: string,
  connectionId: string,
  store: ApiVaultStore,
): Promise<Planned> {
  const { gateway } = c.var;
  const device = await createDeviceStore(gateway.db).getDevice(owner, input.deviceId);
  if (device?.status !== 'active') {
    return { status: 409, error: 'device_unavailable', message: 'The route names no active device of yours' };
  }
  if (input.secretScope === 'personal' && (input.workspaceId !== undefined || input.vaultId !== undefined)) {
    return { status: 400, error: 'invalid_route', message: 'A personal route names no workspace or shared vault' };
  }
  if (input.secretScope === 'organization') {
    if (input.workspaceId === undefined || input.vaultId === undefined) {
      return {
        status: 400,
        error: 'invalid_route',
        message: 'An organization route names its workspace and its AK Vault shared vault',
      };
    }
    if (!gateway.config.apiVaultSharingEnabled) {
      return {
        status: 409,
        error: 'sharing_disabled',
        message: 'An organization route needs workspace sharing (API_VAULT_SHARING_ENABLED)',
      };
    }
    const member = await createSharingStore(gateway.db, gateway.now).member(input.workspaceId, owner);
    if (!member?.roles.includes('admin')) {
      return { status: 404, error: 'not_found', message: 'No workspace you administer has this id' };
    }
  }
  const environments: Record<string, DeviceEnvironmentSecret> = {};
  const stored = await store.listEnvironments(owner, connectionId);
  const entries = Object.entries(input.environments);
  if (entries.length === 0)
    return { status: 400, error: 'invalid_route', message: 'A device route names at least one environment' };
  for (const [name, entry] of entries) {
    const environment = stored.find((candidate) => candidate.name === name);
    if (!environment)
      return {
        status: 404,
        error: 'environment_not_found',
        message: `The connection has no environment named "${name}"`,
      };
    if (entry.baseUrl !== undefined && !sameHost(entry.baseUrl, environment.baseUrl)) return HOST_CHANGED;
    const placed = devicePlacement(entry, environment.credentialQuery);
    if (typeof placed === 'string')
      return { status: 400, error: 'invalid_route', message: `environments.${name}: ${placed}` };
    environments[environment.id] = { ...placed, origin: originOf(environment.baseUrl) };
  }
  return {
    runtime: 'device',
    deviceId: device.id,
    secretScope: input.secretScope,
    workspaceId: input.workspaceId ?? null,
    vaultId: input.vaultId ?? null,
    environments,
    updatedAt: gateway.now(),
  };
}
