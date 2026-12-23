import type { AuditEvent, AuditSink } from '../audit/audit.js';
import { mayCallHost, type Principal } from '../auth/principal.js';
import { SafeFetchError } from '../net/errors.js';
import { logFailure } from '../observability/log-line.js';
import type { OwnerScope } from '../store/owner-scope.js';
import { batchChanges, batchRows, type SqlDatabase, type SqlStatement } from '../store/sql.js';
import type { CredentialVault } from '../upstream/credential-vault.js';
import {
  type ArtifactIntent,
  DOWNLOAD_INTENT_TTL_MS,
  FINALIZE_WINDOW_MS,
  INTENT_HEADER,
  intentNonce,
  openIntent,
  principalDigest,
  sealIntent,
  UPLOAD_INTENT_TTL_MS,
} from './artifact-intents.js';
import {
  type ArtifactPrincipal,
  type ArtifactQuota,
  type ArtifactRecord,
  artifactUsage,
  claimUpload,
  closeWrites,
  collectableArtifacts,
  deleteCollected,
  dropArtifact,
  dueWrites,
  findLiveArtifact,
  findOwnedArtifact,
  findStoredArtifact,
  type Guard,
  insertArtifact,
  insertion,
  markDeleted,
  markUploaded,
  newArtifactId,
  noteLeftover,
  releaseUpload,
  reservation,
  sameBinding,
  settleArtifact,
  settlement,
  writeNote,
} from './artifact-store.js';
import {
  type ArtifactMimeType,
  type InspectionVerdict,
  inspectContent,
  isArtifactMimeType,
} from './content-inspection.js';
import { type ArtifactStorage, inTime, newStorageKey, STORAGE_TIMEOUT_MS } from './storage.js';

/**
 * The artifact gateway: creates upload intents, receives and verifies bytes, settles artifacts as
 * ready or quarantined, issues download intents, pulls from allowlisted transfer hosts, deletes, and
 * collects expired bytes. Every operation re-reads the artifact row and checks it belongs to the
 * caller; the transfer routes are authorized by an intent alone and check it against the row.
 */

/** Live artifacts one owner (or one service owner's clients together) may hold. */
export const MAX_ARTIFACTS_PER_OWNER = 100;
/** Bytes of live artifacts one owner may hold, declared sizes of pending uploads included. */
export const MAX_ARTIFACT_BYTES_PER_OWNER = 256 * 1024 * 1024;
export const DEFAULT_ARTIFACT_QUOTA: ArtifactQuota = {
  maxCount: MAX_ARTIFACTS_PER_OWNER,
  maxBytes: MAX_ARTIFACT_BYTES_PER_OWNER,
};
/** Retention of a finalized artifact unless its creator asks for another, in seconds. */
export const DEFAULT_ARTIFACT_TTL_S = 24 * 60 * 60;
export const MIN_ARTIFACT_TTL_S = 5 * 60;
export const MAX_ARTIFACT_TTL_S = 7 * 24 * 60 * 60;
/** Deadline of one upstream pull, connection plus body. */
export const PULL_TIMEOUT_MS = 30_000;
/** Longest filename kept. */
export const MAX_FILENAME_LENGTH = 255;

const SHA256_HEX = /^[0-9a-f]{64}$/;
const METADATA_PURPOSE = 'artifact.metadata';

export type ArtifactErrorCode =
  | 'artifact_not_found'
  | 'artifact_quota_exceeded'
  | 'invalid_intent'
  | 'artifact_upload_used'
  | 'artifact_too_large'
  | 'artifact_size_mismatch'
  | 'artifact_digest_mismatch'
  | 'artifact_refused'
  | 'artifact_not_uploaded'
  | 'artifact_integrity_failed'
  | 'artifact_not_ready'
  | 'transfer_host_not_allowed'
  | 'transfer_failed'
  | 'storage_unavailable'
  | 'rate_limited'
  | 'invalid_request';

const STATUS: Record<ArtifactErrorCode, 400 | 401 | 403 | 404 | 409 | 413 | 422 | 429 | 502 | 503> = {
  artifact_not_found: 404,
  artifact_quota_exceeded: 409,
  invalid_intent: 401,
  artifact_upload_used: 409,
  artifact_too_large: 413,
  artifact_size_mismatch: 422,
  artifact_digest_mismatch: 422,
  artifact_refused: 422,
  artifact_not_uploaded: 409,
  artifact_integrity_failed: 422,
  artifact_not_ready: 409,
  transfer_host_not_allowed: 403,
  transfer_failed: 502,
  storage_unavailable: 503,
  rate_limited: 429,
  invalid_request: 400,
};

/** Every code an artifact operation can be refused with. */
export const ARTIFACT_ERROR_CODES = Object.keys(STATUS) as ArtifactErrorCode[];

/** A refused artifact operation. Messages are gateway-written and never carry a token, URL path or filename. */
export class ArtifactError extends Error {
  override name = 'ArtifactError';
  readonly status: (typeof STATUS)[ArtifactErrorCode];
  constructor(
    readonly code: ArtifactErrorCode,
    message: string,
    /** Seconds until a `rate_limited` request can succeed. */
    readonly retryAfter?: number,
  ) {
    super(message);
    this.status = STATUS[code];
  }
}

