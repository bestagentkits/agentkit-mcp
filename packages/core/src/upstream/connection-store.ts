import type { Principal } from '../auth/verifier.js';
import { type OwnerScope, ownerScope } from '../store/owner-scope.js';
import {
  type BatchExtension,
  batchChanges,
  type ChangeCommit,
  plainCommit,
  type SqlDatabase,
  type SqlStatement,
} from '../store/sql.js';
import {
  CONNECTION_NAME,
  type ConnectionKind,
  type ConnectionRow,
  ConnectionStoreError,
  type ConnectionUpdate,
  type NewConnection,
  requireOwner,
  toConnection,
  type UpstreamConnection,
  updateColumns,
} from './connection-model.js';
import { parseCredential, parseStoredCredential, type UpstreamCredential } from './credential.js';
import type { CredentialVault, EncryptedCredential } from './credential-vault.js';
import { describeOAuthGrant, type OAuthGrant, type OAuthGrantDescription } from './oauth-grant.js';
import { OAuthFlowError } from './oauth-http.js';
import { UpstreamError } from './upstream-error.js';
import { redactUpstreamUrl, UpstreamUrlError } from './upstream-url.js';

export {
  CONNECTION_NAME,
  type ConnectionKind,
  type ConnectionStatus,
  ConnectionStoreError,
  type ConnectionStoreErrorCode,
  type ConnectionUpdate,
  type NewConnection,
  type UpstreamConnection,
} from './connection-model.js';

/** Renews an OAuth grant of `owner` at its authorization server (the OAuth service's `refresh`). */
export type OAuthRefresher = (grant: OAuthGrant, owner: string) => Promise<OAuthGrant>;

/** One entry of {@link ConnectionStore.addMany}: the new connection, or why it was not added. */
export type AddResult = { ok: true; connection: UpstreamConnection } | { ok: false; error: ConnectionStoreError };

/**
 * {@link ConnectionStore.addMany} failed after it began writing. `ids` holds the id each input was
 * to be added under, in input order, so the caller can read back exactly the rows this call may
 * have inserted (and no same-named connection added by anyone else).
 */
export class AddBatchError extends Error {
  override name = 'AddBatchError';
  constructor(
    readonly ids: readonly string[],
    cause: unknown,
  ) {
    super('the connections could not be written', { cause });
  }
}

/**
 * What one renewal attempt left: the credential to use and, when the authorization server failed
 * but the current access token is still usable, that failure (the credential is then unchanged).
 */
interface RenewOutcome {
  credential: UpstreamCredential;
  failure?: UpstreamError;
}

/** Most connections one {@link ConnectionStore.addMany} call adds (D1 binds at most 100 values per query). */
export const MAX_ADD_BATCH = 49;

/**
 * The result of renewing a grant on demand; `failure` says why a renewal was refused or failed,
 * including a failure the gateway rides out because the current access token is still usable.
 */
export interface OAuthRenewal {
  renewed: boolean;
  failure?: UpstreamError;
}

export interface ConnectionStoreOptions {
  /** Enables refreshing `oauth` credentials before expiry and after the upstream rejected them. */
  refreshOAuth?: OAuthRefresher;
  /**
   * Revokes a grant at its authorization server, best effort (the OAuth service's `revoke`). Used for
   * a grant renewed while its connection was being deleted, which would otherwise stay alive.
   */
  revokeOAuth?: (grant: OAuthGrant) => Promise<boolean>;
  /** Most connections one owner scope may hold; enforced atomically inside {@link ConnectionStore.add}. */
  maxConnections?: number;
  /**
   * Called after this runtime stored a renewed OAuth grant (the audit's `gateway.connection.renew`),
   * with the principal whose request caused it when there was one. Best effort: a failure here never
   * fails the renewal or the request that needed it.
   */
  onRenewed?: (owner: string, connectionId: string, by: Principal | undefined) => Promise<void>;
  /** Waits between checks of a renewal another runtime holds the lease for; tests inject their own. */
  sleep?: (ms: number) => Promise<void>;
  /**
   * Statements committed in the same batch as a failure recorded by
   * {@link ConnectionStore.recordFailure}, before its status update (the MCP Events outbox).
   */
  onFailure?: (failure: ConnectionFailure) => Promise<BatchExtension | null>;
}

/** A failed upstream operation about to be recorded on a connection. */
export interface ConnectionFailure {
  owner: string;
  connectionId: string;
  status: 'auth_required' | 'error';
  errorCode: string;
  at: number;
}

