import type { CallToolResult } from '@modelcontextprotocol/server';
import type { GatewayContext } from '../../modules/gateway/context.js';
import { STOPPED_BY_OWNER, STOPPED_HINT, STOPPED_MESSAGE, stopOwner } from '../../policy/owner-stop.js';
import { toolError } from '../../tools/tool-results.js';
import { UpstreamError } from '../../upstream/upstream-error.js';
import { bodyOf, headersOf, mayHaveRun, type PreparedRestCall } from '../cloud-rest-adapter.js';
import type { SendOptions } from '../execution-adapter.js';
import { isProjectionError } from '../projection.js';
import type { DeviceCallPart } from './device-adapter.js';
import { fromB64url, randomId } from './device-crypto.js';
import { type DeviceGrant, signGrant } from './device-grant.js';
import { DEVICE_LIMITS, DEVICE_RUNNER, DEVICE_TIMING } from './device-model.js';
import { createDeviceStore, type DeviceJob, STOPPED_REASON } from './device-store.js';
import { deviceQueueKey, jobKey, sleepUnlessWoken, wake } from './device-wake.js';
import { grantSigningKey } from './grant-key.js';

/** What a device returns for a started grant (validated by the result route before it is stored). */
export type DeviceResult =
  | { outcome: 'sent'; status: number; headers: Record<string, string>; contentType: string; body: string | null }
  | { outcome: 'failed'; code: DeviceFailureCode; sent: boolean };

export const DEVICE_FAILURE_CODES = [
  'timeout',
  'transport_error',
  'too_large',
  'redirect_refused',
  'blocked_destination',
  'cancelled',
] as const;
export type DeviceFailureCode = (typeof DEVICE_FAILURE_CODES)[number];

const NOT_SENT = { outcome: 'not_sent' } as const;

/** Answers of this module to a call no device was given; an upstream's text can never pass for one. */
const unsent = new WeakSet<CallToolResult>();

function notSent(code: string, message: string, remediation: string, extra: Record<string, string> = {}) {
  const result = toolError(code, message, remediation, { ...NOT_SENT, ...extra });
  unsent.add(result);
  return result;
}

/** True for an answer that says the call certainly never left the gateway. */
export const isUnsent = (result: CallToolResult): boolean => unsent.has(result);

/**
 * Send a prepared device call (ADR 0041 §8): re-read the device, sign a grant for its current key,
 * queue it, and wait for the device to claim, confirm and answer it. Every way the wait can end
 * maps to exactly one outcome:
 *
 * - never claimed or never confirmed before its window: ended `expired` by compare-and-set, so the
 *   device can no longer start it, and answered `device_offline`, nothing sent;
 * - refused by the device's own checks: `device_refused`, nothing sent;
 * - ended by a revocation or key rotation before it started: `device_revoked` / `device_key_rotated`,
 *   nothing sent;
 * - started and then revoked, or not answered before its deadline, or cancelled: the outcome is
 *   unknown (`mayHaveRun`), and a later answer is refused;
 * - answered: shaped like a cloud answer.
 *
 * The wait reads the job at most `maxWaitReads` times, spread over the deadline, and wakes early
 * when the answer arrives in this process.
 */
export async function sendDeviceCall(
  ctx: GatewayContext,
  call: PreparedRestCall,
  part: DeviceCallPart,
  options: SendOptions,
): Promise<CallToolResult> {
  const devices = createDeviceStore(ctx.db);
  const seed = ctx.config.apiVaultDeviceGrantKey;
  if (!seed) throw new UpstreamError('blocked_destination', 'The device route is not served');
  const device = await devices.getDevice(call.owner, part.deviceId);
  const now = ctx.now();
  if (device?.status !== 'active') {
    return notSent(
      'device_unavailable',
      'The device is no longer active; nothing was sent',
      'Enroll a device and route the connection to it.',
    );
  }
  if (device.lastSeenAt === null || now - device.lastSeenAt > DEVICE_LIMITS.onlineWindowMs) {
    return notSent(
      'device_offline',
      'The device went offline; nothing was sent, and the cloud is never used instead',
      `Ask the owner to start ${DEVICE_RUNNER} on that machine, then repeat the call.`,
    );
  }
  const key = await grantSigningKey(seed);
  const jti = randomId('dg_');
  const claimBy = now + DEVICE_TIMING.claimMs;
  const expiresAt = claimBy + DEVICE_TIMING.startMs + call.timeoutMs + DEVICE_TIMING.slackMs;
  const grant: DeviceGrant = {
    ...part.grant,
    jti,
    iss: new URL(ctx.config.resourceUrl).origin,
    kid: key.kid,
    iat: now,
    exp: expiresAt,
    device: { id: device.id, keyId: device.keyId },
  };
  const token = await signGrant(key, grant);
  await devices
    .enqueue(
      {
        id: jti,
        owner: call.owner,
        deviceId: device.id,
        connectionId: call.connectionId,
        operation: part.grant.operation,
        keyId: device.keyId,
        grant: token,
        body: part.body,
        claimBy,
        expiresAt,
      },
      stopOwner(call.principal),
      now,
    )
    .run();
  wake(deviceQueueKey(call.owner, device.id));

  const startBy = claimBy + DEVICE_TIMING.startMs;
  let job: DeviceJob | null = null;
  for (let read = 0; read <= DEVICE_LIMITS.maxWaitReads; read += 1) {
    const at = ctx.now();
    const deadline = !job || job.status === 'pending' ? claimBy : job.status === 'claimed' ? startBy : expiresAt;
    if (read > 0) {
      const left = DEVICE_LIMITS.maxWaitReads - read + 1;
      const backoff = Math.min(2_000, 100 * 2 ** (read - 1));
      await sleepUnlessWoken(jobKey(call.owner, jti), Math.max(backoff, (deadline - at) / left), options.signal);
    }
    job = await devices.getJob(call.owner, jti);
    if (!job) throw mayHaveRun(new UpstreamError('transport_error', 'The device call was lost'));
    const ended = await settle(ctx, call, job, options, read === DEVICE_LIMITS.maxWaitReads);
    if (ended) return ended;
  }
  // Unreachable: the last read settles whatever state it finds.
  throw mayHaveRun(new UpstreamError('timeout', 'The device did not answer in time'));
}

