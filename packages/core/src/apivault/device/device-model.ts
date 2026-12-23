import * as z from 'zod/v4';
import { isForbiddenCredentialHeader } from '../../upstream/credential.js';
import { keyFits } from '../key-host.js';
import { API_VAULT_LIMITS } from '../model.js';
import type { CredentialPlacement } from '../rest-catalog.js';

/**
 * The API Vault device route (ADR 0041): a REST connection is sent either by the gateway (`cloud`,
 * the default) or by exactly one enrolled device of its owner (`device`), which resolves the
 * credential from AK Vault itself. This file holds the route's stored shape, its validation and the
 * protocol's fixed limits. Messages name fields, never submitted values.
 */

export const DEVICE_LIMITS = {
  /**
   * Devices one owner may hold in use: active ones plus enrollments still waiting for a decision.
   * Revoked devices and expired enrollments never count, so nothing a device token does can lock
   * the owner out; they are removed by the owner (`DELETE /api-devices/{id}`) or by maintenance.
   */
  maxDevicesPerOwner: 20,
  /** Undecided, unexpired enrollments one owner may hold. */
  maxPendingPerOwner: 5,
  /** Enrollments one owner may start per hour, whatever became of them. */
  enrollmentsPerHour: 10,
  /** Enrollments one owner may start per UTC day. */
  enrollmentsPerDay: 30,
  /** How long an enrollment waits for the owner's decision. */
  enrollmentTtlMs: 600_000,
  /** How long a revoked device is kept (for its audit trail in the list) before maintenance removes it. */
  revokedRetentionMs: 30 * 86_400_000,
  /** A device that polled within this window is online; otherwise calls are refused before anything is queued. */
  onlineWindowMs: 60_000,
  /** Clock skew a device proof may carry, either way. */
  proofSkewMs: 120_000,
  /** How long a proof nonce is remembered (longer than the skew window, so no proof replays). */
  nonceTtlMs: 300_000,
  /** Longest wait of one poll, and its default. */
  maxPollWaitMs: 20_000,
  /** Reads of one poll at most: its long wait never spends the Workers Free query budget. */
  maxPollReads: 10,
  /** Devices of one owner that may hold a poll at the same time. */
  maxPollingDevicesPerOwner: 10,
  /** Reads one waiting call makes at most while the device works (plus one final read). */
  maxWaitReads: 14,
  /** Most bytes of a device's result body (decoded), whatever the instance's result cap. */
  maxResultBodyBytes: 1024 * 1024,
  /** Most response headers a device returns. */
  maxResultHeaders: 32,
  /** Name and secret reference lengths. */
  maxNameChars: 64,
} as const;

/**
 * Timing of a device call. `claimMs`: how long a queued grant waits for the device to claim it;
 * `startMs`: how long a claimed grant waits for the device to confirm it is sending; `slackMs`:
 * added to the operation's timeout before an unanswered started call is given up as unknown;
 * `minPollIntervalMs`: the shortest time a poll holds its device's poll lease, so polls of one device
 * start at most this often however short their wait. Tests shorten them with
 * {@link setDeviceTimingForTests}; nothing else changes them.
 */
export const DEVICE_TIMING = {
  claimMs: 10_000,
  startMs: 5_000,
  slackMs: 5_000,
  pollIntervalMs: 1_000,
  minPollIntervalMs: 2_000,
};

export function setDeviceTimingForTests(timing: Partial<typeof DEVICE_TIMING>): () => void {
  const before = { ...DEVICE_TIMING };
  Object.assign(DEVICE_TIMING, timing);
  return () => Object.assign(DEVICE_TIMING, before);
}

/**
 * How an error's remediation names the device side, which ships separately from the gateway: never
 * a command that does not exist yet.
 */
export const DEVICE_RUNNER = 'the AgentKit device runner (coming in the ak CLI)';

export type DeviceStatus = 'pending' | 'active' | 'revoked';

