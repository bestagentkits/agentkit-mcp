import * as z from 'zod/v4';
import {
  type CredentialRequest,
  type CredentialRequestType,
  cleanReason,
  createCredentialRequestStore,
} from '../../apivault/credential-requests.js';
import {
  type DeviceEnvironmentSecret,
  type DeviceRoute,
  type RouteInput,
  secretFits,
} from '../../apivault/device/device-model.js';
import { createDeviceStore } from '../../apivault/device/device-store.js';
import { holdsOwnKey, keyElsewhere } from '../../apivault/key-host.js';
import type { RestEnvironment } from '../../apivault/model.js';
import { createApiVaultStore } from '../../apivault/store.js';
import { recordWithChange } from '../../audit/audit.js';
import type { Principal } from '../../auth/principal.js';
import type { GatewayContext } from './context.js';

/**
 * The credential request service (ADR 0048), shared by the `api_credential_request` MCP tool and
 * the management routes the console page uses. It never receives, stores or answers a secret: the
 * request records what is asked, and the owner's fulfillment goes through the routes that already
 * seal a credential or set a device route, with their own checks.
 */

/** The console path where the owner fulfills or declines a request; every `url` is this path plus the id. */
export const CREDENTIAL_REQUEST_PATH = '/console/api-vault/credential-requests';

/** The page where the owner answers `requestId`, under this gateway's public origin. */
export function credentialRequestUrl(ctx: GatewayContext, requestId: string): string {
  return `${new URL(ctx.config.resourceUrl).origin}${CREDENTIAL_REQUEST_PATH}/${encodeURIComponent(requestId)}`;
}

/** A refusal of the service: an error code, an HTTP status and a message, never a secret. */
export interface CredentialRequestRefusal {
  ok: false;
  status: 400 | 403 | 404 | 409;
  error: string;
  message: string;
}

const refusal = (
  status: CredentialRequestRefusal['status'],
  error: string,
  message: string,
): CredentialRequestRefusal => ({ ok: false, status, error, message });

const HEADER_TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,64}$/;

export const CredentialRequestView = z
  .object({
    id: z.string(),
    status: z.enum(['pending', 'fulfilled', 'declined', 'expired']),
    fulfillment: z
      .enum(['sealed', 'vault_reference'])
      .nullable()
      .describe('`sealed`: the owner typed a credential the gateway sealed; `vault_reference`: an AK Vault reference'),
    collection: z.object({ id: z.string(), name: z.string() }),
    environment: z.object({
      id: z.string(),
      name: z.string(),
      baseUrl: z.string().describe('Where the credential will be sent'),
      hasCredential: z.boolean().describe('Whether the environment can send a credential now'),
    }),
    runtime: z.enum(['cloud', 'device']).describe('`device`: the secret stays on the device, as an AK Vault reference'),
    credentialType: z.enum(['bearer', 'basic', 'api_key']).nullable(),
    header: z.string().nullable(),
    reason: z.string().nullable().describe("The requesting agent's own words: untrusted text"),
    requestedBy: z.string().describe('The OAuth client that asked'),
    url: z.string().nullable().describe('The console page where the owner answers; null once the request is closed'),
    createdAt: z.string(),
    expiresAt: z.string(),
    decidedAt: z.string().nullable(),
  })
  .meta({ id: 'CredentialRequestView' });
export type CredentialRequestView = z.infer<typeof CredentialRequestView>;

export const CredentialRequestEnvelope = z
  .object({ request: CredentialRequestView })
  .meta({ id: 'CredentialRequestEnvelope' });

export const CredentialRequestFulfillResult = z
  .object({ request: CredentialRequestView })
  .meta({ id: 'CredentialRequestFulfillResult' });

/** Whether an environment can send a credential now: its own slot, the connection's, or a device reference. */
export function canSend(
  environment: RestEnvironment,
  connectionHasCredential: boolean,
  route: DeviceRoute | null,
): boolean {
  if (route) {
    const secret = route.environments[environment.id];
    return secret !== undefined && secret.secretRef !== null && secretFits(secret, environment);
  }
  if (environment.secretRef.startsWith('environment:')) return holdsOwnKey(environment);
  return connectionHasCredential && !keyElsewhere(environment);
}

