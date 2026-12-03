/**
 * Strict structure of `skillx.release/v1` and `skillx.release/v2` manifests, decoded in the SkillX
 * member order. v2 is v1 plus a required, closed `provenance` member.
 */
import type { JsonObject } from './canonical-json.js';
import { verifyFail } from './errors.js';
import { checkPublisher, checkReservedAlias, type ReleaseProvider, splitIdentity } from './identity.js';
import {
  arrayMember,
  COMMIT_PATTERN,
  checkMembers,
  DIGEST_PATTERN,
  FILE_HASH_PATTERN,
  intMember,
  isObject,
  isValidVersion,
  KEY_ID_PATTERN,
  LABEL_PATTERN,
  objectMember,
  patternMember,
  SIGNATURE_PATTERN,
  stringMember,
  timestampMember,
} from './schema-fields.js';
import {
  checkTree,
  compareUtf8,
  isNoisePath,
  MODE_EXECUTABLE,
  MODE_REGULAR,
  type TreeFile,
  validateTreePath,
} from './skill-tree.js';

export const MANIFEST_SCHEMA_V1 = 'skillx.release/v1';
export const MANIFEST_SCHEMA_V2 = 'skillx.release/v2';
export type ManifestSchema = typeof MANIFEST_SCHEMA_V1 | typeof MANIFEST_SCHEMA_V2;

const MEMBERS_V1 = [
  'artifactDigest',
  'artifactSize',
  'channel',
  'createdAt',
  'declaredScripts',
  'fileCount',
  'files',
  'identity',
  'keyId',
  'kind',
  'publisher',
  'releaseDigest',
  'schemaVersion',
  'signature',
  'signatureAlgorithm',
  'sourceProvenance',
  'treeSize',
  'version',
];
const MEMBERS_V2 = [...MEMBERS_V1, 'provenance'];
const PUBLISHER_VERIFICATIONS = ['admin', 'github', 'none'];
const KIT_ORIGINS = ['remote-signed', 'local-dev'];

export interface ReleaseManifest {
  schemaVersion: ManifestSchema;
  /** `skillx` for v1; `skillx` or `kit` (an `@agentkit` foundation mirror) for v2. */
  provider: ReleaseProvider;
  /** The origin a kit release claims; registry-countersigned, never a trust upgrade. */
  kitOrigin?: string;
  identity: string;
  version: string;
  channel: string;
  kind: string;
  createdAt: string;
  releaseDigest: string;
  artifactDigest: string;
  artifactSize: number;
  files: TreeFile[];
  treeSize: number;
  publisher: { handle: string; verifiedBy: string };
  sourceProvenance: { repo: string; commit: string; path: string } | null;
  declaredScripts: string[];
  keyId: string;
  signature: string;
}

/** Decode and validate the structure; throws SkillxVerifyError. Digest and signature are checked by the verifier. */
export function decodeManifest(obj: JsonObject): ReleaseManifest {
  const schema = obj.schemaVersion;
  if (typeof schema === 'string' && schema !== MANIFEST_SCHEMA_V1 && schema !== MANIFEST_SCHEMA_V2) {
    throw verifyFail('unsupported_value', 'schemaVersion', `${JSON.stringify(schema)} is not a known manifest schema`);
  }
  checkMembers(obj, '', schema === MANIFEST_SCHEMA_V2 ? MEMBERS_V2 : MEMBERS_V1);
  const schemaVersion = stringMember(obj, '', 'schemaVersion') as ManifestSchema;
  const { provider, kitOrigin } = decodeReleaseProvenance(obj, schemaVersion);

  const identity = stringMember(obj, '', 'identity');
  checkPublisher(identity, provider);
  if (schemaVersion === MANIFEST_SCHEMA_V2 && provider === 'skillx') checkReservedAlias(identity);
  const version = stringMember(obj, '', 'version');
  if (!isValidVersion(version)) throw verifyFail('pattern', 'version', `${JSON.stringify(version)} is not SemVer`);

  const channel = patternMember(obj, '', 'channel', LABEL_PATTERN);
  const kind = patternMember(obj, '', 'kind', LABEL_PATTERN);
  timestampMember(obj, '', 'createdAt');
  const createdAt = obj.createdAt as string;
  const releaseDigest = patternMember(obj, '', 'releaseDigest', DIGEST_PATTERN);
  const artifactDigest = patternMember(obj, '', 'artifactDigest', DIGEST_PATTERN);
  const artifactSize = intMember(obj, '', 'artifactSize');
  const files = decodeFiles(obj);

  const fileCount = intMember(obj, '', 'fileCount');
  if (fileCount !== files.length) throw verifyFail('mismatch', 'fileCount', `files lists ${files.length}`);
  const treeSize = intMember(obj, '', 'treeSize');
  if (treeSize !== files.reduce((n, f) => n + f.size, 0))
    throw verifyFail('mismatch', 'treeSize', 'not the files total');

  const publisher = decodePublisher(obj, identity);
  const sourceProvenance = decodeSourceProvenance(obj);
  const declaredScripts = decodeDeclaredScripts(obj, files);
  const keyId = patternMember(obj, '', 'keyId', KEY_ID_PATTERN);
  const algorithm = stringMember(obj, '', 'signatureAlgorithm');
  if (algorithm !== 'ed25519')
    throw verifyFail('unsupported_value', 'signatureAlgorithm', `${algorithm} is not ed25519`);
  const signature = patternMember(obj, '', 'signature', SIGNATURE_PATTERN);

  const manifest: ReleaseManifest = {
    schemaVersion,
    provider,
    identity,
    version,
    channel,
    kind,
    createdAt,
    releaseDigest,
    artifactDigest,
    artifactSize,
    files,
    treeSize,
    publisher,
    sourceProvenance,
    declaredScripts,
    keyId,
    signature,
  };
  if (kitOrigin !== undefined) manifest.kitOrigin = kitOrigin;
  return manifest;
}

