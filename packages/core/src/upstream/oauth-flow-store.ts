import { type OwnerScope, ownerScope } from '../store/owner-scope.js';
import type { SqlDatabase } from '../store/sql.js';
import type { CredentialVault } from './credential-vault.js';
import { isOpaqueValue, type OAuthClient, parseOAuthGrant } from './oauth-grant.js';
import { isObject, OAuthFlowError, randomToken, sha256Base64Url } from './oauth-http.js';

/**
 * Pending authorization flows. A flow moves through three single-use steps, each a conditional
 * UPDATE or DELETE so a replayed or concurrent request finds nothing:
 *
 * 1. `authorizing`: created by `oauth/start`. The `state` sent to the authorization server is 256
 *    random bits; only its SHA-256 is stored, next to the owner and connection it is bound to and a
 *    payload (PKCE verifier, client, endpoints) sealed by the credential vault under that binding.
 * 2. `callback`: the browser came back with a code. The code is parked in the sealed payload, never
 *    exchanged yet, and a fresh browser nonce (hash stored) is rendered only to that browser.
 * 3. `confirmed`: the same browser posted the state with its nonce. A short confirmation code (hash
 *    stored) is shown to it; only the owner, through the authenticated management API, can redeem
 *    that code, which consumes the flow and releases the parked code for exchange.
 *
 * The whole flow expires {@link OAUTH_FLOW_TTL_MS} after it started.
 */
export interface PendingFlow {
  issuer: string;
  tokenEndpoint: string;
  revocationEndpoint?: string;
  /** Whether the server promised RFC 9207 `iss` on authorization responses. */
  issParameterSupported: boolean;
  resource: string;
  scope?: string;
  client: OAuthClient;
  codeVerifier: string;
  redirectUri: string;
  /** The authorization code, parked by the callback until the owner confirms. */
  code?: string;
  /**
   * Whether the owner can finish in the browser with a console session (a person, directly or
   * through a delegated agent), instead of redeeming the confirmation code through the API.
   */
  browserFinish?: boolean;
}

export type FlowStage = 'authorizing' | 'callback' | 'confirmed';

export interface FlowBinding {
  owner: string;
  connectionId: string;
}

export interface ConsumedFlow extends FlowBinding {
  flow: PendingFlow;
}

export interface OpenFlow extends ConsumedFlow {
  stage: FlowStage;
  expiresAt: number;
}

export const OAUTH_FLOW_TTL_MS = 10 * 60 * 1000;
/**
 * Pending flows one owner may hold at once (all the service clients of one service owner together);
 * older unexpired ones must finish or expire first.
 */
export const MAX_PENDING_FLOWS_PER_OWNER = 20;
/** Wrong confirmation codes the owner may submit for one connection before its flows are dropped. */
export const MAX_CONFIRMATION_ATTEMPTS = 5;
export const MAX_AUTHORIZATION_CODE_LENGTH = 4096;

const PURPOSE = 'oauth-flow';

const tooManyPending = () =>
  new OAuthFlowError(
    'too_many_pending',
    `${MAX_PENDING_FLOWS_PER_OWNER} authorizations are already pending; finish one or wait ${OAUTH_FLOW_TTL_MS / 60_000} minutes`,
  );
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

/**
 * Whether `value` has the shape of a `state` or browser nonce this store issues (32 random bytes,
 * base64url), so a malformed one can be refused without touching the database.
 */
export function isFlowToken(value: string | null | undefined): value is string {
  return typeof value === 'string' && TOKEN.test(value);
}
/** Crockford base32: no I, L, O or U, so a code read aloud or retyped is unambiguous. */
const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const CODE_LENGTH = 10;

/** A random confirmation code shown as `XXXXX-XXXXX` (50 bits). */
function newConfirmationCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(CODE_LENGTH));
  const chars = Array.from(bytes, (byte) => CODE_ALPHABET[byte & 31]).join('');
  return `${chars.slice(0, 5)}-${chars.slice(5)}`;
}

/** The canonical form of a typed confirmation code, or null when it cannot be one. */
export function normalizeConfirmationCode(input: string): string | null {
  const chars = input
    .toUpperCase()
    .replace(/[\s-]+/g, '')
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1');
  if (chars.length !== CODE_LENGTH || [...chars].some((ch) => !CODE_ALPHABET.includes(ch))) return null;
  return `${chars.slice(0, 5)}-${chars.slice(5)}`;
}