/** A device as stored. `publicKey` is the raw Ed25519 key in base64url; `keyId` its SHA-256. */
export interface ApiDevice {
  owner: string;
  id: string;
  name: string;
  status: DeviceStatus;
  keyId: string;
  publicKey: string;
  enrollClient: string;
  createdAt: number;
  expiresAt: number;
  decidedAt: number | null;
  revokedAt: number | null;
  rotatedAt: number | null;
  lastSeenAt: number | null;
  /** Until when the device's current poll holds its lease (null: never polled). */
  pollUntil?: number | null;
  /** The time of the newest poll proof accepted (a poll proof's time only ever moves forward). */
  pollTs?: number | null;
}

/** An AK Vault reference as the `ak` CLI spells it: `akvault://NAME`. */
export const SECRET_REF = /^akvault:\/\/[A-Za-z0-9][A-Za-z0-9_.\-/]{0,199}$/;

export function isSecretRef(text: string): boolean {
  return SECRET_REF.test(text) && !text.includes('..') && !text.endsWith('/') && !text.includes('//', 10);
}

/** How the device places the secret: a header with a scheme, or the environment's query parameter. */
export type DevicePlacement =
  | { in: 'header'; name: string; scheme: 'bearer' | 'basic' | 'raw' }
  | { in: 'query'; name: string }
  | { in: 'none' };

/**
 * What one environment of a device-routed connection sends: the AK Vault reference, its placement and
 * the host the environment went to when the route was set, the only one the secret goes to (ADR 0034).
 */
export interface DeviceEnvironmentSecret {
  secretRef: string | null;
  placement: DevicePlacement;
  origin?: string | null;
}

export type SecretScope = 'personal' | 'organization';

/** A connection's device route, as stored (no row means `cloud`). */
export interface DeviceRoute {
  runtime: 'device';
  deviceId: string;
  secretScope: SecretScope;
  /** The workspace whose members may call through an `organization` route (ADR 0039). */
  workspaceId: string | null;
  /** The AK Vault shared vault an `organization` route resolves from; null for `personal`. */
  vaultId: string | null;
  /** By environment id. */
  environments: Record<string, DeviceEnvironmentSecret>;
  updatedAt: number;
}

const HEADER_TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,64}$/;
const OPAQUE = /^[A-Za-z0-9_-]{1,128}$/;

export const DeviceCredentialInput = z
  .object({
    type: z.enum(['none', 'bearer', 'basic', 'api_key']),
    header: z.string().regex(HEADER_TOKEN).optional().describe('The header an `api_key` travels in'),
  })
  .strict();

export const DeviceEnvironmentInput = z
  .object({
    secretRef: z
      .string()
      .max(220)
      .optional()
      .describe('The AK Vault reference the device resolves locally (`akvault://NAME`); never a value'),
    credential: DeviceCredentialInput,
    baseUrl: z
      .string()
      .max(API_VAULT_LIMITS.maxBaseUrlChars)
      .optional()
      .describe(
        'The base URL the person was shown for this environment. The route is refused (`version_stale`) when the environment goes to another host by now',
      ),
  })
  .strict();

export const RouteInput = z.discriminatedUnion('runtime', [
  z.object({ runtime: z.literal('cloud') }).strict(),
  z
    .object({
      runtime: z.literal('device'),
      deviceId: z.string().regex(OPAQUE),
      secretScope: z.enum(['personal', 'organization']),
      workspaceId: z.string().regex(OPAQUE).optional(),
      vaultId: z
        .string()
        .regex(/^[A-Za-z0-9_-]{16,64}$/)
        .optional(),
      environments: z.record(z.string().max(32), DeviceEnvironmentInput),
    })
    .strict(),
]);
export type RouteInput = z.infer<typeof RouteInput>;