/** An access token this close to expiry is renewed before use. */
export const OAUTH_REFRESH_SKEW_MS = 60_000;
/**
 * After the upstream rejected a token, it is renewed on next use only if it is older than this, so a
 * freshly issued token the upstream refuses (wrong scope, revoked consent) does not hammer the
 * authorization server on every call. Only the rejected grant is renewed, so a grant renewed since
 * is used as is until the upstream rejects it too.
 */
export const OAUTH_REJECTED_MIN_AGE_MS = 60_000;

/**
 * How long a renewal holds the connection's refresh lease: longer than the token request's own
 * timeout, so a lease only lapses when its holder died. Other runtimes do not present the refresh
 * token meanwhile, because an authorization server that detects refresh token reuse revokes the
 * whole grant when two of them present the same one.
 */
export const OAUTH_REFRESH_LEASE_MS = 30_000;
/** Pause between checks while another runtime holds the refresh lease. */
export const OAUTH_LEASE_WAIT_MS = 1_000;
/** Most pauses before giving up on another runtime's renewal (each check is two queries). */
export const OAUTH_LEASE_WAITS = 2;

/**
 * Compare-and-swap attempts to store a renewed grant before reading the winner. The refresh lease
 * leaves only a re-authorization or a lapsed lease to race with, so two attempts suffice.
 */
const STORE_ATTEMPTS = 2;

interface CredentialRow {
  key_id: string;
  iv: string;
  ciphertext: string;
  status: string;
  /** `obtainedAt` of the grant the upstream last rejected, if any. */
  rejected_grant_at: number | null;
  /** See `upstream_credentials.origins` in the schema. */
  origins?: string | null;
}

/**
 * Per-owner storage for upstream MCP connections and their encrypted credentials. Every query is
 * filtered by `owner`, so two people who connect the same URL get separate rows and credentials,
 * and one owner can never read, change or delete another's connection by id.
 */
