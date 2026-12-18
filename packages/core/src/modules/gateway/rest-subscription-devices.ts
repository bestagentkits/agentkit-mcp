import { OAuthError } from '@modelcontextprotocol/server';
import { type Context, Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import * as z from 'zod/v4';
import { rateLimitKey } from '../../auth/principal.js';
import { logFailure } from '../../observability/log-line.js';
import {
  DEVICE_GRANT_ID,
  type DeviceAccessError,
  type DeviceResult,
  decideDevicePairing,
  getDeviceStatus,
  getIdentitySalt,
  listDevicePairings,
  requestDevicePairing,
  reviewDevicePairing,
  revokeDevicePairing,
  revokeOwnDeviceGrant,
  submitDeviceSnapshot,
  updateDeviceRegistration,
} from '../../subscriptions/device-grants.js';
import { MAX_SNAPSHOT_BYTES } from '../../subscriptions/snapshot.js';
import type { SubscriptionAccessContext } from '../../subscriptions/subscription-access.js';
import type { ModuleServices } from '../module.js';
import { type GatewayContext, GatewayUnavailableError } from './context.js';
import {
  type ApiEnv,
  apiError,
  auditUnavailable,
  pageParams,
  readBody,
  readCappedBytes,
  refuseIfMutationLimited,
} from './rest-helpers.js';

/** The device pairing and ingestion API, under this prefix of `/api/v1`. */
export const SUBSCRIPTION_DEVICES_PATH = '/subscriptions/devices';

/** A refusal of an unknown or inactive device grant is recorded at most once per caller and window. */
const REFUSAL_RECORD_WINDOW_MS = 60_000;

const OPAQUE = /^[A-Za-z0-9_-]{1,128}$/;
const SLUG_TEXT = /^[a-z][a-z0-9_-]{0,31}$/;

export const PairDeviceBody = z
  .object({
    deviceId: z
      .string()
      .regex(OPAQUE)
      .describe("The device's own stable, opaque id (`[A-Za-z0-9_-]`, at most 128): never a host name, user or path"),
    provider: z.string().regex(SLUG_TEXT).describe('Provider slug, as in the snapshot'),
    integration: z.string().regex(SLUG_TEXT).describe('Integration slug the device reads the provider through'),
    accountKey: z
      .string()
      .max(64)
      .nullable()
      .describe("The device's keyed digest of the provider's stable account id (`akd1_...`), or null when it has none"),
  })
  .strict();

export const DevicePairingDecisionBody = z
  .object({
    approve: z.boolean(),
    accountId: z
      .string()
      .regex(OPAQUE)
      .nullable()
      .optional()
      .describe(
        "The account to link the device's binding to; required when the device reports no stable identity and the owner already has an account of its provider (their first one is created otherwise)",
      ),
  })
  .strict();

export const DeviceRegistrationBody = z
  .object({
    integration: z.string().regex(SLUG_TEXT),
    accountKey: z.string().max(64).nullable(),
  })
  .strict();

/** The management API's variables plus the subscription access context. */
interface DevicesEnv {
  Variables: ApiEnv['Variables'] & { subscriptions: SubscriptionAccessContext };
}

/** The HTTP status and code of each refusal. */
const REFUSALS: Record<DeviceAccessError, readonly [ContentfulStatusCode, string, string]> = {
  disabled: [404, 'subscriptions_disabled', 'Subscriptions are not enabled on this instance'],
  // The device routes never call a scheduling operation; listed so the table stays total.
  scheduling_disabled: [404, 'scheduling_disabled', 'Subscription scheduling is not enabled on this instance'],
  principal_not_allowed: [
    403,
    'principal_not_allowed',
    'Only a person signed in directly may pair or report a device; sign in on the device as its owner',
  ],
  insufficient_scope: [403, 'insufficient_scope', 'The token lacks a scope this operation needs'],
  separation_of_duties: [
    403,
    'separation_of_duties',
    'Decide pairings from the console with a token that holds subscriptions:manage and no quota, subscriptions:report or mcp:invoke scope',
  ],
  self_approval: [403, 'self_approval', 'A pairing cannot be decided by the client that asked for it'],
  not_found: [404, 'not_found', 'No such device grant for this caller'],
  invalid_request: [400, 'invalid_request', 'Invalid or missing fields'],
  too_many_intents: [409, 'too_many_pairings', 'Too many undecided pairings; decide or wait for some to expire'],
  too_many_pairings: [409, 'too_many_pairings', 'Too many undecided pairings; decide or wait for some to expire'],
  expired: [409, 'expired', 'The pairing expired before it was decided; pair the device again'],
  already_decided: [409, 'already_decided', 'The pairing was already decided'],
  account_required: [
    400,
    'account_required',
    'The device reports no stable identity: choose the account to link it to (accountId)',
  ],
  account_mismatch: [409, 'account_mismatch', 'The account does not match the request'],
  provider_mismatch: [409, 'provider_mismatch', 'The account or snapshot is for another provider'],
  identity_mismatch: [
    409,
    'identity_mismatch',
    'The snapshot or account names another provider identity than the binding; update the device registration',
  ],
  device_not_linked: [
    409,
    'device_not_linked',
    'The owner unlinked this device binding; the owner can link it again on the console, or approve there the pairing that ak subscriptions connect asks for',
  ],
  conflict: [409, 'conflict', 'A concurrent change won; read the state again and retry'],
  device_grant_inactive: [
    403,
    'device_grant_inactive',
    'The device grant is not active (pending, denied, expired or revoked); pair the device again',
  ],
  rate_limited: [429, 'rate_limited', 'Submitted too soon after the previous snapshot; retry after Retry-After'],
  invalid_snapshot: [400, 'invalid_snapshot', 'The snapshot is not a valid subscriptions/v1 document'],
  snapshot_too_old: [
    422,
    'snapshot_too_old',
    'The observation is more than a day old; observe again and submit the new snapshot',
  ],
  clock_skew: [
    422,
    'clock_skew',
    'observedAt is more than 300 seconds ahead of the gateway clock (serverTime); fix the device clock',
  ],
  stale_snapshot: [409, 'stale_snapshot', 'A newer observation from this device is already stored'],
  generation_mismatch: [
    409,
    'generation_mismatch',
    'The binding changed since this snapshot was prepared; read the grant status and submit at its generation',
  ],
  source_mismatch: [
    409,
    'source_mismatch',
    'The snapshot names another source or integration than the binding; update the device registration',
  ],
};

/** The JSON answer of a refused device or decision call, with its extra facts. */
function refusal(c: Context, denied: Extract<DeviceResult<never>, { ok: false }>): Response {
  const [status, error, base] = REFUSALS[denied.error];
  if (denied.error === 'insufficient_scope' && denied.scopes) {
    c.header('WWW-Authenticate', `Bearer error="insufficient_scope", scope="${denied.scopes.join(' ')}"`);
  }
  if (denied.retryAfter !== undefined) c.header('Retry-After', String(denied.retryAfter));
  const message =
    denied.error === 'invalid_request' && denied.field
      ? `Invalid or missing fields: ${denied.field}`
      : denied.error === 'invalid_snapshot' && denied.snapshotError
        ? `${base}: ${denied.snapshotError.code} at ${denied.snapshotError.pointer || '/'}`
        : denied.error === 'insufficient_scope' && denied.scopes
          ? `This operation requires the ${denied.scopes.join(' and ')} scope`
          : base;
  return c.json(
    {
      error,
      message,
      ...(denied.retryAfter !== undefined ? { retryAfter: denied.retryAfter } : {}),
      ...(denied.generation !== undefined ? { generation: denied.generation } : {}),
      ...(denied.snapshotError ? { snapshotError: denied.snapshotError } : {}),
      ...(denied.serverTime ? { serverTime: denied.serverTime } : {}),
    },
    status,
  );
}

function answer<T>(c: Context, result: DeviceResult<T>, status: 200 | 201 = 200): Response {
  return result.ok ? c.json(result.value as Record<string, unknown>, status) : refusal(c, result);
}

/** The decoded `:id` parameter when it has a device grant id's shape, else null (answered 404). */
function grantId(c: Context): string | null {
  const id = c.req.param('id') ?? '';
  return DEVICE_GRANT_ID.test(id) ? id : null;
}

/**
 * Device pairing, snapshot ingestion and the owner's pairing decisions under
 * `/api/v1/subscriptions/devices` (#76, ADR 0027). Mounted ahead of the management API with gates
 * of their own, since the device's own token is a person's token with `subscriptions:report`, not
 * a management token: every rule is enforced by the device grant service, which repeats the
 * decoded path's grant id, owner, client and session checks on every call. With
 * `SUBSCRIPTIONS_ENABLED` off every path answers `404 subscriptions_disabled` without reading the
 * token.
 *
 * - The device (the owner's own sign-in on it, `user` with `subscriptions:report`):
 *   `GET /identity-salt` (the owner's salt its `accountKey` digest is keyed with), `POST /pairings`,
 *   `GET /grants/{id}`, `POST /grants/{id}/snapshots?generation=N`,
 *   `PUT /grants/{id}/registration`, `DELETE /grants/{id}`.
 * - The owner's trusted decision surface (the consent decider gate): `GET /pairings`,
 *   `GET /pairings/{id}`, `POST /pairings/{id}/decision`, `DELETE /pairings/{id}`.
 */
export function registerSubscriptionDeviceRoutes(
  app: Hono,
  services: ModuleServices,
  load: (services: ModuleServices) => Promise<GatewayContext>,
): void {
  const api = new Hono<DevicesEnv>();
  const prefix = `/api/v1${SUBSCRIPTION_DEVICES_PATH}`;

  if (!services.config.subscriptionsEnabled) {
    api.all('*', (c) => {
      c.header('Cache-Control', 'no-store');
      return apiError(c, 404, 'subscriptions_disabled', 'Subscriptions are not enabled on this instance');
    });
    app.route(prefix, api);
    return;
  }

  const { config } = services;
  const deciderClientIds = config.consoleOAuthClientId ? [config.consoleOAuthClientId] : [];
  const gatewayOrigins = [new URL(config.resourceUrl).origin];

  api.use('*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    let auth: Awaited<ReturnType<ModuleServices['authenticate']>>;
    try {
      auth = await services.authenticate(c.req.raw);
    } catch (error) {
      if (error instanceof OAuthError) return apiError(c, 401, 'invalid_token', 'The access token is not valid here');
      throw error;
    }
    if (auth instanceof Response) {
      const headers = new Headers(auth.headers);
      headers.set('Cache-Control', 'no-store');
      return new Response(auth.body, { status: auth.status, statusText: auth.statusText, headers });
    }
    let gateway: GatewayContext;
    try {
      gateway = await load(services);
    } catch (error) {
      if (error instanceof GatewayUnavailableError) return apiError(c, 503, 'gateway_unavailable', error.message);
      throw error;
    }
    c.set('gateway', gateway);
    c.set('principal', auth);
    c.set('subscriptions', {
      db: gateway.db,
      audit: gateway.audit,
      enabled: true,
      now: gateway.now,
      deciderClientIds,
      gatewayOrigins,
      // Running `ak subscriptions connect` on the person's own signed-in device is the decision.
      autoConnectDevices: true,
      firstRefusal: (principal, key) =>
        gateway.rateLimiter.firstInWindow(rateLimitKey(principal), `subscriptions.${key}`, REFUSAL_RECORD_WINDOW_MS),
    });
    await next();
  });

  // Changes other than snapshot submissions (paced per grant) count against `api_mutation`.
  const limited = (c: Context<DevicesEnv>) => refuseIfMutationLimited(c);

  api.get('/identity-salt', async (c) => answer(c, await getIdentitySalt(c.var.subscriptions, c.var.principal)));

  api.post('/pairings', async (c) => {
    const body = await readBody(c, PairDeviceBody);
    if (body instanceof Response) return body;
    const refused = await limited(c);
    if (refused) return refused;
    return answer(c, await requestDevicePairing(c.var.subscriptions, c.var.principal, body), 201);
  });

  api.get('/pairings', async (c) => {
    const page = pageParams(c);
    if (page instanceof Response) return page;
    const status = c.req.query('status');
    if (status !== undefined && status !== 'pending' && status !== 'active') {
      return apiError(c, 400, 'invalid_request', 'status must be pending or active');
    }
    return answer(
      c,
      await listDevicePairings(c.var.subscriptions, c.var.principal, { ...page, ...(status ? { status } : {}) }),
    );
  });

  api.get('/pairings/:id', async (c) => {
    const id = grantId(c);
    if (!id) return apiError(c, 404, 'not_found', 'No such device grant for this caller');
    return answer(c, await reviewDevicePairing(c.var.subscriptions, c.var.principal, id));
  });

  api.post('/pairings/:id/decision', async (c) => {
    const id = grantId(c);
    if (!id) return apiError(c, 404, 'not_found', 'No such device grant for this caller');
    const body = await readBody(c, DevicePairingDecisionBody);
    if (body instanceof Response) return body;
    const refused = await limited(c);
    if (refused) return refused;
    return answer(c, await decideDevicePairing(c.var.subscriptions, c.var.principal, id, body));
  });

  api.delete('/pairings/:id', async (c) => {
    const id = grantId(c);
    if (!id) return apiError(c, 404, 'not_found', 'No such device grant for this caller');
    const refused = await limited(c);
    if (refused) return refused;
    const result = await revokeDevicePairing(c.var.subscriptions, c.var.principal, id);
    return result.ok ? c.body(null, 204) : refusal(c, result);
  });

  api.get('/grants/:id', async (c) => {
    const id = grantId(c);
    if (!id) return apiError(c, 404, 'not_found', 'No such device grant for this caller');
    return answer(c, await getDeviceStatus(c.var.subscriptions, c.var.principal, id));
  });

  api.post('/grants/:id/snapshots', async (c) => {
    const id = grantId(c);
    if (!id) return apiError(c, 404, 'not_found', 'No such device grant for this caller');
    const generation = c.req.query('generation');
    if (generation === undefined || !/^[1-9]\d{0,8}$/.test(generation)) {
      return apiError(c, 400, 'invalid_request', 'Invalid or missing fields: generation');
    }
    // Refused before parsing: a declared or streamed body over the snapshot limit is never read whole.
    const bytes = await readCappedBytes(c.req.raw, MAX_SNAPSHOT_BYTES);
    if (bytes === null) {
      return apiError(c, 413, 'payload_too_large', `A snapshot is at most ${MAX_SNAPSHOT_BYTES} bytes`);
    }
    return answer(c, await submitDeviceSnapshot(c.var.subscriptions, c.var.principal, id, Number(generation), bytes));
  });

  api.put('/grants/:id/registration', async (c) => {
    const id = grantId(c);
    if (!id) return apiError(c, 404, 'not_found', 'No such device grant for this caller');
    const body = await readBody(c, DeviceRegistrationBody);
    if (body instanceof Response) return body;
    const refused = await limited(c);
    if (refused) return refused;
    return answer(c, await updateDeviceRegistration(c.var.subscriptions, c.var.principal, id, body));
  });

  api.delete('/grants/:id', async (c) => {
    const id = grantId(c);
    if (!id) return apiError(c, 404, 'not_found', 'No such device grant for this caller');
    const refused = await limited(c);
    if (refused) return refused;
    const result = await revokeOwnDeviceGrant(c.var.subscriptions, c.var.principal, id);
    return result.ok ? c.body(null, 204) : refusal(c, result);
  });

  api.notFound((c) => apiError(c, 404, 'not_found', 'No such route'));
  api.onError((error, c) => {
    const unavailable = auditUnavailable(c, error);
    if (unavailable) return unavailable;
    logFailure('gateway.subscriptions', 'api_error', error);
    return apiError(c, 500, 'internal_error', 'Internal error');
  });
  app.route(prefix, api);
}
