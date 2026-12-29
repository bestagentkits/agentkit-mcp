import { batchChanges, type ChangeCommit, plainCommit, type SqlDatabase } from '../store/sql.js';

/** The kit ID of the marker row that records an owner was checked and owns no kit. */
export const NO_KIT_MARKER = '';
/** Most kit entries one owner holds; a kit carries far fewer skills. */
export const MAX_KIT_ENTRIES_PER_OWNER = 500;

/** No row retains automatic sync. An explicitly empty set hides every paid skill. */
export async function readKitSelection(db: SqlDatabase, owner: string) {
  const row = await db
    .prepare('SELECT revision, selected FROM kit_skill_selection WHERE owner = ?')
    .bind(owner)
    .first<{ revision: number; selected: string }>();
  return { revision: row?.revision ?? 0, selected: row ? new Set<string>(JSON.parse(row.selected)) : null };
}

export async function writeKitSelection(
  db: SqlDatabase,
  owner: string,
  revision: number,
  selected: Set<string>,
  commit: ChangeCommit = plainCommit(db),
): Promise<boolean> {
  const value = JSON.stringify([...selected].sort());
  const statement =
    revision === 0
      ? db
          .prepare(
            'INSERT INTO kit_skill_selection (owner, revision, selected) VALUES (?, 1, ?) ON CONFLICT (owner) DO NOTHING',
          )
          .bind(owner, value)
      : db
          .prepare(
            'UPDATE kit_skill_selection SET selected = ?, revision = revision + 1 WHERE owner = ? AND revision = ?',
          )
          .bind(value, owner, revision);
  const applied = (results: readonly unknown[]) => batchChanges(results[0]) === 1;
  return applied(
    await commit([statement], {
      before: true,
      guard: {
        sql: 'COALESCE((SELECT revision FROM kit_skill_selection WHERE owner = ?), 0) = ?',
        params: [owner, revision],
      },
      detail: { skills: selected.size, revision: revision + 1 },
      applied,
    }),
  );
}

/** One owner's synced kit release: the lease named `kitDigest` when `syncedAt` confirmed it. */
export interface KitSync {
  kitId: string;
  channel: string;
  version: string;
  kitDigest: string;
  syncedAt: number;
}

/** One bound release of a synced kit, as kept for its owner: no file bytes. */
export interface KitEntryRow {
  identity: string;
  kitId: string;
  version: string;
  releaseDigest: string;
  /** The verified, signed manifest document. */
  manifest: string;
  /** The derived skill entry (JSON). */
  entry: string;
}

interface SyncRow {
  kit_id: string;
  channel: string;
  version: string;
  kit_digest: string;
  synced_at: number;
}

interface EntryRow {
  identity: string;
  kit_id: string;
  version: string;
  release_digest: string;
  manifest: string;
  entry: string;
}

export async function listKitSyncs(db: SqlDatabase, owner: string): Promise<KitSync[]> {
  const { results } = await db
    .prepare(
      'SELECT kit_id, channel, version, kit_digest, synced_at FROM kit_skill_syncs WHERE owner = ? ORDER BY kit_id',
    )
    .bind(owner)
    .all<SyncRow>();
  return results.map((row) => ({
    kitId: row.kit_id,
    channel: row.channel,
    version: row.version,
    kitDigest: row.kit_digest,
    syncedAt: Number(row.synced_at),
  }));
}

function entryOf(row: EntryRow): KitEntryRow {
  return {
    identity: row.identity,
    kitId: row.kit_id,
    version: row.version,
    releaseDigest: row.release_digest,
    manifest: row.manifest,
    entry: row.entry,
  };
}

/** The owner's kit entries; with `kitId`, only that kit's. */
export async function listKitEntries(db: SqlDatabase, owner: string, kitId?: string): Promise<KitEntryRow[]> {
  const where = kitId === undefined ? 'owner = ?' : 'owner = ? AND kit_id = ?';
  const params = kitId === undefined ? [owner] : [owner, kitId];
  const { results } = await db
    .prepare(
      `SELECT identity, kit_id, version, release_digest, manifest, entry FROM kit_skill_entries WHERE ${where} ORDER BY identity LIMIT ?`,
    )
    .bind(...params, MAX_KIT_ENTRIES_PER_OWNER)
    .all<EntryRow>();
  return results.map(entryOf);
}

/**
 * The owner's skill entries (JSON), only of kits confirmed at or after `since`: a kit whose
 * entitlement could not be confirmed for that long is no longer listed.
 */