export function createConnectionStore(
  db: SqlDatabase,
  vault: CredentialVault,
  now: () => number = Date.now,
  options: ConnectionStoreOptions = {},
) {
  /** In-flight refreshes per connection, so concurrent calls in one runtime share one refresh. */
  const refreshing = new Map<string, Promise<RenewOutcome>>();
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  async function get(owner: string, id: string): Promise<UpstreamConnection | null> {
    requireOwner(owner);
    const row = await db
      .prepare('SELECT * FROM upstream_connections WHERE owner = ? AND id = ?')
      .bind(owner, id)
      .first<ConnectionRow>();
    return row ? toConnection(row) : null;
  }

  /** Apply a partial update. Returns the updated connection, or null when the owner has no such id. */
  async function update(owner: string, id: string, patch: ConnectionUpdate): Promise<UpstreamConnection | null> {
    // RETURNING reads the updated row in the same statement (one D1 query, not two).
    const row = await updateStatement(owner, id, patch).first<ConnectionRow>();
    return row ? toConnection(row) : null;
  }

  /**
   * The statement of {@link update}, returning the updated row, for a caller that commits it in a
   * batch with more (its audit evidence); read the row back with `batchRows` and {@link get}.
   */
  function updateStatement(owner: string, id: string, patch: ConnectionUpdate): SqlStatement {
    requireOwner(owner);
    const at = now();
    const columns = updateColumns(patch, at);
    if (columns.length === 0) throw new ConnectionStoreError('invalid_update', 'nothing to update');
    columns.push(['updated_at', at]);
    const assignments = columns.map(([column]) => `${column} = ?`).join(', ');
    return db
      .prepare(`UPDATE upstream_connections SET ${assignments} WHERE owner = ? AND id = ? RETURNING *`)
      .bind(...columns.map(([, value]) => value), owner, id);
  }

  async function getByName(owner: string, name: string): Promise<UpstreamConnection | null> {
    requireOwner(owner);
    const row = await db
      .prepare('SELECT * FROM upstream_connections WHERE owner = ? AND name = ?')
      .bind(owner, name)
      .first<ConnectionRow>();
    return row ? toConnection(row) : null;
  }

  /**
   * Replace the credential (and the connection's auth type). Accepts every type, including an
   * `oauth` grant from the authorization flow; API input is validated by `parseCredential` first.
   * Returns false when the owner has no such id.
   */
  async function setCredential(owner: string, id: string, input: UpstreamCredential): Promise<boolean> {
    requireOwner(owner);
    if (!(await get(owner, id))) return false;
    await db.batch(await credentialStatements(owner, id, input));
    return true;
  }

  /**
   * The sealed writes of {@link setCredential}, for a caller that commits them in a batch with more
   * (its audit evidence). Each statement writes only while the owner has the connection, so one
   * deleted after the caller's check gets nothing. `origin` is the host a REST credential was entered
   * for, the only one it is sent to (ADR 0034).
   */
  async function credentialStatements(
    owner: string,
    id: string,
    input: UpstreamCredential,
    origin: string | null = null,
  ): Promise<SqlStatement[]> {
    requireOwner(owner);
    const credential = parseStoredCredential(input);
    const sealed = await vault.encrypt(credential, { owner, connectionId: id });
    const at = now();
    return [
      db
        .prepare(
          // Bound to the owner's connection existing, so a connection deleted between the caller's
          // check and this write gets no orphaned credential row.
          `INSERT INTO upstream_credentials (connection_id, owner, key_id, iv, ciphertext, created_at, origins)
           SELECT ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM upstream_connections WHERE owner = ? AND id = ?)
           ON CONFLICT (connection_id) DO UPDATE SET key_id = excluded.key_id, iv = excluded.iv,
             ciphertext = excluded.ciphertext, origins = excluded.origins, created_at = excluded.created_at, refresh_lease_until = NULL
           WHERE upstream_credentials.owner = excluded.owner`,
        )
        .bind(id, owner, sealed.keyId, sealed.iv, sealed.ciphertext, at, origin, owner, id),
      db
        .prepare('UPDATE upstream_connections SET auth_type = ?, updated_at = ? WHERE owner = ? AND id = ?')
        .bind(credential.type, at, owner, id),
    ];
  }

  async function readCredentialRow(owner: string, id: string): Promise<CredentialRow | null> {
    return db
      .prepare(
        `SELECT c.key_id, c.iv, c.ciphertext, c.origins, u.status, u.rejected_grant_at FROM upstream_credentials c
         JOIN upstream_connections u ON u.id = c.connection_id AND u.owner = c.owner
         WHERE c.owner = ? AND c.connection_id = ?`,
      )
      .bind(owner, id)
      .first<CredentialRow>();
  }

  const envelopeOf = (row: CredentialRow): EncryptedCredential => ({
    keyId: row.key_id,
    iv: row.iv,
    ciphertext: row.ciphertext,
  });

  /**
   * The sealed row each credential this store returned was read from or written as, by its IV
   * (random per seal, so it identifies one sealing). Lets {@link restoreConnected} tell whether the
   * credential a call used is still the stored one.
   */
  const sealedAs = new WeakMap<UpstreamCredential, string>();

  /** The `origins` stored in the very row each credential was read from (see {@link credentialOrigins}). */
  const enteredFor = new WeakMap<UpstreamCredential, string | null>();

  async function openRow(owner: string, id: string, row: CredentialRow): Promise<UpstreamCredential> {
    const credential = await vault.decrypt(envelopeOf(row), { owner, connectionId: id });
    sealedAs.set(credential, row.iv);
    enteredFor.set(credential, row.origins ?? null);
    return credential;
  }

  /** Whether the upstream rejected this very grant (and the connection still says so). */
  const rejected = (grant: OAuthGrant, row: CredentialRow) =>
    row.status === 'auth_required' && row.rejected_grant_at === grant.obtainedAt;

  function needsRefresh(grant: OAuthGrant, row: CredentialRow): boolean {
    if (!grant.refreshToken) return false;
    const at = now();
    if (grant.expiresAt !== undefined && grant.expiresAt - at <= OAUTH_REFRESH_SKEW_MS) return true;
    return rejected(grant, row) && at - grant.obtainedAt >= OAUTH_REJECTED_MIN_AGE_MS;
  }

  /** Whether the grant's access token can still be sent: unexpired and not rejected by the upstream. */
  function usable(grant: OAuthGrant, row: CredentialRow): boolean {
    return (grant.expiresAt === undefined || grant.expiresAt > now()) && !rejected(grant, row);
  }

  const sameRow = (a: CredentialRow, b: CredentialRow) =>
    a.key_id === b.key_id && a.iv === b.iv && a.ciphertext === b.ciphertext;

  /**
   * Take the connection's refresh lease, only while it still holds the credential that was read and
   * no unexpired lease exists. Returns the lease's end, or null when another writer got there first.
   */
  async function acquireLease(owner: string, id: string, row: CredentialRow): Promise<number | null> {
    const at = now();
    const until = at + OAUTH_REFRESH_LEASE_MS;
    const result = await db
      .prepare(
        `UPDATE upstream_credentials SET refresh_lease_until = ?
         WHERE owner = ? AND connection_id = ? AND key_id = ? AND iv = ? AND ciphertext = ?
           AND (refresh_lease_until IS NULL OR refresh_lease_until <= ?)`,
      )
      .bind(until, owner, id, row.key_id, row.iv, row.ciphertext, at)
      .run();
    return result.meta.changes > 0 ? until : null;
  }

  /** Give back a lease that stored nothing; a newer lease or credential is left alone. */
  async function releaseLease(owner: string, id: string, until: number): Promise<void> {
    await db
      .prepare(
        'UPDATE upstream_credentials SET refresh_lease_until = NULL WHERE owner = ? AND connection_id = ? AND refresh_lease_until = ?',
      )
      .bind(owner, id, until)
      .run();
  }

  /**
   * Seal `credential` over the row that was read, only if the row still holds what was read
   * (compare and swap). Returns false when a concurrent writer replaced it first.
   */
  async function reseal(
    owner: string,
    id: string,
    row: CredentialRow,
    credential: UpstreamCredential,
    { endsRenewal = true }: { endsRenewal?: boolean } = {},
  ): Promise<boolean> {
    const sealed = await vault.encrypt(credential, { owner, connectionId: id });
    // A renewal's write also gives back the refresh lease; re-sealing for key rotation keeps it.
    const lease = endsRenewal ? ', refresh_lease_until = NULL' : '';
    const result = await db
      .prepare(
        `UPDATE upstream_credentials SET key_id = ?, iv = ?, ciphertext = ?${lease}
         WHERE owner = ? AND connection_id = ? AND key_id = ? AND iv = ? AND ciphertext = ?`,
      )
      .bind(sealed.keyId, sealed.iv, sealed.ciphertext, owner, id, row.key_id, row.iv, row.ciphertext)
      .run();
    if (result.meta.changes === 0) return false;
    sealedAs.set(credential, sealed.iv);
    return true;
  }

  /** The credential a concurrent writer stored after `row` was read, if any. */
  async function replacedSince(owner: string, id: string, row: CredentialRow): Promise<UpstreamCredential | null> {
    const latest = await readCredentialRow(owner, id);
    if (!latest || (latest.iv === row.iv && latest.ciphertext === row.ciphertext)) return null;
    return openRow(owner, id, latest);
  }

  /** Renew once per connection at a time in this runtime; `by` is the first caller's principal. */
  function refreshOnce(
    owner: string,
    id: string,
    row: CredentialRow,
    credential: UpstreamCredential,
    by: Principal | undefined,
  ): Promise<RenewOutcome> {
    const key = `${owner}\n${id}`;
    let pending = refreshing.get(key);
    if (!pending) {
      pending = refreshGrant(owner, id, row, credential, by).finally(() => refreshing.delete(key));
      refreshing.set(key, pending);
    }
    return pending;
  }

  /**
   * Why a refresh will keep failing until the connection is authorized again, as the message to
   * report, or null for a failure worth retrying.
   */
  function permanentRefreshFailure(error: unknown): string | null {
    if (!(error instanceof OAuthFlowError)) return null;
    switch (error.code) {
      case 'invalid_grant':
        return 'The upstream authorization can no longer be renewed; authorize the connection again';
      case 'invalid_client':
        return 'The authorization server no longer accepts the gateway client for this connection; authorize the connection again';
      case 'unauthorized_client':
        return 'The authorization server does not let this client renew the authorization (refresh is not allowed for it); authorize the connection again';
      default:
        return null;
    }
  }

  /**
   * Store a renewed grant over `row`. When another writer replaced the row first, the renewed grant
   * still wins over a copy of the grant it was renewed from (same issuer and client, issued no
   * later), such as a concurrent refresh that saw `invalid_grant` and stripped the refresh token. A
   * genuinely newer grant or another credential type wins over ours and is returned instead.
   */
  async function storeRenewed(
    owner: string,
    id: string,
    row: CredentialRow,
    from: OAuthGrant,
    next: UpstreamCredential,
    by: Principal | undefined,
  ): Promise<UpstreamCredential> {
    let expected = row;
    for (let attempt = 0; attempt < STORE_ATTEMPTS; attempt += 1) {
      if (await reseal(owner, id, expected, next)) {
        await options.onRenewed?.(owner, id, by).catch(() => undefined);
        return next;
      }
      const latestRow = await readCredentialRow(owner, id);
      if (!latestRow) {
        // The connection was deleted meanwhile. Deletion revoked the grant it found, not this
        // renewed one (with rotation its refresh token is live), so revoke it here, best effort.
        if (next.oauth && options.revokeOAuth) await options.revokeOAuth(next.oauth).catch(() => false);
        throw new UpstreamError('auth_required', 'The connection was deleted while its authorization was renewed');
      }
      const latest = await openRow(owner, id, latestRow);
      const stale =
        latest.oauth !== undefined &&
        latest.oauth.issuer === from.issuer &&
        latest.oauth.client.id === from.client.id &&
        latest.oauth.obtainedAt <= from.obtainedAt;
      if (!stale) return latest;
      expected = latestRow;
    }
    return (await peek(owner, id)) ?? next;
  }

  async function peek(owner: string, id: string): Promise<UpstreamCredential | null> {
    const row = await readCredentialRow(owner, id);
    return row ? openRow(owner, id, row) : null;
  }

  /**
   * Renew the grant under the connection's refresh lease (see {@link OAUTH_REFRESH_LEASE_MS}). The
   * runtime that takes the lease presents the refresh token; another one never does while the lease
   * holds. It keeps sending an access token that is still usable, and otherwise waits for the
   * holder's renewal and uses the grant it stored, up to {@link OAUTH_LEASE_WAITS} pauses.
   */
  async function refreshGrant(
    owner: string,
    id: string,
    row: CredentialRow,
    credential: UpstreamCredential,
    by: Principal | undefined,
  ): Promise<RenewOutcome> {
    let expected = row;
    let current = credential;
    for (let pauses = 0; ; ) {
      const lease = await acquireLease(owner, id, expected);
      if (lease !== null) {
        try {
          return await renewUnderLease(owner, id, expected, current, lease, by);
        } catch (error) {
          // The gateway's own failures have already stored, released or lost the lease with the
          // row. Anything else (a storage or sealing error while re-sealing, say) gives it back
          // here, so other runtimes need not wait for it to lapse.
          if (!(error instanceof UpstreamError)) await releaseLease(owner, id, lease).catch(() => undefined);
          throw error;
        }
      }
      const latest = await readCredentialRow(owner, id);
      if (!latest)
        throw new UpstreamError('auth_required', 'The connection was deleted while its authorization was renewed');
      if (!sameRow(latest, expected)) {
        // Another writer stored a credential, usually the lease holder's renewed grant.
        const stored = await openRow(owner, id, latest);
        if (!stored.oauth || !needsRefresh(stored.oauth, latest)) return { credential: stored };
        // It still needs renewing (re-sealed for key rotation, say): try for the lease on it at once.
        expected = latest;
        current = stored;
        if (pauses < OAUTH_LEASE_WAITS) {
          pauses += 1;
          continue;
        }
      } else if (current.oauth && usable(current.oauth, latest)) {
        return { credential: current };
      }
      if (pauses >= OAUTH_LEASE_WAITS) {
        throw new UpstreamError(
          'renewal_busy',
          'Another request is still renewing the upstream authorization; try again in a few seconds',
        );
      }
      pauses += 1;
      await sleep(OAUTH_LEASE_WAIT_MS);
    }
  }

  /**
   * Renew the grant while holding the refresh lease and store it race-safely (see
   * {@link storeRenewed}); every write that stores a credential also releases the lease. A refresh
   * the server refuses for good (`invalid_grant`, or `invalid_client` for a deleted client or
   * expired secret) drops the refresh token, only over the row that was read, so it is not retried
   * on every call; the connection then needs a new authorization.
   */
  async function renewUnderLease(
    owner: string,
    id: string,
    row: CredentialRow,
    credential: UpstreamCredential,
    lease: number,
    by: Principal | undefined,
  ): Promise<RenewOutcome> {
    const grant = credential.oauth as OAuthGrant;
    const refresh = options.refreshOAuth as OAuthRefresher;
    let renewed: OAuthGrant;
    try {
      renewed = await refresh(grant, owner);
    } catch (error) {
      const replaced = await replacedSince(owner, id, row);
      if (replaced) return { credential: replaced };
      const permanent = permanentRefreshFailure(error);
      if (permanent) {
        const { refreshToken: _dropped, ...rest } = grant;
        await reseal(owner, id, row, { type: 'oauth', oauth: rest });
        throw new UpstreamError('auth_required', permanent);
      }
      await releaseLease(owner, id, lease);
      const reason = error instanceof OAuthFlowError ? error.message : 'the authorization server failed';
      const message = `Could not renew the upstream access token: ${reason}`;
      // A token that is still usable keeps serving calls; an on-demand renewal still reports the failure.
      if (grant.expiresAt === undefined || grant.expiresAt > now()) {
        return {
          credential,
          failure: new UpstreamError(
            'transport_error',
            `${message}; the current access token stays in use until it expires`,
          ),
        };
      }
      throw new UpstreamError('transport_error', message);
    }
    const stored = await storeRenewed(
      owner,
      id,
      row,
      grant,
      parseStoredCredential({ type: 'oauth', oauth: renewed }),
      by,
    );
    return { credential: stored };
  }

  /**
   * Add connections in one transaction, in order, and read back which landed: two queries however
   * many there are (at most 49 at once, to stay within D1's 100 bound parameters per query). Each
   * insert is conditional, so a name that is taken (an existing connection, or a concurrent add) and
   * an owner already at the connection limit are reported per entry instead of failing the rest.
   * The limit counts the connections of `scope` (by default the owner's own; a service principal's
   * scope spans every client of its service owner).
   * Invalid input (name, URL, credential) throws before anything is written.
   */
  async function addMany(
    owner: string,
    inputs: readonly NewConnection[],
    scope: OwnerScope = ownerScope(owner),
  ): Promise<AddResult[]> {
    requireOwner(owner);
    if (inputs.length > MAX_ADD_BATCH)
      throw new ConnectionStoreError('invalid_update', `at most ${MAX_ADD_BATCH} at once`);
    if (inputs.length === 0) return [];
    const at = now();
    const limit = options.maxConnections ?? Number.MAX_SAFE_INTEGER;
    const prepared = await Promise.all(
      inputs.map(async (input) => {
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
        // A protocol credential (ADR 0044) reaches here already validated by `parseRestCredential`,
        // with its session id issued; every other input is validated as API input.
        const credential =
          (input.credential as { type?: unknown } | undefined)?.type === 'protocol' ||
          (input.kind === 'database' && (input.credential as UpstreamCredential | undefined)?.database !== undefined)
            ? parseStoredCredential(input.credential)
            : parseCredential(input.credential);
        const id = crypto.randomUUID();
        const sealed = await vault.encrypt(credential, { owner, connectionId: id });
        return { id, name: input.name, url, credential, sealed, kind: input.kind ?? 'mcp' };
      }),
    );
    // Each count and insert runs in the one transaction, so concurrent adds (a create racing an
    // import) cannot pass the limit together; a credential row follows only an inserted connection.
    try {
      return await insertPrepared(owner, prepared, at, limit, scope);
    } catch (error) {
      throw new AddBatchError(
        prepared.map((entry) => entry.id),
        error,
      );
    }
  }

  async function insertPrepared(
    owner: string,
    prepared: readonly {
      id: string;
      name: string;
      url: string;
      credential: UpstreamCredential;
      sealed: EncryptedCredential;
      kind: ConnectionKind;
    }[],
    at: number,
    limit: number,
    scope: OwnerScope,
  ): Promise<AddResult[]> {
    await db.batch(
      prepared.flatMap(({ id, name, url, credential, sealed, kind }) => [
        db
          .prepare(
            `INSERT INTO upstream_connections (id, owner, name, url, auth_type, status, enabled, created_at, updated_at, kind)
             SELECT ?, ?, ?, ?, ?, 'pending', 1, ?, ?, ?
             WHERE (SELECT COUNT(*) FROM upstream_connections WHERE ${scope.sql}) < ?
             ON CONFLICT (owner, name) DO NOTHING`,
          )
          .bind(id, owner, name, url, credential.type, at, at, kind, ...scope.params, limit),
        db
          .prepare(
            `INSERT INTO upstream_credentials (connection_id, owner, key_id, iv, ciphertext, created_at, origins)
             SELECT ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM upstream_connections WHERE owner = ? AND id = ?)`,
          )
          .bind(
            id,
            owner,
            sealed.keyId,
            sealed.iv,
            sealed.ciphertext,
            at,
            kind === 'rest' ? new URL(url).origin : null,
            owner,
            id,
          ),
      ]),
    );
    const marks = prepared.map(() => '?').join(', ');
    const { results } = await db
      .prepare(`SELECT * FROM upstream_connections WHERE owner = ? AND (id IN (${marks}) OR name IN (${marks}))`)
      .bind(owner, ...prepared.map((entry) => entry.id), ...prepared.map((entry) => entry.name))
      .all<ConnectionRow>();
    const byId = new Map(results.map((row) => [row.id as string, row]));
    const names = new Set(results.map((row) => row.name as string));
    return prepared.map(({ id, name }): AddResult => {
      const row = byId.get(id);
      if (row) return { ok: true, connection: toConnection(row) };
      return {
        ok: false,
        error: names.has(name)
          ? new ConnectionStoreError('name_taken', `a connection named "${name}" already exists`)
          : new ConnectionStoreError(
              'limit_reached',
              `You already have ${limit} connections, the most allowed; delete one first`,
            ),
      };
    });
  }

  return {
    /** Add one connection; throws `name_taken` or `limit_reached` when it cannot be added. */
    async add(owner: string, input: NewConnection, scope?: OwnerScope): Promise<UpstreamConnection> {
      const [result] = await addMany(owner, [input], scope);
      if (!result) throw new Error('no add result');
      if (!result.ok) throw result.error;
      return result.connection;
    },

    addMany,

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

    update,

    /**
     * Record a failed upstream operation: the new status, error and code (and the rejected grant).
     * With an `onFailure` hook its statements commit in one batch with the update, ahead of it, so
     * they can read the status the connection had. Returns the updated connection, or null when the
     * owner has no such id.
     */
    async recordFailure(
      owner: string,
      id: string,
      failure: {
        status: 'auth_required' | 'error';
        lastError: string;
        lastErrorCode: string;
        rejectedGrantAt?: number;
      },
    ): Promise<UpstreamConnection | null> {
      requireOwner(owner);
      const patch: ConnectionUpdate = {
        status: failure.status,
        lastError: failure.lastError,
        lastErrorCode: failure.lastErrorCode,
        ...(failure.rejectedGrantAt !== undefined ? { rejectedGrantAt: failure.rejectedGrantAt } : {}),
      };
      const at = now();
      const also = options.onFailure
        ? await options.onFailure({
            owner,
            connectionId: id,
            status: failure.status,
            errorCode: failure.lastErrorCode,
            at,
          })
        : null;
      if (!also || also.statements.length === 0) return update(owner, id, patch);
      const columns = updateColumns(patch, at);
      columns.push(['updated_at', at]);
      const assignments = columns.map(([column]) => `${column} = ?`).join(', ');
      const results = await db.batch([
        ...also.statements,
        db
          .prepare(`UPDATE upstream_connections SET ${assignments} WHERE owner = ? AND id = ?`)
          .bind(...columns.map(([, value]) => value), owner, id),
      ]);
      // The extension's statements run first in the batch.
      also.afterCommit?.(results.slice(0, also.statements.length));
      return get(owner, id);
    },

    /**
     * Move a connection the upstream had rejected back to `connected` after an upstream call
     * succeeded with `used`, the credential this store returned for it. Conditional on both the
     * status and the credential: only while the connection is still `auth_required` and still holds
     * exactly that sealed credential, so a call that finished on a credential replaced (or renewed)
     * since never clears a rejection of the current one. A credential this store did not return
     * restores nothing.
     */
    /**
     * The IV of the sealed row `credential` was read from or written as, when this store returned
     * it: a caller can later tell whether the stored credential is still that very sealing.
     */
    sealedIv(credential: UpstreamCredential): string | undefined {
      return sealedAs.get(credential);
    },

    /** The hosts the sealed row `credential` was read from was entered for (ADR 0034), read with it. */
    credentialOrigins(credential: UpstreamCredential): string | null {
      return enteredFor.get(credential) ?? null;
    },

    async restoreConnected(owner: string, id: string, used: UpstreamCredential): Promise<void> {
      requireOwner(owner);
      const iv = sealedAs.get(used);
      if (iv === undefined) return;
      const at = now();
      await db
        .prepare(
          `UPDATE upstream_connections SET status = 'connected', last_error = NULL, last_success_at = ?, updated_at = ?
           WHERE owner = ? AND id = ? AND status = 'auth_required'
             AND EXISTS (SELECT 1 FROM upstream_credentials c
               WHERE c.owner = upstream_connections.owner AND c.connection_id = upstream_connections.id AND c.iv = ?)`,
        )
        .bind(at, at, owner, id, iv)
        .run();
    },

    /**
     * Decrypt the connection's credential. A credential sealed with an old key is re-encrypted with
     * the current key in place, so rotation completes as connections are used, unless `read.reseal`
     * is false (a caller with a fixed query budget, such as a scheduled run). An `oauth` grant is
     * renewed first when its access token is about to expire, or when the upstream rejected this
     * very grant (status `auth_required`, recorded rejected grant) and it is not brand new; a
     * renewal always stores the renewed grant.
     */
    async getCredential(
      owner: string,
      id: string,
      read: {
        reseal?: boolean;
        by?: Principal;
        /** Wraps a renewal this read starts (the caller's trace times it); it must run `renew` once. */
        aroundRenewal?: <T>(renew: () => Promise<T>) => Promise<T>;
      } = {},
    ): Promise<UpstreamCredential | null> {
      requireOwner(owner);
      const row = await readCredentialRow(owner, id);
      if (!row) return null;
      const envelope = envelopeOf(row);
      const credential = await openRow(owner, id, row);
      if (credential.oauth && options.refreshOAuth && needsRefresh(credential.oauth, row)) {
        const renew = () => refreshOnce(owner, id, row, credential, read.by).then((outcome) => outcome.credential);
        return read.aroundRenewal ? read.aroundRenewal(renew) : renew();
      }
      if (read.reseal !== false && vault.needsRotation(envelope)) {
        await reseal(owner, id, row, credential, { endsRenewal: false });
      }
      return credential;
    },

    /**
     * Decrypt the credential as stored: no refresh and no re-sealing. For read-only views and for
     * revoking a grant that is about to be replaced or deleted.
     */
    async peekCredential(owner: string, id: string): Promise<UpstreamCredential | null> {
      requireOwner(owner);
      return peek(owner, id);
    },

    /**
     * The secret-free summary of every OAuth grant the owner holds, in one query (at most one per
     * connection), decrypted as stored: no refresh and no re-sealing. A grant that cannot be opened
     * is listed with a null summary, so a caller can report it as unknown rather than healthy.
     */
    async oauthGrantSummaries(owner: string): Promise<{ connectionId: string; grant: OAuthGrantDescription | null }[]> {
      requireOwner(owner);
      const { results } = await db
        .prepare(
          `SELECT c.connection_id, c.key_id, c.iv, c.ciphertext, u.status, u.rejected_grant_at
             FROM upstream_credentials c
             JOIN upstream_connections u ON u.id = c.connection_id AND u.owner = c.owner
            WHERE c.owner = ? AND u.auth_type = 'oauth'`,
        )
        .bind(owner)
        .all<CredentialRow & { connection_id: string }>();
      const summaries: { connectionId: string; grant: OAuthGrantDescription | null }[] = [];
      for (const row of results) {
        let grant: OAuthGrantDescription | null = null;
        try {
          const oauth = (await openRow(owner, row.connection_id, row)).oauth;
          grant = oauth ? describeOAuthGrant(oauth) : null;
        } catch {
          grant = null;
        }
        summaries.push({ connectionId: row.connection_id, grant });
      }
      return summaries;
    },

    /**
     * Renew the connection's OAuth grant now: after the upstream rejected its access token, or on a
     * manager's request. `renewed` is false when the connection has no refreshable grant, when the
     * renewal failed (with `failure`, also when the current access token is still usable and stays in
     * use), or when another request renewed the grant at the same moment (no `failure`).
     */
    async refreshOAuth(owner: string, id: string, by?: Principal): Promise<OAuthRenewal> {
      requireOwner(owner);
      if (!options.refreshOAuth) return { renewed: false };
      const row = await readCredentialRow(owner, id);
      if (!row) return { renewed: false };
      const credential = await openRow(owner, id, row);
      if (!credential.oauth?.refreshToken) return { renewed: false };
      try {
        const outcome = await refreshOnce(owner, id, row, credential, by);
        if (outcome.failure) return { renewed: false, failure: outcome.failure };
        return { renewed: outcome.credential.oauth?.accessToken !== credential.oauth.accessToken };
      } catch (error) {
        if (error instanceof UpstreamError) return { renewed: false, failure: error };
        throw error;
      }
    },

    setCredential,
    credentialStatements,
    updateStatement,

    /**
     * Delete the connection with its credential, catalog (tools, resources and prompts), approvals and connection- or tool-level
     * policies, atomically. Returns false when the owner has no such id. `commit` lets the caller
     * commit audit evidence in the same batch, guarded on the connection existing before it, and
     * `extra` adds another module's statements for the connection's rows (the response cache).
     */
    async remove(
      owner: string,
      id: string,
      commit: ChangeCommit = plainCommit(db),
      extra: SqlStatement[] = [],
    ): Promise<boolean> {
      requireOwner(owner);
      if (!(await get(owner, id))) return false;
      const exists = {
        sql: 'EXISTS (SELECT 1 FROM upstream_connections WHERE owner = ? AND id = ?)',
        params: [owner, id],
      };
      const results = await commit(
        [
          db.prepare('DELETE FROM upstream_credentials WHERE owner = ? AND connection_id = ?').bind(owner, id),
          db.prepare('DELETE FROM catalog_tools WHERE owner = ? AND connection_id = ?').bind(owner, id),
          db.prepare('DELETE FROM catalog_items WHERE owner = ? AND connection_id = ?').bind(owner, id),
          db.prepare('DELETE FROM approvals WHERE owner = ? AND connection_id = ?').bind(owner, id),
          db.prepare('DELETE FROM oauth_flows WHERE owner = ? AND connection_id = ?').bind(owner, id),
          db
            .prepare(
              `DELETE FROM policies WHERE owner = ? AND (
               (level = 'connection' AND target = ?) OR (level = 'tool' AND substr(target, 1, length(?) + 1) = ? || '/'))`,
            )
            .bind(owner, id, id, id),
          ...extra,
          db.prepare('DELETE FROM upstream_connections WHERE owner = ? AND id = ?').bind(owner, id),
        ],
        { guard: exists, before: true },
      );
      // A concurrent delete won: this call removed nothing (and recorded nothing).
      return batchChanges(results.at(-1)) > 0;
    },
  };
}

export type ConnectionStore = ReturnType<typeof createConnectionStore>;
