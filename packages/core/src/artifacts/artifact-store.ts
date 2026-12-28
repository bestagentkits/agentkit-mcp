import type { OwnerScope } from '../store/owner-scope.js';
import type { SqlDatabase, SqlStatement, SqlValue } from '../store/sql.js';
import type { ArtifactMimeType, QuarantineReason } from './content-inspection.js';

/**
 * The `artifacts` table: one row per stored file, bound to the principal that created it. Every
 * read names the owner, and every state change is a conditional update, so two runtimes acting on
 * the same artifact at once never both win a transition.
 */

export const ARTIFACT_STATUSES = ['pending', 'ready', 'quarantined', 'deleted'] as const;
export type ArtifactStatus = (typeof ARTIFACT_STATUSES)[number];
/**
 * `diagnostics`: a diagnostics export or share snapshot the gateway generated (audit records inside).
 * `swarm`: a file a Swarm run handed over. Those have a quota and a retention of their own.
 */
export type ArtifactOrigin = 'upload' | 'pull' | 'diagnostics' | 'swarm';

/** The principal an artifact is bound to: token subject, client and grant. */
export interface ArtifactPrincipal {
  owner: string;
  clientId: string;
  grantId: string | null;
}

export interface ArtifactRecord {
  id: string;
  owner: string;
  clientId: string;
  grantId: string | null;
  connectionId: string | null;
  storageKey: string | null;
  mimeType: ArtifactMimeType;
  /** Declared size until the bytes arrive, then the received size (always equal once uploaded). */
  size: number;
  /** Lowercase hex SHA-256: declared, or computed from the received bytes. */
  sha256: string | null;
  origin: ArtifactOrigin;
  status: ArtifactStatus;
  quarantineReason: QuarantineReason | null;
  /** Sealed filename and source URL, as stored (JSON of the vault envelope). */
  sealedMeta: string;
  ttlMs: number;
  uploadedAt: number | null;
  finalizedAt: number | null;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
}

interface ArtifactRow {
  id: string;
  owner: string;
  client_id: string;
  grant_id: string | null;
  connection_id: string | null;
  storage_key: string | null;
  mime_type: string;
  size: number;
  sha256: string | null;
  origin: string;
  status: string;
  quarantine_reason: string | null;
  sealed_meta: string;
  ttl_ms: number;
  uploaded_at: number | null;
  finalized_at: number | null;
  created_at: number;
  updated_at: number;
  expires_at: number;
}

function toRecord(row: ArtifactRow): ArtifactRecord {
  return {
    id: row.id,
    owner: row.owner,
    clientId: row.client_id,
    grantId: row.grant_id,
    connectionId: row.connection_id,
    storageKey: row.storage_key,
    mimeType: row.mime_type as ArtifactMimeType,
    size: row.size,
    sha256: row.sha256,
    origin: row.origin as ArtifactOrigin,
    status: row.status as ArtifactStatus,
    quarantineReason: row.quarantine_reason as QuarantineReason | null,
    sealedMeta: row.sealed_meta,
    ttlMs: row.ttl_ms,
    uploadedAt: row.uploaded_at,
    finalizedAt: row.finalized_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    expiresAt: row.expires_at,
  };
}

/** An unguessable artifact id: 32 random bytes, base64url without padding (43 characters). */
export function newArtifactId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

/** The only artifact id shape any lookup accepts. */
export const ARTIFACT_ID = /^[A-Za-z0-9_-]{43}$/;

export interface ArtifactQuota {
  maxCount: number;
  maxBytes: number;
}

export interface NewArtifact {
  id: string;
  principal: ArtifactPrincipal;
  connectionId: string | null;
  storageKey: string | null;
  mimeType: ArtifactMimeType;
  size: number;
  sha256: string | null;
  origin: ArtifactOrigin;
  sealedMeta: string;
  ttlMs: number;
  uploadedAt: number | null;
  /** When a still-pending row expires (the upload intent's lifetime). */
  expiresAt: number;
}

/** A row that holds quota: not deleted and not yet expired. */
const LIVE = "status <> 'deleted' AND expires_at > ?";
/** Files of Swarm runs and everything else never use up each other's quota. */
const pool = (origin: ArtifactOrigin) => (origin === 'swarm' ? "origin = 'swarm'" : "origin <> 'swarm'");

