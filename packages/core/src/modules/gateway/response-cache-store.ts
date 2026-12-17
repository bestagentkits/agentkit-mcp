import { batchChanges, type ChangeCommit, type SqlDatabase, type SqlStatement } from '../../store/sql.js';

/**
 * Storage of the opt-in response cache (ADR 0032): the owner's cache rules, the sealed entries,
 * the purge generations and the per-owner counters. Every statement filters on `owner`, so one
 * owner's rules, entries or counters are never read, purged or counted for another. Values are
 * never read here: an entry's `sealed` column is opaque to this module.
 */

/** Longest TTL a rule may set: one hour. */
export const MAX_CACHE_TTL_SECONDS = 3600;
/** Rules one owner may hold. */
export const MAX_CACHE_RULES_PER_OWNER = 200;
/** Entries one owner keeps; storing one more evicts the oldest. */
export const MAX_CACHE_ENTRIES_PER_OWNER = 100;
/** Largest result (serialized JSON, UTF-8 bytes) ever stored; `UPSTREAM_MAX_RESULT_BYTES` may lower it. */
export const MAX_CACHE_ENTRY_BYTES = 64 * 1024;
/** Expired entries one scheduled run deletes at most. */
export const CACHE_EXPIRY_PURGE_LIMIT = 500;
/** The mark row that stands for every connection of the owner. */
export const ALL_CONNECTIONS = '*';

/** An owner's reviewed cache rule for one catalogued tool. */
export interface CacheRule {
  connectionId: string;
  toolName: string;
  /** The tool definition the owner reviewed; the rule applies only while the tool still has it. */
  fingerprint: string;
  ttlSeconds: number;
  createdAt: number;
  updatedAt: number;
}

interface RuleRow {
  connection_id: string;
  tool_name: string;
  fingerprint: string;
  ttl_seconds: number;
  created_at: number;
  updated_at: number;
}

