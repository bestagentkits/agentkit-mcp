import type { SqlDatabase, SqlStatement } from '../store/sql.js';
import type { CollectionSnapshot, SnapshotEnvironment } from './diff.js';
import type { Editor } from './edit-log.js';
import { parseStoredOperation, type RestOperation } from './model.js';

/**
 * Immutable versions of a REST collection (ADR 0035). Every change to a collection's definitions
 * (operations, and the non-secret fields of its environments) commits, in the same batch as the
 * change and its audit record, one statement that snapshots the definitions as they stand after the
 * change, built by SQLite from the rows themselves, so the snapshot can never disagree with what
 * was stored. A change that leaves the definitions as they were (a credential replaced, a policy
 * binding changed) adds no version. Credentials and sealed slots are never in a snapshot; an
 * environment records only whether it sends its own slot. At most {@link MAX_VERSIONS} versions are
 * kept per connection; the oldest are pruned in the same batch.
 */

export const MAX_VERSIONS = 50;

/** The snapshot expression: operations by name, environments by name, both as JSON arrays. */
const SNAPSHOT = `json_object(
  'operations', json((SELECT json_group_array(json(definition)) FROM (
    SELECT definition FROM api_operations WHERE owner = ? AND connection_id = ? AND json_valid(definition)
    ORDER BY name))),
  'environments', json((SELECT json_group_array(json_object(
      'name', name, 'baseUrl', base_url,
      'variables', CASE WHEN json_valid(variables) THEN json(variables) ELSE json('{}') END,
      'credentialQuery', credential_query, 'active', active,
      'ownCredential', CASE WHEN secret_ref LIKE 'environment:%' THEN 1 ELSE 0 END)) FROM (
    SELECT name, base_url, variables, credential_query, active, secret_ref FROM api_environments
    WHERE owner = ? AND connection_id = ? ORDER BY name))))`;

interface VersionRow {
  version: number;
  snapshot: string;
  created_at: number;
  created_by_subject: string | null;
  created_by_client: string | null;
  reason: string;
}

export interface CollectionVersion {
  version: number;
  snapshot: CollectionSnapshot;
  createdAt: number;
  createdBy: { subject: string; clientId: string } | null;
  /** The audit action of the change that made it (`gateway.api_vault.operation.add`, ...). */
  reason: string;
  /** SHA-256 of the stored snapshot text, so two versions with one digest hold the same definitions. */
  digest: string;
}

