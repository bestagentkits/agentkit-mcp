import { batchChanges, type SqlDatabase } from '../store/sql.js';
import { randomToken, sha256Base64Url } from '../upstream/oauth-http.js';

/**
 * Storage of the community sign-in server. Every code, token and pending step is a random 256-bit
 * value stored only as its SHA-256 hash; single-use values are consumed by one conditional update,
 * so two requests can never both win.
 */

export type SecretKind = 'flow' | 'state' | 'consent' | 'code' | 'access' | 'refresh' | 'decide';

export interface ClientRow {
  id: string;
  name: string;
  redirectUris: string[];
}

export interface GrantRow {
  id: string;
  owner: string;
  email: string | null;
  label: string;
  clientId: string;
  scopes: string[];
}

export interface SecretRow {
  data: Record<string, string>;
  grantId: string | null;
  expiresAt: number;
}

/** Most dynamically registered clients kept at once. */
export const MAX_CLIENTS = 500;
const EVICTION_BATCH = 20;
const IDLE_CLIENT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** A grant without any live code or token is removed after this long. */
const EMPTY_GRANT_TTL_MS = 60 * 60 * 1000;

const grantColumns = 'g.id, g.owner, g.email, g.label, g.client_id, g.scopes';
interface GrantRecord {
  id: string;
  owner: string;
  email: string | null;
  label: string;
  client_id: string;
  scopes: string;
}
const grantOf = (row: GrantRecord): GrantRow => ({
  id: row.id,
  owner: row.owner,
  email: row.email,
  label: row.label,
  clientId: row.client_id,
  scopes: row.scopes.split(' ').filter(Boolean),
});

interface SecretRecord {
  data: string;
  grant_id: string | null;
  expires_at: number;
}
const secretOf = (row: SecretRecord): SecretRow => ({
  data: JSON.parse(row.data) as Record<string, string>,
  grantId: row.grant_id,
  expiresAt: row.expires_at,
});

