import type { CallToolResult } from '@modelcontextprotocol/server';
import { markCatalogStale } from '../../catalog/refresh-state.js';
import type { GatewayContext } from '../../modules/gateway/context.js';
import { UpstreamError } from '../../upstream/upstream-error.js';
import { type PreparedRestCall, pagingFor, refusal, selectEnvironment } from '../cloud-rest-adapter.js';
import type { ExecutionAdapter, ExecutionInput, PrepareRefusal } from '../execution-adapter.js';
import { API_VAULT_LIMITS } from '../model.js';
import { type CompiledProjection, compileProjection, isProjectionError } from '../projection.js';
import { buildRestRequest, RequestRefusal } from '../request-builder.js';
import { operationFingerprint } from '../rest-catalog.js';
import { createApiVaultStore } from '../store.js';
import { sendDeviceCall } from './device-call.js';
import { bodyDigest, type DeviceGrant } from './device-grant.js';
import {
  type ApiDevice,
  DEVICE_LIMITS,
  type DeviceEnvironmentSecret,
  type DeviceRoute,
  placementOf,
  routeBinding,
} from './device-model.js';
import { createDeviceStore } from './device-store.js';

/** What a device-routed call carries beyond a cloud call: the grant to sign, its body and route. */
export interface DeviceCallPart {
  route: DeviceRoute;
  deviceId: string;
  /** Everything the grant binds except its id, times, signing key and the device's current key. */
  grant: Omit<DeviceGrant, 'jti' | 'iat' | 'exp' | 'kid' | 'iss' | 'device'>;
  body: string | null;
}

/** Stands for the credential while the request is built; removed before anything leaves the gateway. */
const PLACEHOLDER = 'akvault-device-placeholder';

/** The refusal of a device route this gateway does not serve: nothing is sent, never by the cloud. */
export function deviceRouteDisabled(): PrepareRefusal {
  return refusal(
    'device_route_disabled',
    'This connection is routed to a device, which this gateway does not serve now; nothing was sent, and the cloud is never used instead',
    'Ask the operator to turn on API_VAULT_DEVICE_ENABLED, or a manager to route the connection to the cloud.',
  );
}

/** Whether a device counts as online: it polled within the online window. */
export function deviceOnline(device: ApiDevice, now: number): boolean {
  return device.lastSeenAt !== null && now - device.lastSeenAt <= DEVICE_LIMITS.onlineWindowMs;
}

/**
 * The device REST adapter (ADR 0041). `prepare` refuses, sending and queueing nothing, when the
 * device route is off, the device is not the owner's active device or is offline, the caller may not
 * use the route's secret scope, the environment declares no device secret, or the stored
 * definitions and route no longer give the catalog row's fingerprint; it builds the request without
 * any credential. `send` signs a single-use grant for the device's current key, queues it and waits
 * for the device's answer (see `sendDeviceCall`). There is never a cloud fallback.
 */