function parsePendingFlow(raw: unknown): PendingFlow {
  const fail = (message: string) =>
    new OAuthFlowError('invalid_state', `Stored authorization flow is invalid: ${message}`);
  if (!isObject(raw)) throw fail('not an object');
  const { codeVerifier, redirectUri, issParameterSupported, code, browserFinish, ...grantLike } = raw;
  if (typeof codeVerifier !== 'string' || !/^[A-Za-z0-9._~-]{43,128}$/.test(codeVerifier)) throw fail('verifier');
  if (typeof redirectUri !== 'string') throw fail('redirect URI');
  if (code !== undefined && !isOpaqueValue(code, MAX_AUTHORIZATION_CODE_LENGTH)) throw fail('code');
  // The grant parser validates the shared fields; a placeholder token satisfies its shape check.
  const grant = parseOAuthGrant({ ...grantLike, accessToken: 'pending', obtainedAt: 0 }, fail);
  return {
    issuer: grant.issuer,
    tokenEndpoint: grant.tokenEndpoint,
    ...(grant.revocationEndpoint ? { revocationEndpoint: grant.revocationEndpoint } : {}),
    issParameterSupported: issParameterSupported === true,
    resource: grant.resource,
    ...(grant.scope ? { scope: grant.scope } : {}),
    client: grant.client,
    codeVerifier,
    redirectUri,
    ...(code !== undefined ? { code } : {}),
    ...(browserFinish === true ? { browserFinish: true } : {}),
  };
}

interface FlowRow {
  owner: string;
  connection_id: string;
  key_id: string;
  iv: string;
  ciphertext: string;
  stage: string;
  expires_at: number;
}

