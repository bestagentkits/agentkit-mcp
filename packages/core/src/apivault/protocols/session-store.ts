import type { SqlDatabase } from '../../store/sql.js';
import type { CredentialVault, EncryptedCredential } from '../../upstream/credential-vault.js';

/**
 * What a protocol credential obtains at send time (ADR 0044), sealed at rest: an OAuth access
 * token, a login session or a cookie jar. One row per owner, connection, environment, holder and
 * kind. The row is keyed to the credential's session id (`sid`): a row written under another sid
 * (the credential was replaced) is never read back. The sealed value names its own owner,
 * connection, environment, holder and kind, and is checked on open, so a row moved to another key
 * opens to nothing. Values are never logged, returned or audited.
 */
export type SessionKind = 'oauth' | 'login' | 'cookies';

export interface SessionKey {
  owner: string;
  connectionId: string;
  environmentId: string;
  /** Whose credential obtained it: `owner`, or `member:<subject>` for a workspace member's own. */
  holder: string;
  kind: SessionKind;
  sid: string;
  /**
   * The origin the session was obtained for (the environment's base URL origin). It is part of the
   * sealed scope, so a token or session obtained for one origin never opens for another: a base URL
   * that moves to another origin obtains a fresh one.
   */
  origin: string;
}

export interface StoredSession<T> {
  value: T | null;
  expiresAt: number | null;
  failures: number;
  retryAfter: number | null;
}

interface SessionRow {
  sid: string;
  key_id: string | null;
  iv: string | null;
  ciphertext: string | null;
  expires_at: number | null;
  failures: number;
  retry_after: number | null;
}

const PURPOSE = 'api.protocol.session';

/** Consecutive failures before a pause, and the longest pause. */
export const SESSION_FAILURE_FREE = 3;
export const SESSION_MAX_PAUSE_MS = 15 * 60_000;

export function createProtocolSessionStore(db: SqlDatabase, vault: CredentialVault, now: () => number) {
  const where = 'owner = ? AND connection_id = ? AND environment_id = ? AND holder = ? AND kind = ?';
  const bind = (key: SessionKey) => [key.owner, key.connectionId, key.environmentId, key.holder, key.kind] as const;
  const scope = (key: SessionKey) => [
    key.owner,
    key.connectionId,
    key.environmentId,
    key.holder,
    key.kind,
    key.sid,
    key.origin,
  ];

  return {
    /** The session of `key`, or an empty one (no value) when none is stored under its sid. */
    async read<T>(key: SessionKey): Promise<StoredSession<T>> {
      const row = await db
        .prepare(
          `SELECT sid, key_id, iv, ciphertext, expires_at, failures, retry_after FROM api_protocol_sessions WHERE ${where}`,
        )
        .bind(...bind(key))
        .first<SessionRow>();
      if (!row || row.sid !== key.sid) return { value: null, expiresAt: null, failures: 0, retryAfter: null };
      let value: T | null = null;
      if (row.key_id && row.iv && row.ciphertext) {
        try {
          const envelope: EncryptedCredential = { keyId: row.key_id, iv: row.iv, ciphertext: row.ciphertext };
          const opened = (await vault.openData(
            envelope,
            { owner: key.owner, connectionId: key.connectionId },
            PURPOSE,
          )) as { scope?: unknown; value?: T };
          // A row copied under another key opens to nothing.
          if (JSON.stringify(opened.scope) === JSON.stringify(scope(key))) value = opened.value ?? null;
        } catch {
          value = null;
        }
      }
      return { value, expiresAt: row.expires_at, failures: row.failures, retryAfter: row.retry_after };
    },

    /**
     * Store `value` (sealed) until `expiresAt`. Recorded failures are kept: a token or session the
     * API then refuses still counts toward the pause, and {@link clearFailures} resets them once the
     * API accepted it.
     */
    async write<T>(key: SessionKey, value: T, expiresAt: number | null): Promise<void> {
      const sealed = await vault.sealData(
        { scope: scope(key), value },
        { owner: key.owner, connectionId: key.connectionId },
        PURPOSE,
      );
      await db
        .prepare(
          `INSERT INTO api_protocol_sessions
             (owner, connection_id, environment_id, holder, kind, sid, key_id, iv, ciphertext, expires_at, failures, retry_after, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?)
           ON CONFLICT (owner, connection_id, environment_id, holder, kind) DO UPDATE SET
             failures = CASE WHEN api_protocol_sessions.sid = excluded.sid THEN api_protocol_sessions.failures ELSE 0 END,
             retry_after = CASE WHEN api_protocol_sessions.sid = excluded.sid THEN api_protocol_sessions.retry_after ELSE NULL END,
             sid = excluded.sid, key_id = excluded.key_id, iv = excluded.iv, ciphertext = excluded.ciphertext,
             expires_at = excluded.expires_at, updated_at = excluded.updated_at`,
        )
        .bind(...bind(key), key.sid, sealed.keyId, sealed.iv, sealed.ciphertext, expiresAt, now())
        .run();
    },

    /** The API accepted what was obtained: recorded failures and any pause are cleared. */
    async clearFailures(key: SessionKey): Promise<void> {
      await db
        .prepare(
          `UPDATE api_protocol_sessions SET failures = 0, retry_after = NULL, updated_at = ?
           WHERE ${where} AND sid = ? AND failures > 0`,
        )
        .bind(now(), ...bind(key), key.sid)
        .run();
    },

    /** Drop the stored value (an expired or refused session); failures are kept. */
    async forget(key: SessionKey): Promise<void> {
      await db
        .prepare(
          `UPDATE api_protocol_sessions SET key_id = NULL, iv = NULL, ciphertext = NULL, expires_at = NULL, updated_at = ?
           WHERE ${where}`,
        )
        .bind(now(), ...bind(key))
        .run();
    },

    /**
     * Record a failed attempt to obtain the session; after {@link SESSION_FAILURE_FREE} in a row,
     * further attempts pause for a doubling time (at most {@link SESSION_MAX_PAUSE_MS}). Returns the
     * pause end, or null.
     */
    async noteFailure(key: SessionKey, previous: number): Promise<number | null> {
      const failures = previous + 1;
      const at = now();
      const pause =
        failures >= SESSION_FAILURE_FREE
          ? Math.min(SESSION_MAX_PAUSE_MS, 30_000 * 2 ** (failures - SESSION_FAILURE_FREE))
          : 0;
      const retryAfter = pause > 0 ? at + pause : null;
      await db
        .prepare(
          `INSERT INTO api_protocol_sessions
             (owner, connection_id, environment_id, holder, kind, sid, key_id, iv, ciphertext, expires_at, failures, retry_after, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?, ?)
           ON CONFLICT (owner, connection_id, environment_id, holder, kind) DO UPDATE SET
             sid = excluded.sid, key_id = NULL, iv = NULL, ciphertext = NULL, expires_at = NULL,
             failures = excluded.failures, retry_after = excluded.retry_after, updated_at = excluded.updated_at`,
        )
        .bind(...bind(key), key.sid, failures, retryAfter, at)
        .run();
      return retryAfter;
    },
  };
}

export type ProtocolSessionStore = ReturnType<typeof createProtocolSessionStore>;