function decodeReleaseProvenance(obj: JsonObject, schema: ManifestSchema) {
  if (schema === MANIFEST_SCHEMA_V1) return { provider: 'skillx' as const, kitOrigin: undefined };
  const p = objectMember(obj, '', 'provenance');
  if (p.provider !== 'kit') {
    checkMembers(p, 'provenance', ['provider']);
    if (p.provider !== 'skillx') throw verifyFail('unsupported_value', 'provenance.provider', 'not skillx or kit');
    return { provider: 'skillx' as const, kitOrigin: undefined };
  }
  checkMembers(p, 'provenance', ['origin', 'provider']);
  if (typeof p.origin !== 'string' || !KIT_ORIGINS.includes(p.origin)) {
    throw verifyFail('unsupported_value', 'provenance.origin', 'not remote-signed or local-dev');
  }
  return { provider: 'kit' as const, kitOrigin: p.origin };
}

function decodeFiles(obj: JsonObject): TreeFile[] {
  const files: TreeFile[] = [];
  const seen = new Set<string>();
  for (const [i, item] of arrayMember(obj, '', 'files').entries()) {
    const field = `files[${i}]`;
    if (!isObject(item)) throw verifyFail('type', field, 'not an object');
    checkMembers(item, field, ['mode', 'path', 'sha256', 'size']);
    const path = stringMember(item, field, 'path');
    const mode = stringMember(item, field, 'mode');
    const sha256 = patternMember(item, field, 'sha256', FILE_HASH_PATTERN);
    const size = intMember(item, field, 'size');
    if (mode !== MODE_REGULAR && mode !== MODE_EXECUTABLE) throw verifyFail('unsupported_value', `${field}.mode`, mode);
    if (isNoisePath(path)) throw verifyFail('tree.unsafe_path', `${field}.path`, 'excluded noise');
    validateTreePath(path, `${field}.path`);
    if (seen.has(path)) throw verifyFail('duplicate', `${field}.path`, 'listed twice');
    const prev = files[i - 1];
    if (prev && compareUtf8(path, prev.path) < 0) throw verifyFail('order', `${field}.path`, 'not in byte order');
    seen.add(path);
    files.push({ path, mode, sha256, size });
  }
  checkTree(files);
  return files;
}

function decodePublisher(obj: JsonObject, identity: string) {
  const p = objectMember(obj, '', 'publisher');
  checkMembers(p, 'publisher', ['handle', 'verifiedBy']);
  const handle = stringMember(p, 'publisher', 'handle');
  const verifiedBy = stringMember(p, 'publisher', 'verifiedBy');
  if (handle !== splitIdentity(identity).publisher)
    throw verifyFail('mismatch', 'publisher.handle', 'not the identity publisher');
  if (!PUBLISHER_VERIFICATIONS.includes(verifiedBy))
    throw verifyFail('unsupported_value', 'publisher.verifiedBy', verifiedBy);
  return { handle, verifiedBy };
}

function decodeSourceProvenance(obj: JsonObject) {
  if (obj.sourceProvenance === null) return null;
  const p = objectMember(obj, '', 'sourceProvenance');
  checkMembers(p, 'sourceProvenance', ['commit', 'path', 'repo']);
  const repo = stringMember(p, 'sourceProvenance', 'repo');
  const url = URL.canParse(repo) ? new URL(repo) : undefined;
  if (url?.protocol !== 'https:' || !url.host || url.username || url.password) {
    throw verifyFail('format', 'sourceProvenance.repo', 'not an https URL');
  }
  const commit = patternMember(p, 'sourceProvenance', 'commit', COMMIT_PATTERN);
  return { repo, commit, path: stringMember(p, 'sourceProvenance', 'path') };
}

function decodeDeclaredScripts(obj: JsonObject, files: TreeFile[]): string[] {
  const scripts: string[] = [];
  for (const [i, item] of arrayMember(obj, '', 'declaredScripts').entries()) {
    const field = `declaredScripts[${i}]`;
    if (typeof item !== 'string') throw verifyFail('type', field, 'not a string');
    if (scripts.includes(item)) throw verifyFail('duplicate', field, 'declared twice');
    if (!files.some((f) => f.path === item)) throw verifyFail('not_found', field, 'not a listed file');
    scripts.push(item);
  }
  return scripts;
}

/** A file read paths may request: neither executable nor a declared script (contract 10.1). */
export function isReadable(release: ReleaseManifest, file: TreeFile): boolean {
  return file.mode !== MODE_EXECUTABLE && !release.declaredScripts.includes(file.path);
}