/** A stored snapshot read back; a definition that no longer parses is skipped (fail closed). */
export function parseSnapshot(text: string): CollectionSnapshot {
  let raw: { operations?: unknown; environments?: unknown } = {};
  try {
    raw = JSON.parse(text) as typeof raw;
  } catch {
    return { operations: [], environments: [] };
  }
  const operations = (Array.isArray(raw.operations) ? raw.operations : [])
    .map((definition) => parseStoredOperation(JSON.stringify(definition)))
    .filter((operation): operation is RestOperation => operation !== null);
  const environments: SnapshotEnvironment[] = (Array.isArray(raw.environments) ? raw.environments : [])
    .filter((entry): entry is Record<string, unknown> => typeof entry === 'object' && entry !== null)
    .map((entry) => ({
      name: String(entry.name),
      baseUrl: String(entry.baseUrl),
      variables:
        typeof entry.variables === 'object' && entry.variables !== null && !Array.isArray(entry.variables)
          ? (entry.variables as Record<string, string>)
          : {},
      credentialQuery: typeof entry.credentialQuery === 'string' ? entry.credentialQuery : null,
      active: entry.active === 1 || entry.active === true,
      ownCredential: entry.ownCredential === 1 || entry.ownCredential === true,
    }));
  return { operations, environments };
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function toVersion(row: VersionRow): Promise<CollectionVersion> {
  return {
    version: row.version,
    snapshot: parseSnapshot(row.snapshot),
    createdAt: row.created_at,
    createdBy:
      row.created_by_subject && row.created_by_client
        ? { subject: row.created_by_subject, clientId: row.created_by_client }
        : null,
    reason: row.reason,
    digest: await sha256(row.snapshot),
  };
}

export function createVersionStore(db: SqlDatabase, now: () => number = Date.now) {
  return {
    /**
     * The statements that record a version after a change, in the change's batch: insert the
     * snapshot when it differs from the latest version (and the owner's REST connection exists),
     * then prune past {@link MAX_VERSIONS}.
     */
    record(owner: string, connectionId: string, editor: Editor, reason: string): SqlStatement[] {
      return [
        db
          .prepare(
            `INSERT INTO api_collection_versions (owner, connection_id, version, snapshot, created_at,
               created_by_subject, created_by_client, reason)
             SELECT ?, ?, COALESCE((SELECT MAX(version) FROM api_collection_versions
                 WHERE owner = ? AND connection_id = ?), 0) + 1,
               s.snapshot, ?, ?, ?, ?
             FROM (SELECT ${SNAPSHOT} AS snapshot) s
             WHERE EXISTS (SELECT 1 FROM upstream_connections WHERE owner = ? AND id = ? AND kind = 'rest')
               AND NOT EXISTS (SELECT 1 FROM api_collection_versions v WHERE v.owner = ? AND v.connection_id = ?
                 AND v.snapshot = s.snapshot
                 AND v.version = (SELECT MAX(version) FROM api_collection_versions WHERE owner = ? AND connection_id = ?))
             ON CONFLICT (owner, connection_id, version) DO NOTHING`,
          )
          .bind(
            owner,
            connectionId,
            owner,
            connectionId,
            now(),
            editor.subject,
            editor.clientId,
            reason,
            owner,
            connectionId,
            owner,
            connectionId,
            owner,
            connectionId,
            owner,
            connectionId,
            owner,
            connectionId,
          ),
        db
          .prepare(
            `DELETE FROM api_collection_versions WHERE owner = ? AND connection_id = ?
               AND version <= (SELECT MAX(version) FROM api_collection_versions WHERE owner = ? AND connection_id = ?) - ?`,
          )
          .bind(owner, connectionId, owner, connectionId, MAX_VERSIONS),
      ];
    },

    /** Versions of one connection, newest first (at most {@link MAX_VERSIONS}). */
    async list(owner: string, connectionId: string): Promise<CollectionVersion[]> {
      const { results } = await db
        .prepare(
          `SELECT version, snapshot, created_at, created_by_subject, created_by_client, reason
           FROM api_collection_versions WHERE owner = ? AND connection_id = ? ORDER BY version DESC LIMIT ?`,
        )
        .bind(owner, connectionId, MAX_VERSIONS)
        .all<VersionRow>();
      return Promise.all(results.map(toVersion));
    },

    async get(owner: string, connectionId: string, version: number): Promise<CollectionVersion | null> {
      const row = await db
        .prepare(
          `SELECT version, snapshot, created_at, created_by_subject, created_by_client, reason
           FROM api_collection_versions WHERE owner = ? AND connection_id = ? AND version = ?`,
        )
        .bind(owner, connectionId, version)
        .first<VersionRow>();
      return row ? toVersion(row) : null;
    },

    /** The newest version older than `version`, or null. */
    async previous(owner: string, connectionId: string, version: number): Promise<CollectionVersion | null> {
      const row = await db
        .prepare(
          `SELECT version, snapshot, created_at, created_by_subject, created_by_client, reason
           FROM api_collection_versions WHERE owner = ? AND connection_id = ? AND version < ?
           ORDER BY version DESC LIMIT 1`,
        )
        .bind(owner, connectionId, version)
        .first<VersionRow>();
      return row ? toVersion(row) : null;
    },

    /** The latest version number, or 0 when there is none. */
    async head(owner: string, connectionId: string): Promise<number> {
      const row = await db
        .prepare('SELECT MAX(version) AS v FROM api_collection_versions WHERE owner = ? AND connection_id = ?')
        .bind(owner, connectionId)
        .first<{ v: number | null }>();
      return Number(row?.v ?? 0);
    },

    /**
     * A statement that fails its whole batch unless the connection's latest version is still
     * `version`, so a change planned against one version never commits over a newer one. SQLite has
     * no `RAISE` outside a trigger; `json()` of a text that is not JSON raises instead, which rolls
     * the batch back.
     */
    expectHead(owner: string, connectionId: string, version: number): SqlStatement {
      return db
        .prepare(
          `SELECT json(CASE WHEN COALESCE((SELECT MAX(version) FROM api_collection_versions
             WHERE owner = ? AND connection_id = ?), 0) = ? THEN '0' ELSE 'version_stale' END) AS fresh`,
        )
        .bind(owner, connectionId, version);
    },

    /** Every version of a connection, for its deletion batch. */
    forget(owner: string, connectionId: string): SqlStatement {
      return db
        .prepare('DELETE FROM api_collection_versions WHERE owner = ? AND connection_id = ?')
        .bind(owner, connectionId);
    },
  };
}

export type VersionStore = ReturnType<typeof createVersionStore>;