/** The request as its owner and its requester see it, or null when its collection or environment is gone. */
export async function credentialRequestView(
  ctx: GatewayContext,
  owner: string,
  request: CredentialRequest,
): Promise<CredentialRequestView | null> {
  const connection = await ctx.connections.get(owner, request.connectionId);
  if (connection?.kind !== 'rest') return null;
  const environment = await createApiVaultStore(ctx.db, ctx.now).getEnvironment(
    owner,
    request.connectionId,
    request.environmentId,
  );
  if (!environment) return null;
  const route = await createDeviceStore(ctx.db).getRoute(owner, request.connectionId);
  return {
    id: request.id,
    status: request.status,
    fulfillment: request.fulfillment,
    collection: { id: connection.id, name: connection.name },
    environment: {
      id: environment.id,
      name: environment.name,
      baseUrl: environment.baseUrl,
      hasCredential: canSend(environment, connection.authType !== 'none', route),
    },
    runtime: route ? 'device' : 'cloud',
    credentialType: request.credentialType,
    header: request.header,
    reason: request.reason,
    requestedBy: request.clientId,
    url: request.status === 'pending' ? credentialRequestUrl(ctx, request.id) : null,
    createdAt: request.createdAt,
    expiresAt: request.expiresAt,
    decidedAt: request.decidedAt,
  };
}

export interface CredentialRequestInput {
  /** Collection id or name. */
  collection: string;
  /** Environment id or name; the active environment when omitted. */
  environment?: string;
  credentialType?: CredentialRequestType;
  header?: string;
  reason?: string;
}

/**
 * Record `principal`'s request for a credential of one of its owner's collection environments, with
 * its audit record in the same batch. A person or an agent acting for one may ask; a service or
 * enterprise principal has no person to answer it.
 */
export async function createCredentialRequest(
  ctx: GatewayContext,
  principal: Principal,
  input: CredentialRequestInput,
): Promise<{ ok: true; request: CredentialRequestView } | CredentialRequestRefusal> {
  if (principal.kind !== 'user' && principal.kind !== 'delegated') {
    return refusal(403, 'principal_not_allowed', 'Only a person, or an agent acting for one, can ask for a credential');
  }
  const owner = principal.subject;
  const connection =
    (await ctx.connections.get(owner, input.collection)) ?? (await ctx.connections.getByName(owner, input.collection));
  if (!connection) return refusal(404, 'not_found', 'No such collection');
  if (connection.kind !== 'rest') {
    return refusal(
      409,
      'not_rest_connection',
      'This connection is an MCP server; credentials are asked for collections',
    );
  }
  const environments = await createApiVaultStore(ctx.db, ctx.now).listEnvironments(owner, connection.id);
  const environment =
    input.environment === undefined
      ? environments.find((candidate) => candidate.active)
      : (environments.find((candidate) => candidate.id === input.environment) ??
        environments.find((candidate) => candidate.name === input.environment));
  if (!environment) return refusal(404, 'environment_not_found', 'No such environment in this collection');
  if (input.header !== undefined && (input.credentialType !== 'api_key' || !HEADER_TOKEN.test(input.header))) {
    return refusal(400, 'invalid_request', 'header names the header of an `api_key` credential (a header token)');
  }
  const store = createCredentialRequestStore(ctx.db, ctx.now);
  const reason = cleanReason(input.reason);
  const created = store.create(owner, {
    connectionId: connection.id,
    environmentId: environment.id,
    clientId: principal.clientId,
    credentialType: input.credentialType ?? null,
    header: input.header ?? null,
    reason,
  });
  const results = await recordWithChange(ctx.db, ctx.audit, principal, {
    statements: created.statements,
    event: {
      action: 'gateway.api_vault.credential_request.create',
      outcome: 'success',
      target: connection.id,
      detail: {
        requestId: created.id,
        environment: environment.id,
        credentialType: input.credentialType ?? null,
        reason: reason !== null,
      },
    },
    guard: {
      sql: 'EXISTS (SELECT 1 FROM api_credential_requests WHERE owner = ? AND id = ?)',
      params: [owner, created.id],
    },
    applied: (batch) => store.inserted(batch),
  });
  const request = await store.get(owner, created.id);
  if (!request || !store.inserted(results.slice(0, created.statements.length))) {
    return refusal(
      409,
      'too_many_requests_open',
      'Too many credential requests are waiting for the owner; follow or wait for the open ones first',
    );
  }
  const view = await credentialRequestView(ctx, owner, request);
  if (!view) return refusal(404, 'not_found', 'No such collection');
  return { ok: true, request: view };
}

