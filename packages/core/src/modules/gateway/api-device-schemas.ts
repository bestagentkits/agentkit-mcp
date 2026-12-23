import * as z from 'zod/v4';

/**
 * Response shapes of the API Vault device route (ADR 0041), for the OpenAPI document. The routes
 * build these objects in `rest-api-devices.ts` and `rest-api-device-runtime.ts`.
 */

const Placement = z.union([
  z.object({ in: z.literal('header'), name: z.string(), scheme: z.enum(['bearer', 'basic', 'raw']) }),
  z.object({ in: z.literal('query'), name: z.string() }),
  z.object({ in: z.literal('none') }),
]);

export const ApiDeviceView = z.object({
  id: z.string(),
  name: z.string(),
  status: z.enum(['pending', 'expired', 'active', 'revoked', 'denied']),
  keyId: z.string().describe("SHA-256 of the device's Ed25519 public key, base64url: the enrollment code"),
  createdAt: z.string(),
  expiresAt: z.string().optional().describe('When an undecided enrollment lapses'),
  decidedAt: z.string().nullable(),
  revokedAt: z.string().nullable(),
  rotatedAt: z.string().nullable(),
  lastSeenAt: z.string().nullable().describe('Last poll; a device seen within 60 s is online'),
});
export const ApiDeviceList = z.object({ items: z.array(ApiDeviceView), total: z.number().int() });
export const ApiDeviceEnvelope = z.object({ device: ApiDeviceView });
export const ApiDeviceRevoked = z.object({
  device: ApiDeviceView,
  endedUnsent: z.number().int().describe('Queued or claimed grants ended before anything was sent'),
  endedUnknown: z.number().int().describe('Grants the device had started: their outcome is unknown'),
});

export const ConnectionRouteView = z.union([
  z.object({ runtime: z.literal('cloud') }),
  z.object({
    runtime: z.literal('device'),
    deviceId: z.string(),
    secretScope: z.enum(['personal', 'organization']),
    workspaceId: z.string().nullable(),
    vaultId: z.string().nullable(),
    environments: z
      .record(
        z.string(),
        z.object({
          secretRef: z.string().nullable(),
          placement: Placement,
          origin: z.string().nullable().optional().describe('The only host the secret goes to'),
        }),
      )
      .describe('By environment id: the AK Vault reference the device resolves and where it travels; never a value'),
    staleEnvironments: z
      .array(z.string())
      .optional()
      .describe(
        'Names of environments whose host or credential placement changed after the route was set: their calls are refused (`device_route_stale`) until the route is set again',
      ),
    updatedAt: z.string(),
  }),
]);
export const ConnectionRouteEnvelope = z.object({
  route: ConnectionRouteView,
  unchanged: z.boolean().optional(),
  catalog: z.record(z.string(), z.unknown()).optional().describe('The rebuild summary, after a change'),
  connection: z.record(z.string(), z.unknown()).optional(),
  error: z.record(z.string(), z.unknown()).optional(),
});

export const DeviceGrantKeys = z.object({
  keys: z.array(
    z.object({ kid: z.string(), alg: z.literal('Ed25519'), x: z.string().describe('Raw public key, base64url') }),
  ),
});
export const DeviceEnrollment = z.object({
  device: z.object({
    id: z.string(),
    name: z.string(),
    status: z.literal('pending'),
    keyId: z.string(),
    expiresAt: z.string(),
  }),
  enrollmentCode: z.string().describe('Show it to the person; they approve only a device whose code matches'),
});
export const DevicePollAnswer = z.object({
  jobs: z
    .array(
      z.object({
        jobId: z.string(),
        grant: z.string().describe('The signed HTTP grant: `payload.signature`, both base64url'),
        body: z.string().nullable().describe('The request body the grant binds by digest'),
      }),
    )
    .max(1),
  pollAfterMs: z.number().int(),
});
export const DeviceJobAnswer = z.object({
  started: z.boolean().optional(),
  refused: z.boolean().optional(),
  accepted: z.boolean().optional(),
});
export const DeviceKeyAnswer = z.object({
  device: z.object({ id: z.string(), status: z.string(), keyId: z.string() }),
});
