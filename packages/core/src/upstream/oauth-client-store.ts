import type { SqlDatabase } from '../store/sql.js';
import type { CredentialVault } from './credential-vault.js';
import { type OAuthClient, parseOAuthClient } from './oauth-grant.js';
import { isObject, OAuthFlowError } from './oauth-http.js';

/**
 * OAuth clients the gateway obtained at an authorization server for one owner: dynamically
 * registered ones and pre-registered ones the owner passed. Keeping them per owner and issuer means
 * re-authorizing a connection, or connecting a second server behind the same authorization server,
 * does not register again. The client (with any secret) is sealed by the credential vault, bound to
 * the owner and issuer, next to the redirect URI it was registered with; a stored client whose
 * redirect URI no longer matches (the gateway moved origin) is ignored.
 */
const PURPOSE = 'oauth-client';

interface StoredClient {
  client: OAuthClient;
  redirectUri: string;
}

function parseStoredClient(raw: unknown): StoredClient {
  const fail = (message: string) => new OAuthFlowError('invalid_state', `Stored OAuth client is invalid: ${message}`);
  if (!isObject(raw) || typeof raw.redirectUri !== 'string') throw fail('not an object');
  return { client: parseOAuthClient(raw.client, fail), redirectUri: raw.redirectUri };
}

export function createOAuthClientStore(db: SqlDatabase, vault: CredentialVault, now: () => number = Date.now) {
  // The vault binding names a connection; for a client the issuer takes that slot, under its own purpose.
  const binding = (owner: string, issuer: string) => ({ owner, connectionId: issuer });

  interface ClientRow {
    key_id: string;
    iv: string;
    ciphertext: string;
  }

  function readRow(owner: string, issuer: string): Promise<ClientRow | null> {
    return db
      .prepare('SELECT key_id, iv, ciphertext FROM oauth_clients WHERE owner = ? AND issuer = ?')
      .bind(owner, issuer)
      .first<ClientRow>();
  }

  /** The stored client, or null when the row is unreadable (for example a retired key). */
  async function openRow(owner: string, issuer: string, row: ClientRow): Promise<StoredClient | null> {
    try {
      return parseStoredClient(
        await vault.openData(
          { keyId: row.key_id, iv: row.iv, ciphertext: row.ciphertext },
          binding(owner, issuer),
          PURPOSE,
        ),
      );
    } catch {
      return null;
    }
  }

  return {
    /** The stored client for this owner, issuer and redirect URI, or undefined. */
    async get(owner: string, issuer: string, redirectUri: string): Promise<OAuthClient | undefined> {
      const row = await readRow(owner, issuer);
      const stored = row ? await openRow(owner, issuer, row) : null;
      return stored?.redirectUri === redirectUri ? stored.client : undefined;
    },

    async put(owner: string, issuer: string, redirectUri: string, client: OAuthClient): Promise<void> {
      const sealed = await vault.sealData({ client, redirectUri }, binding(owner, issuer), PURPOSE);
      await db
        .prepare(
          `INSERT INTO oauth_clients (owner, issuer, key_id, iv, ciphertext, created_at) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (owner, issuer) DO UPDATE SET key_id = excluded.key_id, iv = excluded.iv,
             ciphertext = excluded.ciphertext, created_at = excluded.created_at`,
        )
        .bind(owner, issuer, sealed.keyId, sealed.iv, sealed.ciphertext, now())
        .run();
    },

    /**
     * Forget the owner's client at this issuer after the server rejected it (`invalid_client`), but
     * only when the stored client is the one rejected: an old grant's replaced client must not take
     * the current one with it. The delete is conditional on the row that was read.
     */
    async forget(owner: string, issuer: string, clientId: string): Promise<boolean> {
      const row = await readRow(owner, issuer);
      if (!row) return false;
      const stored = await openRow(owner, issuer, row);
      if (stored && stored.client.id !== clientId) return false;
      const result = await db
        .prepare('DELETE FROM oauth_clients WHERE owner = ? AND issuer = ? AND iv = ? AND ciphertext = ?')
        .bind(owner, issuer, row.iv, row.ciphertext)
        .run();
      return result.meta.changes > 0;
    },
  };
}

export type OAuthClientStore = ReturnType<typeof createOAuthClientStore>;