export interface ArtifactServiceDeps {
  db: SqlDatabase;
  vault: CredentialVault;
  storage: ArtifactStorage;
  audit: AuditSink;
  now: () => number;
  /** This instance's origin: the audience of every intent and the base of transfer URLs. */
  origin: string;
  /** Largest artifact accepted, uploaded or pulled. */
  maxBytes: number;
  /** Hosts a pull may contact: exact names, or `*.example.com` for any subdomain of example.com. */
  transferHosts: readonly string[];
  /** SSRF-guarded fetch that sends no credentials and follows no redirect, with the given bounds. */
  pullFetch(limits: { maxResponseBytes: number; timeoutMs: number }): typeof fetch;
  quota?: ArtifactQuota;
  /**
   * Admit one transfer route request for the artifact once its intent checks out, or answer how long
   * to wait (a per-owner rate limit). Absent admits every request.
   */
  admitTransfer?(record: ArtifactRecord): Promise<{ retryAfter: number; message: string } | null>;
  /**
   * True the first time `key` is used for `owner` before `expiresAt`, false afterwards; lets a
   * download intent be audited once however many GETs it serves. Absent is always true.
   */
  firstUse?(owner: string, key: string, expiresAt: number): Promise<boolean>;
}

/** What callers see of an artifact. No storage key, sealed value or source path. */
export interface ArtifactView {
  id: string;
  filename: string;
  mimeType: ArtifactMimeType;
  size: number;
  sha256: string | null;
  status: 'pending' | 'ready' | 'quarantined';
  quarantineReason: string | null;
  origin: ArtifactRecord['origin'];
  uploaded: boolean;
  sourceHost: string | null;
  connectionId: string | null;
  clientId: string;
  createdAt: string;
  finalizedAt: string | null;
  expiresAt: string;
}

/** A transfer target: where to send (or fetch) bytes and the header that authorizes it. */
export interface TransferTarget {
  method: 'PUT' | 'GET';
  url: string;
  headers: Record<string, string>;
  expiresAt: string;
}

export interface NewUpload {
  filename: string;
  mimeType: ArtifactMimeType;
  size: number;
  sha256?: string | undefined;
  ttlSeconds?: number | undefined;
  connectionId?: string | undefined;
}

export interface NewPull {
  url: string;
  filename?: string | undefined;
  mimeType?: ArtifactMimeType | undefined;
  ttlSeconds?: number | undefined;
}

/** The right to store a file, which its caller can lose at any moment. */
export interface RunFileHold {
  /** True only while the caller still holds the right. Every change is made under it. */
  guard: Guard;
  /** When another caller may take over. */
  until: number;
  /** How long a write that was given up may still reach storage. */
  watchMs: number;
  /** What else changes in the transaction that settles the file. Each names the guard itself. */
  settled(outcome: { status: 'ready' | 'quarantined'; reason: string | null }): SqlStatement[];
}

/** A file of a Swarm run, fetched by the gateway itself. */
export interface RunFile {
  /** Chosen once by the caller, so that storing the same file again changes nothing. */
  id: string;
  principal: ArtifactPrincipal;
  filename: string;
  mimeType: ArtifactMimeType;
  sha256: string;
  bytes: Uint8Array;
  expiresAt: number;
  quota: ArtifactQuota;
  hold: RunFileHold;
}
export type KeptRunFile =
  | { status: 'ready' | 'quarantined' }
  | { status: 'refused'; reason: string }
  /** `not_held`: the right to store it was lost, and nothing of this call is left. */
  | { status: 'over_quota' | 'deleted' | 'not_held' };
const DELETED: KeptRunFile = { status: 'deleted' };

interface SealedMeta {
  filename: string;
  sourceUrl?: string;
}

export function artifactPrincipal(principal: Principal): ArtifactPrincipal {
  return { owner: principal.subject, clientId: principal.clientId, grantId: principal.grantId ?? null };
}

/** A principal for audit rows of a transfer route, which has no token: the gateway acting for the owner. */
export function transferPrincipal(record: { owner: string; clientId: string; grantId: string | null }): Principal {
  return {
    subject: record.owner,
    clientId: record.clientId,
    scopes: [],
    expiresAt: 0,
    kind: 'system',
    ...(record.grantId ? { grantId: record.grantId } : {}),
  };
}

/** A filename safe to store and to echo in a header: no path, no control character, at most 255 characters. */
export function validFilename(name: string): boolean {
  if (name.length < 1 || name.length > MAX_FILENAME_LENGTH) return false;
  if (name === '.' || name === '..' || name.trim() !== name) return false;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters is the point.
  return !/[\u0000-\u001f\u007f/\\]/.test(name);
}

export function validTtlSeconds(value: number | undefined): boolean {
  return (
    value === undefined || (Number.isSafeInteger(value) && value >= MIN_ARTIFACT_TTL_S && value <= MAX_ARTIFACT_TTL_S)
  );
}

