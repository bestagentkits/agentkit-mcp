import type { SqlDatabase } from '../store/sql.js';
import {
  CONNECTION_NAME,
  type ConnectionRow,
  ConnectionStoreError,
  type ConnectionUpdate,
  type NewConnection,
  requireOwner,
  toConnection,
  type UpstreamConnection,
  updateColumns,
} from './connection-model.js';
import { parseCredential, type UpstreamCredential } from './credential.js';
import type { CredentialVault } from './credential-vault.js';
import { redactUpstreamUrl, UpstreamUrlError } from './upstream-url.js';

export {
  CONNECTION_NAME,
  type ConnectionStatus,
  ConnectionStoreError,
  type ConnectionStoreErrorCode,
  type ConnectionUpdate,
  type NewConnection,
  type UpstreamConnection,
} from './connection-model.js';

/**
 * Per-owner storage for upstream MCP connections and their encrypted credentials. Every query is
 * filtered by `owner`, so two people who connect the same URL get separate rows and credentials,
 * and one owner can never read, change or delete another's connection by id.
 */
export function createConnectionStore(db: SqlDatabase, vault: CredentialVault, now: () => number = Date.now) {
  async function get(owner: string, id: string): Promise<UpstreamConnection | null> {
    requireOwner(owner);
    const row = await db
      .prepare('SELECT * FROM upstream_connections WHERE owner = ? AND id = ?')
      .bind(owner, id)
      .first<ConnectionRow>();
    return row ? toConnection(row) : null;
  }

  async function getByName(owner: string, name: string): Promise<UpstreamConnection | null> {
    requireOwner(owner);
    const row = await db
      .prepare('SELECT * FROM upstream_connections WHERE owner = ? AND name = ?')
      .bind(owner, name)
      .first<ConnectionRow>();
    return row ? toConnection(row) : null;
  }

  /** Replace the credential (and the connection's auth type). Returns false when the owner has no such id. */
  async function setCredential(owner: string, id: string, input: UpstreamCredential): Promise<boolean> {
    requireOwner(owner);
    const credential = parseCredential(input);
    if (!(await get(owner, id))) return false;
    const sealed = await vault.encrypt(credential, { owner, connectionId: id });
    const at = now();
    await db.batch([
      db
        .prepare(
          `INSERT INTO upstream_credentials (connection_id, owner, key_id, iv, ciphertext, created_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (connection_id) DO UPDATE SET key_id = excluded.key_id, iv = excluded.iv,
             ciphertext = excluded.ciphertext, created_at = excluded.created_at
           WHERE upstream_credentials.owner = excluded.owner`,
        )
        .bind(id, owner, sealed.keyId, sealed.iv, sealed.ciphertext, at),
      db
        .prepare('UPDATE upstream_connections SET auth_type = ?, updated_at = ? WHERE owner = ? AND id = ?')
        .bind(credential.type, at, owner, id),
    ]);
    return true;
  }

  return {
    async add(owner: string, input: NewConnection): Promise<UpstreamConnection> {
      requireOwner(owner);
      if (typeof input.name !== 'string' || !CONNECTION_NAME.test(input.name)) {
        throw new ConnectionStoreError('invalid_name', 'name must match ^[a-z][a-z0-9_-]{0,31}$');
      }
      let url: string;
      try {
        ({ url } = redactUpstreamUrl(input.url));
      } catch (error) {
        if (error instanceof UpstreamUrlError) throw new ConnectionStoreError('invalid_url', error.message);
        throw error;
      }
      const credential = parseCredential(input.credential);
      if (await getByName(owner, input.name)) {
        throw new ConnectionStoreError('name_taken', `a connection named "${input.name}" already exists`);
      }
      const id = crypto.randomUUID();
      const at = now();
      const sealed = await vault.encrypt(credential, { owner, connectionId: id });
      try {
        await db.batch([
          db
            .prepare(
              `INSERT INTO upstream_connections (id, owner, name, url, auth_type, status, enabled, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, 'pending', 1, ?, ?)`,
            )
            .bind(id, owner, input.name, url, credential.type, at, at),
          db
            .prepare(
              'INSERT INTO upstream_credentials (connection_id, owner, key_id, iv, ciphertext, created_at) VALUES (?, ?, ?, ?, ?, ?)',
            )
            .bind(id, owner, sealed.keyId, sealed.iv, sealed.ciphertext, at),
        ]);
      } catch (error) {
        // Lost a race with a concurrent add of the same name.
        if (error instanceof Error && /UNIQUE/i.test(error.message)) {
          throw new ConnectionStoreError('name_taken', `a connection named "${input.name}" already exists`);
        }
        throw error;
      }
      const created = await get(owner, id);
      if (!created) throw new ConnectionStoreError('not_found', 'connection vanished after insert');
      return created;
    },

    async list(owner: string): Promise<UpstreamConnection[]> {
      requireOwner(owner);
      const { results } = await db
        .prepare('SELECT * FROM upstream_connections WHERE owner = ? ORDER BY name')
        .bind(owner)
        .all<ConnectionRow>();
      return results.map(toConnection);
    },

    get,

    getByName,

    /** Apply a partial update. Returns the updated connection, or null when the owner has no such id. */
    async update(owner: string, id: string, patch: ConnectionUpdate): Promise<UpstreamConnection | null> {
      requireOwner(owner);
      const columns = updateColumns(patch);
      if (columns.length === 0) throw new ConnectionStoreError('invalid_update', 'nothing to update');
      columns.push(['updated_at', now()]);
      const assignments = columns.map(([column]) => `${column} = ?`).join(', ');
      // RETURNING reads the updated row in the same statement (one D1 query, not two).
      const row = await db
        .prepare(`UPDATE upstream_connections SET ${assignments} WHERE owner = ? AND id = ? RETURNING *`)
        .bind(...columns.map(([, value]) => value), owner, id)
        .first<ConnectionRow>();
      return row ? toConnection(row) : null;
    },

    /**
     * Decrypt the connection's credential. A credential sealed with an old key is re-encrypted with
     * the current key in place, so rotation completes as connections are used, unless
     * `options.reseal` is false (a caller with a fixed query budget, such as a scheduled run).
     */
    async getCredential(
      owner: string,
      id: string,
      options: { reseal?: boolean } = {},
    ): Promise<UpstreamCredential | null> {
      requireOwner(owner);
      const row = await db
        .prepare('SELECT key_id, iv, ciphertext FROM upstream_credentials WHERE owner = ? AND connection_id = ?')
        .bind(owner, id)
        .first<{ key_id: string; iv: string; ciphertext: string }>();
      if (!row) return null;
      const envelope = { keyId: row.key_id, iv: row.iv, ciphertext: row.ciphertext };
      const credential = await vault.decrypt(envelope, { owner, connectionId: id });
      if (options.reseal !== false && vault.needsRotation(envelope)) {
        // Re-seal only if the row still holds what was read, so a concurrent replacement wins.
        const sealed = await vault.encrypt(credential, { owner, connectionId: id });
        await db
          .prepare(
            `UPDATE upstream_credentials SET key_id = ?, iv = ?, ciphertext = ?
             WHERE owner = ? AND connection_id = ? AND key_id = ? AND iv = ? AND ciphertext = ?`,
          )
          .bind(sealed.keyId, sealed.iv, sealed.ciphertext, owner, id, row.key_id, row.iv, row.ciphertext)
          .run();
      }
      return credential;
    },

    setCredential,

    /**
     * Delete the connection with its credential, catalog, approvals and connection- or tool-level
     * policies, atomically. Returns false when the owner has no such id.
     */
    async remove(owner: string, id: string): Promise<boolean> {
      requireOwner(owner);
      if (!(await get(owner, id))) return false;
      await db.batch([
        db.prepare('DELETE FROM upstream_credentials WHERE owner = ? AND connection_id = ?').bind(owner, id),
        db.prepare('DELETE FROM catalog_tools WHERE owner = ? AND connection_id = ?').bind(owner, id),
        db.prepare('DELETE FROM approvals WHERE owner = ? AND connection_id = ?').bind(owner, id),
        db
          .prepare(
            `DELETE FROM policies WHERE owner = ? AND (
               (level = 'connection' AND target = ?) OR (level = 'tool' AND substr(target, 1, length(?) + 1) = ? || '/'))`,
          )
          .bind(owner, id, id, id),
        db.prepare('DELETE FROM upstream_connections WHERE owner = ? AND id = ?').bind(owner, id),
      ]);
      return true;
    },
  };
}

export type ConnectionStore = ReturnType<typeof createConnectionStore>;