/**
 * The answer for the job as it now stands, or null to keep waiting. Past its window (or on the last
 * read, or when the caller cancelled) a job still waiting is ended by compare-and-set first, so the
 * device can never start or answer it afterwards; losing that race means the device moved it, and
 * the next read decides.
 */
async function settle(
  ctx: GatewayContext,
  call: PreparedRestCall,
  job: DeviceJob,
  options: SendOptions,
  last: boolean,
): Promise<CallToolResult | null> {
  const devices = createDeviceStore(ctx.db);
  const now = ctx.now();
  const cancelled = options.signal.aborted;
  switch (job.status) {
    case 'done':
      return shapeResult(call, job, options);
    case 'refused':
      return notSent(
        'device_refused',
        `The device refused the grant (${job.reason ?? 'refused'}); nothing was sent`,
        `Check ${DEVICE_RUNNER} and its AK Vault grants on that machine; the gateway never sends the call itself.`,
        { reason: job.reason ?? 'refused' },
      );
    case 'expired':
      return endedUnsent(job.reason);
    case 'lost':
      throw mayHaveRun(
        new UpstreamError(
          job.reason === 'cancelled' ? 'cancelled' : job.reason === 'timeout' ? 'timeout' : 'transport_error',
          job.reason === 'device_revoked'
            ? 'The device was revoked while it was sending; the outcome is unknown'
            : 'The device did not answer in time; the outcome is unknown',
        ),
      );
    case 'pending':
    case 'claimed': {
      const window = job.status === 'pending' ? job.claimBy : job.claimBy + DEVICE_TIMING.startMs;
      if (!cancelled && !last && now < window) return null;
      const reason = cancelled ? 'cancelled' : job.status === 'pending' ? 'not_claimed' : 'not_started';
      if (await devices.end(call.owner, job.id, [job.status], 'expired', reason, now)) return endedUnsent(reason);
      return last ? settleAfterRace(ctx, call, job.id, options) : null;
    }
    case 'started': {
      if (!cancelled && !last && now < job.expiresAt) return null;
      const reason = cancelled ? 'cancelled' : 'timeout';
      if (await devices.end(call.owner, job.id, ['started'], 'lost', reason, now)) {
        throw mayHaveRun(
          new UpstreamError(
            cancelled ? 'cancelled' : 'timeout',
            cancelled
              ? 'The call was cancelled while the device was sending'
              : 'The device did not answer in time; the outcome is unknown',
          ),
        );
      }
      return last ? settleAfterRace(ctx, call, job.id, options) : null;
    }
  }
}

/** One more read after losing the final compare-and-set: the device just moved the job. */
async function settleAfterRace(
  ctx: GatewayContext,
  call: PreparedRestCall,
  id: string,
  options: SendOptions,
): Promise<CallToolResult> {
  const job = await createDeviceStore(ctx.db).getJob(call.owner, id);
  if (job && job.status !== 'pending' && job.status !== 'claimed' && job.status !== 'started') {
    const settled = await settle(ctx, call, job, options, true);
    if (settled) return settled;
  }
  throw mayHaveRun(new UpstreamError('timeout', 'The device did not answer in time; the outcome is unknown'));
}