export async function listFreshKitEntries(db: SqlDatabase, owner: string, since: number) {
  const { results } = await db
    .prepare(
      `SELECT e.entry AS entry, e.release_digest AS releaseDigest FROM kit_skill_entries e
         JOIN kit_skill_syncs s ON s.owner = e.owner AND s.kit_id = e.kit_id
         LEFT JOIN kit_skill_selection p ON p.owner = e.owner
       WHERE e.owner = ? AND s.synced_at >= ?
         AND (p.owner IS NULL OR e.kit_id || '/' || e.identity IN (SELECT value FROM json_each(p.selected)))
       ORDER BY e.identity LIMIT ?`,
    )
    .bind(owner, since, MAX_KIT_ENTRIES_PER_OWNER)
    .all<{ entry: string; releaseDigest: string }>();
  return results;
}

export async function findKitEntry(db: SqlDatabase, owner: string, identity: string): Promise<KitEntryRow | null> {
  const row = await db
    .prepare(
      `SELECT e.identity, e.kit_id, e.version, e.release_digest, e.manifest, e.entry
         FROM kit_skill_entries e LEFT JOIN kit_skill_selection p ON p.owner = e.owner
        WHERE e.owner = ? AND e.identity = ?
          AND (p.owner IS NULL OR e.kit_id || '/' || e.identity IN (SELECT value FROM json_each(p.selected)))`,
    )
    .bind(owner, identity)
    .first<EntryRow>();
  return row ? entryOf(row) : null;
}

/** A late refusal of old bytes must not remove a newer release of the same skill. */
export async function dropQuarantinedEntry(db: SqlDatabase, owner: string, row: KitEntryRow): Promise<void> {
  await db
    .prepare('DELETE FROM kit_skill_entries WHERE owner = ? AND kit_id = ? AND identity = ? AND release_digest = ?')
    .bind(owner, row.kitId, row.identity, row.releaseDigest)
    .run();
}

export async function findKitSync(db: SqlDatabase, owner: string, kitId: string): Promise<KitSync | null> {
  return (await listKitSyncs(db, owner)).find((sync) => sync.kitId === kitId) ?? null;
}

/**
 * Replace one kit's sync of `owner`: the sync row, the entries kept (`keep`, by identity) and the
 * entries added, in one batch. Entries of the kit not kept are removed.
 */
export async function saveKitSync(
  db: SqlDatabase,
  owner: string,
  sync: KitSync,
  entries: { keep: readonly string[]; add: readonly KitEntryRow[] },
  revision: number,
): Promise<void> {
  // A different isolate can finish a newer selection while this one is fetching its files.
  const current = 'COALESCE((SELECT revision FROM kit_skill_selection WHERE owner = ?), 0) = ?';
  const statements = [
    db
      .prepare(
        `INSERT INTO kit_skill_syncs (owner, kit_id, channel, version, kit_digest, synced_at) SELECT ?, ?, ?, ?, ?, ? WHERE ${current}
         ON CONFLICT (owner, kit_id) DO UPDATE SET channel = excluded.channel, version = excluded.version,
           kit_digest = excluded.kit_digest, synced_at = excluded.synced_at`,
      )
      .bind(owner, sync.kitId, sync.channel, sync.version, sync.kitDigest, sync.syncedAt, owner, revision),
    db
      .prepare(
        `DELETE FROM kit_skill_entries WHERE owner = ? AND kit_id = ?
           AND identity NOT IN (SELECT value FROM json_each(?)) AND ${current}`,
      )
      .bind(
        owner,
        sync.kitId,
        JSON.stringify([...entries.keep, ...entries.add.map((e) => e.identity)]),
        owner,
        revision,
      ),
    ...entries.add.map((e) =>
      db
        .prepare(
          `INSERT INTO kit_skill_entries (owner, identity, kit_id, version, release_digest, manifest, entry)
           SELECT ?, ?, ?, ?, ?, ?, ? WHERE ${current}
           ON CONFLICT (owner, identity) DO UPDATE SET kit_id = excluded.kit_id, version = excluded.version,
             release_digest = excluded.release_digest, manifest = excluded.manifest, entry = excluded.entry`,
        )
        .bind(owner, e.identity, e.kitId, e.version, e.releaseDigest, e.manifest, e.entry, owner, revision),
    ),
  ];
  await db.batch(statements);
}

/** Record that `owner` was checked at `at` and owns no kit: drops every kit sync and entry. */
export async function markNoKits(db: SqlDatabase, owner: string, at: number): Promise<void> {
  await db.batch([
    db.prepare('DELETE FROM kit_skill_entries WHERE owner = ?').bind(owner),
    db.prepare('DELETE FROM kit_skill_syncs WHERE owner = ?').bind(owner),
    db
      .prepare(
        `INSERT INTO kit_skill_syncs (owner, kit_id, channel, version, kit_digest, synced_at) VALUES (?, ?, '', '', '', ?)`,
      )
      .bind(owner, NO_KIT_MARKER, at),
  ]);
}