const toRule = (row: RuleRow): CacheRule => ({
  connectionId: row.connection_id,
  toolName: row.tool_name,
  fingerprint: row.fingerprint,
  ttlSeconds: row.ttl_seconds,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

export async function getCacheRule(
  db: SqlDatabase,
  owner: string,
  connectionId: string,
  toolName: string,
): Promise<CacheRule | null> {
  const row = await db
    .prepare('SELECT * FROM gateway_cache_rules WHERE owner = ? AND connection_id = ? AND tool_name = ?')
    .bind(owner, connectionId, toolName)
    .first<RuleRow>();
  return row ? toRule(row) : null;
}

/** Every rule of the owner (at most {@link MAX_CACHE_RULES_PER_OWNER}), by connection and tool. */
export async function listCacheRules(db: SqlDatabase, owner: string): Promise<CacheRule[]> {
  const { results } = await db
    .prepare('SELECT * FROM gateway_cache_rules WHERE owner = ? ORDER BY connection_id, tool_name LIMIT ?')
    .bind(owner, MAX_CACHE_RULES_PER_OWNER)
    .all<RuleRow>();
  return results.map(toRule);
}

/** Statements that delete the owner's entries of one connection (one tool when named) and raise its generation. */
export function purgeStatements(
  db: SqlDatabase,
  owner: string,
  connectionId: string,
  toolName?: string,
): SqlStatement[] {
  const remove =
    connectionId === ALL_CONNECTIONS
      ? db.prepare('DELETE FROM gateway_response_cache WHERE owner = ?').bind(owner)
      : toolName === undefined
        ? db
            .prepare('DELETE FROM gateway_response_cache WHERE owner = ? AND connection_id = ?')
            .bind(owner, connectionId)
        : db
            .prepare('DELETE FROM gateway_response_cache WHERE owner = ? AND connection_id = ? AND tool_name = ?')
            .bind(owner, connectionId, toolName);
  return [
    remove,
    db
      .prepare(
        `INSERT INTO gateway_cache_marks (owner, connection_id, generation) VALUES (?, ?, 1)
         ON CONFLICT (owner, connection_id) DO UPDATE SET generation = generation + 1`,
      )
      .bind(owner, connectionId),
  ];
}

/** Delete the owner's entries of one connection, or of all with {@link ALL_CONNECTIONS}; returns how many. */
export async function purgeEntries(db: SqlDatabase, owner: string, connectionId: string): Promise<number> {
  const results = await db.batch(purgeStatements(db, owner, connectionId));
  return batchChanges(results[0]);
}

export type RuleWriteResult = { ok: true; rule: CacheRule } | { ok: false; reason: 'limit_reached' };

/**
 * Create or replace the rule of one tool, purging that tool's entries in the same batch (a changed
 * TTL or fingerprint never serves an entry stored under the earlier review). The insert refuses a
 * new rule past {@link MAX_CACHE_RULES_PER_OWNER}; `commit` adds the audit evidence, written only
 * when the rule was stored.
 */
export async function putCacheRule(
  db: SqlDatabase,
  owner: string,
  rule: { connectionId: string; toolName: string; fingerprint: string; ttlSeconds: number },
  now: number,
  commit: ChangeCommit,
): Promise<RuleWriteResult> {
  const { connectionId, toolName, fingerprint, ttlSeconds } = rule;
  await commit(
    [
      db
        .prepare(
          `INSERT INTO gateway_cache_rules (owner, connection_id, tool_name, fingerprint, ttl_seconds, created_at, updated_at)
           SELECT ?, ?, ?, ?, ?, ?, ?
           WHERE EXISTS (SELECT 1 FROM gateway_cache_rules WHERE owner = ? AND connection_id = ? AND tool_name = ?)
              OR (SELECT COUNT(*) FROM gateway_cache_rules WHERE owner = ?) < ?
           ON CONFLICT (owner, connection_id, tool_name) DO UPDATE SET
             fingerprint = excluded.fingerprint, ttl_seconds = excluded.ttl_seconds, updated_at = excluded.updated_at`,
        )
        .bind(
          owner,
          connectionId,
          toolName,
          fingerprint,
          ttlSeconds,
          now,
          now,
          owner,
          connectionId,
          toolName,
          owner,
          MAX_CACHE_RULES_PER_OWNER,
        ),
      ...purgeStatements(db, owner, connectionId, toolName),
    ],
    {
      guard: {
        sql: `EXISTS (SELECT 1 FROM gateway_cache_rules WHERE owner = ? AND connection_id = ? AND tool_name = ?
                AND fingerprint = ? AND ttl_seconds = ? AND updated_at = ?)`,
        params: [owner, connectionId, toolName, fingerprint, ttlSeconds, now],
      },
      applied: (results) => batchChanges(results[0]) > 0,
      detail: { connectionId, tool: toolName, fingerprint, ttlSeconds },
    },
  );
  const stored = await getCacheRule(db, owner, connectionId, toolName);
  return stored && stored.updatedAt === now && stored.fingerprint === fingerprint
    ? { ok: true, rule: stored }
    : { ok: false, reason: 'limit_reached' };
}

/** Remove the rule of one tool with that tool's entries; false when the owner has no such rule. */
export async function deleteCacheRule(
  db: SqlDatabase,
  owner: string,
  connectionId: string,
  toolName: string,
  commit: ChangeCommit,
): Promise<boolean> {
  const results = await commit(
    [
      db
        .prepare('DELETE FROM gateway_cache_rules WHERE owner = ? AND connection_id = ? AND tool_name = ?')
        .bind(owner, connectionId, toolName),
      ...purgeStatements(db, owner, connectionId, toolName),
    ],
    {
      guard: {
        sql: 'EXISTS (SELECT 1 FROM gateway_cache_rules WHERE owner = ? AND connection_id = ? AND tool_name = ?)',
        params: [owner, connectionId, toolName],
      },
      before: true,
      applied: (rows) => batchChanges(rows[0]) > 0,
      detail: { connectionId, tool: toolName },
    },
  );
  return batchChanges(results[0]) > 0;
}

/** Statements that remove every rule and entry of one connection (it was deleted). */
export function forgetConnectionStatements(db: SqlDatabase, owner: string, connectionId: string): SqlStatement[] {
  return [
    db.prepare('DELETE FROM gateway_cache_rules WHERE owner = ? AND connection_id = ?').bind(owner, connectionId),
    ...purgeStatements(db, owner, connectionId),
  ];
}

/**
 * What a governed call needs to decide whether the cache applies, in one query: the tool's rule,
 * the connection's sealed credential envelope identity (`key_id` and `iv`, never the ciphertext,
 * which changes with every reseal or renewal) and the current purge generation.
 */
export interface CacheProbe {
  fingerprint: string;
  ttlSeconds: number;
  credentialKeyId: string | null;
  credentialIv: string | null;
  generation: number;
}

export async function probeCache(
  db: SqlDatabase,
  owner: string,
  connectionId: string,
  toolName: string,
): Promise<CacheProbe | null> {
  const row = await db
    .prepare(
      `SELECT r.fingerprint, r.ttl_seconds, c.key_id, c.iv,
         (SELECT COALESCE(SUM(m.generation), 0) FROM gateway_cache_marks m
           WHERE m.owner = r.owner AND m.connection_id IN (r.connection_id, ?)) AS generation
       FROM gateway_cache_rules r
       LEFT JOIN upstream_credentials c ON c.owner = r.owner AND c.connection_id = r.connection_id
       WHERE r.owner = ? AND r.connection_id = ? AND r.tool_name = ?`,
    )
    .bind(ALL_CONNECTIONS, owner, connectionId, toolName)
    .first<{
      fingerprint: string;
      ttl_seconds: number;
      key_id: string | null;
      iv: string | null;
      generation: number;
    }>();
  if (!row) return null;
  return {
    fingerprint: row.fingerprint,
    ttlSeconds: row.ttl_seconds,
    credentialKeyId: row.key_id,
    credentialIv: row.iv,
    generation: Number(row.generation),
  };
}

/** A stored entry, still sealed. */
export interface CacheEntryRow {
  sealed: string;
  upstreamMs: number;
  storedAt: number;
  expiresAt: number;
}

/** The owner's unexpired entry under `key`, or null. */
export async function readEntry(
  db: SqlDatabase,
  owner: string,
  key: string,
  now: number,
): Promise<CacheEntryRow | null> {
  const row = await db
    .prepare(
      `SELECT sealed, upstream_ms, stored_at, expires_at FROM gateway_response_cache
       WHERE owner = ? AND cache_key = ? AND expires_at > ?`,
    )
    .bind(owner, key, now)
    .first<{ sealed: string; upstream_ms: number; stored_at: number; expires_at: number }>();
  return row
    ? { sealed: row.sealed, upstreamMs: row.upstream_ms, storedAt: row.stored_at, expiresAt: row.expires_at }
    : null;
}

/** Counter increments of one call. */
export interface StatsDelta {
  hits?: number;
  misses?: number;
  stores?: number;
  bypasses?: number;
  hitMs?: number;
  upstreamMs?: number;
  upstreamMsSaved?: number;
}

export function statsStatement(db: SqlDatabase, owner: string, delta: StatsDelta, now: number): SqlStatement {
  const values = [
    delta.hits ?? 0,
    delta.misses ?? 0,
    delta.stores ?? 0,
    delta.bypasses ?? 0,
    Math.max(0, Math.round(delta.hitMs ?? 0)),
    Math.max(0, Math.round(delta.upstreamMs ?? 0)),
    Math.max(0, Math.round(delta.upstreamMsSaved ?? 0)),
  ];
  return db
    .prepare(
      `INSERT INTO gateway_cache_stats
         (owner, hits, misses, stores, bypasses, hit_ms, upstream_ms, upstream_ms_saved, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (owner) DO UPDATE SET
         hits = hits + excluded.hits, misses = misses + excluded.misses, stores = stores + excluded.stores,
         bypasses = bypasses + excluded.bypasses, hit_ms = hit_ms + excluded.hit_ms,
         upstream_ms = upstream_ms + excluded.upstream_ms,
         upstream_ms_saved = upstream_ms_saved + excluded.upstream_ms_saved, updated_at = excluded.updated_at`,
    )
    .bind(owner, ...values, now);
}

/** One entry to store, already sealed. */
export interface NewEntry {
  key: string;
  connectionId: string;
  toolName: string;
  fingerprint: string;
  sealed: string;
  sizeBytes: number;
  upstreamMs: number;
  storedAt: number;
  expiresAt: number;
  /** The purge generation the read started under; the insert applies only while it is unchanged. */
  generation: number;
}

/**
 * Store one entry and count the miss in one batch: the insert applies only while the purge
 * generation the read started under is unchanged (a write or purge in between refuses it), the
 * owner's expired entries go, and entries past {@link MAX_CACHE_ENTRIES_PER_OWNER} are evicted
 * oldest first. Returns whether the entry was stored.
 */
export async function storeEntry(
  db: SqlDatabase,
  owner: string,
  entry: NewEntry,
  delta: StatsDelta,
  now: number,
): Promise<boolean> {
  const results = await db.batch([
    db
      .prepare(
        `INSERT INTO gateway_response_cache
           (owner, cache_key, connection_id, tool_name, fingerprint, sealed, size_bytes, upstream_ms, stored_at, expires_at)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
         WHERE (SELECT COALESCE(SUM(generation), 0) FROM gateway_cache_marks
                 WHERE owner = ? AND connection_id IN (?, ?)) = ?
         ON CONFLICT (owner, cache_key) DO UPDATE SET
           sealed = excluded.sealed, size_bytes = excluded.size_bytes, upstream_ms = excluded.upstream_ms,
           stored_at = excluded.stored_at, expires_at = excluded.expires_at`,
      )
      .bind(
        owner,
        entry.key,
        entry.connectionId,
        entry.toolName,
        entry.fingerprint,
        entry.sealed,
        entry.sizeBytes,
        Math.max(0, Math.round(entry.upstreamMs)),
        entry.storedAt,
        entry.expiresAt,
        owner,
        entry.connectionId,
        ALL_CONNECTIONS,
        entry.generation,
      ),
    db.prepare('DELETE FROM gateway_response_cache WHERE owner = ? AND expires_at <= ?').bind(owner, now),
    db
      .prepare(
        `DELETE FROM gateway_response_cache WHERE owner = ? AND cache_key IN (
           SELECT cache_key FROM gateway_response_cache WHERE owner = ?
           ORDER BY stored_at DESC, cache_key LIMIT -1 OFFSET ?)`,
      )
      .bind(owner, owner, MAX_CACHE_ENTRIES_PER_OWNER),
    statsStatement(db, owner, delta, now),
  ]);
  const stored = batchChanges(results[0]) > 0;
  if (stored) await db.batch([statsStatement(db, owner, { stores: 1 }, now)]);
  return stored;
}

/** The owner's counters and current entries. */
export interface CacheStats {
  hits: number;
  misses: number;
  stores: number;
  bypasses: number;
  hitMs: number;
  upstreamMs: number;
  upstreamMsSaved: number;
  entries: number;
  bytes: number;
}

export async function readStats(db: SqlDatabase, owner: string, now: number): Promise<CacheStats> {
  const row = await db
    .prepare(
      `SELECT s.hits, s.misses, s.stores, s.bypasses, s.hit_ms, s.upstream_ms, s.upstream_ms_saved,
         (SELECT COUNT(*) FROM gateway_response_cache e WHERE e.owner = ? AND e.expires_at > ?) AS entries,
         (SELECT COALESCE(SUM(size_bytes), 0) FROM gateway_response_cache e WHERE e.owner = ? AND e.expires_at > ?) AS bytes
       FROM (SELECT 1) LEFT JOIN gateway_cache_stats s ON s.owner = ?`,
    )
    .bind(owner, now, owner, now, owner)
    .first<Record<string, number | null>>();
  const n = (key: string) => Number(row?.[key] ?? 0);
  return {
    hits: n('hits'),
    misses: n('misses'),
    stores: n('stores'),
    bypasses: n('bypasses'),
    hitMs: n('hit_ms'),
    upstreamMs: n('upstream_ms'),
    upstreamMsSaved: n('upstream_ms_saved'),
    entries: n('entries'),
    bytes: n('bytes'),
  };
}

/** Delete a bounded batch of expired entries across owners (scheduled retention); returns how many. */
export async function purgeExpiredEntries(db: SqlDatabase, now: number): Promise<number> {
  const result = await db
    .prepare(
      `DELETE FROM gateway_response_cache WHERE rowid IN (
         SELECT rowid FROM gateway_response_cache WHERE expires_at <= ? LIMIT ?)`,
    )
    .bind(now, CACHE_EXPIRY_PURGE_LIMIT)
    .run();
  return result.meta.changes;
}
