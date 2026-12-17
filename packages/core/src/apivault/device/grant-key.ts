import { fromB64url, type SigningKey, signingKeyFromSeed, toB64url } from './device-crypto.js';

/**
 * The gateway's grant signing key (ADR 0041 §4), derived once per process from
 * `API_VAULT_DEVICE_GRANT_KEY` (a 32-byte Ed25519 seed). The seed is a secret: it is never logged,
 * returned or stored; only the public key and its id leave this module.
 */

let cached: { seed: string; key: Promise<SigningKey> } | undefined;

export function grantSigningKey(seed: string): Promise<SigningKey> {
  if (cached?.seed !== seed) {
    const key = signingKeyFromSeed(fromB64url(seed));
    cached = { seed, key };
    // A failed derivation is not cached: the next call tries again (and fails the same way).
    key.catch(() => {
      if (cached?.key === key) cached = undefined;
    });
  }
  return cached.key;
}

/** The public half as a device pins it: key id, algorithm and the raw key in base64url. */
export async function grantPublicKeys(seed: string): Promise<{ kid: string; alg: 'Ed25519'; x: string }[]> {
  const key = await grantSigningKey(seed);
  return [{ kid: key.kid, alg: 'Ed25519', x: toB64url(key.publicKey) }];
}
