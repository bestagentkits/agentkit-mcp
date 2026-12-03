import type { SqlDatabase } from '../store/sql.js';
import type { CredentialVault } from './credential-vault.js';
import { type OAuthClient, parseOAuthGrant } from './oauth-grant.js';
import { isObject, OAuthFlowError, randomToken, sha256Base64Url } from './oauth-http.js';

/**
 * Pending authorization flows. The `state` sent to the authorization server is 256 random bits;
 * only its SHA-256 is stored, next to the owner and connection it is bound to and a payload (PKCE
 * verifier, client, endpoints) sealed by the credential vault under that same owner and connection.
 * A flow is consumed by one atomic delete, so a replayed or concurrent callback finds nothing, and it
 * expires after {@link OAUTH_FLOW_TTL_MS}.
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
}

export interface ConsumedFlow {
  owner: string;
  connectionId: string;
  flow: PendingFlow;
}

export const OAUTH_FLOW_TTL_MS = 10 * 60 * 1000;
/** Pending flows one owner may hold at once; older unexpired ones must finish or expire first. */
export const MAX_PENDING_FLOWS_PER_OWNER = 20;
const PURPOSE = 'oauth-flow';
const STATE = /^[A-Za-z0-9_-]{43}$/;

function parsePendingFlow(raw: unknown): PendingFlow {
  const fail = (message: string) =>
    new OAuthFlowError('invalid_state', `Stored authorization flow is invalid: ${message}`);
  if (!isObject(raw)) throw fail('not an object');
  const { codeVerifier, redirectUri, issParameterSupported, ...grantLike } = raw;
  if (typeof codeVerifier !== 'string' || !/^[A-Za-z0-9._~-]{43,128}$/.test(codeVerifier)) throw fail('verifier');
  if (typeof redirectUri !== 'string') throw fail('redirect URI');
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
  };
}

export function createOAuthFlowStore(db: SqlDatabase, vault: CredentialVault, now: () => number = Date.now) {
  return {
    /** Record a flow and return the `state` to send. Refuses when the owner has too many pending. */
    async create(
      owner: string,
      connectionId: string,
      flow: PendingFlow,
    ): Promise<{ state: string; expiresAt: number }> {
      const at = now();
      await db.prepare('DELETE FROM oauth_flows WHERE expires_at <= ?').bind(at).run();
      const pending = await db
        .prepare('SELECT COUNT(*) AS n FROM oauth_flows WHERE owner = ?')
        .bind(owner)
        .first<{ n: number }>();
      if ((pending?.n ?? 0) >= MAX_PENDING_FLOWS_PER_OWNER) {
        throw new OAuthFlowError(
          'invalid_state',
          `${MAX_PENDING_FLOWS_PER_OWNER} authorizations are already pending; finish one or wait ${OAUTH_FLOW_TTL_MS / 60_000} minutes`,
        );
      }
      const state = randomToken(32);
      const expiresAt = at + OAUTH_FLOW_TTL_MS;
      const sealed = await vault.sealData(flow, { owner, connectionId }, PURPOSE);
      await db
        .prepare(
          `INSERT INTO oauth_flows (state_hash, owner, connection_id, key_id, iv, ciphertext, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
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
        )
        .run();
      return { state, expiresAt };
    },

    /**
     * Consume a flow by its `state`: the row is deleted whether or not it is still valid, so each
     * state works at most once. Returns null for an unknown, used or expired state.
     */
    async consume(state: string): Promise<ConsumedFlow | null> {
      if (!STATE.test(state)) return null;
      const row = await db
        .prepare(
          'DELETE FROM oauth_flows WHERE state_hash = ? RETURNING owner, connection_id, key_id, iv, ciphertext, expires_at',
        )
        .bind(await sha256Base64Url(state))
        .first<{
          owner: string;
          connection_id: string;
          key_id: string;
          iv: string;
          ciphertext: string;
          expires_at: number;
        }>();
      if (!row || row.expires_at <= now()) return null;
      const binding = { owner: row.owner, connectionId: row.connection_id };
      const raw = await vault.openData({ keyId: row.key_id, iv: row.iv, ciphertext: row.ciphertext }, binding, PURPOSE);
      return { ...binding, flow: parsePendingFlow(raw) };
    },
  };
}

export type OAuthFlowStore = ReturnType<typeof createOAuthFlowStore>;