/** A condition a statement also needs, checked in the same transaction as its change. */
export interface Guard {
  sql: string;
  params: SqlValue[];
}
const ALWAYS: Guard = { sql: '1', params: [] };

/**
 * Insert an artifact when the owner's scope stays within `quota` (count and bytes of live rows,
 * declared sizes counted) in the same statement, so concurrent creations cannot overshoot it.
 * Returns false when the quota refused it, or when the id already exists.
 */
export async function insertArtifact(
  db: SqlDatabase,
  input: NewArtifact,
  scope: OwnerScope,
  quota: ArtifactQuota,
  now: number,
): Promise<boolean> {
  const result = await insertion(db, input, scope, quota, now).run();
  return result.meta.changes === 1;
}

/** The statement of {@link insertArtifact}, for a batch. */
export function insertion(
  db: SqlDatabase,
  input: NewArtifact,
  scope: OwnerScope,
  quota: ArtifactQuota,
  now: number,
  guard = ALWAYS,
): SqlStatement {
  const { principal } = input;
  const counted = `${scope.sql} AND ${pool(input.origin)} AND ${LIVE}`;
  return db
    .prepare(
      `INSERT INTO artifacts (id, owner, client_id, grant_id, connection_id, storage_key, mime_type, size, sha256,
         origin, status, quarantine_reason, sealed_meta, ttl_ms, uploaded_at, finalized_at, created_at, updated_at,
         expires_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, ?, ?, NULL, ?, ?, ?
       WHERE (SELECT COUNT(*) FROM artifacts WHERE ${counted}) < ?
         AND (SELECT COALESCE(SUM(size), 0) FROM artifacts WHERE ${counted}) + ? <= ?
         AND ${guard.sql}
       ON CONFLICT (id) DO NOTHING`,
    )
    .bind(
      input.id,
      principal.owner,
      principal.clientId,
      principal.grantId,
      input.connectionId,
      input.storageKey,
      input.mimeType,
      input.size,
      input.sha256,
      input.origin,
      input.sealedMeta,
      input.ttlMs,
      input.uploadedAt,
      now,
      now,
      input.expiresAt,
      ...scope.params,
      now,
      quota.maxCount,
      ...scope.params,
      now,
      input.size,
      quota.maxBytes,
      ...guard.params,
    );
}

