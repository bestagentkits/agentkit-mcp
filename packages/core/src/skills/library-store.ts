import type { SqlDatabase } from '../store/sql.js';

/** Most packages one owner may install. */
export const MAX_LIBRARY_PACKAGES = 200;
/** Earlier pins kept per package for rollback, newest first. */
export const LIBRARY_RETAINED_VERSIONS = 3;
/** Largest manifest kept for the library; D1 rows stop at 2 MB, and a skill manifest is far smaller. */
export const MAX_LIBRARY_MANIFEST_BYTES = 1 << 20;

export interface Pin {
  version: string;
  releaseDigest: string;
}

export interface Installation extends Pin {
  identity: string;
  enabled: boolean;
  /** Earlier pins, newest first, at most {@link LIBRARY_RETAINED_VERSIONS}. */
  previous: Pin[];
  revision: number;
  installedAt: number;
  updatedAt: number;
}

interface InstallationRow {
  identity: string;
  version: string;
  release_digest: string;
  enabled: number;
  previous: string;
  revision: number;
  installed_at: number;
  updated_at: number;
}

const COLUMNS = 'identity, version, release_digest, enabled, previous, revision, installed_at, updated_at';

function parsePrevious(text: string): Pin[] {
  try {
    const value: unknown = JSON.parse(text);
    if (!Array.isArray(value)) return [];
    return value
      .filter(
        (p): p is Pin =>
          p !== null && typeof p === 'object' && typeof p.version === 'string' && typeof p.releaseDigest === 'string',
      )
      .slice(0, LIBRARY_RETAINED_VERSIONS)
      .map(({ version, releaseDigest }) => ({ version, releaseDigest }));
  } catch {
    return [];
  }
}

function fromRow(row: InstallationRow): Installation {
  return {
    identity: row.identity,
    version: row.version,
    releaseDigest: row.release_digest,
    enabled: row.enabled === 1,
    previous: parsePrevious(row.previous),
    revision: Number(row.revision),
    installedAt: Number(row.installed_at),
    updatedAt: Number(row.updated_at),
  };
}

export async function listInstallations(
  db: SqlDatabase,
  owner: string,
  options: { enabledOnly?: boolean } = {},
): Promise<Installation[]> {
  const where = options.enabledOnly ? 'owner = ? AND enabled = 1' : 'owner = ?';
  const { results } = await db
    .prepare(`SELECT ${COLUMNS} FROM skill_installations WHERE ${where} ORDER BY identity LIMIT ?`)
    .bind(owner, MAX_LIBRARY_PACKAGES)
    .all<InstallationRow>();
  return results.map(fromRow);
}

export async function findInstallation(db: SqlDatabase, owner: string, identity: string): Promise<Installation | null> {
  const row = await db
    .prepare(`SELECT ${COLUMNS} FROM skill_installations WHERE owner = ? AND identity = ?`)
    .bind(owner, identity)
    .first<InstallationRow>();
  return row ? fromRow(row) : null;
}

export async function countInstallations(db: SqlDatabase, owner: string): Promise<number> {
  const row = await db
    .prepare('SELECT COUNT(*) AS n FROM skill_installations WHERE owner = ?')
    .bind(owner)
    .first<{ n: number }>();
  return Number(row?.n ?? 0);
}

/**
 * Keep a verified manifest, keyed by package, version and release digest: the digest covers only the
 * file list, so two packages with identical files share it. The first copy wins (releases are immutable).
 */
export async function storeManifest(
  db: SqlDatabase,
  manifest: Pin & { identity: string; document: string },
  at: number,
): Promise<void> {
  await db
    .prepare(
      'INSERT INTO skill_manifests (identity, version, release_digest, document, stored_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (identity, version, release_digest) DO NOTHING',
    )
    .bind(manifest.identity, manifest.version, manifest.releaseDigest, manifest.document, at)
    .run();
}

export async function readManifest(db: SqlDatabase, identity: string, pin: Pin): Promise<string | null> {
  const row = await db
    .prepare('SELECT document FROM skill_manifests WHERE identity = ? AND version = ? AND release_digest = ?')
    .bind(identity, pin.version, pin.releaseDigest)
    .first<{ document: string }>();
  return row?.document ?? null;
}

/**
 * Insert a new installation in one statement that also enforces the per-owner cap, so concurrent
 * installs cannot overshoot it. False when the owner already has this package or the library is full;
 * the caller re-reads to tell which.
 */
export async function insertInstallation(
  db: SqlDatabase,
  owner: string,
  identity: string,
  pin: Pin,
  at: number,
): Promise<boolean> {
  const result = await db
    .prepare(
      `INSERT INTO skill_installations (owner, identity, version, release_digest, enabled, previous, revision, installed_at, updated_at)
       SELECT ?, ?, ?, ?, 1, '[]', 1, ?, ?
       WHERE (SELECT COUNT(*) FROM skill_installations WHERE owner = ?) < ?
       ON CONFLICT (owner, identity) DO NOTHING`,
    )
    .bind(owner, identity, pin.version, pin.releaseDigest, at, at, owner, MAX_LIBRARY_PACKAGES)
    .run();
  return result.meta.changes === 1;
}

/**
 * Change an installation only if it is still at `expectedRevision`, so two concurrent changes cannot
 * both apply. Returns false when another change won; the caller re-reads and answers a conflict.
 */
export async function updateInstallation(
  db: SqlDatabase,
  owner: string,
  current: Installation,
  next: { pin?: Pin; previous?: Pin[]; enabled?: boolean },
  at: number,
): Promise<boolean> {
  const pin = next.pin ?? current;
  const previous = (next.previous ?? current.previous).slice(0, LIBRARY_RETAINED_VERSIONS);
  const enabled = next.enabled ?? current.enabled;
  const result = await db
    .prepare(
      `UPDATE skill_installations SET version = ?, release_digest = ?, enabled = ?, previous = ?, revision = revision + 1, updated_at = ?
       WHERE owner = ? AND identity = ? AND revision = ?`,
    )
    .bind(
      pin.version,
      pin.releaseDigest,
      enabled ? 1 : 0,
      JSON.stringify(previous.map(({ version, releaseDigest }) => ({ version, releaseDigest }))),
      at,
      owner,
      current.identity,
      current.revision,
    )
    .run();
  return result.meta.changes === 1;
}

export async function deleteInstallation(db: SqlDatabase, owner: string, current: Installation): Promise<boolean> {
  const result = await db
    .prepare('DELETE FROM skill_installations WHERE owner = ? AND identity = ? AND revision = ?')
    .bind(owner, current.identity, current.revision)
    .run();
  return result.meta.changes === 1;
}
