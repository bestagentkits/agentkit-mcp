import {
  ArtifactError,
  type ArtifactService,
  type ArtifactView,
  sha256Hex,
  type TransferTarget,
  validFilename,
} from '../artifacts/artifact-service.js';
import { findOwnedArtifact } from '../artifacts/artifact-store.js';
import {
  type ArtifactMimeType,
  INSPECTION_CHUNK_BYTES,
  inspectContent,
  isArtifactMimeType,
  type QuarantineReason,
} from '../artifacts/content-inspection.js';
import { isJsonSyntax } from '../artifacts/json-syntax.js';
import type { Principal } from '../auth/principal.js';
import { DEFAULT_UPSTREAM_MAX_RESULT_BYTES, MAX_UPSTREAM_MAX_RESULT_BYTES } from '../config.js';
import type { OwnerScope } from '../store/owner-scope.js';
import { revealsSecret } from '../upstream/upstream-error.js';

/**
 * What to do with a REST response body: classify it as JSON, UTF-8 text or binary, answer JSON and
 * text inline while they fit the inline cap, and store binary or oversized bodies as an artifact of
 * the caller, through the artifact service, so its quota, size limit, content inspection, expiry,
 * audit and download intents apply as to any upload. The caller gets an artifact reference and a
 * short-lived authorized download target, never the bytes or a storage location.
 */

/** Largest body answered inline: the upstream result cap. */
export const DEFAULT_MAX_INLINE_RESULT_BYTES = DEFAULT_UPSTREAM_MAX_RESULT_BYTES;
/** Largest body stored as an artifact (the artifact service's own limit may be lower). */
export const DEFAULT_MAX_BINARY_RESULT_BYTES = MAX_UPSTREAM_MAX_RESULT_BYTES;

export type ResultKind = 'json' | 'text' | 'binary';

export interface ResultClassification {
  kind: ResultKind;
  /** The declared media type, lower-cased and without parameters; null when absent or malformed. */
  mediaType: string | null;
  /** Body size in bytes. */
  bytes: number;
}

const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/** The media type and charset of a `Content-Type` header, or null when it is absent or malformed. */
export function parseContentType(header: string | null | undefined): { mediaType: string; charset?: string } | null {
  if (!header || header.length > 1024) return null;
  const [essence = '', ...params] = header.split(';');
  const [type, subtype, extra] = essence.trim().toLowerCase().split('/');
  if (!type || !subtype || extra !== undefined || !TOKEN.test(type) || !TOKEN.test(subtype)) return null;
  let charset: string | undefined;
  for (const param of params) {
    const eq = param.indexOf('=');
    if (eq < 0) continue;
    if (param.slice(0, eq).trim().toLowerCase() !== 'charset') continue;
    charset = param
      .slice(eq + 1)
      .trim()
      .replace(/^"(.*)"$/, '$1')
      .toLowerCase();
  }
  return { mediaType: `${type}/${subtype}`, ...(charset ? { charset } : {}) };
}

function isJsonType(mediaType: string): boolean {
  return mediaType === 'application/json' || mediaType.endsWith('+json');
}

const TEXTUAL_APPLICATION_TYPES: ReadonlySet<string> = new Set([
  'application/xml',
  'application/javascript',
  'application/ecmascript',
  'application/x-www-form-urlencoded',
  'application/yaml',
  'application/x-yaml',
  'application/x-ndjson',
  'application/csv',
  'application/graphql',
  'application/sql',
]);

function isTextualType(mediaType: string): boolean {
  return mediaType.startsWith('text/') || mediaType.endsWith('+xml') || TEXTUAL_APPLICATION_TYPES.has(mediaType);
}

/**
 * Whether the bytes are UTF-8 text: they decode without error and hold no C0 control character but
 * tab, newline, form feed and carriage return. Decoded a chunk at a time, so no whole-body string.
 */
export function isUtf8Text(bytes: Uint8Array): boolean {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  try {
    for (let offset = 0; offset < bytes.length; offset += INSPECTION_CHUNK_BYTES) {
      const end = Math.min(offset + INSPECTION_CHUNK_BYTES, bytes.length);
      const text = decoder.decode(bytes.subarray(offset, end), { stream: end < bytes.length });
      // biome-ignore lint/suspicious/noControlCharactersInRegex: detecting control characters is the point.
      if (/[\u0000-\u0008\u000b\u000e-\u001f\u007f]/.test(text)) return false;
    }
    decoder.decode();
  } catch {
    return false;
  }
  return true;
}

/**
 * Classify a response body. A declared non-textual type (an image, a PDF, `application/octet-stream`)
 * is binary whatever the bytes; a declared JSON type is JSON only when the bytes are valid JSON; a
 * declared text type, or no type, is text when the bytes are UTF-8 text (no type and valid JSON is
 * JSON); a charset other than UTF-8 or ASCII is binary, since only UTF-8 is decoded.
 */
