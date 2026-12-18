import { canonicalJson } from '../diff.js';

/**
 * The cryptography of the API Vault device route (ADR 0041): Ed25519 for the gateway's grant key
 * and every device key, SHA-256 digests, unpadded base64url everywhere on the wire. Web Crypto only,
 * so the same code runs on Workers and Node; the `ak` device runner uses Go's standard library.
 */

const PKCS8_ED25519_PREFIX = new Uint8Array([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
]);
const ED25519 = { name: 'Ed25519' } as const;

export const B64URL = /^[A-Za-z0-9_-]*$/;

export function toB64url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Decode unpadded base64url; throws on any other alphabet or a length no encoding gives. */
export function fromB64url(text: string): Uint8Array {
  if (!B64URL.test(text) || text.length % 4 === 1) throw new Error('not base64url');
  const padded = text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  // Canonical form only: a non-zero padding bit would let two strings name one value.
  if (toB64url(bytes) !== text) throw new Error('not canonical base64url');
  return bytes;
}

export async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>));
}

export async function sha256B64url(input: Uint8Array | string): Promise<string> {
  return toB64url(await sha256(typeof input === 'string' ? new TextEncoder().encode(input) : input));
}

/** The id of an Ed25519 public key: the SHA-256 of its 32 raw bytes, base64url (43 characters). */
export async function keyIdOf(publicKey: Uint8Array): Promise<string> {
  return sha256B64url(publicKey);
}

/** A raw 32-byte Ed25519 public key from base64url, or null when it is not one. */
export function parsePublicKey(text: string): Uint8Array | null {
  try {
    const bytes = fromB64url(text);
    return bytes.byteLength === 32 ? bytes : null;
  } catch {
    return null;
  }
}

export interface SigningKey {
  kid: string;
  publicKey: Uint8Array;
  sign(message: Uint8Array): Promise<Uint8Array>;
}

/** The signing key of a 32-byte Ed25519 seed, with its public key and id. */
export async function signingKeyFromSeed(seed: Uint8Array): Promise<SigningKey> {
  if (seed.byteLength !== 32) throw new Error('An Ed25519 seed is 32 bytes');
  const pkcs8 = new Uint8Array(PKCS8_ED25519_PREFIX.byteLength + 32);
  pkcs8.set(PKCS8_ED25519_PREFIX);
  pkcs8.set(seed, PKCS8_ED25519_PREFIX.byteLength);
  const privateKey = await crypto.subtle.importKey('pkcs8', pkcs8, ED25519, true, ['sign']);
  const jwk = await crypto.subtle.exportKey('jwk', privateKey);
  const publicKey = fromB64url(jwk.x ?? '');
  // The exported JWK holds the private scalar too; only its public part is kept.
  const signer = await crypto.subtle.importKey('pkcs8', pkcs8, ED25519, false, ['sign']);
  return {
    kid: await keyIdOf(publicKey),
    publicKey,
    sign: async (message) =>
      new Uint8Array(await crypto.subtle.sign(ED25519, signer, message as Uint8Array<ArrayBuffer>)),
  };
}

/** Whether `signature` is a valid Ed25519 signature of `message` by the raw `publicKey`. */
export async function verifyEd25519(
  publicKey: Uint8Array,
  message: Uint8Array,
  signature: Uint8Array,
): Promise<boolean> {
  if (publicKey.byteLength !== 32 || signature.byteLength !== 64) return false;
  try {
    const key = await crypto.subtle.importKey('raw', publicKey as Uint8Array<ArrayBuffer>, ED25519, false, ['verify']);
    return await crypto.subtle.verify(
      ED25519,
      key,
      signature as Uint8Array<ArrayBuffer>,
      message as Uint8Array<ArrayBuffer>,
    );
  } catch {
    return false;
  }
}

/** Canonical JSON (sorted keys, no whitespace), the form every signed document is encoded in. */
export function canonical(value: unknown): string {
  return canonicalJson(value);
}

/** A random opaque id: `prefix` and 16 random bytes in base64url. */
export function randomId(prefix: string): string {
  return `${prefix}${toB64url(crypto.getRandomValues(new Uint8Array(16)))}`;
}