/** Whether `host` (lowercase) is on the transfer allowlist. A `*.` entry matches subdomains only. */
export function transferHostAllowed(host: string, allowlist: readonly string[]): boolean {
  return allowlist.some((entry) =>
    entry.startsWith('*.') ? host.endsWith(entry.slice(1)) && host.length > entry.length - 1 : host === entry,
  );
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** First capacity of the upload buffer; it doubles from here as bytes arrive, up to the limit. */
const INITIAL_BODY_CAPACITY = 64 * 1024;

/**
 * The request body, or null once it passes `limit` bytes: refused from a larger `Content-Length`
 * before reading, else as soon as the streamed bytes pass it. Chunks are copied into one buffer as
 * they arrive, so the body is held once, never as a list of chunks plus their concatenation. The
 * buffer starts small and doubles, capped at `limit`, only when the bytes received need it: memory
 * follows what the client actually sent (at most about 1.5 times it while a doubling copies), never
 * the size it declared, so requests that declare a large body and send nothing hold almost nothing.
 */
export async function readCappedBytes(request: Request, limit: number): Promise<Uint8Array | null> {
  const declared = request.headers.get('content-length');
  if (declared !== null && /^\d+$/.test(declared) && Number(declared) > limit) {
    await request.body?.cancel().catch(() => undefined);
    return null;
  }
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array(0);
  let bytes = new Uint8Array(0);
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const needed = total + value.byteLength;
    if (needed > limit) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    if (needed > bytes.byteLength) {
      let capacity = Math.max(bytes.byteLength * 2, INITIAL_BODY_CAPACITY);
      while (capacity < needed) capacity *= 2;
      const grown = new Uint8Array(Math.min(capacity, limit));
      grown.set(bytes.subarray(0, total));
      bytes = grown;
    }
    bytes.set(value, total);
    total = needed;
  }
  return total === bytes.byteLength ? bytes : bytes.subarray(0, total);
}