/** Live (unexpired, not deleted) usage of the owner's scope, for the quota a caller sees. Without Swarm files. */
export async function artifactUsage(
  db: SqlDatabase,
  scope: OwnerScope,
  now: number,
): Promise<{ count: number; bytes: number }> {
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS count, COALESCE(SUM(size), 0) AS bytes FROM artifacts
       WHERE ${scope.sql} AND ${pool('upload')} AND ${LIVE}`,
    )
    .bind(...scope.params, now)
    .first<{ count: number; bytes: number }>();
  return { count: row?.count ?? 0, bytes: row?.bytes ?? 0 };
}

/**
 * A live artifact by id alone, or null. Only for a caller that checks the row's principal itself:
 * the transfer routes, whose sealed intent binds the principal by digest.
 */
export async function findLiveArtifact(db: SqlDatabase, id: string, now: number): Promise<ArtifactRecord | null> {
  if (!ARTIFACT_ID.test(id)) return null;
  const row = await db.prepare(`SELECT * FROM artifacts WHERE id = ? AND ${LIVE}`).bind(id, now).first<ArtifactRow>();
  return row ? toRecord(row) : null;
}

/** The owner's live artifact, or null (also for a deleted or expired one). */
export async function findOwnedArtifact(
  db: SqlDatabase,
  owner: string,
  id: string,
  now: number,
): Promise<ArtifactRecord | null> {
  if (!ARTIFACT_ID.test(id)) return null;
  const row = await db
    .prepare(`SELECT * FROM artifacts WHERE id = ? AND owner = ? AND ${LIVE}`)
    .bind(id, owner, now)
    .first<ArtifactRow>();
  return row ? toRecord(row) : null;
}

/** The owner's row whatever its state, for the code that stores or deletes its bytes. */
export async function findStoredArtifact(db: SqlDatabase, owner: string, id: string): Promise<ArtifactRecord | null> {
  const row = await db
    .prepare('SELECT * FROM artifacts WHERE id = ? AND owner = ?')
    .bind(id, owner)
    .first<ArtifactRow>();
  return row ? toRecord(row) : null;
}

/** The artifact only when owner, client and grant all match the principal (an agent's view). */
export async function findArtifactForPrincipal(
  db: SqlDatabase,
  principal: ArtifactPrincipal,
  id: string,
  now: number,
): Promise<ArtifactRecord | null> {
  const found = await findOwnedArtifact(db, principal.owner, id, now);
  return found && sameBinding(found, principal) ? found : null;
}

/** Those of the named artifacts that {@link findArtifactForPrincipal} would find, in one query. */
export async function findArtifactsForPrincipal(
  db: SqlDatabase,
  principal: ArtifactPrincipal,
  ids: readonly string[],
  now: number,
): Promise<ArtifactRecord[]> {
  const valid = ids.filter((id) => ARTIFACT_ID.test(id));
  if (valid.length === 0) return [];
  const { results } = await db
    .prepare(`SELECT * FROM artifacts WHERE id IN (${valid.map(() => '?').join(', ')}) AND owner = ? AND ${LIVE}`)
    .bind(...valid, principal.owner, now)
    .all<ArtifactRow>();
  return results.map(toRecord).filter((record) => sameBinding(record, principal));
}

export function sameBinding(record: ArtifactRecord, principal: ArtifactPrincipal): boolean {
  return (
    record.owner === principal.owner && record.clientId === principal.clientId && record.grantId === principal.grantId
  );
}

/** A page of live artifacts, newest first. `principal` narrows to one client and grant. */
export async function listArtifacts(
  db: SqlDatabase,
  owner: string,
  page: { limit: number; offset: number },
  now: number,
  principal?: ArtifactPrincipal,
  options: { hideDiagnostics?: boolean } = {},
): Promise<{ items: ArtifactRecord[]; total: number }> {
  const binding =
    (principal ? ' AND client_id = ? AND grant_id IS ?' : '') +
    (options.hideDiagnostics ? " AND origin != 'diagnostics'" : '');
  const params = principal ? [principal.clientId, principal.grantId] : [];
  const [rows, count] = await Promise.all([
    db
      .prepare(
        `SELECT * FROM artifacts WHERE owner = ? AND ${LIVE}${binding} ORDER BY created_at DESC, id LIMIT ? OFFSET ?`,
      )
      .bind(owner, now, ...params, page.limit, page.offset)
      .all<ArtifactRow>(),
    db
      .prepare(`SELECT COUNT(*) AS total FROM artifacts WHERE owner = ? AND ${LIVE}${binding}`)
      .bind(owner, now, ...params)
      .first<{ total: number }>(),
  ]);
  return { items: rows.results.map(toRecord), total: count?.total ?? 0 };
}

/**
 * Claim the single upload of a pending artifact by recording the fresh storage key its bytes will
 * be written under. Only one claim per artifact can win, so concurrent uploads under one intent never
 * write the same object.
 */
export async function claimUpload(db: SqlDatabase, id: string, storageKey: string, now: number): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE artifacts SET storage_key = ?, updated_at = ?
       WHERE id = ? AND status = 'pending' AND storage_key IS NULL AND uploaded_at IS NULL AND expires_at > ?`,
    )
    .bind(storageKey, now, id, now)
    .run();
  return result.meta.changes === 1;
}

/** Give a claim back after its write failed, so the same intent may retry within its lifetime. */
export async function releaseUpload(db: SqlDatabase, id: string, storageKey: string, now: number): Promise<void> {
  await db
    .prepare(
      'UPDATE artifacts SET storage_key = NULL, updated_at = ? WHERE id = ? AND storage_key = ? AND uploaded_at IS NULL',
    )
    .bind(now, id, storageKey)
    .run();
}

/**
 * Record the bytes written under the claimed key, and keep the reservation until at least
 * `reserveUntil` so the upload can still be finalized. False when the row moved on (deleted or
 * expired).
 */