export function classifyResult(contentType: string | null | undefined, bytes: Uint8Array): ResultClassification {
  const parsed = parseContentType(contentType);
  const mediaType = parsed?.mediaType ?? null;
  const size = bytes.byteLength;
  const result = (kind: ResultKind): ResultClassification => ({ kind, mediaType, bytes: size });
  const charset = parsed?.charset;
  if (charset !== undefined && charset !== 'utf-8' && charset !== 'utf8' && charset !== 'us-ascii') {
    return result('binary');
  }
  const declaredJson = mediaType !== null && isJsonType(mediaType);
  if (mediaType !== null && !declaredJson && !isTextualType(mediaType)) return result('binary');
  if (!isUtf8Text(bytes)) return result('binary');
  if ((declaredJson || mediaType === null) && isJsonSyntax(bytes, INSPECTION_CHUNK_BYTES)) return result('json');
  return result('text');
}

export interface ResultLimits {
  /** Largest JSON or text body answered inline. */
  maxInlineBytes: number;
  /** Largest body stored as an artifact. */
  maxBinaryBytes: number;
}

export const DEFAULT_RESULT_LIMITS: Readonly<ResultLimits> = Object.freeze({
  maxInlineBytes: DEFAULT_MAX_INLINE_RESULT_BYTES,
  maxBinaryBytes: DEFAULT_MAX_BINARY_RESULT_BYTES,
});

export type ResultPlan =
  | { action: 'inline'; kind: 'json' | 'text' }
  | { action: 'artifact'; reason: 'binary' | 'too_large'; mimeType: ArtifactMimeType }
  | { action: 'refuse'; reason: 'too_large'; maxBytes: number };

/** The artifact type a body is stored under: its declared type when the artifact service allows it. */
export function artifactMimeType(classification: ResultClassification): ArtifactMimeType {
  const { kind, mediaType } = classification;
  if (mediaType !== null && isArtifactMimeType(mediaType)) return mediaType;
  if (kind === 'json') return 'application/json';
  if (kind === 'text') return 'text/plain';
  return 'application/octet-stream';
}

/** Whether a classified body is answered inline, stored as an artifact, or refused as too large. */
export function planResult(classification: ResultClassification, limits: Partial<ResultLimits> = {}): ResultPlan {
  const { maxInlineBytes, maxBinaryBytes } = { ...DEFAULT_RESULT_LIMITS, ...limits };
  const { kind, bytes } = classification;
  if (kind !== 'binary' && bytes <= maxInlineBytes) return { action: 'inline', kind };
  if (bytes > maxBinaryBytes) return { action: 'refuse', reason: 'too_large', maxBytes: maxBinaryBytes };
  return {
    action: 'artifact',
    reason: kind === 'binary' ? 'binary' : 'too_large',
    mimeType: artifactMimeType(classification),
  };
}

export interface BinaryResultMeta {
  /** The response's `Content-Type`. */
  contentType: string | null;
  /** A filename for the artifact; replaced by a neutral one when it is not a valid filename. */
  filename?: string;
  ttlSeconds?: number;
  /** The connection the result came from, recorded on the artifact. */
  connectionId?: string;
  /** Largest body stored; the artifact service's own limit applies too. */
  maxBytes?: number;
  /**
   * The credential values the body was fetched with. Bytes holding any form of one (encoded or
   * escaped, see `revealsSecret`) are refused (`redacted`), never stored: bytes cannot be patched.
   */
  secrets: readonly string[];
}

export interface StoredBinaryResult {
  ok: true;
  artifactId: string;
  /** Where the bytes can be fetched with `download.headers`; absent when no download could be issued. */
  downloadUrl?: string;
  /** The authorized, short-lived download target (method, URL, intent header, expiry). */
  download?: TransferTarget;
  bytes: number;
  contentType: ArtifactMimeType;
  sha256: string;
  expiresAt: string;
}

export type BinaryResultRefusalCode =
  | 'artifacts_disabled'
  | 'binary_too_large'
  | 'artifact_quota_exceeded'
  | 'artifact_refused'
  | 'artifact_quarantined'
  | 'storage_unavailable'
  | 'rate_limited'
  | 'redacted';

export interface BinaryResultRefusal {
  ok: false;
  code: BinaryResultRefusalCode;
  message: string;
  /** For `artifact_quarantined`: why content inspection held the bytes back. */
  quarantineReason?: QuarantineReason;
  /** For `binary_too_large`: the limit. */
  maxBytes?: number;
}

const EXTENSIONS: Record<ArtifactMimeType, string> = {
  'application/json': 'json',
  'application/octet-stream': 'bin',
  'application/pdf': 'pdf',
  'application/gzip': 'gz',
  'application/x-tar': 'tar',
  'application/zip': 'zip',
  'image/gif': 'gif',
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'text/csv': 'csv',
  'text/markdown': 'md',
  'text/plain': 'txt',
};

const REFUSALS: Partial<Record<ArtifactError['code'], BinaryResultRefusalCode>> = {
  artifact_quota_exceeded: 'artifact_quota_exceeded',
  artifact_too_large: 'binary_too_large',
  artifact_refused: 'artifact_refused',
  storage_unavailable: 'storage_unavailable',
  rate_limited: 'rate_limited',
};