/** The Content-Disposition of a download: always an attachment, the name sanitized and RFC 5987 encoded. */
export function contentDisposition(filename: string): string {
  const fallback = filename.replace(/[^\x20-\x7e]|["\\%;]/g, '_');
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

export interface ArtifactService {
  readonly deps: ArtifactServiceDeps;
  /** The per-owner quota creations are checked against. */
  readonly quota: ArtifactQuota;
  view(record: ArtifactRecord): Promise<ArtifactView>;
  usage(scope: OwnerScope): Promise<{ count: number; bytes: number }>;
  createUpload(
    principal: Principal,
    scope: OwnerScope,
    input: NewUpload,
    /** `diagnostics` marks bytes the gateway generated from audit records; callers never choose it. */
    options?: { origin?: 'diagnostics' },
  ): Promise<{ artifact: ArtifactView; upload: TransferTarget }>;
  /** A fresh upload target for a pending artifact nobody uploaded yet. */
  uploadTarget(record: ArtifactRecord): Promise<TransferTarget>;
  receiveUpload(artifactId: string, request: Request): Promise<ArtifactView>;
  /**
   * Receive bytes already in memory (the draft extension's inline data), under the caller's own
   * binding. A failure releases the reservation, since inline bytes are never retried under it.
   */
  receiveInline(principal: Principal, record: ArtifactRecord, bytes: Uint8Array): Promise<ArtifactView>;
  finalize(
    principal: Principal,
    record: ArtifactRecord,
  ): Promise<{ artifact: ArtifactView; alreadyFinalized: boolean }>;
  downloadTarget(record: ArtifactRecord): Promise<TransferTarget>;
  openDownload(
    artifactId: string,
    request: Request,
  ): Promise<{ record: ArtifactRecord; filename: string; body: ReadableStream<Uint8Array>; size: number }>;
  pull(principal: Principal, scope: OwnerScope, input: NewPull): Promise<ArtifactView>;
  delete(principal: Principal, record: ArtifactRecord): Promise<void>;
  /**
   * Store a Swarm run's file and settle it once its bytes were read back and match. Safe to repeat
   * after a crash at any point: the same id always ends as the same one object. Throws when storage
   * fails, so that nothing is taken for stored. A caller that lost its hold changes nothing, and
   * deletes what it wrote if the file is gone by then.
   */
  keepRunFile(file: RunFile): Promise<KeptRunFile>;
  /**
   * Look again at the keys of earlier writes: bytes no artifact accounts for are deleted, and their
   * keys stay on record until storage confirms it. Says how many are left.
   */
  checkWrites(limit: number, nextMs: number): Promise<{ left: number }>;
  /** The bytes of a ready artifact, checked against its digest; null when they are not there. */
  readBytes(record: ArtifactRecord): Promise<Uint8Array | null>;
  /**
   * Delete an artifact and confirm that its bytes are gone before its row goes too. Access ends at
   * once. Throws while the bytes are still there, with the row kept to try again.
   */
  erase(owner: string, id: string): Promise<void>;
  /** Remove the bytes and rows of up to `limit` expired or deleted artifacts. */
  collect(limit: number): Promise<{ collected: number }>;
}

export function createArtifactService(deps: ArtifactServiceDeps): ArtifactService {
  const { db, vault, storage, now } = deps;
  const quota = deps.quota ?? DEFAULT_ARTIFACT_QUOTA;

  async function sealMeta(id: string, owner: string, meta: SealedMeta): Promise<string> {
    return JSON.stringify(await vault.sealData(meta, { owner, connectionId: id }, METADATA_PURPOSE));
  }

  /** Whether storage says that it holds nothing under `key`. */
  async function isAbsent(key: string): Promise<boolean> {
    const left = await inTime(storage.open(key));
    if (!left) return true;
    await left.body.cancel().catch(() => undefined);
    return false;
  }

  /** Delete bytes that arrived after their file was deleted. Until storage confirms it, their key stays on record. */
  async function removeLeftover(left: { storageKey: string; owner: string; id: string }, watchMs: number) {
    await noteLeftover(db, left, now() + watchMs);
    try {
      await inTime(storage.delete([left.storageKey]));
      if (await isAbsent(left.storageKey)) return;
      logFailure('gateway.artifacts', 'leftover_kept', new Error('The bytes are still in storage'));
    } catch (error) {
      logFailure('gateway.artifacts', 'leftover_kept', error);
    }
  }

  async function openMeta(record: ArtifactRecord): Promise<SealedMeta> {
    try {
      const opened = await vault.openData(
        JSON.parse(record.sealedMeta),
        { owner: record.owner, connectionId: record.id },
        METADATA_PURPOSE,
      );
      const meta = opened as Partial<SealedMeta> | null;
      if (meta && typeof meta.filename === 'string') {
        return {
          filename: meta.filename,
          ...(typeof meta.sourceUrl === 'string' ? { sourceUrl: meta.sourceUrl } : {}),
        };
      }
    } catch {
      // A retired key or a damaged row: the artifact stays usable under a neutral name.
    }
    return { filename: 'artifact' };
  }

  async function view(record: ArtifactRecord): Promise<ArtifactView> {
    const meta = await openMeta(record);
    let sourceHost: string | null = null;
    if (meta.sourceUrl) {
      try {
        sourceHost = new URL(meta.sourceUrl).hostname;
      } catch {
        sourceHost = null;
      }
    }
    return {
      id: record.id,
      filename: meta.filename,
      mimeType: record.mimeType,
      size: record.size,
      sha256: record.sha256,
      status: record.status === 'deleted' ? 'pending' : record.status,
      quarantineReason: record.quarantineReason,
      origin: record.origin,
      uploaded: record.uploadedAt !== null,
      sourceHost,
      connectionId: record.connectionId,
      clientId: record.clientId,
      createdAt: new Date(record.createdAt).toISOString(),
      finalizedAt: record.finalizedAt === null ? null : new Date(record.finalizedAt).toISOString(),
      expiresAt: new Date(record.expiresAt).toISOString(),
    };
  }

  function audit(principal: Principal, event: AuditEvent): Promise<void> {
    return deps.audit.record(principal, event);
  }

  async function target(record: ArtifactRecord, action: 'upload' | 'download', ttlMs: number): Promise<TransferTarget> {
    const exp = Math.min(now() + ttlMs, action === 'upload' ? record.expiresAt : Number.MAX_SAFE_INTEGER);
    const intent: ArtifactIntent = {
      v: 2,
      action,
      artifactId: record.id,
      principal: await principalDigest(record),
      aud: deps.origin,
      exp,
      nonce: intentNonce(),
    };
    return {
      method: action === 'upload' ? 'PUT' : 'GET',
      url: `${deps.origin}/api/v1/artifact-transfers/${record.id}`,
      headers: { [INTENT_HEADER]: await sealIntent(vault, intent) },
      expiresAt: new Date(exp).toISOString(),
    };
  }

  /** The row an intent names, when it still belongs to the intent's principal. */
  async function intentRecord(
    artifactId: string,
    request: Request,
    action: 'upload' | 'download',
  ): Promise<{ intent: ArtifactIntent; record: ArtifactRecord }> {
    const at = now();
    const intent = await openIntent(vault, request.headers.get(INTENT_HEADER), {
      action,
      artifactId,
      aud: deps.origin,
      now: at,
    });
    const record = intent ? await findLiveArtifact(db, artifactId, at) : null;
    if (!intent || !record || (await principalDigest(record)) !== intent.principal) {
      throw new ArtifactError(
        'invalid_intent',
        'The transfer intent is missing, expired or not valid for this artifact',
      );
    }
    const refused = await deps.admitTransfer?.(record);
    if (refused) throw new ArtifactError('rate_limited', refused.message, refused.retryAfter);
    return { intent, record };
  }

  /** Verify and store received bytes for a pending artifact; the single upload of its intent. */
  async function store(record: ArtifactRecord, bytes: Uint8Array, actor: Principal): Promise<ArtifactView> {
    if (record.status !== 'pending' || record.uploadedAt !== null || record.storageKey !== null) {
      throw new ArtifactError('artifact_upload_used', 'This artifact was already uploaded');
    }
    if (bytes.byteLength !== record.size) {
      throw new ArtifactError('artifact_size_mismatch', `Expected ${record.size} bytes, received ${bytes.byteLength}`);
    }
    const sha256 = await sha256Hex(bytes);
    if (record.sha256 !== null && record.sha256 !== sha256) {
      throw new ArtifactError('artifact_digest_mismatch', 'The received bytes do not match the declared SHA-256');
    }
    const verdict = inspectContent(bytes, record.mimeType);
    if (verdict.verdict === 'refuse') {
      await markDeleted(db, record.owner, record.id, now());
      await audit(actor, refusedEvent('gateway.artifact.upload', record.id, verdict));
      throw new ArtifactError('artifact_refused', 'Executable content is not accepted');
    }
    const key = newStorageKey();
    if (!(await claimUpload(db, record.id, key, now()))) {
      throw new ArtifactError('artifact_upload_used', 'This artifact was already uploaded');
    }
    try {
      await storage.put(key, bytes, sha256);
    } catch (error) {
      await releaseUpload(db, record.id, key, now()).catch(() => undefined);
      await storage.delete([key]).catch(() => undefined);
      console.error('artifact write failed', error instanceof Error ? error.name : 'unknown');
      throw new ArtifactError('storage_unavailable', 'The artifact could not be stored; retry the upload');
    }
    const uploadedAt = now();
    if (
      !(await markUploaded(
        db,
        record.id,
        key,
        { size: bytes.byteLength, sha256 },
        uploadedAt,
        uploadedAt + FINALIZE_WINDOW_MS,
      ))
    ) {
      // Deleted or expired while the bytes were written: they belong to no row, so remove them now.
      await storage.delete([key]).catch(() => undefined);
      throw new ArtifactError('artifact_upload_used', 'The artifact is no longer waiting for an upload');
    }
    await audit(actor, {
      action: 'gateway.artifact.upload',
      outcome: 'success',
      target: record.id,
      detail: { size: bytes.byteLength, mimeType: record.mimeType },
    });
    const stored = await findOwnedArtifact(db, record.owner, record.id, now());
    if (!stored) throw new ArtifactError('artifact_not_found', 'No such artifact');
    return view(stored);
  }

  function ttlMs(ttlSeconds: number | undefined): number {
    return (ttlSeconds ?? DEFAULT_ARTIFACT_TTL_S) * 1000;
  }

  function quotaError(): ArtifactError {
    return new ArtifactError(
      'artifact_quota_exceeded',
      `Artifact quota reached (${quota.maxCount} artifacts or ${quota.maxBytes} bytes); delete some first`,
    );
  }

  return {
    deps,
    quota,
    view,
    usage: (scope) => artifactUsage(db, scope, now()),

    async createUpload(principal, scope, input, options) {
      if (!validFilename(input.filename)) throw new ArtifactError('invalid_request', 'Invalid filename');
      if (!Number.isSafeInteger(input.size) || input.size < 0) {
        throw new ArtifactError('invalid_request', 'size must be a non-negative integer');
      }
      if (input.size > deps.maxBytes) {
        throw new ArtifactError('artifact_too_large', `Artifacts are limited to ${deps.maxBytes} bytes`);
      }
      if (input.sha256 !== undefined && !SHA256_HEX.test(input.sha256)) {
        throw new ArtifactError('invalid_request', 'sha256 must be 64 lowercase hex characters');
      }
      if (!validTtlSeconds(input.ttlSeconds)) {
        throw new ArtifactError(
          'invalid_request',
          `ttlSeconds must be an integer from ${MIN_ARTIFACT_TTL_S} to ${MAX_ARTIFACT_TTL_S}`,
        );
      }
      const owner = principal.subject;
      if (input.connectionId !== undefined) {
        const exists = await db
          .prepare('SELECT 1 AS found FROM upstream_connections WHERE owner = ? AND id = ?')
          .bind(owner, input.connectionId)
          .first();
        if (!exists) throw new ArtifactError('invalid_request', 'connectionId names none of your connections');
      }
      const at = now();
      const id = newArtifactId();
      const inserted = await insertArtifact(
        db,
        {
          id,
          principal: artifactPrincipal(principal),
          connectionId: input.connectionId ?? null,
          storageKey: null,
          mimeType: input.mimeType,
          size: input.size,
          sha256: input.sha256 ?? null,
          origin: options?.origin ?? 'upload',
          sealedMeta: await sealMeta(id, owner, { filename: input.filename }),
          ttlMs: ttlMs(input.ttlSeconds),
          uploadedAt: null,
          expiresAt: at + UPLOAD_INTENT_TTL_MS,
        },
        scope,
        quota,
        at,
      );
      if (!inserted) throw quotaError();
      const record = await findOwnedArtifact(db, owner, id, at);
      if (!record) throw new ArtifactError('artifact_not_found', 'No such artifact');
      await audit(principal, {
        action: 'gateway.artifact.create',
        outcome: 'success',
        target: id,
        detail: { size: input.size, mimeType: input.mimeType },
      });
      return { artifact: await view(record), upload: await target(record, 'upload', UPLOAD_INTENT_TTL_MS) };
    },

    uploadTarget: (record) => target(record, 'upload', UPLOAD_INTENT_TTL_MS),

    async receiveUpload(artifactId, request) {
      const { record } = await intentRecord(artifactId, request, 'upload');
      if (record.status !== 'pending' || record.uploadedAt !== null || record.storageKey !== null) {
        await request.body?.cancel().catch(() => undefined);
        throw new ArtifactError('artifact_upload_used', 'This artifact was already uploaded');
      }
      const bytes = await readCappedBytes(request, Math.min(record.size, deps.maxBytes));
      if (bytes === null) {
        throw new ArtifactError('artifact_too_large', `The body exceeds the declared ${record.size} bytes`);
      }
      return store(record, bytes, transferPrincipal(record));
    },

    async receiveInline(principal, record, bytes) {
      if (!sameBinding(record, artifactPrincipal(principal))) {
        throw new ArtifactError('artifact_not_found', 'No such artifact');
      }
      try {
        return await store(record, bytes, principal);
      } catch (error) {
        // Inline bytes cannot be sent again under this reservation (a new call creates another), so
        // a failed one is released now instead of holding quota until it expires.
        await markDeleted(db, record.owner, record.id, now()).catch((cause: unknown) => {
          console.error('artifact release failed', cause instanceof Error ? cause.name : 'unknown');
        });
        throw error;
      }
    },

    async finalize(principal, record) {
      if (record.status === 'ready' || record.status === 'quarantined') {
        return { artifact: await view(record), alreadyFinalized: true };
      }
      if (record.origin === 'swarm') {
        // Its run stores and settles it. Anybody else would find no bytes yet and give up the only copy.
        throw new ArtifactError('artifact_not_uploaded', 'Swarm is still storing this file; read the run result again');
      }
      if (record.uploadedAt === null || record.storageKey === null) {
        throw new ArtifactError('artifact_not_uploaded', 'Upload the bytes before finalizing');
      }
      let bytes: Uint8Array | null;
      try {
        bytes = await storage.read(record.storageKey);
      } catch (error) {
        console.error('artifact read failed', error instanceof Error ? error.name : 'unknown');
        throw new ArtifactError('storage_unavailable', 'The artifact could not be read; retry');
      }
      const intact = bytes !== null && bytes.byteLength === record.size && (await sha256Hex(bytes)) === record.sha256;
      if (!bytes || !intact) {
        await markDeleted(db, record.owner, record.id, now());
        await audit(principal, {
          action: 'gateway.artifact.finalize',
          outcome: 'denied',
          target: record.id,
          detail: { reason: 'integrity' },
        });
        throw new ArtifactError('artifact_integrity_failed', 'The stored bytes failed verification; upload again');
      }
      const verdict = inspectContent(bytes, record.mimeType);
      if (verdict.verdict === 'refuse') {
        await markDeleted(db, record.owner, record.id, now());
        await audit(principal, refusedEvent('gateway.artifact.finalize', record.id, verdict));
        throw new ArtifactError('artifact_refused', 'Executable content is not accepted');
      }
      const outcome =
        verdict.verdict === 'accept'
          ? ({ status: 'ready', reason: null } as const)
          : ({ status: 'quarantined', reason: verdict.reason } as const);
      const won = await settleArtifact(db, record.id, outcome, now());
      const settled = await findOwnedArtifact(db, record.owner, record.id, now());
      if (!settled || settled.status === 'pending') throw new ArtifactError('artifact_not_found', 'No such artifact');
      if (won) {
        await audit(principal, {
          action: 'gateway.artifact.finalize',
          outcome: 'success',
          target: record.id,
          detail: { status: outcome.status, ...(outcome.reason ? { reason: outcome.reason } : {}) },
        });
      }
      return { artifact: await view(settled), alreadyFinalized: !won };
    },

    async downloadTarget(record) {
      if (record.status !== 'ready') {
        throw new ArtifactError('artifact_not_ready', `The artifact is ${record.status} and cannot be downloaded`);
      }
      return target(record, 'download', DOWNLOAD_INTENT_TTL_MS);
    },

    async openDownload(artifactId, request) {
      const { intent, record } = await intentRecord(artifactId, request, 'download');
      if (record.status !== 'ready' || record.storageKey === null) {
        throw new ArtifactError('artifact_not_ready', 'The artifact cannot be downloaded');
      }
      let object: Awaited<ReturnType<ArtifactStorage['open']>>;
      try {
        object = await storage.open(record.storageKey);
      } catch (error) {
        console.error('artifact read failed', error instanceof Error ? error.name : 'unknown');
        throw new ArtifactError('storage_unavailable', 'The artifact could not be read; retry');
      }
      if (!object) throw new ArtifactError('artifact_not_found', 'No such artifact');
      // One audit row per download intent: its first successful GET. Repeated GETs within the
      // intent's five minutes are rate limited but not audited again.
      const first = deps.firstUse
        ? await deps.firstUse(record.owner, `artifact_download:${intent.nonce}`, intent.exp)
        : true;
      if (first) {
        await audit(transferPrincipal(record), {
          action: 'gateway.artifact.download',
          outcome: 'success',
          target: record.id,
          detail: { size: object.size },
        });
      }
      return { record, filename: (await openMeta(record)).filename, body: object.body, size: object.size };
    },

    async pull(principal, scope, input) {
      let url: URL;
      try {
        url = new URL(input.url);
      } catch {
        throw new ArtifactError('invalid_request', 'url must be an absolute https URL');
      }
      const host = url.hostname.toLowerCase();
      if (url.protocol !== 'https:' || url.username || url.password || url.port) {
        throw new ArtifactError(
          'transfer_host_not_allowed',
          'Pulls use https on the default port, without credentials',
        );
      }
      const allowed = transferHostAllowed(host, deps.transferHosts);
      if (!allowed || !mayCallHost(principal, url)) {
        await audit(principal, {
          action: 'gateway.artifact.pull',
          outcome: 'denied',
          target: host,
          detail: { reason: 'host_not_allowed' },
        });
        throw new ArtifactError(
          'transfer_host_not_allowed',
          allowed
            ? `${host} is not one of the servers this client's owner lets it use`
            : deps.transferHosts.length === 0
              ? 'No transfer host is allowed on this instance (ARTIFACTS_TRANSFER_HOSTS)'
              : `${host} is not an allowed transfer host`,
        );
      }
      if (input.filename !== undefined && !validFilename(input.filename)) {
        throw new ArtifactError('invalid_request', 'Invalid filename');
      }
      if (!validTtlSeconds(input.ttlSeconds)) {
        throw new ArtifactError(
          'invalid_request',
          `ttlSeconds must be an integer from ${MIN_ARTIFACT_TTL_S} to ${MAX_ARTIFACT_TTL_S}`,
        );
      }
      const fetchOnce = deps.pullFetch({ maxResponseBytes: deps.maxBytes, timeoutMs: PULL_TIMEOUT_MS });
      let bytes: Uint8Array;
      let contentType: string | null;
      try {
        const response = await fetchOnce(url.toString(), { method: 'GET', headers: { accept: '*/*' } });
        if (response.status !== 200) {
          await response.body?.cancel().catch(() => undefined);
          throw new ArtifactError('transfer_failed', `${host} answered HTTP ${response.status}`);
        }
        contentType = response.headers.get('content-type');
        bytes = new Uint8Array(await response.arrayBuffer());
      } catch (error) {
        if (error instanceof ArtifactError) throw error;
        await audit(principal, {
          action: 'gateway.artifact.pull',
          outcome: 'error',
          target: host,
          detail: { reason: error instanceof SafeFetchError ? error.code : 'fetch_failed' },
        });
        if (error instanceof SafeFetchError && error.code === 'response_too_large') {
          throw new ArtifactError('artifact_too_large', `Artifacts are limited to ${deps.maxBytes} bytes`);
        }
        throw new ArtifactError(
          'transfer_failed',
          error instanceof SafeFetchError ? `${host}: ${error.code}` : `${host} could not be reached`,
        );
      }
      if (bytes.byteLength > deps.maxBytes) {
        throw new ArtifactError('artifact_too_large', `Artifacts are limited to ${deps.maxBytes} bytes`);
      }
      const declared = contentType?.split(';')[0]?.trim().toLowerCase() ?? '';
      const mimeType = input.mimeType ?? (isArtifactMimeType(declared) ? declared : 'application/octet-stream');
      const verdict = inspectContent(bytes, mimeType);
      if (verdict.verdict === 'refuse') {
        await audit(principal, refusedEvent('gateway.artifact.pull', host, verdict));
        throw new ArtifactError('artifact_refused', 'Executable content is not accepted');
      }
      const filename = input.filename ?? defaultFilename(url);
      const sha256 = await sha256Hex(bytes);
      const id = newArtifactId();
      const key = newStorageKey();
      const at = now();
      const inserted = await insertArtifact(
        db,
        {
          id,
          principal: artifactPrincipal(principal),
          connectionId: null,
          storageKey: key,
          mimeType,
          size: bytes.byteLength,
          sha256,
          origin: 'pull',
          sealedMeta: await sealMeta(id, principal.subject, { filename, sourceUrl: url.toString() }),
          ttlMs: ttlMs(input.ttlSeconds),
          uploadedAt: at,
          expiresAt: at + UPLOAD_INTENT_TTL_MS,
        },
        scope,
        quota,
        at,
      );
      if (!inserted) throw quotaError();
      try {
        await storage.put(key, bytes, sha256);
      } catch (error) {
        await markDeleted(db, principal.subject, id, now()).catch(() => undefined);
        console.error('artifact write failed', error instanceof Error ? error.name : 'unknown');
        throw new ArtifactError('storage_unavailable', 'The artifact could not be stored; retry');
      }
      const outcome =
        verdict.verdict === 'accept'
          ? ({ status: 'ready', reason: null } as const)
          : ({ status: 'quarantined', reason: verdict.reason } as const);
      if (!(await settleArtifact(db, id, outcome, now()))) {
        // The row left `pending` between insert and settle (its tenant was purged, or it expired):
        // report the pull as failed and remove its bytes now rather than leaving them to the GC.
        await markDeleted(db, principal.subject, id, now()).catch(() => undefined);
        await storage.delete([key]).catch(() => undefined);
        await audit(principal, {
          action: 'gateway.artifact.pull',
          outcome: 'error',
          target: id,
          detail: { host, reason: 'not_settled' },
        });
        throw new ArtifactError(
          'artifact_not_found',
          'The pulled artifact was removed before it could be kept; pull again',
        );
      }
      await audit(principal, {
        action: 'gateway.artifact.pull',
        outcome: 'success',
        target: id,
        detail: {
          host,
          size: bytes.byteLength,
          mimeType,
          status: outcome.status,
          ...(outcome.reason ? { reason: outcome.reason } : {}),
        },
      });
      const record = await findOwnedArtifact(db, principal.subject, id, now());
      if (!record) throw new ArtifactError('artifact_not_found', 'No such artifact');
      return view(record);
    },

    async delete(principal, record) {
      if (!(await markDeleted(db, record.owner, record.id, now()))) {
        throw new ArtifactError('artifact_not_found', 'No such artifact');
      }
      // The row stays (expired) until the GC confirms the bytes are gone; removing them now is best effort.
      if (record.storageKey) await storage.delete([record.storageKey]).catch(() => undefined);
      await audit(principal, { action: 'gateway.artifact.delete', outcome: 'success', target: record.id });
    },

    async keepRunFile(file) {
      const { id, principal, bytes, sha256, hold } = file;
      const { owner } = principal;
      const verdict = inspectContent(bytes, file.mimeType);
      if (verdict.verdict === 'refuse') return { status: 'refused', reason: verdict.reason };
      const known = await findStoredArtifact(db, owner, id);
      let wrote: string | null = null;
      let gone = known?.status === 'deleted';
      if (!known || known.status === 'pending') {
        // The key is on record before anything is written under it, together with the right to write.
        const reserveUntil = now() + FINALIZE_WINDOW_MS;
        const reserve = known
          ? reservation(db, id, reserveUntil, hold.guard)
          : insertion(
              db,
              {
                id,
                principal,
                connectionId: null,
                storageKey: newStorageKey(),
                mimeType: file.mimeType,
                size: bytes.byteLength,
                sha256,
                origin: 'swarm',
                sealedMeta: await sealMeta(id, owner, { filename: file.filename }),
                ttlMs: Math.max(1, file.expiresAt - now()),
                uploadedAt: now(),
                expiresAt: reserveUntil,
              },
              { sql: 'owner = ?', params: [owner] },
              file.quota,
              now(),
              hold.guard,
            );
        const results = await db.batch([reserve, writeNote(db, owner, id, now() + hold.watchMs, hold.guard)]);
        // The row names the object, so a retry overwrites the same one.
        const key = batchRows<{ storage_key: string }>(results[1])[0]?.storage_key;
        if (!key) {
          const record = await findStoredArtifact(db, owner, id);
          if (record) return record.status === 'deleted' ? DELETED : { status: 'not_held' };
          const held = await db
            .prepare(`SELECT 1 AS held WHERE ${hold.guard.sql}`)
            .bind(...hold.guard.params)
            .first();
          return { status: held ? 'over_quota' : 'not_held' };
        }
        // Writing and reading back must both end while nobody else may take over.
        if (now() + 2 * STORAGE_TIMEOUT_MS > hold.until) {
          throw new ArtifactError('storage_unavailable', 'Too little time is left to store the artifact');
        }
        await inTime(storage.put(key, bytes, sha256));
        const stored = await inTime(storage.read(key));
        if (stored && (await sha256Hex(stored)) !== sha256) {
          throw new ArtifactError('storage_unavailable', 'The stored bytes do not match');
        }
        // Without bytes nothing settles, but whether the file was deleted meanwhile still matters.
        wrote = key;
        if (!stored) {
          const record = await findStoredArtifact(db, owner, id);
          if (record && record.status !== 'deleted') {
            throw new ArtifactError('storage_unavailable', 'The stored bytes are not there');
          }
          gone = true;
        }
      }
      const outcome =
        verdict.verdict === 'accept'
          ? ({ status: 'ready', reason: null } as const)
          : ({ status: 'quarantined', reason: verdict.reason } as const);
      if (!gone) {
        const results = await db.batch([
          settlement(db, id, outcome, now(), file.expiresAt, hold.guard),
          ...hold.settled(outcome),
        ]);
        if (batchChanges(results[0]) === 1) return outcome;
      }
      const record = await findStoredArtifact(db, owner, id);
      if (record && record.status !== 'deleted') return { status: 'not_held' };
      if (wrote) await removeLeftover({ storageKey: wrote, owner, id }, hold.watchMs);
      return record ? DELETED : { status: 'not_held' };
    },

    async readBytes(record) {
      if (record.status !== 'ready' || record.storageKey === null) return null;
      const bytes = await storage.read(record.storageKey);
      return bytes && (await sha256Hex(bytes)) === record.sha256 ? bytes : null;
    },

    async erase(owner, id) {
      const record = await findStoredArtifact(db, owner, id);
      // Never stored, or confirmed before: the cleanup of artifacts leaves the row of a run's file here.
      if (!record) return;
      await markDeleted(db, owner, id, now());
      if (record.storageKey !== null) {
        await inTime(storage.delete([record.storageKey]));
        if (!(await isAbsent(record.storageKey))) {
          throw new ArtifactError('storage_unavailable', 'The bytes are still in storage');
        }
      }
      await dropArtifact(db, owner, id);
    },

    async checkWrites(limit, nextMs) {
      const at = now();
      const writes = await dueWrites(db, at, limit);
      if (writes.length === 0) return { left: 0 };
      const done: string[] = [];
      const open: string[] = [];
      const unowned: string[] = [];
      for (const { storageKey, status } of writes) {
        if (status === 'ready' || status === 'quarantined') done.push(storageKey);
        else if (status === 'pending') open.push(storageKey);
        else unowned.push(storageKey);
      }
      let left = 0;
      if (unowned.length > 0) {
        await inTime(storage.delete(unowned)).catch((error: unknown) =>
          logFailure('gateway.artifacts', 'leftover_kept', error),
        );
        for (const key of unowned) {
          const absent = await isAbsent(key).catch(() => false);
          (absent ? done : open).push(key);
          if (!absent) left += 1;
        }
      }
      await closeWrites(db, { done, open }, at, at + nextMs);
      return { left };
    },

    async collect(limit) {
      const at = now();
      const rows = await collectableArtifacts(db, at, limit);
      if (rows.length === 0) return { collected: 0 };
      const keys = rows.flatMap((row) => (row.storageKey ? [row.storageKey] : []));
      if (keys.length > 0) await storage.delete(keys);
      return {
        collected: await deleteCollected(
          db,
          rows.map((row) => row.id),
          at,
        ),
      };
    },
  };
}

function refusedEvent(action: string, target: string, verdict: InspectionVerdict): AuditEvent {
  return {
    action,
    outcome: 'denied',
    target,
    detail: { reason: verdict.verdict === 'refuse' ? verdict.reason : 'refused' },
  };
}

/** The last path segment when it is a valid filename, else `download`. */
function defaultFilename(url: URL): string {
  let segment = '';
  try {
    segment = decodeURIComponent(url.pathname.split('/').pop() ?? '');
  } catch {
    segment = '';
  }
  return validFilename(segment) ? segment : 'download';
}