export async function markUploaded(
  db: SqlDatabase,
  id: string,
  storageKey: string,
  received: { size: number; sha256: string },
  now: number,
  reserveUntil: number,
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE artifacts SET uploaded_at = ?, size = ?, sha256 = ?, updated_at = ?, expires_at = MAX(expires_at, ?)
       WHERE id = ? AND storage_key = ? AND status = 'pending' AND uploaded_at IS NULL AND expires_at > ?`,
    )
    .bind(now, received.size, received.sha256, now, reserveUntil, id, storageKey, now)
    .run();
  return result.meta.changes === 1;
}

/**
 * Settle an uploaded pending artifact as `ready` or `quarantined`, starting its retention. Only the
 * first settlement wins; false means another finalize settled it (or it was deleted) meanwhile.
 */
export async function settleArtifact(
  db: SqlDatabase,
  id: string,
  outcome: { status: 'ready' | 'quarantined'; reason: QuarantineReason | null },
  now: number,
): Promise<boolean> {
  const result = await settlement(db, id, outcome, now).run();
  return result.meta.changes === 1;
}

/**
 * The statement of {@link settleArtifact}, for a batch. `expiresAt` replaces the retention the row
 * was created with by a fixed time.
 */
export function settlement(
  db: SqlDatabase,
  id: string,
  outcome: { status: 'ready' | 'quarantined'; reason: QuarantineReason | null },
  now: number,
  expiresAt: number | null = null,
  guard = ALWAYS,
): SqlStatement {
  return db
    .prepare(
      `UPDATE artifacts SET status = ?, quarantine_reason = ?, finalized_at = ?, updated_at = ?,
         expires_at = COALESCE(?, ? + ttl_ms)
       WHERE id = ? AND status = 'pending' AND uploaded_at IS NOT NULL AND expires_at > ?
         AND ${guard.sql}`,
    )
    .bind(outcome.status, outcome.reason, now, now, expiresAt, now, id, now, ...guard.params);
}

/**
 * Mark an artifact deleted. Its row stays, expired, until the scheduled GC has removed its bytes; a
 * plain row delete would leave them orphaned in storage.
 */
export async function markDeleted(db: SqlDatabase, owner: string, id: string, now: number): Promise<boolean> {
  const result = await db
    .prepare(
      "UPDATE artifacts SET status = 'deleted', updated_at = ?, expires_at = ? WHERE id = ? AND owner = ? AND status <> 'deleted'",
    )
    .bind(now, now, id, owner)
    .run();
  return result.meta.changes === 1;
}

/** Keep a file that is still being stored from expiring while its storing is retried. */
export function reservation(db: SqlDatabase, id: string, until: number, guard: Guard = ALWAYS): SqlStatement {
  return db
    .prepare(
      `UPDATE artifacts SET expires_at = MAX(expires_at, ?) WHERE id = ? AND status = 'pending' AND ${guard.sql}`,
    )
    .bind(until, id, ...guard.params);
}

/**
 * Note the key of a pending artifact before bytes are written under it, and return that key. No row
 * means the write may not begin. The note outlives the artifact and its run: see {@link dueWrites}.
 */
export function writeNote(
  db: SqlDatabase,
  owner: string,
  id: string,
  checkAt: number,
  guard: Guard = ALWAYS,
): SqlStatement {
  return db
    .prepare(
      `INSERT INTO swarm_file_writes (storage_key, owner, artifact_id, check_at)
       SELECT storage_key, owner, id, ? FROM artifacts
       WHERE id = ? AND owner = ? AND status = 'pending' AND storage_key IS NOT NULL AND ${guard.sql}
       ON CONFLICT (storage_key) DO UPDATE SET check_at = MAX(check_at, excluded.check_at)
       RETURNING storage_key`,
    )
    .bind(checkAt, id, owner, ...guard.params);
}

/** Note a key again whose artifact is gone although bytes were just written under it. */
export async function noteLeftover(
  db: SqlDatabase,
  left: { storageKey: string; owner: string; id: string },
  checkAt: number,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO swarm_file_writes (storage_key, owner, artifact_id, check_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (storage_key) DO UPDATE SET check_at = MAX(check_at, excluded.check_at)`,
    )
    .bind(left.storageKey, left.owner, left.id, checkAt)
    .run();
}