export function deviceRestAdapter(
  ctx: GatewayContext,
  route: DeviceRoute,
  options: { batchItem?: boolean } = {},
): ExecutionAdapter<PreparedRestCall> {
  const store = createApiVaultStore(ctx.db, ctx.now);
  const devices = createDeviceStore(ctx.db);
  return {
    runtime: 'device',

    async prepare(input: ExecutionInput) {
      const { owner, principal, connection, tool, arguments: args, controls, share } = input;
      if (!ctx.config.apiVaultEnabled) {
        return refusal('api_vault_disabled', 'REST connections are turned off on this gateway', 'Ask the operator.');
      }
      if (!ctx.config.apiVaultDeviceEnabled || !ctx.config.apiVaultDeviceGrantKey) return deviceRouteDisabled();
      // A device call waits for the device and costs more queries than a batch item may: a batch
      // charges its items' cost up front and must never stall or overrun the invocation's budget.
      if (options.batchItem) {
        return refusal(
          'device_route_unsupported',
          'A device-routed call cannot run inside api_call_batch or a Code Mode run; nothing was sent',
          'Call this tool on its own with mcp_call_tool.',
        );
      }
      // Personal secrets resolve only for the person's own calls; organization secrets only for the
      // workspace the route names. Checked before anything is read, so a refusal reveals nothing.
      const scoped = scopeRefusal(route, principal.kind, share?.workspaceId);
      if (scoped) return scoped;
      const [operation, active, device] = await Promise.all([
        store.getOperation(owner, connection.id, tool.name),
        store.activeEnvironment(owner, connection.id),
        devices.getDevice(owner, route.deviceId),
      ]);
      if (!active) {
        return refusal('no_environment', 'The REST connection has no active environment', 'Ask a manager to add one.');
      }
      const selected = await selectEnvironment(store, owner, connection.id, active, controls?.environment);
      if ('ok' in selected) return selected;
      const environment = selected;
      const stale = async () => {
        await markCatalogStale(ctx.db, owner, connection.id, ctx.now()).catch(() => undefined);
        return refusal(
          'stale_definition',
          'The operation, its environment or its route changed after this tool was catalogued, so the call was not sent',
          'A manager must refresh the connection and approve the changed tool; then inspect it again with mcp_get_tool.',
        );
      };
      if (!operation) return stale();
      if (environment.invoke === 'deny') {
        return refusal(
          'policy_denied',
          `Calls in environment "${environment.name}" are not allowed (environment_deny)`,
          'Ask a manager to change the environment, or call without selecting it.',
        );
      }
      if (device?.status !== 'active') {
        return refusal(
          'device_unavailable',
          'The device this connection is routed to is not an active device of its owner; nothing was sent',
          'Enroll and approve a device, then route the connection to it again.',
        );
      }
      if (!deviceOnline(device, ctx.now())) return deviceOffline();
      const secret: DeviceEnvironmentSecret | undefined = route.environments[environment.id];
      if (!secret) {
        return refusal(
          'device_secret_missing',
          `The device route declares no AK Vault secret for environment "${environment.name}"; nothing was sent`,
          'Ask a manager to add the environment to the route.',
        );
      }
      const current = await operationFingerprint(
        operation,
        active,
        placementOf(route.environments[active.id]),
        routeBinding(route, active.id),
      );
      if (current !== tool.fingerprint) return stale();

      let projection: CompiledProjection | undefined;
      if (controls?.projection) {
        if (operation.risk !== 'read') {
          return refusal(
            'projection_refused',
            'Only read operations take a projection; the answer of a write is returned whole',
            'Call without projection.',
          );
        }
        try {
          projection = compileProjection(controls.projection.syntax, controls.projection.expression);
        } catch (error) {
          if (!isProjectionError(error)) throw error;
          return refusal(
            error.code,
            `The projection is refused: ${error.message}`,
            'Simplify or correct the expression.',
          );
        }
      }
      const paged = pagingFor(operation, controls?.page);
      if ('ok' in paged) return paged;
      if (paged.follow > 0) {
        return refusal(
          'pagination_refused',
          'A device-routed call reads one page; following pages is not available on the device route',
          'Call without page.follow and continue with the page control the answer returns.',
        );
      }
      const placement = secret.placement;
      const stand =
        placement.in === 'none'
          ? { type: 'none' as const }
          : {
              type: 'api_key' as const,
              headers: { [placement.in === 'header' ? placement.name : 'X-Device-Credential']: PLACEHOLDER },
            };
      let built: ReturnType<typeof buildRestRequest>;
      try {
        built = buildRestRequest(operation, environment, args, stand, paged.params ?? {});
      } catch (error) {
        if (error instanceof RequestRefusal) return refusal(error.code, error.message);
        throw error;
      }
      // The credential is the device's to place: the gateway's request never carries it.
      if (placement.in === 'header') built.headers.delete(placement.name);
      if (placement.in === 'query') built.url.searchParams.delete(placement.name);
      built.credentialHeaders = [];
      const headers = [...built.headers.entries()]
        .map(([name, value]) => [name.toLowerCase(), value] as [string, string])
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      const base = new URL(environment.baseUrl);
      const fingerprint =
        environment.id === active.id
          ? tool.fingerprint
          : await operationFingerprint(
              operation,
              environment,
              placementOf(secret),
              routeBinding(route, environment.id),
            );
      const timeoutMs = operation.timeoutMs ?? API_VAULT_LIMITS.defaultTimeoutMs;
      const maxResponseBytes = Math.min(
        ctx.config.upstreamMaxResultBytes,
        share?.maxResponseBytes ?? Number.MAX_SAFE_INTEGER,
        DEVICE_LIMITS.maxResultBodyBytes,
      );
      const grant: DeviceCallPart['grant'] = {
        v: 1,
        typ: 'akgw.http-grant',
        cap: 'http.request',
        owner,
        subject: share ? share.member : principal.subject,
        connection: connection.id,
        operation: tool.name,
        fingerprint,
        environment: environment.id,
        destination: {
          origin: base.origin,
          basePath: base.pathname.replace(/\/+$/, ''),
          method: operation.method,
          pathTemplate: operation.path,
        },
        request: { url: built.url.href, headers, bodySha256: await bodyDigest(built.body) },
        argsDigest: input.argsDigest ?? '',
        credential: {
          ref: secret.secretRef,
          scope: route.secretScope,
          vault: route.vaultId,
          workspace: route.workspaceId,
          placement,
        },
        limits: { timeoutMs, maxResponseBytes },
      };
      return {
        ok: true,
        call: {
          owner,
          connectionId: connection.id,
          request: built,
          credential: { type: 'none' },
          secrets: [],
          timeoutMs,
          fingerprint,
          environment: {
            id: environment.id,
            name: environment.name,
            invoke: environment.invoke,
            active: environment.id === active.id,
            secretRef: environment.secretRef,
            updatedAt: environment.updatedAt,
          },
          principal,
          credentialQuery: environment.credentialQuery,
          credentialSource: 'owner',
          maxBytes: maxResponseBytes,
          ...(share
            ? {
                share: {
                  shareId: share.shareId,
                  workspaceId: share.workspaceId,
                  member: share.member,
                  operation: tool.name,
                },
              }
            : {}),
          ...(projection ? { projection } : {}),
          ...(operation.pagination ? { pagination: operation.pagination } : {}),
          device: { route, deviceId: route.deviceId, grant, body: built.body },
        },
      };
    },

    async send(call, options): Promise<CallToolResult> {
      if (!call.device) throw new UpstreamError('blocked_destination', 'This call is not routed to a device');
      return sendDeviceCall(ctx, call, call.device, options);
    },
  };
}

