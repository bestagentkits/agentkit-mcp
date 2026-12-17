import { OAuthError } from '@modelcontextprotocol/server';
import { type Context, Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import * as z from 'zod/v4';
import { DEVICE_FAILURE_CODES, type DeviceResult } from '../../apivault/device/device-call.js';
import {
  fromB64url,
  keyIdOf,
  parsePublicKey,
  randomId,
  sha256B64url,
  verifyEd25519,
} from '../../apivault/device/device-crypto.js';
import { type ParsedProof, PROOF_HEADER, parseProofHeader, verifyProof } from '../../apivault/device/device-grant.js';
import { type ApiDevice, DEVICE_LIMITS, DEVICE_TIMING } from '../../apivault/device/device-model.js';
import { createDeviceStore } from '../../apivault/device/device-store.js';
import { deviceQueueKey, jobKey, sleepUnlessWoken, wake } from '../../apivault/device/device-wake.js';
import { grantPublicKeys } from '../../apivault/device/grant-key.js';
import { recordWithChange } from '../../audit/audit.js';
import { hasScope, SCOPES } from '../../auth/scopes.js';
import { batchChanges } from '../../store/sql.js';
import type { ModuleServices } from '../module.js';
import { type GatewayContext, GatewayUnavailableError } from './context.js';
import { HOUR_MS } from './limits.js';
import { consumeOwnerBudget, releaseOwnerBudget, windowRetryAfter } from './rate-limit.js';
import { type ApiEnv, apiError, readCappedBytes } from './rest-helpers.js';

/**
 * The device runtime API of the API Vault device route (ADR 0041 §5), under
 * `/api/v1/api-vault-device`: what an enrolled device calls, outbound only (the gateway never
 * connects to a device). Every route needs the person's own token on the device, a `user` principal
 * holding `api-vault:device`; every route but the key listing also needs a device proof
 * (`AK-Device-Proof`): an Ed25519 signature by the device's current key over the method, path,
 * device, key, time, a single-use nonce and the body's digest. Mounted only with
 * `API_VAULT_DEVICE_ENABLED`; otherwise every path answers `404 device_route_disabled`.
 */

export const DEVICE_RUNTIME_PATH = '/api/v1/api-vault-device';

/** Largest request body: a result's body (base64) plus headers and framing. */
const MAX_RESULT_REQUEST_BYTES = Math.ceil((DEVICE_LIMITS.maxResultBodyBytes * 4) / 3) + 64 * 1024;
const MAX_SMALL_BODY_BYTES = 8 * 1024;
const OPAQUE = /^[A-Za-z0-9_-]{1,128}$/;
/** A refused proof is recorded at most once per caller, refusal and minute. */
const REFUSAL_WINDOW_MS = 60_000;

type RuntimeContext = Context<ApiEnv>;

export const EnrollBody = z
  .object({
    name: z
      .string()
      .min(1)
      .max(DEVICE_LIMITS.maxNameChars)
      .regex(/^[\x20-\x7e]+$/),
    publicKey: z
      .string()
      .regex(/^[A-Za-z0-9_-]{43}$/)
      .describe('Raw Ed25519 public key, base64url'),
  })
  .strict();

export const RotateBody = z
  .object({
    publicKey: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    /** The new key's signature of `akdr-v1\n<deviceId>\n<oldKeyId>\n<newKeyId>`: it holds the new key. */
    newKeySignature: z.string().regex(/^[A-Za-z0-9_-]{86}$/),
  })
  .strict();

export const RefuseBody = z.object({ reason: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/) }).strict();

const HeaderValue = z
  .string()
  .max(4096)
  .regex(/^[\t\x20-\x7e]*$/);
export const ResultBody = z
  .object({
    result: z.discriminatedUnion('outcome', [
      z
        .object({
          outcome: z.literal('sent'),
          status: z.number().int().min(100).max(599),
          headers: z.record(z.string().regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,64}$/), HeaderValue),
          contentType: z
            .string()
            .max(256)
            .regex(/^[\t\x20-\x7e]*$/),
          body: z
            .string()
            .regex(/^[A-Za-z0-9_-]*$/)
            .nullable(),
        })
        .strict(),
      z.object({ outcome: z.literal('failed'), code: z.enum(DEVICE_FAILURE_CODES), sent: z.boolean() }).strict(),
    ]),
  })
  .strict();