/** Drop the syncs and entries of `kitIds` for `owner` (an entitlement that ended). */
export async function dropKits(db: SqlDatabase, owner: string, kitIds: readonly string[]): Promise<void> {
  if (kitIds.length === 0) return;
  const ids = JSON.stringify(kitIds);
  await db.batch([
    db
      .prepare('DELETE FROM kit_skill_entries WHERE owner = ? AND kit_id IN (SELECT value FROM json_each(?))')
      .bind(owner, ids),
    db
      .prepare('DELETE FROM kit_skill_syncs WHERE owner = ? AND kit_id IN (SELECT value FROM json_each(?))')
      .bind(owner, ids),
  ]);
}

/** Remember which owner and kit a lease was issued for, so a revocation can drop that sync. */
export async function recordKitLease(
  db: SqlDatabase,
  lease: { leaseId: string; owner: string; kitId: string; expiresAt: number },
): Promise<void> {
  await db
    .prepare(
      'INSERT INTO kit_skill_leases (lease_id, owner, kit_id, expires_at) VALUES (?, ?, ?, ?) ON CONFLICT (lease_id) DO NOTHING',
    )
    .bind(lease.leaseId, lease.owner, lease.kitId, lease.expiresAt)
    .run();
}

/**
 * Drop the kit syncs whose leases were revoked: each listed lease's owner and kit lose their sync
 * and entries (the next listing asks agentkit.best again), and the lease rows go. Also deletes lease
 * rows past `now`. Returns how many syncs were dropped.
 */
export async function dropRevokedKitLeases(db: SqlDatabase, leaseIds: readonly string[], now: number): Promise<number> {
  let dropped = 0;
  if (leaseIds.length > 0) {
    const ids = JSON.stringify(leaseIds);
    const { results } = await db
      .prepare('SELECT DISTINCT owner, kit_id FROM kit_skill_leases WHERE lease_id IN (SELECT value FROM json_each(?))')
      .bind(ids)
      .all<{ owner: string; kit_id: string }>();
    const pairs = JSON.stringify(results.map((r) => [r.owner, r.kit_id]));
    const inPairs = `(owner, kit_id) IN (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?))`;
    await db.batch([
      db.prepare(`DELETE FROM kit_skill_entries WHERE ${inPairs}`).bind(pairs),
      db.prepare(`DELETE FROM kit_skill_syncs WHERE ${inPairs}`).bind(pairs),
      db.prepare('DELETE FROM kit_skill_leases WHERE lease_id IN (SELECT value FROM json_each(?))').bind(ids),
    ]);
    dropped = results.length;
  }
  await db.prepare('DELETE FROM kit_skill_leases WHERE expires_at <= ?').bind(now).run();
  return dropped;
}

/** Keep revoked lease ids until they expire, so no isolate presents a lease it still holds. */
export async function recordRevokedLeases(
  db: SqlDatabase,
  revoked: readonly { leaseId: string; expiresAt: number }[],
  now: number,
): Promise<void> {
  const live = revoked.filter((r) => r.expiresAt > now);
  if (live.length > 0) {
    await db
      .prepare(
        `INSERT INTO kit_revoked_leases (lease_id, expires_at)
         SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?) WHERE true
         ON CONFLICT (lease_id) DO NOTHING`,
      )
      .bind(JSON.stringify(live.map((r) => [r.leaseId, r.expiresAt])))
      .run();
  }
  await db.prepare('DELETE FROM kit_revoked_leases WHERE expires_at <= ?').bind(now).run();
}

/** Whether the revocation list named `leaseId`. */
export async function isLeaseRevoked(db: SqlDatabase, leaseId: string): Promise<boolean> {
  return (
    (await db.prepare('SELECT 1 AS revoked FROM kit_revoked_leases WHERE lease_id = ?').bind(leaseId).first()) !== null
  );
}

export async function readRevocationCursor(db: SqlDatabase): Promise<string | undefined> {
  const row = await db
    .prepare('SELECT cursor FROM kit_lease_revocation_cursor WHERE id = 1')
    .first<{ cursor: string }>();
  return row?.cursor || undefined;
}

export async function saveRevocationCursor(db: SqlDatabase, cursor: string, now: number): Promise<void> {
  await db
    .prepare(
      `INSERT INTO kit_lease_revocation_cursor (id, cursor, updated_at) VALUES (1, ?, ?)
       ON CONFLICT (id) DO UPDATE SET cursor = excluded.cursor, updated_at = excluded.updated_at`,
    )
    .bind(cursor, now)
    .run();
}