/** Keys whose last write began long ago, and what their artifact is now (null: it is gone). */
export async function dueWrites(
  db: SqlDatabase,
  now: number,
  limit: number,
): Promise<{ storageKey: string; status: ArtifactStatus | null }[]> {
  const { results } = await db
    .prepare(
      `SELECT w.storage_key, a.status FROM swarm_file_writes w
       LEFT JOIN artifacts a ON a.id = w.artifact_id AND a.owner = w.owner AND a.storage_key = w.storage_key
       WHERE w.check_at <= ? ORDER BY w.check_at LIMIT ?`,
    )
    .bind(now, limit)
    .all<{ storage_key: string; status: ArtifactStatus | null }>();
  return results.map((row) => ({ storageKey: row.storage_key, status: row.status }));
}

/** Forget the `done` keys and look at the `open` ones again at `next`, unless a new write began meanwhile. */
export async function closeWrites(
  db: SqlDatabase,
  keys: { done: readonly string[]; open: readonly string[] },
  now: number,
  next: number,
): Promise<void> {
  const named = 'storage_key IN (SELECT value FROM json_each(?)) AND check_at <= ?';
  await db.batch([
    db.prepare(`DELETE FROM swarm_file_writes WHERE ${named}`).bind(JSON.stringify(keys.done), now),
    db.prepare(`UPDATE swarm_file_writes SET check_at = ? WHERE ${named}`).bind(next, JSON.stringify(keys.open), now),
  ]);
}

/** Delete a row whose bytes are proven gone. */
export async function dropArtifact(db: SqlDatabase, owner: string, id: string): Promise<void> {
  await db.prepare("DELETE FROM artifacts WHERE id = ? AND owner = ? AND status = 'deleted'").bind(id, owner).run();
}

/**
 * Whether a Swarm run still has to confirm that the bytes of an artifact are gone: every file a run
 * handed over, and the attached files of a private run. The row is the only record of where the bytes
 * are, so it stays until that run has read back that they are not in storage any more.
 */
const OWED_BY_RUN = `EXISTS (SELECT 1 FROM swarm_files f JOIN swarm_runs r ON r.id = f.run_id AND r.owner = f.owner
  WHERE f.artifact_id = artifacts.id AND f.owner = artifacts.owner AND f.state <> 'deleted'
    AND (f.direction = 'output' OR json_extract(r.request, '$.privacy') = 'private'))`;

/**
 * Rows whose bytes the GC removes: expired or deleted, oldest first. Those a Swarm run accounts for
 * come last and in any order, since they stay for that run and must hold up no others.
 */
export async function collectableArtifacts(
  db: SqlDatabase,
  now: number,
  limit: number,
): Promise<{ id: string; storageKey: string | null }[]> {
  const { results } = await db
    .prepare(
      `SELECT id, storage_key FROM artifacts WHERE expires_at <= ?
       ORDER BY CASE WHEN ${OWED_BY_RUN} THEN 1 + abs(random() % 1000) ELSE 0 END, expires_at LIMIT ?`,
    )
    .bind(now, limit)
    .all<{ id: string; storage_key: string | null }>();
  return results.map((row) => ({ id: row.id, storageKey: row.storage_key }));
}

/**
 * Delete collected rows, each only if it is still expired (an upload never revives one, but check)
 * and no Swarm run still accounts for it.
 * The ids travel as one JSON parameter: D1 binds at most 100 parameters per statement, fewer than a
 * paid GC batch, and one statement keeps the GC's declared cost whatever the batch size.
 */
export async function deleteCollected(db: SqlDatabase, ids: readonly string[], now: number): Promise<number> {
  if (ids.length === 0) return 0;
  const result = await db
    .prepare(
      `DELETE FROM artifacts WHERE id IN (SELECT value FROM json_each(?)) AND expires_at <= ? AND NOT ${OWED_BY_RUN}`,
    )
    .bind(JSON.stringify(ids), now)
    .run();
  return result.meta.changes;
}