/**
 * The placement an environment's device secret takes, or the problem with it: a bearer or basic
 * credential travels in `Authorization`, an `api_key` in its declared header or, on an environment
 * that sends the credential in a query parameter, in that parameter. `none` sends nothing and names
 * no reference. A reference is required otherwise, and must be an AK Vault reference.
 */
export function devicePlacement(
  input: z.infer<typeof DeviceEnvironmentInput>,
  credentialQuery: string | null,
): DeviceEnvironmentSecret | string {
  const { type, header } = input.credential;
  if (type === 'none') {
    if (input.secretRef !== undefined || header !== undefined)
      return 'a `none` credential names no secretRef or header';
    return { secretRef: null, placement: { in: 'none' } };
  }
  if (input.secretRef === undefined || !isSecretRef(input.secretRef)) {
    return 'secretRef must be an AK Vault reference (`akvault://NAME`), never a value';
  }
  if (credentialQuery !== null) {
    if (type !== 'api_key' || header !== undefined) {
      return 'the environment sends its credential in a query parameter, which takes an `api_key` without a header';
    }
    return { secretRef: input.secretRef, placement: { in: 'query', name: credentialQuery } };
  }
  if (type === 'api_key') {
    if (header === undefined) return 'an `api_key` credential names the header it travels in';
    // The same rule as a credential the gateway seals: `X-Api-Key` and the like are allowed.
    if (isForbiddenCredentialHeader(header)) return `header "${header}" cannot carry a credential`;
    return { secretRef: input.secretRef, placement: { in: 'header', name: header, scheme: 'raw' } };
  }
  if (header !== undefined) return `a \`${type}\` credential travels in Authorization and names no header`;
  return { secretRef: input.secretRef, placement: { in: 'header', name: 'Authorization', scheme: type } };
}

/**
 * Whether a stored secret still fits its environment: the environment's `credentialQuery`
 * decides where a credential goes (its query parameter, or a header when it has none) and its base
 * URL to which host, and the route stored the placement and host that held when it was set. When the
 * environment changes afterwards they can disagree, and the call is refused (`device_route_stale`)
 * until the route is set again, so a secret never goes to a host or into a URL its route did not
 * name, nor the reverse.
 */
export function secretFits(
  secret: DeviceEnvironmentSecret,
  { baseUrl, credentialQuery }: { baseUrl: string; credentialQuery: string | null },
): boolean {
  const { placement } = secret;
  if (placement.in === 'none') return true;
  if (!keyFits(secret.origin, baseUrl)) return false;
  if (credentialQuery !== null) return placement.in === 'query' && placement.name === credentialQuery;
  return placement.in === 'header';
}

/**
 * The credential placement (type and header names) the fingerprint binds for a device secret, in
 * the same shape as a sealed credential's, so a cloud and a device environment differ only by the
 * route the binding adds.
 */
export function placementOf(secret: DeviceEnvironmentSecret | undefined): CredentialPlacement | null {
  if (!secret) return null;
  const { placement } = secret;
  if (placement.in === 'none') return { type: 'none', headers: [] };
  if (placement.in === 'query') return { type: 'api_key', headers: ['x-device-credential'] };
  return { type: 'api_key', headers: [placement.name.toLowerCase()] };
}

/**
 * What the route adds to every operation binding of the environment (ADR 0041): the runtime, the
 * device, the secret scope, the vault and workspace, the reference and its placement. Absent for
 * `cloud`, so no existing fingerprint moved when the device route landed.
 */
export function routeBinding(route: DeviceRoute | null, environmentId: string | null): unknown {
  if (!route) return undefined;
  const secret = environmentId === null ? undefined : route.environments[environmentId];
  return {
    runtime: 'device',
    deviceId: route.deviceId,
    secretScope: route.secretScope,
    workspaceId: route.workspaceId,
    vaultId: route.vaultId,
    secretRef: secret?.secretRef ?? null,
    placement: secret?.placement ?? null,
  };
}