/**
 * Store a response body as an artifact of `owner` and issue an authorized download target. The body
 * is created, received and finalized through the artifact service; the declared type is kept only
 * when the bytes match it (otherwise `application/octet-stream`). A body content inspection would
 * quarantine (archives, active markup) cannot be served, so it is deleted and refused, as are
 * executables. Refusals the caller can act on (artifacts disabled, too large, quota, inspection,
 * storage, rate limit) are returned typed; anything else is thrown.
 */
export async function storeBinaryResult(
  artifacts: ArtifactService | undefined,
  owner: { principal: Principal; scope: OwnerScope },
  bytes: Uint8Array,
  meta: BinaryResultMeta,
): Promise<StoredBinaryResult | BinaryResultRefusal> {
  if (!artifacts) {
    return { ok: false, code: 'artifacts_disabled', message: 'Artifacts are not enabled on this instance' };
  }
  const maxBytes = Math.min(meta.maxBytes ?? DEFAULT_MAX_BINARY_RESULT_BYTES, artifacts.deps.maxBytes);
  if (bytes.byteLength > maxBytes) {
    return {
      ok: false,
      code: 'binary_too_large',
      message: `Results stored as artifacts are limited to ${maxBytes} bytes`,
      maxBytes,
    };
  }
  if (bytesRevealSecret(bytes, meta.secrets)) {
    return { ok: false, code: 'redacted', message: 'The result holds the connection credential, so it was withheld' };
  }
  const declared = artifactMimeType(classifyResult(meta.contentType, bytes));
  const mimeType: ArtifactMimeType =
    declared === 'application/octet-stream' || inspectContent(bytes, declared).verdict === 'accept'
      ? declared
      : 'application/octet-stream';
  const filename =
    meta.filename !== undefined && validFilename(meta.filename) ? meta.filename : `result.${EXTENSIONS[mimeType]}`;
  const { principal, scope } = owner;
  const { db, now } = artifacts.deps;
  try {
    const sha256 = await sha256Hex(bytes);
    const created = await artifacts.createUpload(principal, scope, {
      filename,
      mimeType,
      size: bytes.byteLength,
      sha256,
      ...(meta.ttlSeconds === undefined ? {} : { ttlSeconds: meta.ttlSeconds }),
      ...(meta.connectionId === undefined ? {} : { connectionId: meta.connectionId }),
    });
    const id = created.artifact.id;
    const pending = await findOwnedArtifact(db, principal.subject, id, now());
    if (!pending) throw new ArtifactError('artifact_not_found', 'The result artifact was removed before it was stored');
    await artifacts.receiveInline(principal, pending, bytes);
    const uploaded = await findOwnedArtifact(db, principal.subject, id, now());
    if (!uploaded)
      throw new ArtifactError('artifact_not_found', 'The result artifact was removed before it was stored');
    const { artifact } = await artifacts.finalize(principal, uploaded);
    const settled = await findOwnedArtifact(db, principal.subject, id, now());
    if (artifact.status !== 'ready' || !settled) {
      if (settled) await artifacts.delete(principal, settled).catch(() => undefined);
      return {
        ok: false,
        code: 'artifact_quarantined',
        message: 'Content inspection held the result back, so it cannot be downloaded',
        ...(artifact.quarantineReason ? { quarantineReason: artifact.quarantineReason as QuarantineReason } : {}),
      };
    }
    return stored(artifact, await artifacts.downloadTarget(settled));
  } catch (error) {
    const code = error instanceof ArtifactError ? REFUSALS[error.code] : undefined;
    if (!code || !(error instanceof ArtifactError)) throw error;
    return { ok: false, code, message: error.message, ...(code === 'binary_too_large' ? { maxBytes } : {}) };
  }
}

/**
 * Whether `bytes` hold any form of a secret: read one character per byte (so every ASCII encoding is
 * found whatever the declared type), and as UTF-8 too when they are not plain ASCII.
 */
function bytesRevealSecret(bytes: Uint8Array, secrets: readonly string[]): boolean {
  if (secrets.length === 0) return false;
  let latin1 = '';
  let ascii = true;
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    const chunk = bytes.subarray(offset, offset + 8192);
    latin1 += String.fromCharCode(...chunk);
    if (ascii && chunk.some((byte) => byte > 0x7f)) ascii = false;
  }
  if (revealsSecret(latin1, secrets)) return true;
  return !ascii && revealsSecret(new TextDecoder('utf-8').decode(bytes), secrets);
}

function stored(artifact: ArtifactView, download: TransferTarget): StoredBinaryResult {
  return {
    ok: true,
    artifactId: artifact.id,
    downloadUrl: download.url,
    download,
    bytes: artifact.size,
    contentType: artifact.mimeType,
    sha256: artifact.sha256 ?? '',
    expiresAt: artifact.expiresAt,
  };
}
