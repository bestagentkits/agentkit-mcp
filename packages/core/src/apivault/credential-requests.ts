import { batchChanges, type SqlDatabase, type SqlStatement } from '../store/sql.js';

/**
 * Credential requests (ADR 0048, migration `0058_api_credential_requests`): an agent that meets a
 * collection environment without a usable credential asks the owner for one instead of asking for
 * the secret itself. The request names the collection, the environment, the credential shape it
 * expects and a short reason; the owner fulfills it on the console page, where the secret goes
 * straight to the route that seals it (or, for a device route, an AK Vault reference is set), or
 * declines it. The agent follows the request's status and never sees a secret: none is stored here.
 *
 * Every statement is bound to the owner; a request is single-use and expires after
 * {@link CREDENTIAL_REQUEST_TTL_SECONDS}.
 */

/** How long a request waits for the owner. */
export const CREDENTIAL_REQUEST_TTL_SECONDS = 30 * 60;
/** Most undecided, unexpired requests one owner may hold at once. */
export const MAX_PENDING_CREDENTIAL_REQUESTS = 20;
/** Most undecided, unexpired requests one client may hold for one owner, within the owner's cap. */
export const MAX_PENDING_CREDENTIAL_REQUESTS_PER_CLIENT = 5;
/** How long a decided or expired request stays readable before it is deleted. */
export const CREDENTIAL_REQUEST_RETENTION_SECONDS = 24 * 60 * 60;
/** Longest reason an agent may give; it is shown to the owner as quoted, untrusted text. */
export const MAX_CREDENTIAL_REQUEST_REASON = 280;

export const CREDENTIAL_REQUEST_TYPES = ['bearer', 'basic', 'api_key'] as const;
export type CredentialRequestType = (typeof CREDENTIAL_REQUEST_TYPES)[number];
export type CredentialRequestStatus = 'pending' | 'fulfilled' | 'declined' | 'expired';
/** How a request was fulfilled: a sealed credential, or an AK Vault reference on the device route. */
export type CredentialRequestFulfillment = 'sealed' | 'vault_reference';

export interface CredentialRequest {
  id: string;
  connectionId: string;
  environmentId: string;
  /** The client that asked; it may never fulfill or decline its own request. */
  clientId: string;
  /** The credential type the agent expects, when it said; the owner may choose another. */
  credentialType: CredentialRequestType | null;
  /** The header an expected `api_key` travels in, when the agent said. */
  header: string | null;
  /** The agent's reason, untrusted text. */
  reason: string | null;
  status: CredentialRequestStatus;
  fulfillment: CredentialRequestFulfillment | null;
  createdAt: string;
  expiresAt: string;
  decidedAt: string | null;
}

interface RequestRow {
  id: string;
  connection_id: string;
  environment_id: string;
  client_id: string;
  credential_type: CredentialRequestType | null;
  header: string | null;
  reason: string | null;
  /** `fulfilling`: claimed by an answer whose credential write is in flight; read as pending. */
  status: 'pending' | 'fulfilling' | 'fulfilled' | 'declined';
  fulfillment: CredentialRequestFulfillment | null;
  created_at: number;
  expires_at: number;
  decided_at: number | null;
}

const COLUMNS =
  'id, connection_id, environment_id, client_id, credential_type, header, reason, status, fulfillment, created_at, expires_at, decided_at';

const iso = (ms: number) => new Date(ms).toISOString();

function requestOf(row: RequestRow, now: number): CredentialRequest {
  return {
    id: row.id,
    connectionId: row.connection_id,
    environmentId: row.environment_id,
    clientId: row.client_id,
    credentialType: row.credential_type,
    header: row.header,
    reason: row.reason,
    status:
      row.status === 'pending' || row.status === 'fulfilling'
        ? row.expires_at <= now
          ? 'expired'
          : 'pending'
        : row.status,
    fulfillment: row.fulfillment,
    createdAt: iso(row.created_at),
    expiresAt: iso(row.expires_at),
    decidedAt: row.decided_at === null ? null : iso(row.decided_at),
  };
}

/** A new request id: `cr_` and 22 base64url characters (128 random bits). */
export function newCredentialRequestId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const encoded = btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  return `cr_${encoded}`;
}

export const CREDENTIAL_REQUEST_ID = /^cr_[A-Za-z0-9_-]{22}$/;

/**
 * The reason as stored: control characters (line breaks included) become spaces, runs of spaces
 * collapse, and the text is cut to {@link MAX_CREDENTIAL_REQUEST_REASON} characters. Empty is null.
 */
export function cleanReason(reason: string | undefined | null): string | null {
  if (reason === undefined || reason === null) return null;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is removed.
  const text = reason.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, ' ');
  const cleaned = text.replace(/\s+/g, ' ').trim().slice(0, MAX_CREDENTIAL_REQUEST_REASON);
  return cleaned === '' ? null : cleaned;
}

export interface NewCredentialRequest {
  connectionId: string;
  environmentId: string;
  clientId: string;
  credentialType: CredentialRequestType | null;
  header: string | null;
  reason: string | null;
}

