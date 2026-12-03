/**
 * `skillx.release-status/v1` verification in the SkillX consumer order. SkillX serves no status
 * endpoint yet (source contract sections 2 and 11), so nothing calls this over the network; it is the
 * checked contract for when one is served.
 */
import { bytesEqual, type JsonObject, type JsonValue, parseCanonicalObject, signingPayload } from './canonical-json.js';
import { verifyFail } from './errors.js';
import {
  checkMembers,
  DIGEST_PATTERN,
  intMember,
  KEY_ID_PATTERN,
  parseTimestamp,
  patternMember,
  SIGNATURE_PATTERN,
  stringMember,
  timestampMember,
} from './schema-fields.js';
import { type SkillxTrustSet, type VerifiedRelease, verifySignature } from './verify.js';

export const STATUS_SCHEMA = 'skillx.release-status/v1';
export type ReleaseState = 'draft' | 'published' | 'yanked' | 'quarantined';

const TRANSITIONS: Record<ReleaseState, ReleaseState[]> = {
  draft: ['draft', 'published'],
  published: ['published', 'yanked', 'quarantined'],
  yanked: ['yanked', 'published'],
  quarantined: ['quarantined', 'yanked'],
};
const REQUIRED = [
  'expiresAt',
  'issuedAt',
  'keyId',
  'manifestDigest',
  'releaseDigest',
  'schemaVersion',
  'sequence',
  'signature',
  'signatureAlgorithm',
  'state',
];
const MAX_REASON_BYTES = 512;
const MAX_LIFETIME_MS = 7 * 24 * 3600 * 1000;
const MAX_CLOCK_SKEW_MS = 300 * 1000;
const BAD_REASON_CHAR = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/u;

export interface ReleaseStatus {
  state: ReleaseState;
  reason?: string;
  sequence: number;
  issuedAt: number;
  expiresAt: number;
  manifestDigest: string;
  releaseDigest: string;
  keyId: string;
  signature: string;
}

function decodeStatus(obj: JsonObject): ReleaseStatus {
  checkMembers(obj, '', REQUIRED, ['reason']);
  if (stringMember(obj, '', 'schemaVersion') !== STATUS_SCHEMA) {
    throw verifyFail('unsupported_value', 'schemaVersion', `not ${STATUS_SCHEMA}`);
  }
  const state = stringMember(obj, '', 'state');
  if (!Object.hasOwn(TRANSITIONS, state)) throw verifyFail('status.unknown_state', 'state', `${state} is not a state`);
  const status = { state: state as ReleaseState } as ReleaseStatus;
  if (Object.hasOwn(obj, 'reason')) status.reason = decodeReason(obj.reason as JsonValue);
  status.signature = patternMember(obj, '', 'signature', SIGNATURE_PATTERN);
  status.keyId = patternMember(obj, '', 'keyId', KEY_ID_PATTERN);
  if (stringMember(obj, '', 'signatureAlgorithm') !== 'ed25519') {
    throw verifyFail('unsupported_value', 'signatureAlgorithm', 'not ed25519');
  }
  status.releaseDigest = patternMember(obj, '', 'releaseDigest', DIGEST_PATTERN);
  status.manifestDigest = patternMember(obj, '', 'manifestDigest', DIGEST_PATTERN);
  status.sequence = intMember(obj, '', 'sequence');
  if (status.sequence < 1) throw verifyFail('type', 'sequence', 'sequence starts at 1');
  status.issuedAt = timestampMember(obj, '', 'issuedAt');
  status.expiresAt = timestampMember(obj, '', 'expiresAt');
  if (status.issuedAt >= status.expiresAt || status.expiresAt > status.issuedAt + MAX_LIFETIME_MS) {
    throw verifyFail('status.invalid_lifetime', 'expiresAt', 'lifetime must be positive and at most 7 days');
  }
  if (status.sequence === 1 && state !== 'draft' && state !== 'published') {
    throw verifyFail('status.invalid_transition', 'state', 'the first status must be draft or published');
  }
  return status;
}

function decodeReason(v: JsonValue): string {
  if (typeof v !== 'string') throw verifyFail('type', 'reason', 'not a string');
  const bytes = new TextEncoder().encode(v).length;
  if (bytes === 0 || bytes > MAX_REASON_BYTES) throw verifyFail('length', 'reason', `${bytes} bytes`);
  if (BAD_REASON_CHAR.test(v)) throw verifyFail('format', 'reason', 'control, format or separator character');
  return v;
}

function reachable(from: ReleaseState, to: ReleaseState, steps: number): boolean {
  let current = new Set<ReleaseState>([from]);
  for (let i = 0; i < Math.min(steps, 4); i++) current = new Set([...current].flatMap((s) => TRANSITIONS[s]));
  return current.has(to);
}

function checkSuccession(previousDoc: Uint8Array, nextDoc: Uint8Array, next: ReleaseStatus): void {
  let prev: ReleaseStatus;
  try {
    prev = decodeStatus(JSON.parse(new TextDecoder().decode(previousDoc)) as JsonObject);
  } catch {
    throw verifyFail('status.non_canonical', 'previous', 'the accepted status does not decode');
  }
  if (prev.manifestDigest !== next.manifestDigest) return;
  if (next.sequence < prev.sequence) throw verifyFail('status.rollback', 'sequence', 'below the accepted sequence');
  if (next.sequence === prev.sequence) {
    if (!bytesEqual(previousDoc, nextDoc))
      throw verifyFail('status.conflict', 'sequence', 'accepted with other content');
    return;
  }
  if (next.issuedAt <= prev.issuedAt) throw verifyFail('status.issued_at_regression', 'issuedAt', 'not after accepted');
  if (!reachable(prev.state, next.state, next.sequence - prev.sequence)) {
    throw verifyFail('status.invalid_transition', 'state', `${prev.state} cannot reach ${next.state}`);
  }
}

/**
 * Verify a status document against a verified manifest at `now` (ms), succeeding `previous`, the last
 * accepted status bytes of the same manifest, when given. Throws SkillxVerifyError.
 */
export async function verifyReleaseStatus(
  doc: Uint8Array,
  release: VerifiedRelease,
  options: { trust: SkillxTrustSet; now: number; previous?: Uint8Array },
): Promise<ReleaseStatus> {
  let obj: JsonObject;
  try {
    obj = parseCanonicalObject(doc);
  } catch (err) {
    throw verifyFail('status.non_canonical', '', err instanceof Error ? err.message : 'unparsable document');
  }
  const status = decodeStatus(obj);
  if (status.releaseDigest !== release.releaseDigest) throw verifyFail('status.digest_mismatch', 'releaseDigest', '');
  if (status.manifestDigest !== release.manifestDigest)
    throw verifyFail('status.manifest_mismatch', 'manifestDigest', '');
  const created = parseTimestamp(release.createdAt);
  if (created === undefined || status.issuedAt < created) {
    throw verifyFail('status.issued_before_release', 'issuedAt', 'issued before the release was created');
  }
  await verifySignature(options.trust, status.keyId, status.signature, signingPayload(obj));
  if (status.issuedAt > options.now + MAX_CLOCK_SKEW_MS) throw verifyFail('status.not_yet_valid', 'issuedAt', '');
  if (options.now > status.expiresAt) throw verifyFail('status.expired', 'expiresAt', '');
  if (options.previous) checkSuccession(options.previous, doc, status);
  return status;
}
