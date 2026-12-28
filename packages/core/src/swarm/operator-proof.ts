import { importJWK, jwtVerify } from 'jose';
import * as z from 'zod/v4';
import type { SqlDatabase } from '../store/sql.js';
import { createOperatorStopService } from './operator-stop.js';

// A dedicated staging signer, never the OAuth key set. One pinned public key, no key selection
// or discovery based on what the caller supplies.
const coordinate = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const publicKey = z.strictObject({
  kty: z.literal('EC'),
  crv: z.literal('P-256'),
  x: coordinate,
  y: coordinate,
});
const header = z.strictObject({ alg: z.literal('ES256'), typ: z.literal('swarm-operator+jwt') });
const claims = z.strictObject({
  iss: z.literal('https://staging.agentkit.best/admin/swarm'),
  aud: z.literal('https://staging.mcp.agentkit.best/swarm/operator'),
  sub: z.uuid(),
  jti: z.uuid(),
  iat: z.number().int().positive(),
  exp: z.number().int().positive(),
  command: z.record(z.string(), z.unknown()),
});

/** A short-lived proof of one decision. Invalid signatures and invalid commands follow the same
 * durable denial path. The receiver never receives unsigned arguments alongside the proof. */
export function stagingOperatorControl({
  db,
  endStopped,
  publicJwk,
  now = Date.now,
}: {
  db: SqlDatabase;
  endStopped(owner: string): Promise<void>;
  publicJwk: string;
  now?: () => number;
}) {
  return createOperatorStopService({
    db,
    now,
    swarm: { endStopped },
    async verify(proof) {
      if (typeof proof !== 'string' || proof.length > 4096 || publicJwk.length > 1024) return;
      const key = await importJWK(publicKey.parse(JSON.parse(publicJwk)), 'ES256');
      const verified = await jwtVerify(proof, key, { algorithms: ['ES256'], currentDate: new Date(now()) });
      header.parse(verified.protectedHeader);
      const { sub, jti, iat, exp, command } = claims.parse(verified.payload);
      if (iat > Math.floor(now() / 1000) || exp <= iat || exp - iat > 60) return;
      if (Object.keys(command).some((k) => !['owner', 'action', 'reason', 'version'].includes(k))) return;
      return { ...command, kind: 'swarm_operator', operatorId: sub, requestId: jti, expiresAt: exp * 1000 };
    },
  });
}