export const ROTATE_PREFIX = 'akdr-v1';

export function registerDeviceRuntimeRoutes(
  app: Hono,
  services: ModuleServices,
  load: (services: ModuleServices) => Promise<GatewayContext>,
): void {
  const api = new Hono<ApiEnv>();
  if (!services.config.apiVaultEnabled || !services.config.apiVaultDeviceEnabled) {
    api.all('*', (c) => {
      c.header('Cache-Control', 'no-store');
      return apiError(c, 404, 'device_route_disabled', 'The API Vault device route is not enabled on this instance');
    });
    app.route(DEVICE_RUNTIME_PATH, api);
    return;
  }
  const seed = services.config.apiVaultDeviceGrantKey as string;

  api.use('*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    let auth: Awaited<ReturnType<ModuleServices['authenticate']>>;
    try {
      auth = await services.authenticate(c.req.raw);
    } catch (error) {
      if (error instanceof OAuthError) return apiError(c, 401, 'invalid_token', 'The access token is not valid here');
      throw error;
    }
    if (auth instanceof Response) return auth;
    if (auth.kind !== 'user') {
      return apiError(c, 403, 'principal_not_allowed', "Only a person's own token on the device uses the device route");
    }
    if (!hasScope(auth, SCOPES.apiVaultDevice)) {
      c.header('WWW-Authenticate', `Bearer error="insufficient_scope", scope="${SCOPES.apiVaultDevice}"`);
      return apiError(c, 403, 'insufficient_scope', `This API requires the ${SCOPES.apiVaultDevice} scope`);
    }
    try {
      c.set('gateway', await load(services));
    } catch (error) {
      if (error instanceof GatewayUnavailableError) return apiError(c, 503, 'gateway_unavailable', error.message);
      throw error;
    }
    c.set('principal', auth);
    await next();
    return undefined;
  });

  api.get('/keys', async (c) => c.json({ keys: await grantPublicKeys(seed) }));

  api.post('/enrollments', async (c) => {
    const { gateway, principal } = c.var;
    const bytes = await readCappedBytes(c.req.raw, MAX_SMALL_BODY_BYTES);
    if (bytes === null) return apiError(c, 413, 'payload_too_large', 'The body is too large');
    const body = parseJson(EnrollBody, bytes);
    if (!body) return apiError(c, 400, 'invalid_request', 'The body must be { name, publicKey }');
    const publicKey = parsePublicKey(body.publicKey);
    if (!publicKey) return apiError(c, 400, 'invalid_request', 'publicKey must be a raw Ed25519 key in base64url');
    const keyId = await keyIdOf(publicKey);
    const proof = await checkProof(c, bytes, '-', publicKey, keyId);
    if (proof) return proof;
    const now = gateway.now();
    const limited = await enrollmentBudget(c, now);
    if (limited) return limited;
    const devices = createDeviceStore(gateway.db);
    const device: ApiDevice = {
      owner: principal.subject,
      id: randomId('dev_'),
      name: body.name,
      status: 'pending',
      keyId,
      publicKey: body.publicKey,
      enrollClient: principal.clientId,
      createdAt: now,
      expiresAt: now + DEVICE_LIMITS.enrollmentTtlMs,
      decidedAt: null,
      revokedAt: null,
      rotatedAt: null,
      lastSeenAt: null,
    };
    // Expired enrollments are forgotten first, in the same batch: they never count toward the caps.
    const forget = devices.forgetExpiredEnrollments(principal.subject, now);
    const results = await recordWithChange(gateway.db, gateway.audit, principal, {
      statements: [...forget, devices.insertPending(device, now)],
      guard: {
        sql: 'EXISTS (SELECT 1 FROM api_devices WHERE owner = ? AND id = ?)',
        params: [device.owner, device.id],
      },
      event: { action: 'gateway.api_vault.device.enroll', outcome: 'success', target: device.id, detail: { keyId } },
    });
    if (batchChanges(results[forget.length]) !== 1) {
      return apiError(
        c,
        429,
        'device_limit',
        `At most ${DEVICE_LIMITS.maxDevicesPerOwner} devices in use (active or awaiting approval) and ${DEVICE_LIMITS.maxPendingPerOwner} undecided enrollments per owner; revoke a device or deny an enrollment in the console first`,
      );
    }
    return c.json(
      {
        device: {
          id: device.id,
          name: device.name,
          status: 'pending',
          keyId,
          expiresAt: new Date(device.expiresAt).toISOString(),
        },
        // The person compares this code with the one the console shows before approving (ADR 0041 §3).
        enrollmentCode: keyId,
      },
      201,
    );
  });

  api.post('/devices/:deviceId/poll', async (c) => {
    const { gateway, principal } = c.var;
    const bytes = await readCappedBytes(c.req.raw, MAX_SMALL_BODY_BYTES);
    if (bytes === null) return apiError(c, 413, 'payload_too_large', 'The body is too large');
    // A poll spends no nonce: its proof's time must move forward instead, checked by the lease below.
    const proven = await provenDevice(c, bytes, { poll: true });
    if (proven instanceof Response) return proven;
    const { device, proof } = proven;
    const requested = Number(c.req.query('waitMs') ?? DEVICE_LIMITS.maxPollWaitMs);
    const waitMs = Number.isFinite(requested) ? Math.max(0, Math.min(DEVICE_LIMITS.maxPollWaitMs, requested)) : 0;
    const devices = createDeviceStore(gateway.db);
    const now = gateway.now();
    const leaseUntil = now + Math.max(waitMs, DEVICE_TIMING.minPollIntervalMs);
    // One batch, one row written when idle: the lease (one poll at a time per device, and a bounded
    // number per owner), the proof's time and the last-seen time; plus the device's job upkeep.
    const [leased] = await gateway.db.batch([
      devices.acquirePoll(principal.subject, device.id, device.keyId, proof.ts, now, leaseUntil),
      ...devices.upkeep(principal.subject, device.id, now),
    ]);
    if (batchChanges(leased) !== 1) return pollRefusal(c, device, proof, now);
    const until = Date.now() + waitMs;
    for (let read = 0; read < DEVICE_LIMITS.maxPollReads; read += 1) {
      const job = await devices.claimNext(principal.subject, device.id, device.keyId, gateway.now());
      if (job) {
        wake(jobKey(principal.subject, job.id));
        // The lease goes back at once, so the device polls again as soon as it is done with the job.
        await devices.releasePoll(principal.subject, device.id, gateway.now()).run();
        return c.json({ jobs: [{ jobId: job.id, grant: job.grant, body: job.body }], pollAfterMs: 0 });
      }
      const left = until - Date.now();
      if (left <= 0 || read === DEVICE_LIMITS.maxPollReads - 1) break;
      const reads = DEVICE_LIMITS.maxPollReads - read - 1;
      await sleepUnlessWoken(
        deviceQueueKey(principal.subject, device.id),
        Math.max(DEVICE_TIMING.pollIntervalMs, left / reads),
        c.req.raw.signal,
      );
    }
    return c.json({ jobs: [], pollAfterMs: Math.max(0, leaseUntil - gateway.now()) });
  });

  api.post('/devices/:deviceId/jobs/:jobId/start', async (c) => {
    const { gateway, principal } = c.var;
    const bytes = await readCappedBytes(c.req.raw, MAX_SMALL_BODY_BYTES);
    if (bytes === null) return apiError(c, 413, 'payload_too_large', 'The body is too large');
    const proven = await provenDevice(c, bytes);
    if (proven instanceof Response) return proven;
    const { device } = proven;
    const jobId = c.req.param('jobId');
    const now = gateway.now();
    const devices = createDeviceStore(gateway.db);
    const [started] = await recordWithChange(gateway.db, gateway.audit, principal, {
      statements: [devices.start(principal.subject, device.id, device.keyId, jobId, now - DEVICE_TIMING.startMs, now)],
      guard: {
        sql: "EXISTS (SELECT 1 FROM api_device_jobs WHERE owner = ? AND id = ? AND status = 'started' AND started_at = ?)",
        params: [principal.subject, jobId, now],
      },
      event: {
        action: 'gateway.api_vault.device.start',
        outcome: 'success',
        target: jobId,
        detail: { deviceId: device.id },
      },
    });
    wake(jobKey(principal.subject, jobId));
    if (batchChanges(started) !== 1) {
      // Revoked, rotated, expired, cancelled, already started or never claimed: send nothing.
      return apiError(c, 409, 'grant_unavailable', 'This grant can no longer be used; do not send the request');
    }
    return c.json({ started: true });
  });

  api.post('/devices/:deviceId/jobs/:jobId/refuse', async (c) => {
    const { gateway, principal } = c.var;
    const bytes = await readCappedBytes(c.req.raw, MAX_SMALL_BODY_BYTES);
    if (bytes === null) return apiError(c, 413, 'payload_too_large', 'The body is too large');
    const proven = await provenDevice(c, bytes);
    if (proven instanceof Response) return proven;
    const { device } = proven;
    const body = parseJson(RefuseBody, bytes);
    if (!body) return apiError(c, 400, 'invalid_request', 'The body must be { reason }');
    const jobId = c.req.param('jobId');
    const devices = createDeviceStore(gateway.db);
    const [refused] = await recordWithChange(gateway.db, gateway.audit, principal, {
      statements: [devices.refuse(principal.subject, device.id, jobId, body.reason, gateway.now())],
      guard: {
        sql: "EXISTS (SELECT 1 FROM api_device_jobs WHERE owner = ? AND id = ? AND status = 'refused')",
        params: [principal.subject, jobId],
      },
      event: {
        action: 'gateway.api_vault.device.refuse',
        outcome: 'success',
        target: jobId,
        detail: { deviceId: device.id, reason: body.reason },
      },
    });
    wake(jobKey(principal.subject, jobId));
    if (batchChanges(refused) !== 1)
      return apiError(c, 409, 'grant_unavailable', 'This grant is not claimed by this device');
    return c.json({ refused: true });
  });

  api.post('/devices/:deviceId/jobs/:jobId/result', async (c) => {
    const { gateway, principal } = c.var;
    const bytes = await readCappedBytes(c.req.raw, MAX_RESULT_REQUEST_BYTES);
    if (bytes === null)
      return apiError(c, 413, 'payload_too_large', 'The result is larger than the device route accepts');
    const proven = await provenDevice(c, bytes);
    if (proven instanceof Response) return proven;
    const { device } = proven;
    const body = parseJson(ResultBody, bytes);
    if (!body) return apiError(c, 400, 'invalid_request', 'The body must be { result } in the device result shape');
    const result = body.result as DeviceResult;
    let size = 0;
    if (result.outcome === 'sent') {
      if (Object.keys(result.headers).length > DEVICE_LIMITS.maxResultHeaders) {
        return apiError(c, 400, 'invalid_request', `At most ${DEVICE_LIMITS.maxResultHeaders} headers`);
      }
      try {
        size = result.body === null ? 0 : fromB64url(result.body).byteLength;
      } catch {
        return apiError(c, 400, 'invalid_request', 'body must be unpadded base64url');
      }
      if (size > DEVICE_LIMITS.maxResultBodyBytes) {
        return apiError(c, 413, 'payload_too_large', 'The result body is larger than the device route accepts');
      }
    }
    const jobId = c.req.param('jobId');
    const devices = createDeviceStore(gateway.db);
    const [finished] = await recordWithChange(gateway.db, gateway.audit, principal, {
      statements: [devices.finish(principal.subject, device.id, jobId, JSON.stringify(result), gateway.now())],
      guard: {
        sql: "EXISTS (SELECT 1 FROM api_device_jobs WHERE owner = ? AND id = ? AND status = 'done')",
        params: [principal.subject, jobId],
      },
      event: {
        action: 'gateway.api_vault.device.result',
        outcome: 'success',
        target: jobId,
        detail: {
          deviceId: device.id,
          outcome: result.outcome,
          ...(result.outcome === 'sent'
            ? { status: result.status, bytes: size }
            : { code: result.code, sent: result.sent }),
        },
      },
    });
    wake(jobKey(principal.subject, jobId));
    if (batchChanges(finished) !== 1) {
      return apiError(
        c,
        409,
        'grant_unavailable',
        'This grant was ended (revoked, timed out or answered) before its result arrived',
      );
    }
    return c.json({ accepted: true });
  });

  api.post('/devices/:deviceId/key', async (c) => {
    const { gateway, principal } = c.var;
    const bytes = await readCappedBytes(c.req.raw, MAX_SMALL_BODY_BYTES);
    if (bytes === null) return apiError(c, 413, 'payload_too_large', 'The body is too large');
    const proven = await provenDevice(c, bytes);
    if (proven instanceof Response) return proven;
    const { device } = proven;
    const body = parseJson(RotateBody, bytes);
    const publicKey = body ? parsePublicKey(body.publicKey) : null;
    if (!body || !publicKey)
      return apiError(c, 400, 'invalid_request', 'The body must be { publicKey, newKeySignature }');
    const keyId = await keyIdOf(publicKey);
    const message = new TextEncoder().encode([ROTATE_PREFIX, device.id, device.keyId, keyId].join('\n'));
    if (keyId === device.keyId || !(await verifyEd25519(publicKey, message, fromB64url(body.newKeySignature)))) {
      return apiError(c, 400, 'invalid_key_proof', 'The new key must differ and sign the rotation statement');
    }
    const now = gateway.now();
    const devices = createDeviceStore(gateway.db);
    const [rotated] = await recordWithChange(gateway.db, gateway.audit, principal, {
      statements: devices.rotate(principal.subject, device.id, device.keyId, keyId, body.publicKey, now),
      guard: {
        sql: 'EXISTS (SELECT 1 FROM api_devices WHERE owner = ? AND id = ? AND key_id = ?)',
        params: [principal.subject, device.id, keyId],
      },
      event: {
        action: 'gateway.api_vault.device.rotate',
        outcome: 'success',
        target: device.id,
        detail: { keyId, previousKeyId: device.keyId },
      },
    });
    if (batchChanges(rotated) !== 1)
      return apiError(c, 409, 'version_stale', 'The device changed meanwhile; read it again');
    return c.json({ device: { id: device.id, status: 'active', keyId } });
  });

  api.post('/devices/:deviceId/revoke', async (c) => {
    const { gateway, principal } = c.var;
    const bytes = await readCappedBytes(c.req.raw, MAX_SMALL_BODY_BYTES);
    if (bytes === null) return apiError(c, 413, 'payload_too_large', 'The body is too large');
    const proven = await provenDevice(c, bytes, { allowPending: true });
    if (proven instanceof Response) return proven;
    const { device } = proven;
    await recordWithChange(gateway.db, gateway.audit, principal, {
      statements: createDeviceStore(gateway.db).revoke(principal.subject, device.id, gateway.now()),
      event: {
        action: 'gateway.api_vault.device.revoke',
        outcome: 'success',
        target: device.id,
        detail: { by: 'device' },
      },
    });
    return c.json({ device: { id: device.id, status: 'revoked' } });
  });

  api.notFound((c) => apiError(c, 404, 'not_found', 'No such route'));
  app.route(DEVICE_RUNTIME_PATH, api);
}

