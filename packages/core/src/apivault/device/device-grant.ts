import { canonical, fromB64url, type SigningKey, sha256B64url, toB64url, verifyEd25519 } from './device-crypto.js';
import type { DevicePlacement, SecretScope } from './device-model.js';

/**
 * The device HTTP grant (ADR 0041 §4): one signed permission for one device to send one HTTP
 * request, once, before `exp`. It is never a general capability: `cap` is always `http.request`,
 * the destination, method and path template are fixed, the exact request (URL without the secret,
 * headers, body digest) is bound, and the credential is named only by its AK Vault reference.
 */

export const GRANT_TYPE = 'akgw.http-grant';
export const GRANT_CAPABILITY = 'http.request';
/** Domain separation of the grant signature. */
export const GRANT_SIGNING_PREFIX = 'akgw-grant-v1.';
/** Domain separation of a device proof. */
export const PROOF_PREFIX = 'akdp-v1';
/** The header a device proof travels in. */
export const PROOF_HEADER = 'AK-Device-Proof';

export interface DeviceGrant {
  v: 1;
  typ: typeof GRANT_TYPE;
  cap: typeof GRANT_CAPABILITY;
  /** The job id: the grant is used at most once. */
  jti: string;
  /** The gateway's origin. */
  iss: string;
  /** The gateway key that signed it. */
  kid: string;
  iat: number;
  exp: number;
  /** The owner of the device and the connection. */
  owner: string;
  /** Whose call it is: the owner, or a workspace member calling a shared collection. */
  subject: string;
  device: { id: string; keyId: string };
  connection: string;
  operation: string;
  fingerprint: string;
  environment: string;
  /** Where the request may go: origin, base path, method and the operation's path template. */
  destination: { origin: string; basePath: string; method: string; pathTemplate: string };
  /** The exact request, without the credential. Header names lower case, sorted. */
  request: { url: string; headers: [string, string][]; bodySha256: string | null };
  argsDigest: string;
  credential: {
    ref: string | null;
    scope: SecretScope;
    vault: string | null;
    workspace: string | null;
    placement: DevicePlacement;
  };
  limits: { timeoutMs: number; maxResponseBytes: number };
}

/** Sign a grant: `b64url(canonical JSON)` `.` `b64url(Ed25519(prefix || payload))`. */
export async function signGrant(key: SigningKey, grant: DeviceGrant): Promise<string> {
  const payload = toB64url(new TextEncoder().encode(canonical(grant)));
  const signature = await key.sign(new TextEncoder().encode(`${GRANT_SIGNING_PREFIX}${payload}`));
  return `${payload}.${toB64url(signature)}`;
}

/** The digest of a request body as the grant binds it (null for no body). */
export async function bodyDigest(body: string | null): Promise<string | null> {
  return body === null ? null : sha256B64url(body);
}

/** The string a device proof signs (ADR 0041 §5). */
export function proofString(parts: {
  method: string;
  path: string;
  deviceId: string;
  keyId: string;
  ts: number;
  nonce: string;
  bodySha256: string;
}): string {
  return [
    PROOF_PREFIX,
    parts.method.toUpperCase(),
    parts.path,
    parts.deviceId,
    parts.keyId,
    String(parts.ts),
    parts.nonce,
    parts.bodySha256,
  ].join('\n');
}

/** Parse `v1 kid=<kid> ts=<ms> nonce=<nonce> sig=<sig>`; null when malformed. */
/** A parsed `AK-Device-Proof` header. */
export interface ParsedProof {
  kid: string;
  ts: number;
  nonce: string;
  sig: string;
}

export function parseProofHeader(value: string | null): ParsedProof | null {
  if (!value || value.length > 512) return null;
  const match = /^v1 kid=([A-Za-z0-9_-]{43}) ts=(\d{1,16}) nonce=([A-Za-z0-9_-]{16,64}) sig=([A-Za-z0-9_-]{86})$/.exec(
    value.trim(),
  );
  if (!match) return null;
  return { kid: match[1] as string, ts: Number(match[2]), nonce: match[3] as string, sig: match[4] as string };
}

/** Verify a proof's signature with the raw device key. */
export async function verifyProof(
  publicKey: Uint8Array,
  parts: Parameters<typeof proofString>[0],
  sig: string,
): Promise<boolean> {
  let signature: Uint8Array;
  try {
    signature = fromB64url(sig);
  } catch {
    return false;
  }
  return verifyEd25519(publicKey, new TextEncoder().encode(proofString(parts)), signature);
}