function endedUnsent(reason: string | null): CallToolResult {
  switch (reason) {
    case 'device_revoked':
      return notSent(
        'device_revoked',
        'The device was revoked before it sent the call; nothing was sent',
        'Route the connection to an active device.',
      );
    case 'device_key_rotated':
      return notSent(
        'device_key_rotated',
        "The device's key was rotated before it sent the call; nothing was sent",
        'Repeat the call: a new grant is issued for the new key.',
      );
    case 'cancelled':
      return notSent(
        'cancelled',
        'The call was cancelled before the device sent it; nothing was sent',
        'Repeat the call if you still need it.',
      );
    case STOPPED_REASON:
      return notSent(STOPPED_BY_OWNER, STOPPED_MESSAGE, STOPPED_HINT);
    case 'connection_deleted':
      return notSent(
        'not_found',
        'The connection was deleted before the device sent the call; nothing was sent',
        'Nothing to do.',
      );
    default:
      return notSent(
        'device_offline',
        'The device did not take the call in time; nothing was sent, and the cloud is never used instead',
        `Check that ${DEVICE_RUNNER} is running and online on that machine, then repeat the call.`,
      );
  }
}

/**
 * The device's answer as the agent sees it, shaped like a cloud answer: allowlisted headers, the
 * body parsed or as text (the device scrubbed every form of the credential before returning it;
 * the gateway never knew it, so it cannot check again), the projection applied to a read, and a
 * body over the cap refused. A device that reports a failure after sending leaves the outcome open.
 */
function shapeResult(call: PreparedRestCall, job: DeviceJob, options: SendOptions): CallToolResult {
  let result: DeviceResult;
  try {
    result = JSON.parse(job.result ?? 'null') as DeviceResult;
  } catch {
    throw mayHaveRun(new UpstreamError('protocol_error', 'The device returned an unreadable answer'));
  }
  if (result.outcome === 'failed') {
    if (!result.sent) {
      return notSent(
        result.code === 'blocked_destination' ? 'blocked_destination' : 'device_send_failed',
        `The device did not send the call (${result.code}); nothing was sent`,
        'Check the destination and the device, then repeat the call.',
      );
    }
    const code =
      result.code === 'redirect_refused' || result.code === 'blocked_destination' ? 'transport_error' : result.code;
    throw mayHaveRun(
      new UpstreamError(code, `The device sent the call but it failed (${result.code}); the outcome is unknown`),
    );
  }
  const bytes = result.body === null ? new Uint8Array(0) : fromB64url(result.body);
  if (options.metrics) {
    options.metrics.bytes += bytes.byteLength;
    options.metrics.pages += 1;
  }
  if (result.status === 401) {
    return toolError(
      'auth_required',
      'The upstream refused the credential the device resolved from AK Vault (HTTP 401); the gateway never holds it',
      'Check or rotate the secret with `ak secrets` on the device.',
      { status: 401, outcome: 'sent' },
    );
  }
  if (result.status === 403) {
    return toolError(
      'upstream_forbidden',
      'The upstream refused this request (HTTP 403): the credential was read, but it is not allowed to do this',
      'Check the arguments and what the credential may access; the connection itself is unchanged.',
      { status: 403, outcome: 'sent' },
    );
  }
  const headers = headersOf(new Response(null, { headers: result.headers }), []);
  const contentType = result.contentType.trim();
  let shaped: { body: unknown; bodyOmitted?: string } = bodyOf(bytes, contentType, []);
  const ok = result.status >= 200 && result.status < 300;
  if (call.projection && ok) {
    if (shaped.bodyOmitted !== undefined) {
      return toolError(
        'projection_failed_after_send',
        `The request was sent and answered HTTP ${result.status}, but the projection could not be applied: the body is not JSON`,
        'The call ran upstream; do not repeat it to retry the filter.',
        { status: result.status, outcome: 'sent', reason: shaped.bodyOmitted },
      );
    }
    try {
      shaped = { body: call.projection.evaluate(shaped.body) };
    } catch (error) {
      if (!isProjectionError(error)) throw error;
      return toolError(
        'projection_failed_after_send',
        `The request was sent and answered HTTP ${result.status}, but the projection could not be applied: ${error.message}`,
        'The call ran upstream; do not repeat it to retry the filter.',
        { status: result.status, outcome: 'sent', reason: error.code },
      );
    }
  }
  if (shaped.bodyOmitted === undefined) {
    const text = typeof shaped.body === 'string' ? shaped.body : JSON.stringify(shaped.body);
    if (new TextEncoder().encode(text).byteLength > (call.maxBytes ?? Number.MAX_SAFE_INTEGER)) {
      throw mayHaveRun(new UpstreamError('too_large', 'Upstream response was too large'));
    }
  }
  const structured: Record<string, unknown> = {
    status: result.status,
    headers,
    body: shaped.body,
    ...(shaped.bodyOmitted ? { bodyOmitted: shaped.bodyOmitted } : {}),
    ...(shaped.bodyOmitted === 'binary'
      ? { notice: 'Binary bodies are not returned on the device route; read them on the device' }
      : {}),
  };
  return {
    content: [{ type: 'text', text: JSON.stringify(structured) }],
    structuredContent: structured,
    ...(ok ? {} : { isError: true }),
  };
}
