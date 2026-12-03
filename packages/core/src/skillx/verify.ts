/**
 * The SkillX manifest verifier, in its order: canonical bytes, strict structure, `releaseDigest` equal
 * to the tree digest of `files`, then the Ed25519 signature with a trusted, unrevoked key.
 */
import { type JsonObject, parseCanonicalObject, signingPayload } from './canonical-json.js';
import { verifyFail } from './errors.js';
import { decodeManifest, type ReleaseManifest } from './manifest.js';
import { sha256Hex, treeDigest } from './skill-tree.js';

/**
 * The production SkillX registry key (public material), published by the SkillX owner in
 * nextlevelbuilder/skillx#31 and named by the SkillX source contract section 4. The contract requires
 * checking it against a production-signed manifest before a release embeds it; that check is pending
 * the production read API.
 */
export const SKILLX_PRODUCTION_KEY = {
  keyId: 'skillx-reg-993cd14a011f7b76',
  publicKey: 'D76gfU7S7-yl9ubULT4FQP8ocJgXES46rzY_gp9hG-A',
} as const;

/** An immutable set of trusted raw Ed25519 public keys by key ID, plus revoked key IDs that never verify. */
export interface SkillxTrustSet {
  readonly keys: ReadonlyMap<string, Uint8Array>;
  readonly revoked: ReadonlySet<string>;
}

/** Decode unpadded base64url (as SkillX publishes keys) or padded standard base64. */
export function decodeBase64(text: string): Uint8Array {
  const std = text.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(std.padEnd(std.length + ((4 - (std.length % 4)) % 4), '='));
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

/** Build a trust set from `{ keyId: base64url-or-bytes }`. Throws when a key is not 32 raw bytes. */
export function createTrustSet(
  keys: Readonly<Record<string, string | Uint8Array>>,
  revoked: Iterable<string> = [],
): SkillxTrustSet {
  const map = new Map<string, Uint8Array>();
  for (const [keyId, key] of Object.entries(keys)) {
    const raw = typeof key === 'string' ? decodeBase64(key) : key;
    if (raw.length !== 32) throw new Error(`SkillX key ${keyId} is not a raw Ed25519 public key`);
    map.set(keyId, raw);
  }
  return { keys: map, revoked: new Set(revoked) };
}

/** The default trust: the production SkillX registry key only. Fixture test keys are never included. */
export function defaultTrustSet(revoked: Iterable<string> = []): SkillxTrustSet {
  return createTrustSet({ [SKILLX_PRODUCTION_KEY.keyId]: SKILLX_PRODUCTION_KEY.publicKey }, revoked);
}

/** A copy of `trust` that also revokes `ids`. Revocation only grows. */
export function withRevoked(trust: SkillxTrustSet, ids: Iterable<string>): SkillxTrustSet {
  return { keys: trust.keys, revoked: new Set([...trust.revoked, ...ids]) };
}

/** Check a padded base64 Ed25519 signature over `payload` with the trusted key for `keyId`. */
export async function verifySignature(
  trust: SkillxTrustSet,
  keyId: string,
  signature: string,
  payload: Uint8Array,
): Promise<void> {
  if (trust.revoked.has(keyId)) throw verifyFail('signature.revoked_key', 'keyId', `key ${keyId} is revoked`);
  const raw = trust.keys.get(keyId);
  if (!raw) throw verifyFail('signature.unknown_key', 'keyId', `key ${keyId} is not trusted`);
  let key: CryptoKey;
  try {
    key = await crypto.subtle.importKey('raw', raw as Uint8Array<ArrayBuffer>, { name: 'Ed25519' }, false, ['verify']);
  } catch {
    throw verifyFail('signature.invalid_key', 'keyId', `key ${keyId} is not an Ed25519 public key`);
  }
  let sig: Uint8Array;
  try {
    sig = decodeBase64(signature);
  } catch {
    throw verifyFail('signature.mismatch', 'signature', 'signature is not base64');
  }
  const ok =
    sig.length === 64 &&
    (await crypto.subtle.verify(
      { name: 'Ed25519' },
      key,
      sig as Uint8Array<ArrayBuffer>,
      payload as Uint8Array<ArrayBuffer>,
    ));
  if (!ok) throw verifyFail('signature.mismatch', 'signature', `signature does not verify with key ${keyId}`);
}

export interface VerifiedRelease extends ReleaseManifest {
  /** `sha256:` hex of the signing payload; recorded with `keyId` as the verification result. */
  manifestDigest: string;
  /** The exact verified manifest bytes. */
  document: Uint8Array;
  /** The parsed canonical object, for status checks. */
  object: JsonObject;
}

/** Verify a served manifest document alone; matching it to a request is the caller's job. */
export async function verifyReleaseManifest(doc: Uint8Array, trust: SkillxTrustSet): Promise<VerifiedRelease> {
  let obj: JsonObject;
  try {
    obj = parseCanonicalObject(doc);
  } catch (err) {
    throw verifyFail('release.non_canonical', '', err instanceof Error ? err.message : 'unparsable document');
  }
  const manifest = decodeManifest(obj);
  const digest = await treeDigest(manifest.files);
  if (digest !== manifest.releaseDigest) {
    throw verifyFail('release.tree_digest_mismatch', 'releaseDigest', `files digest ${digest}`);
  }
  const payload = signingPayload(obj);
  await verifySignature(trust, manifest.keyId, manifest.signature, payload);
  return { ...manifest, manifestDigest: `sha256:${await sha256Hex(payload)}`, document: doc.slice(), object: obj };
}