export function createOAuthFlowStore(db: SqlDatabase, vault: CredentialVault, now: () => number = Date.now) {
  async function open(row: FlowRow): Promise<ConsumedFlow> {
    const binding = { owner: row.owner, connectionId: row.connection_id };
    const raw = await vault.openData({ keyId: row.key_id, iv: row.iv, ciphertext: row.ciphertext }, binding, PURPOSE);
    return { ...binding, flow: parsePendingFlow(raw) };
  }

  async function purgeExpired(at: number): Promise<void> {
    await db.prepare('DELETE FROM oauth_flows WHERE expires_at <= ?').bind(at).run();
  }

  /**
   * Refuse with `too_many_pending` when `scope` already holds the most unexpired flows: the owner's
   * own by default, every client of its service owner for a service principal.
   */
  async function assertRoom(owner: string, scope: OwnerScope = ownerScope(owner)): Promise<void> {
    const at = now();
    await purgeExpired(at);
    const pending = await db
      .prepare(`SELECT COUNT(*) AS n FROM oauth_flows WHERE ${scope.sql} AND expires_at > ?`)
      .bind(...scope.params, at)
      .first<{ n: number }>();
    if ((pending?.n ?? 0) >= MAX_PENDING_FLOWS_PER_OWNER) throw tooManyPending();
  }

  return {
    assertRoom,

    /**
     * Record a flow and return the `state` to send. Refuses when `scope` (see {@link assertRoom}) has
     * too many pending; the count and the insert are one statement, so concurrent starts cannot pass
     * the limit together.
     */
    async create(
      owner: string,
      connectionId: string,
      flow: PendingFlow,
      scope: OwnerScope = ownerScope(owner),
    ): Promise<{ state: string; expiresAt: number }> {
      const at = now();
      const state = randomToken(32);
      const expiresAt = at + OAUTH_FLOW_TTL_MS;
      const sealed = await vault.sealData(flow, { owner, connectionId }, PURPOSE);
      const result = await db
        .prepare(
          `INSERT INTO oauth_flows (state_hash, owner, connection_id, key_id, iv, ciphertext, created_at, expires_at)
           SELECT ?, ?, ?, ?, ?, ?, ?, ?
           WHERE (SELECT COUNT(*) FROM oauth_flows WHERE ${scope.sql} AND expires_at > ?) < ?`,
        )
        .bind(
          await sha256Base64Url(state),
          owner,
          connectionId,
          sealed.keyId,
          sealed.iv,
          sealed.ciphertext,
          at,
          expiresAt,
          ...scope.params,
          at,
          MAX_PENDING_FLOWS_PER_OWNER,
        )
        .run();
      if (result.meta.changes === 0) throw tooManyPending();
      return { state, expiresAt };
    },

    /** Read an unexpired flow by its `state` without changing it; null for an unknown or expired one. */
    async find(state: string): Promise<OpenFlow | null> {
      if (!TOKEN.test(state)) return null;
      const row = await db
        .prepare(
          'SELECT owner, connection_id, key_id, iv, ciphertext, stage, expires_at FROM oauth_flows WHERE state_hash = ?',
        )
        .bind(await sha256Base64Url(state))
        .first<FlowRow>();
      if (!row || row.expires_at <= now()) return null;
      return { ...(await open(row)), stage: row.stage as FlowStage, expiresAt: row.expires_at };
    },

    /**
     * Park the authorization code of a flow still `authorizing` and move it to `callback`. Returns
     * the browser nonce to render, or null when the flow already left that stage (a replay).
     */
    async park(state: string, opened: ConsumedFlow, code: string): Promise<string | null> {
      const nonce = randomToken(32);
      const binding = { owner: opened.owner, connectionId: opened.connectionId };
      const sealed = await vault.sealData({ ...opened.flow, code }, binding, PURPOSE);
      const result = await db
        .prepare(
          `UPDATE oauth_flows SET key_id = ?, iv = ?, ciphertext = ?, stage = 'callback', browser_hash = ?
           WHERE state_hash = ? AND stage = 'authorizing' AND expires_at > ?`,
        )
        .bind(
          sealed.keyId,
          sealed.iv,
          sealed.ciphertext,
          await sha256Base64Url(nonce),
          await sha256Base64Url(state),
          now(),
        )
        .run();
      return result.meta.changes > 0 ? nonce : null;
    },

    /**
     * Whether an unexpired flow is waiting for this browser's confirmation (state and nonce match a
     * flow at the callback stage). One read, no change.
     */
    async awaitingConfirmation(state: string, nonce: string): Promise<boolean> {
      if (!TOKEN.test(state) || !TOKEN.test(nonce)) return false;
      const row = await db
        .prepare(
          `SELECT 1 AS found FROM oauth_flows
           WHERE state_hash = ? AND stage = 'callback' AND browser_hash = ? AND expires_at > ?`,
        )
        .bind(await sha256Base64Url(state), await sha256Base64Url(nonce), now())
        .first<{ found: number }>();
      return row !== null;
    },

    /**
     * The browser that received the callback confirms with the state and its nonce: the flow moves
     * to `confirmed` and the owner's one-time confirmation code is returned. Null for a wrong nonce,
     * a replay or an expired flow.
     */
    async confirm(state: string, nonce: string): Promise<(FlowBinding & { code: string; expiresAt: number }) | null> {
      if (!TOKEN.test(state) || !TOKEN.test(nonce)) return null;
      const code = newConfirmationCode();
      const row = await db
        .prepare(
          `UPDATE oauth_flows SET stage = 'confirmed', confirm_hash = ?
           WHERE state_hash = ? AND stage = 'callback' AND browser_hash = ? AND expires_at > ?
           RETURNING owner, connection_id, expires_at`,
        )
        .bind(await sha256Base64Url(code), await sha256Base64Url(state), await sha256Base64Url(nonce), now())
        .first<{ owner: string; connection_id: string; expires_at: number }>();
      return row ? { owner: row.owner, connectionId: row.connection_id, code, expiresAt: row.expires_at } : null;
    },

    /**
     * The owner redeems a confirmation code for one of their connections: the matching confirmed flow
     * is consumed and returned with its parked code. A wrong code counts against every confirmed flow
     * of that connection, which is dropped after {@link MAX_CONFIRMATION_ATTEMPTS} misses.
     */
    async redeem(owner: string, connectionId: string, code: string): Promise<ConsumedFlow | null> {
      const at = now();
      await purgeExpired(at);
      const row = await db
        .prepare(
          `DELETE FROM oauth_flows WHERE owner = ? AND connection_id = ? AND stage = 'confirmed' AND confirm_hash = ?
             AND expires_at > ? AND attempts < ?
           RETURNING owner, connection_id, key_id, iv, ciphertext, stage, expires_at`,
        )
        .bind(owner, connectionId, await sha256Base64Url(code), at, MAX_CONFIRMATION_ATTEMPTS)
        .first<FlowRow>();
      if (row) return open(row);
      await db.batch([
        db
          .prepare(
            "UPDATE oauth_flows SET attempts = attempts + 1 WHERE owner = ? AND connection_id = ? AND stage = 'confirmed'",
          )
          .bind(owner, connectionId),
        db
          .prepare('DELETE FROM oauth_flows WHERE owner = ? AND connection_id = ? AND attempts >= ?')
          .bind(owner, connectionId, MAX_CONFIRMATION_ATTEMPTS),
      ]);
      return null;
    },

    /**
     * Consume a flow by its `state`, whatever its stage: the row is deleted whether or not it is
     * still valid, so each state works at most once. Returns null for an unknown, used or expired
     * state. Used when the authorization response is a refusal or fails a check.
     */
    async consume(state: string): Promise<ConsumedFlow | null> {
      if (!TOKEN.test(state)) return null;
      const row = await db
        .prepare(
          'DELETE FROM oauth_flows WHERE state_hash = ? RETURNING owner, connection_id, key_id, iv, ciphertext, stage, expires_at',
        )
        .bind(await sha256Base64Url(state))
        .first<FlowRow>();
      if (!row || row.expires_at <= now()) return null;
      return open(row);
    },
  };
}

export type OAuthFlowStore = ReturnType<typeof createOAuthFlowStore>;