export function createSigninStore(db: SqlDatabase, now: () => number = Date.now) {
  return {
    /** Returns the new value; only its hash is stored. */
    async issue(
      kind: SecretKind,
      ttlMs: number,
      data: Record<string, string> = {},
      grantId: string | null = null,
      prefix = '',
    ): Promise<string> {
      const value = `${prefix}${randomToken(32)}`;
      await db
        .prepare('INSERT INTO signin_secrets (hash, kind, grant_id, data, expires_at) VALUES (?, ?, ?, ?, ?)')
        .bind(await sha256Base64Url(value), kind, grantId, JSON.stringify(data), now() + ttlMs)
        .run();
      return value;
    },

    /** A live value, left in place. */
    async peek(kind: SecretKind, value: string): Promise<SecretRow | null> {
      const row = await db
        .prepare(
          `SELECT data, grant_id, expires_at FROM signin_secrets
           WHERE hash = ? AND kind = ? AND used_at IS NULL AND expires_at > ?`,
        )
        .bind(await sha256Base64Url(value), kind, now())
        .first<SecretRecord>();
      return row ? secretOf(row) : null;
    },

    /**
     * Consumes a single-use value. A second use of a code or refresh token means it leaked, so the
     * whole grant behind it is revoked.
     */
    async take(kind: SecretKind, value: string): Promise<SecretRow | null> {
      const hash = await sha256Base64Url(value);
      const { results } = await db
        .prepare(
          `UPDATE signin_secrets SET used_at = ?
           WHERE hash = ? AND kind = ? AND used_at IS NULL AND expires_at > ?
           RETURNING data, grant_id, expires_at`,
        )
        .bind(now(), hash, kind, now())
        .all<SecretRecord>();
      if (results[0]) return secretOf(results[0]);
      if (kind === 'code' || kind === 'refresh') {
        await db
          .prepare(
            `UPDATE signin_grants SET revoked_at = ? WHERE revoked_at IS NULL AND id IN
             (SELECT grant_id FROM signin_secrets WHERE hash = ? AND kind = ? AND used_at IS NOT NULL)`,
          )
          .bind(now(), hash, kind)
          .run();
      }
      return null;
    },

    async createGrant(grant: Omit<GrantRow, 'id'>): Promise<string> {
      const id = `signin-${randomToken(16)}`;
      await db
        .prepare(
          'INSERT INTO signin_grants (id, owner, email, label, client_id, scopes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        )
        .bind(id, grant.owner, grant.email, grant.label, grant.clientId, grant.scopes.join(' '), now())
        .run();
      return id;
    },

    async grant(id: string): Promise<GrantRow | null> {
      const row = await db
        .prepare(`SELECT ${grantColumns} FROM signin_grants g WHERE g.id = ? AND g.revoked_at IS NULL`)
        .bind(id)
        .first<GrantRecord>();
      return row ? grantOf(row) : null;
    },

    /** The live grant behind an access token. */
    async accessGrant(token: string): Promise<(GrantRow & { expiresAt: number }) | null> {
      const row = await db
        .prepare(
          `SELECT ${grantColumns}, s.expires_at FROM signin_secrets s
           JOIN signin_grants g ON g.id = s.grant_id AND g.revoked_at IS NULL
           WHERE s.hash = ? AND s.kind = 'access' AND s.expires_at > ?`,
        )
        .bind(await sha256Base64Url(token), now())
        .first<GrantRecord & { expires_at: number }>();
      return row ? { ...grantOf(row), expiresAt: row.expires_at } : null;
    },

    /** RFC 7009: revoking either token of a grant ends the grant. Only its own client may. */
    async revokeByToken(token: string, clientId: string): Promise<GrantRow | null> {
      const hash = await sha256Base64Url(token);
      const row = await db
        .prepare(
          `SELECT ${grantColumns} FROM signin_secrets s JOIN signin_grants g ON g.id = s.grant_id
           WHERE s.hash = ? AND g.client_id = ? AND g.revoked_at IS NULL`,
        )
        .bind(hash, clientId)
        .first<GrantRecord>();
      if (!row) return null;
      await db.prepare('UPDATE signin_grants SET revoked_at = ? WHERE id = ?').bind(now(), row.id).run();
      return grantOf(row);
    },

    async client(id: string): Promise<ClientRow | null> {
      const row = await db
        .prepare('SELECT id, name, redirect_uris FROM signin_clients WHERE id = ?')
        .bind(id)
        .first<{ id: string; name: string; redirect_uris: string }>();
      return row ? { id: row.id, name: row.name, redirectUris: JSON.parse(row.redirect_uris) as string[] } : null;
    },

    async touchClient(id: string): Promise<void> {
      await db.prepare('UPDATE signin_clients SET used_at = ? WHERE id = ?').bind(now(), id).run();
    },

    /**
     * At the cap, room is made by dropping the oldest clients nobody signed in with, and clients
     * idle for a refresh token's lifetime that hold no grant. `null` when every client is in use.
     */
    async registerClient(name: string, redirectUris: string[]): Promise<string | null> {
      await db
        .prepare(
          `DELETE FROM signin_clients WHERE (SELECT COUNT(*) FROM signin_clients) >= ? AND id IN (
             SELECT c.id FROM signin_clients c
             WHERE c.used_at IS NULL OR (c.used_at < ? AND NOT EXISTS
               (SELECT 1 FROM signin_grants g WHERE g.client_id = c.id AND g.revoked_at IS NULL))
             ORDER BY COALESCE(c.used_at, c.created_at) LIMIT ?)`,
        )
        .bind(MAX_CLIENTS, now() - IDLE_CLIENT_TTL_MS, EVICTION_BATCH)
        .run();
      const id = `signin-client-${randomToken(16)}`;
      const result = await db
        .prepare(
          `INSERT INTO signin_clients (id, name, redirect_uris, created_at)
           SELECT ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM signin_clients) < ?`,
        )
        .bind(id, name, JSON.stringify(redirectUris), now(), MAX_CLIENTS)
        .run();
      return batchChanges(result) > 0 ? id : null;
    },

    async purge(): Promise<void> {
      await db.batch([
        db.prepare('DELETE FROM signin_secrets WHERE expires_at <= ?').bind(now()),
        db
          .prepare(
            `DELETE FROM signin_grants WHERE created_at < ?
             AND NOT EXISTS (SELECT 1 FROM signin_secrets s WHERE s.grant_id = signin_grants.id)`,
          )
          .bind(now() - EMPTY_GRANT_TTL_MS),
      ]);
    },
  };
}

export type SigninStore = ReturnType<typeof createSigninStore>;