export function deviceOffline(): PrepareRefusal {
  return refusal(
    'device_offline',
    'The device this connection is routed to is offline; nothing was sent, and the cloud is never used instead',
    'Start the device runner (`ak mcp gateway device run`) on that machine, then repeat the call.',
  );
}

/**
 * The secret-scope rule of a device route (ADR 0041 §7). A `personal` route resolves the owner's
 * own AK Vault entries, so it serves only the owner's own calls as a person (or an agent acting for
 * one): never a workspace member's call of a shared collection, a service or an enterprise principal.
 * An `organization` route resolves only its shared vault, and serves the owner and the members of
 * the one workspace it names; a share in any other workspace is refused.
 */
export function scopeRefusal(
  route: DeviceRoute,
  principalKind: string,
  shareWorkspace: string | undefined,
): PrepareRefusal | null {
  if (route.secretScope === 'personal') {
    if (shareWorkspace !== undefined || (principalKind !== 'user' && principalKind !== 'delegated')) {
      return refusal(
        'secret_scope_refused',
        "This connection resolves its owner's personal AK Vault secrets on the owner's device, which serves only the owner's own calls; nothing was sent",
        'Use your own credential or device, or ask the owner to use an organization route for a shared collection.',
      );
    }
    return null;
  }
  if (shareWorkspace !== undefined && shareWorkspace !== route.workspaceId) {
    return refusal(
      'secret_scope_refused',
      "This connection's organization secrets belong to another workspace; nothing was sent",
      'Ask the owner which workspace the collection is shared with for device calls.',
    );
  }
  return null;
}