export interface CredentialRequestStore {
  /**
   * The statements that record a request (with the owner's long-expired rows purged first), and the
   * id they insert. The insert applies only while the owner holds fewer than
   * {@link MAX_PENDING_CREDENTIAL_REQUESTS} open requests and the client fewer than
   * {@link MAX_PENDING_CREDENTIAL_REQUESTS_PER_CLIENT}; {@link inserted} tells whether it did.
   */
  create(owner: string, input: NewCredentialRequest): { id: string; statements: SqlStatement[] };
  /** Whether the batch of {@link create} inserted the request (its last statement changed a row). */
  inserted(results: readonly unknown[]): boolean;
  get(owner: string, id: string): Promise<CredentialRequest | null>;
  /**
   * The statement that closes an open request (pending and unexpired) as `fulfilled` or `declined`;
   * a closed, expired or missing request is left as it is ({@link decided} tells).
   */
  decide(
    owner: string,
    id: string,
    status: 'fulfilled' | 'declined',
    fulfillment: CredentialRequestFulfillment | null,
  ): SqlStatement;
  decided(result: unknown): boolean;
  /**
   * Claim an open request for a fulfillment before its credential is written: it moves to
   * `fulfilling` only while pending and unexpired, so a concurrent decline, a second answer or the
   * expiry cannot close it under the write. True when this call claimed it.
   */
  claim(owner: string, id: string): Promise<boolean>;
  /** Give a claimed request back (the credential route refused): it is pending again. */
  release(owner: string, id: string): Promise<void>;
  /** The statement that closes a claimed request as fulfilled. */
  complete(owner: string, id: string, fulfillment: CredentialRequestFulfillment): SqlStatement;
}

export function createCredentialRequestStore(db: SqlDatabase, now: () => number): CredentialRequestStore {
  return {
    create(owner, input) {
      const at = now();
      const id = newCredentialRequestId();
      return {
        id,
        statements: [
          db
            .prepare('DELETE FROM api_credential_requests WHERE owner = ? AND expires_at < ?')
            .bind(owner, at - CREDENTIAL_REQUEST_RETENTION_SECONDS * 1000),
          db
            .prepare(
              `INSERT INTO api_credential_requests (owner, id, connection_id, environment_id, client_id, credential_type,
                 header, reason, status, fulfillment, created_at, expires_at, decided_at)
               SELECT ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, ?, NULL
               WHERE (SELECT COUNT(*) FROM api_credential_requests
                      WHERE owner = ? AND status IN ('pending', 'fulfilling') AND expires_at > ?) < ?
                 AND (SELECT COUNT(*) FROM api_credential_requests
                      WHERE owner = ? AND client_id = ? AND status IN ('pending', 'fulfilling') AND expires_at > ?) < ?`,
            )
            .bind(
              owner,
              id,
              input.connectionId,
              input.environmentId,
              input.clientId,
              input.credentialType,
              input.header,
              input.reason,
              at,
              at + CREDENTIAL_REQUEST_TTL_SECONDS * 1000,
              owner,
              at,
              MAX_PENDING_CREDENTIAL_REQUESTS,
              owner,
              input.clientId,
              at,
              MAX_PENDING_CREDENTIAL_REQUESTS_PER_CLIENT,
            ),
        ],
      };
    },
    inserted(results) {
      return batchChanges(results[1]) > 0;
    },
    async get(owner, id) {
      if (!CREDENTIAL_REQUEST_ID.test(id)) return null;
      const row = await db
        .prepare(`SELECT ${COLUMNS} FROM api_credential_requests WHERE owner = ? AND id = ?`)
        .bind(owner, id)
        .first<RequestRow>();
      return row ? requestOf(row, now()) : null;
    },
    decide(owner, id, status, fulfillment) {
      const at = now();
      return db
        .prepare(
          `UPDATE api_credential_requests SET status = ?, fulfillment = ?, decided_at = ?
           WHERE owner = ? AND id = ? AND status = 'pending' AND expires_at > ?`,
        )
        .bind(status, fulfillment, at, owner, id, at);
    },
    decided(result) {
      return batchChanges(result) > 0;
    },
    async claim(owner, id) {
      const at = now();
      const result = await db
        .prepare(
          `UPDATE api_credential_requests SET status = 'fulfilling'
           WHERE owner = ? AND id = ? AND status = 'pending' AND expires_at > ?`,
        )
        .bind(owner, id, at)
        .run();
      return batchChanges(result) > 0;
    },
    async release(owner, id) {
      await db
        .prepare(
          `UPDATE api_credential_requests SET status = 'pending' WHERE owner = ? AND id = ? AND status = 'fulfilling'`,
        )
        .bind(owner, id)
        .run();
    },
    complete(owner, id, fulfillment) {
      return db
        .prepare(
          `UPDATE api_credential_requests SET status = 'fulfilled', fulfillment = ?, decided_at = ?
           WHERE owner = ? AND id = ? AND status = 'fulfilling'`,
        )
        .bind(fulfillment, now(), owner, id);
    },
  };
}
