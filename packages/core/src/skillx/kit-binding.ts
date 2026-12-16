/**
 * `skillx.kit-binding/v1` verification, ported from `verifyKitBinding` of `@skillx/contracts`
 * (nextlevelbuilder/skillx `packages/contracts/src/kit-binding.ts`; that package is not published).
 * A binding links one signed `@agentkit/*` SkillX release to the agentkit.best kit release digests
 * it ships in; an entitlement lease package `{id, digest}` covers the release when `id` equals the
 * binding's `kit` and `digest` is listed. Verification never throws on document input.
 */
import { type JsonObject, parseCanonicalObject, signingPayload } from './canonical-json.js';
import { SkillxVerifyError } from './errors.js';
import type { SkillxTrustSet, VerifiedRelease } from './verify.js';
import { verifySignature } from './verify.js';

export const KIT_BINDING_SCHEMA = 'skillx.kit-binding/v1';
export const MAX_KIT_RELEASE_DIGESTS = 64;
export const AGENTKIT_KIT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const DIGEST = /^sha256:[a-f0-9]{64}$/;
const IDENTITY = /^@agentkit\/[a-z0-9][a-z0-9._-]*$/;
const VERSION =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?$/;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const KIT_SOURCE_PATH = /^kits\/([a-z0-9][a-z0-9-]{0,63})\/skills\/[^/]+$/;
const FIELDS = [
  'identity',
  'issuedAt',
  'keyId',
  'kit',
  'kitReleaseDigests',
  'manifestDigest',
  'releaseDigest',
  'schemaVersion',
  'signature',
  'signatureAlgorithm',
  'version',
];

export interface KitBinding {
  identity: string;
  version: string;
  releaseDigest: string;
  manifestDigest: string;
  kit: string;
  kitReleaseDigests: string[];
  issuedAt: string;
  keyId: string;
}

export type KitBindingResult = { valid: true; binding: KitBinding } | { valid: false; code: string; message: string };

const fail = (code: string, message: string): KitBindingResult => ({ valid: false, code, message });

/** The kit a verified manifest binds: only a kit-provider release from `kits/<kit>/skills/<dir>`. */
export function kitOfManifest(manifest: Pick<VerifiedRelease, 'provider' | 'sourceProvenance'>): string | null {
  if (manifest.provider !== 'kit') return null;
  return KIT_SOURCE_PATH.exec(manifest.sourceProvenance?.path ?? '')?.[1] ?? null;
}

function isTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || !TIMESTAMP.test(value)) return false;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === `${value.slice(0, -1)}.000Z`;
}

function structure(obj: JsonObject): string | null {
  const keys = Object.keys(obj).sort();
  if (keys.length !== FIELDS.length || keys.some((k, i) => k !== FIELDS[i]))
    return 'members differ from skillx.kit-binding/v1';
  if (obj.schemaVersion !== KIT_BINDING_SCHEMA) return 'unsupported schemaVersion';
  if (typeof obj.identity !== 'string' || !IDENTITY.test(obj.identity))
    return 'identity is not an @agentkit/<slug> name';
  if (typeof obj.version !== 'string' || !VERSION.test(obj.version)) return 'version is not SemVer';
  for (const field of ['releaseDigest', 'manifestDigest'] as const) {
    if (typeof obj[field] !== 'string' || !DIGEST.test(obj[field] as string)) return `${field} is not sha256:<hex>`;
  }
  if (typeof obj.kit !== 'string' || !AGENTKIT_KIT_ID_PATTERN.test(obj.kit)) return 'kit is not a kit ID';
  const digests = obj.kitReleaseDigests;
  if (!Array.isArray(digests) || digests.length === 0 || digests.length > MAX_KIT_RELEASE_DIGESTS) {
    return `kitReleaseDigests must list 1 to ${MAX_KIT_RELEASE_DIGESTS} digests`;
  }
  for (const [i, d] of digests.entries()) {
    if (typeof d !== 'string' || !DIGEST.test(d)) return 'kitReleaseDigests holds a non-digest';
    if (i > 0 && !(String(digests[i - 1]) < d)) return 'kitReleaseDigests must be unique and sorted';
  }
  if (!isTimestamp(obj.issuedAt)) return 'issuedAt is not an RFC 3339 UTC timestamp';
  if (typeof obj.keyId !== 'string' || obj.keyId === '') return 'keyId is missing';
  if (obj.signatureAlgorithm !== 'ed25519') return 'signatureAlgorithm is not ed25519';
  if (typeof obj.signature !== 'string') return 'signature is missing';
  return null;
}

/**
 * Verify received binding bytes against the verified release manifest it must describe: canonical
 * bytes, structure, the same identity, version, tree and manifest digest, the manifest's kit, then
 * the Ed25519 signature with a trusted, unrevoked SkillX key.
 */
export async function verifyKitBinding(
  document: string | Uint8Array,
  trust: SkillxTrustSet,
  manifest: VerifiedRelease,
): Promise<KitBindingResult> {
  let obj: JsonObject;
  try {
    obj = parseCanonicalObject(typeof document === 'string' ? new TextEncoder().encode(document) : document);
  } catch {
    return fail('kit_binding.non_canonical', 'binding is not canonical JSON');
  }
  const problem = structure(obj);
  if (problem) return fail('kit_binding.invalid', problem);
  const binding = obj as unknown as KitBinding & { signature: string };
  if (
    binding.identity !== manifest.identity ||
    binding.version !== manifest.version ||
    binding.releaseDigest !== manifest.releaseDigest
  ) {
    return fail('kit_binding.manifest_mismatch', 'binding describes another release');
  }
  if (binding.manifestDigest !== manifest.manifestDigest) {
    return fail('kit_binding.manifest_mismatch', 'binding describes another release manifest');
  }
  if (binding.kit !== kitOfManifest(manifest)) {
    return fail('kit_binding.kit_mismatch', "binding kit is not the kit of the manifest's signed source path");
  }
  try {
    await verifySignature(trust, binding.keyId, binding.signature, signingPayload(obj));
  } catch (err) {
    if (err instanceof SkillxVerifyError) return fail(err.reason, err.message);
    throw err;
  }
  const { signature: _s, ...rest } = binding;
  return { valid: true, binding: rest };
}

/** True when a lease package covers the bound release. */
export function kitBindingCovers(
  binding: Pick<KitBinding, 'kit' | 'kitReleaseDigests'>,
  leasePackage: { id: string; digest: string },
): boolean {
  return leasePackage.id === binding.kit && binding.kitReleaseDigests.includes(leasePackage.digest);
}