/** One of the owner's requests as a view, or a refusal when it (or its collection) is not there. */
export async function readCredentialRequest(
  ctx: GatewayContext,
  owner: string,
  id: string,
): Promise<{ ok: true; request: CredentialRequestView } | CredentialRequestRefusal> {
  const request = await createCredentialRequestStore(ctx.db, ctx.now).get(owner, id);
  const view = request ? await credentialRequestView(ctx, owner, request) : null;
  return view ? { ok: true, request: view } : refusal(404, 'not_found', 'No such credential request');
}

/** The input form of one stored device environment secret (the inverse of `devicePlacement`). */
function environmentInputOf(secret: DeviceEnvironmentSecret) {
  const { placement } = secret;
  if (placement.in === 'none') return { credential: { type: 'none' as const } };
  const secretRef = secret.secretRef ?? undefined;
  if (placement.in === 'query') return { secretRef, credential: { type: 'api_key' as const } };
  if (placement.scheme === 'raw')
    return { secretRef, credential: { type: 'api_key' as const, header: placement.name } };
  return { secretRef, credential: { type: placement.scheme } };
}

/**
 * The route input that keeps `route` as it is but for one environment, which now resolves
 * `secretRef` with the given credential shape. Environments are keyed by name, as the route input
 * takes them; an environment of the route that no longer exists is left out (the route PUT would
 * refuse it anyway). Each entry names the base URL it was checked for, `shownBaseUrl` for the
 * answered one, so the route PUT refuses the whole input when any of them went to another host since.
 */
export function routeInputWithReference(
  route: DeviceRoute,
  environments: readonly Pick<RestEnvironment, 'id' | 'name' | 'baseUrl' | 'credentialQuery'>[],
  environmentId: string,
  entry: { secretRef: string; credential: { type: 'bearer' | 'basic' | 'api_key'; header?: string } },
  shownBaseUrl?: string,
): Extract<RouteInput, { runtime: 'device' }> | { stale: string[] } {
  const byId = new Map(environments.map((environment) => [environment.id, environment]));
  const inputs: Record<string, (ReturnType<typeof environmentInputOf> | typeof entry) & { baseUrl: string }> = {};
  const stale: string[] = [];
  for (const [id, secret] of Object.entries(route.environments)) {
    const environment = byId.get(id);
    if (environment === undefined || id === environmentId) continue;
    // Rebuilding an entry that no longer fits its environment would silently re-point that
    // environment's secret (or fail on it): the person sets the route again instead.
    if (secretFits(secret, environment)) {
      inputs[environment.name] = { ...environmentInputOf(secret), baseUrl: environment.baseUrl };
    } else stale.push(environment.name);
  }
  if (stale.length > 0) return { stale: stale.sort() };
  const target = byId.get(environmentId);
  if (target !== undefined) inputs[target.name] = { ...entry, baseUrl: shownBaseUrl ?? target.baseUrl };
  return {
    runtime: 'device',
    deviceId: route.deviceId,
    secretScope: route.secretScope,
    ...(route.workspaceId !== null ? { workspaceId: route.workspaceId } : {}),
    ...(route.vaultId !== null ? { vaultId: route.vaultId } : {}),
    environments: inputs as Extract<RouteInput, { runtime: 'device' }>['environments'],
  };
}