function parseJson<T extends z.ZodType>(schema: T, bytes: Uint8Array): z.infer<T> | null {
  try {
    const parsed = schema.safeParse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** The refusal of a device request, recorded at most once per caller, code and minute. */
async function deny(c: RuntimeContext, status: ContentfulStatusCode, code: string, message: string, target: string) {
  const { gateway, principal } = c.var;
  if (
    await gateway.rateLimiter
      .firstInWindow(principal.subject, `api-device.${code}`, REFUSAL_WINDOW_MS)
      .catch(() => false)
  ) {
    await gateway.audit.record(principal, {
      action: 'gateway.api_vault.device.proof',
      outcome: 'denied',
      target,
      detail: { reason: code },
    });
  }
  return apiError(c, status, code, message);
}

/**
 * Check the proof header against `publicKey` (the device's current key, or for an enrollment the
 * key being enrolled): the key id named, the time within the skew window, the signature. The nonce
 * is remembered by the caller once the device is known.
 */
async function checkProof(
  c: RuntimeContext,
  bytes: Uint8Array,
  deviceId: string,
  publicKey: Uint8Array,
  keyId: string,
): Promise<Response | null> {
  const proof = parseProofHeader(c.req.header(PROOF_HEADER) ?? null);
  const target = deviceId === '-' ? 'enrollment' : deviceId;
  if (!proof)
    return deny(c, 401, 'device_proof_required', `Send an ${PROOF_HEADER} header signed by the device key`, target);
  if (proof.kid !== keyId)
    return deny(c, 401, 'device_key_unknown', 'The proof is signed by a key this device does not hold now', target);
  if (Math.abs(proof.ts - c.var.gateway.now()) > DEVICE_LIMITS.proofSkewMs) {
    return deny(
      c,
      401,
      'clock_skew',
      "The proof's time is too far from the gateway's; correct the device clock",
      target,
    );
  }
  const url = new URL(c.req.url);
  const ok = await verifyProof(
    publicKey,
    {
      method: c.req.method,
      path: `${url.pathname}${url.search}`,
      deviceId,
      keyId,
      ts: proof.ts,
      nonce: proof.nonce,
      bodySha256: await sha256B64url(bytes),
    },
    proof.sig,
  );
  if (!ok) return deny(c, 401, 'device_proof_invalid', 'The device proof does not verify', target);
  if (
    !(await createDeviceStore(c.var.gateway.db).acceptProof(
      c.var.principal.subject,
      deviceId,
      proof.nonce,
      c.var.gateway.now(),
      false,
    ))
  ) {
    return deny(c, 401, 'device_proof_replayed', 'This proof was used already', target);
  }
  return null;
}

/**
 * The device named by the path, proven by its current key: the token's subject owns it, it is
 * active (`pending` only where allowed), and the proof verifies with a fresh nonce. A proof by a
 * rotated-out key is `device_key_unknown`; a revoked device is `device_revoked`. A poll (`poll`)
 * spends no nonce: its replay is refused by the poll lease, which needs the proof's time to move
 * forward, so an idle poll writes only its device row.
 */
async function provenDevice(
  c: RuntimeContext,
  bytes: Uint8Array,
  options: { allowPending?: boolean; poll?: boolean } = {},
): Promise<{ device: ApiDevice; proof: ParsedProof } | Response> {
  const { gateway, principal } = c.var;
  const id = c.req.param('deviceId') ?? '';
  if (!OPAQUE.test(id)) return apiError(c, 404, 'not_found', 'No such device');
  const devices = createDeviceStore(gateway.db);
  const device = await devices.getDevice(principal.subject, id);
  if (!device) return deny(c, 404, 'not_found', 'No such device', id);
  if (device.status === 'revoked')
    return deny(c, 403, 'device_revoked', 'This device was revoked; enroll it again', id);
  const proof = parseProofHeader(c.req.header(PROOF_HEADER) ?? null);
  if (!proof)
    return deny(c, 401, 'device_proof_required', `Send an ${PROOF_HEADER} header signed by the device key`, id);
  if (proof.kid !== device.keyId)
    return deny(c, 401, 'device_key_unknown', 'The proof is signed by a key this device does not hold now', id);
  if (Math.abs(proof.ts - gateway.now()) > DEVICE_LIMITS.proofSkewMs) {
    return deny(c, 401, 'clock_skew', "The proof's time is too far from the gateway's; correct the device clock", id);
  }
  const publicKey = parsePublicKey(device.publicKey);
  const url = new URL(c.req.url);
  const ok =
    publicKey !== null &&
    (await verifyProof(
      publicKey,
      {
        method: c.req.method,
        path: `${url.pathname}${url.search}`,
        deviceId: device.id,
        keyId: device.keyId,
        ts: proof.ts,
        nonce: proof.nonce,
        bodySha256: await sha256B64url(bytes),
      },
      proof.sig,
    ));
  if (!ok) return deny(c, 401, 'device_proof_invalid', 'The device proof does not verify', id);
  const active = device.status === 'active';
  if (!options.poll || !active) {
    // A pending device's poll answers nothing but `device_pending`; it spends a nonce like any request.
    const fresh = await devices.acceptProof(principal.subject, device.id, proof.nonce, gateway.now(), active);
    if (!fresh) return deny(c, 401, 'device_proof_replayed', 'This proof was used already', id);
  }
  if (!active && !options.allowPending) {
    return apiError(c, 409, 'device_pending', 'The owner has not approved this device yet; poll again after approval');
  }
  return { device, proof };
}

/**
 * Why a poll's lease was refused, read from the device row as it was before the poll (a race with
 * another poll reads as `poll_in_progress`): a replayed or out-of-order proof, a poll of this device
 * still holding the lease, or too many of the owner's devices polling at once.
 */
async function pollRefusal(c: RuntimeContext, device: ApiDevice, proof: ParsedProof, now: number) {
  if (device.pollTs !== null && device.pollTs !== undefined && proof.ts <= device.pollTs) {
    return deny(
      c,
      401,
      'device_proof_replayed',
      "This poll proof is not newer than the device's last poll; each poll's ts must be greater than the previous one",
      device.id,
    );
  }
  const current = await createDeviceStore(c.var.gateway.db).getDevice(c.var.principal.subject, device.id);
  const held = current?.pollUntil ?? 0;
  if (current?.status !== 'active') return apiError(c, 409, 'device_pending', 'This device is not active');
  if (held > now) {
    return limited(
      c,
      'poll_in_progress',
      'This device already holds a poll; wait pollAfterMs before polling again, one poll at a time',
      held - now,
    );
  }
  return limited(
    c,
    'poll_limit',
    `At most ${DEVICE_LIMITS.maxPollingDevicesPerOwner} devices of one owner poll at the same time; retry after pollAfterMs`,
    DEVICE_TIMING.minPollIntervalMs,
  );
}

/** A `429` the device waits out: `pollAfterMs` for the runner, `retryAfter` (seconds) as everywhere. */
function limited(c: RuntimeContext, error: string, message: string, waitMs: number): Response {
  const retryAfter = Math.max(1, Math.ceil(waitMs / 1000));
  c.header('Retry-After', String(retryAfter));
  return c.json({ error, message, pollAfterMs: Math.max(0, waitMs), retryAfter }, 429);
}

/** The enrollment rules of one owner: per hour and per UTC day, whatever became of the enrollments. */
const ENROLLMENT_RULES = [
  { windowMs: HOUR_MS, limit: DEVICE_LIMITS.enrollmentsPerHour },
  { windowMs: 24 * HOUR_MS, limit: DEVICE_LIMITS.enrollmentsPerDay },
] as const;

/**
 * Charge one enrollment to the owner's enrollment budget, or answer `429 rate_limited` with nothing
 * charged. Charged only after the enrollment's proof verified, so only a key holder spends it.
 */
async function enrollmentBudget(c: RuntimeContext, now: number): Promise<Response | null> {
  const { gateway, principal } = c.var;
  const taken: (typeof ENROLLMENT_RULES)[number][] = [];
  for (const rule of ENROLLMENT_RULES) {
    if (await consumeOwnerBudget(gateway.db, principal.subject, 'api-device.enroll', rule, now)) {
      taken.push(rule);
      continue;
    }
    for (const given of taken) await releaseOwnerBudget(gateway.db, principal.subject, 'api-device.enroll', given, now);
    const retryAfter = windowRetryAfter(now, rule.windowMs);
    c.header('Retry-After', String(retryAfter));
    return c.json(
      {
        error: 'rate_limited',
        message: `At most ${rule.limit} device enrollments per ${rule.windowMs === HOUR_MS ? 'hour' : 'day'}; retry in ${retryAfter} s`,
        retryAfter,
      },
      429,
    );
  }
  return null;
}
