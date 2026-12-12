import { batchChanges, type ChangeCommit, plainCommit, type SqlDatabase } from '../store/sql.js';
import { OPAQUE_REF, SLUG } from './snapshot.js';
import {
  GRANT_ACCESS,
  type GrantAccess,
  isReservedDeviceId,
  listClientGrants,
  newSubscriptionId,
  type SubscriptionGrant,
  SubscriptionStoreInputError,
} from './subscription-store.js';

/**
 * Single-use, expiring consent intents for subscription grants (migration
 * `0031_subscription_intents`, [ADR 0027 addendum](../../../../docs/adr/0027-subscriptions-v1-and-quota-storage.md#addendum-grants-consent-and-revocation-75)).
 * A client asks for access to one provider's account; the owner approves or denies the intent
 * once, before it expires. Approving writes the grants in the same batch as the decision, guarded
 * by the decision's own token, so a replayed, expired or concurrently decided intent grants
 * nothing. Every statement is bound to the owner, and lists travel as one JSON parameter.
 */

/** How long an intent waits for the owner's decision. */
export const INTENT_TTL_SECONDS = 600;
/** Most undecided, unexpired intents one owner may hold at once. */
export const MAX_PENDING_INTENTS = 20;
/**
 * Most undecided, unexpired intents one client may hold for one owner, within
 * {@link MAX_PENDING_INTENTS}: one client cannot fill every slot and block the others' requests.
 */
export const MAX_PENDING_INTENTS_PER_CLIENT = 5;
/** How long a decided or expired intent stays readable to its requester before it is deleted. */
export const INTENT_RETENTION_SECONDS = 24 * 60 * 60;
/** Longest redirect target an intent stores. */
export const MAX_REDIRECT_LENGTH = 2048;

/**
 * `connect`: a new subscription is being connected; `grant`: access to an account the owner has;
 * `disconnect`: the client asks the owner to disconnect (delete) one of their accounts. A
 * `disconnect` intent names its account, asks for no access and grants none: approving it deletes
 * the account (`decideAccessRequest` in `subscription-access.ts`).
 */
export const INTENT_KINDS = ['connect', 'grant', 'disconnect'] as const;
export type IntentKind = (typeof INTENT_KINDS)[number];
export type IntentStatus = 'pending' | 'approved' | 'denied' | 'expired';

const CLIENT_ID = /^[\x21-\x7e]{1,255}$/;
const SESSION_ID = /^[\x21-\x7e]{1,255}$/;

export interface SubscriptionIntent {
  id: string;
  kind: IntentKind;
  /** The client that asked, and that the approved grants name. */
  clientId: string;
  provider: string;
  /** The account the client asked for, or (once approved) the account the owner chose. */
  accountId: string | null;
  access: GrantAccess[];
  /** The device whose binding must be linked to the chosen account before the intent can be approved. */
  deviceId: string | null;
  /**
   * Where the requester continues after the decision; never changed by the decision. Only a
   * loopback URL or one of the gateway's own origins ({@link validRedirectUri}).
   */
  redirectUri: string | null;
  status: IntentStatus;
  createdAt: string;
  expiresAt: string;
  decidedAt: string | null;
}

/** An intent with the session it is bound to, for the access layer's checks; never returned to a caller. */
export interface StoredIntent extends SubscriptionIntent {
  sessionId: string | null;
}

interface IntentRow {
  id: string;
  kind: IntentKind;
  client_id: string;
  session_id: string | null;
  provider: string;
  account_id: string | null;
  access: string;
  device_id: string | null;
  redirect_uri: string | null;
  status: 'pending' | 'approved' | 'denied';
  created_at: number;
  expires_at: number;
  decided_at: number | null;
}

const INTENT_COLUMNS =
  'id, kind, client_id, session_id, provider, account_id, access, device_id, redirect_uri, status, created_at, expires_at, decided_at';

const iso = (ms: number) => new Date(ms).toISOString();

function intentOf(row: IntentRow, now: number): StoredIntent {
  return {
    id: row.id,
    kind: row.kind,
    clientId: row.client_id,
    sessionId: row.session_id,
    provider: row.provider,
    accountId: row.account_id,
    access: JSON.parse(row.access) as GrantAccess[],
    deviceId: row.device_id,
    redirectUri: row.redirect_uri,
    status: row.status === 'pending' && row.expires_at <= now ? 'expired' : row.status,
    createdAt: iso(row.created_at),
    expiresAt: iso(row.expires_at),
    decidedAt: row.decided_at === null ? null : iso(row.decided_at),
  };
}

/** The intent as a caller sees it: without the session it is bound to. */
export function publicIntent(intent: StoredIntent): SubscriptionIntent {
  const { sessionId: _session, ...visible } = intent;
  return visible;
}

const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]'];

/**
 * A redirect target an intent may carry, with no user info or fragment: an `http` or `https` URL on
 * a loopback host (a native client's local listener, which only that machine can serve), or an
 * `https` URL on one of `gatewayOrigins` (the gateway's own console or dashboard, each compared by
 * its normalized origin). The gateway cannot see the redirect URIs a client registered at the
 * authorization server, so it accepts no other host: the requesting client chooses the target, and
 * a trusted surface that sent the person to an arbitrary host after the decision would be an open
 * redirect the agent controls. A surface that redirects after the decision checks the stored target
 * with this function again; a hosted client that has neither follows its intent instead
 * ({@link getIntent}).
 */
export function validRedirectUri(value: string, gatewayOrigins: readonly string[] = []): boolean {
  if (value.length > MAX_REDIRECT_LENGTH) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.username || url.password || url.hash) return false;
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  if (LOOPBACK_HOSTS.includes(url.hostname)) return true;
  return url.protocol === 'https:' && gatewayOrigins.some((origin) => originOf(origin) === url.origin);
}

/** The normalized origin of a configured gateway origin (trailing path or slash, host case), or null. */
function originOf(value: string): string | null {
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

export interface IntentRequest {
  kind: IntentKind;
  clientId: string;
  /** The requester's session (the token's grant id), when its token names one. */
  sessionId: string | null;
  provider: string;
  accountId: string | null;
  access: readonly GrantAccess[];
  deviceId: string | null;
  redirectUri: string | null;
}

/**
 * The access list, de-duplicated in the canonical order, or a refusal of an unknown one, of an empty
 * one (`connect`, `grant`) or of a non-empty one (`disconnect`, which grants nothing).
 */
function canonicalAccess(kind: IntentKind, access: readonly GrantAccess[]): GrantAccess[] {
  const empty = access.length === 0;
  if (empty !== (kind === 'disconnect') || access.some((item) => !GRANT_ACCESS.includes(item))) {
    throw new SubscriptionStoreInputError('access');
  }
  return GRANT_ACCESS.filter((item) => access.includes(item));
}

export type CreateIntentResult =
  | { ok: true; intent: StoredIntent }
  | { ok: false; error: 'not_found' | 'provider_mismatch' | 'too_many_intents' };

/**
 * Record a client's request for access. A named account must be the owner's and of the same
 * provider, and a redirect target must pass {@link validRedirectUri} against `gatewayOrigins`. The
 * owner's intents that expired more than {@link INTENT_RETENTION_SECONDS} ago are deleted in the
 * same batch, and the insert is refused once the owner holds {@link MAX_PENDING_INTENTS} undecided
 * ones or the client {@link MAX_PENDING_INTENTS_PER_CLIENT}. Two queries at most: the account read
 * and one batch.
 */
export async function createIntent(
  db: SqlDatabase,
  owner: string,
  input: IntentRequest,
  now: number,
  commit: ChangeCommit = plainCommit(db),
  gatewayOrigins: readonly string[] = [],
): Promise<CreateIntentResult> {
  if (!INTENT_KINDS.includes(input.kind)) throw new SubscriptionStoreInputError('kind');
  if (!CLIENT_ID.test(input.clientId)) throw new SubscriptionStoreInputError('clientId');
  if (input.sessionId !== null && !SESSION_ID.test(input.sessionId)) throw new SubscriptionStoreInputError('sessionId');
  if (!SLUG.test(input.provider)) throw new SubscriptionStoreInputError('provider');
  if (input.accountId !== null && !OPAQUE_REF.test(input.accountId)) throw new SubscriptionStoreInputError('accountId');
  if (input.deviceId !== null && (!OPAQUE_REF.test(input.deviceId) || isReservedDeviceId(input.deviceId))) {
    throw new SubscriptionStoreInputError('deviceId');
  }
  if (input.redirectUri !== null && !validRedirectUri(input.redirectUri, gatewayOrigins)) {
    throw new SubscriptionStoreInputError('redirectUri');
  }
  const access = canonicalAccess(input.kind, input.access);
  if (input.kind === 'disconnect' && (input.accountId === null || input.deviceId !== null)) {
    throw new SubscriptionStoreInputError(input.accountId === null ? 'accountId' : 'deviceId');
  }
  if (input.accountId !== null) {
    const account = await db
      .prepare('SELECT provider FROM subscription_accounts WHERE owner = ? AND id = ?')
      .bind(owner, input.accountId)
      .first<{ provider: string }>();
    if (!account) return { ok: false, error: 'not_found' };
    if (account.provider !== input.provider) return { ok: false, error: 'provider_mismatch' };
  }
  const id = newSubscriptionId('si');
  await commit(
    [
      db
        // An approved disconnect whose account still exists stays until it is finished.
        .prepare(
          `DELETE FROM subscription_intents WHERE owner = ? AND expires_at < ?
             AND NOT (kind = 'disconnect' AND status = 'approved'
               AND account_id IN (SELECT id FROM subscription_accounts WHERE owner = ?))`,
        )
        .bind(owner, now - INTENT_RETENTION_SECONDS * 1000, owner),
      db
        .prepare(
          `INSERT INTO subscription_intents (owner, id, kind, client_id, session_id, provider, account_id, access,
             device_id, redirect_uri, status, decision_token, created_at, expires_at, decided_at)
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, ?, NULL
           WHERE (SELECT COUNT(*) FROM subscription_intents WHERE owner = ? AND status = 'pending' AND expires_at > ?) < ?
             AND (SELECT COUNT(*) FROM subscription_intents
                  WHERE owner = ? AND client_id = ? AND status = 'pending' AND expires_at > ?) < ?`,
        )
        .bind(
          owner,
          id,
          input.kind,
          input.clientId,
          input.sessionId,
          input.provider,
          input.accountId,
          JSON.stringify(access),
          input.deviceId,
          input.redirectUri,
          now,
          now + INTENT_TTL_SECONDS * 1000,
          owner,
          now,
          MAX_PENDING_INTENTS,
          owner,
          input.clientId,
          now,
          MAX_PENDING_INTENTS_PER_CLIENT,
        ),
    ],
    {
      detail: {
        intentId: id,
        kind: input.kind,
        provider: input.provider,
        accountId: input.accountId,
        access: access.join(','),
        device: input.deviceId !== null,
        redirect: input.redirectUri !== null,
      },
      guard: { sql: 'EXISTS (SELECT 1 FROM subscription_intents WHERE owner = ? AND id = ?)', params: [owner, id] },
      applied: (batch) => batchChanges(batch[1]) > 0,
    },
  );
  // The stored row answers whether the capped insert applied, whatever the sink returned.
  const intent = await getIntent(db, owner, id, now);
  return intent ? { ok: true, intent } : { ok: false, error: 'too_many_intents' };
}

/** One of the owner's intents, or null (also for another owner's id). One query. */
export async function getIntent(db: SqlDatabase, owner: string, id: string, now: number): Promise<StoredIntent | null> {
  const row = await db
    .prepare(`SELECT ${INTENT_COLUMNS} FROM subscription_intents WHERE owner = ? AND id = ?`)
    .bind(owner, id)
    .first<IntentRow>();
  return row ? intentOf(row, now) : null;
}

/**
 * A page of the owner's open intents, newest first, for the trusted decision surface's list: every
 * undecided, unexpired intent, and every approved `disconnect` whose account still exists (its
 * deletion did not commit after the decision did, so approving it again finishes it). One query;
 * `limit` is clamped to 1 to 100.
 */
export async function listOpenIntents(
  db: SqlDatabase,
  owner: string,
  now: number,
  options: { limit?: number; offset?: number } = {},
): Promise<{ items: StoredIntent[]; nextOffset: number | null }> {
  const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 100);
  const offset = Math.max(Math.trunc(options.offset ?? 0), 0);
  const { results } = await db
    .prepare(
      `SELECT ${INTENT_COLUMNS} FROM subscription_intents AS i
       WHERE i.owner = ? AND ((i.status = 'pending' AND i.expires_at > ?)
         OR (i.kind = 'disconnect' AND i.status = 'approved' AND EXISTS (
           SELECT 1 FROM subscription_accounts AS a WHERE a.owner = i.owner AND a.id = i.account_id)))
       ORDER BY i.created_at DESC, i.id LIMIT ? OFFSET ?`,
    )
    .bind(owner, now, limit + 1, offset)
    .all<IntentRow>();
  return {
    items: results.slice(0, limit).map((row) => intentOf(row, now)),
    nextOffset: results.length > limit ? offset + limit : null,
  };
}

export type DecideIntentResult =
  | { ok: true; intent: StoredIntent; grants: SubscriptionGrant[] }
  | {
      ok: false;
      error:
        | 'not_found'
        | 'expired'
        | 'already_decided'
        | 'account_required'
        | 'account_mismatch'
        | 'provider_mismatch'
        | 'device_not_linked'
        | 'conflict';
    };

/**
 * Decide one pending intent, once. Denying writes no grant. Approving needs an account: the one the
 * intent names, or (when it names none) the one the owner chooses, which must be the owner's and of
 * the intent's provider; an intent that names a device also needs that device's binding linked to
 * the account. The decision and the grants commit in one batch: the intent is marked decided only
 * while it is still pending, unexpired (and, for an approval, while the account and the device's
 * link still hold), and the grants are written only when that update carries this decision's token.
 * A replay therefore answers `already_decided`, an expired intent `expired`, and neither grants
 * anything. The grants name the requesting client and the session the intent is bound to, so they
 * serve only that session's tokens. An access the session already holds keeps its existing grant.
 */
export async function decideIntent(
  db: SqlDatabase,
  owner: string,
  id: string,
  decision: { approve: boolean; accountId?: string | null },
  now: number,
  commit: ChangeCommit = plainCommit(db),
): Promise<DecideIntentResult> {
  const intent = await getIntent(db, owner, id, now);
  if (!intent) return { ok: false, error: 'not_found' };
  if (intent.status === 'expired') return { ok: false, error: 'expired' };
  if (intent.status !== 'pending') return { ok: false, error: 'already_decided' };

  const chosen = decision.accountId ?? null;
  const accountId = decision.approve ? (intent.accountId ?? chosen) : intent.accountId;
  if (decision.approve) {
    if (accountId === null) return { ok: false, error: 'account_required' };
    if (intent.accountId !== null && chosen !== null && chosen !== intent.accountId) {
      return { ok: false, error: 'account_mismatch' };
    }
    const account = await db
      .prepare('SELECT provider FROM subscription_accounts WHERE owner = ? AND id = ?')
      .bind(owner, accountId)
      .first<{ provider: string }>();
    if (!account) return { ok: false, error: 'not_found' };
    if (account.provider !== intent.provider) return { ok: false, error: 'provider_mismatch' };
    if (intent.deviceId !== null) {
      const linked = await db
        .prepare(
          `SELECT 1 AS linked FROM subscription_bindings WHERE owner = ? AND device_id = ? AND provider = ?
             AND account_id = ? AND status = 'linked'`,
        )
        .bind(owner, intent.deviceId, intent.provider, accountId)
        .first<{ linked: number }>();
      if (!linked) return { ok: false, error: 'device_not_linked' };
    }
  }

  const token = crypto.randomUUID();
  const status = decision.approve ? 'approved' : 'denied';
  const grants = JSON.stringify(
    decision.approve ? intent.access.map((access) => ({ id: newSubscriptionId('sg'), access })) : [],
  );
  const decided = 'EXISTS (SELECT 1 FROM subscription_intents WHERE owner = ? AND id = ? AND decision_token = ?)';
  const results = await commit(
    [
      // Every check above is repeated here, so a concurrent decision, an expiry, an account deletion
      // or an unlink between the reads and this batch leaves the whole batch without effect.
      db
        .prepare(
          `UPDATE subscription_intents SET status = ?, decision_token = ?, decided_at = ?, account_id = ?
           WHERE owner = ? AND id = ? AND status = 'pending' AND expires_at > ?
             AND (? = 'denied' OR EXISTS (
               SELECT 1 FROM subscription_accounts WHERE owner = ? AND id = ? AND provider = ?))
             AND (? = 'denied' OR device_id IS NULL OR EXISTS (
               SELECT 1 FROM subscription_bindings WHERE owner = ? AND device_id = ? AND provider = ?
                 AND account_id = ? AND status = 'linked'))`,
        )
        .bind(
          status,
          token,
          now,
          accountId,
          owner,
          id,
          now,
          status,
          owner,
          accountId,
          intent.provider,
          status,
          owner,
          intent.deviceId,
          intent.provider,
          accountId,
        ),
      db
        .prepare(
          `INSERT OR IGNORE INTO subscription_grants (owner, id, account_id, client_id, session_id, access, created_at,
             revoked_at)
           SELECT ?, json_extract(value, '$.id'), ?, ?, ?, json_extract(value, '$.access'), ?, NULL
           FROM json_each(?) WHERE ${decided}`,
        )
        .bind(owner, accountId, intent.clientId, intent.sessionId ?? '', now, grants, owner, id, token),
    ],
    {
      detail: {
        intentId: id,
        decision: status,
        accountId,
        clientId: intent.clientId,
        access: decision.approve ? intent.access.join(',') : null,
      },
      guard: { sql: decided, params: [owner, id, token] },
      applied: (batch) => batchChanges(batch[0]) > 0,
    },
  );
  if (batchChanges(results[0]) === 0) {
    const current = await getIntent(db, owner, id, now);
    if (!current) return { ok: false, error: 'not_found' };
    if (current.status === 'expired') return { ok: false, error: 'expired' };
    if (current.status !== 'pending') return { ok: false, error: 'already_decided' };
    return { ok: false, error: 'conflict' };
  }
  const stored = await getIntent(db, owner, id, now);
  if (!stored) return { ok: false, error: 'conflict' };
  // A denial, or a `disconnect` intent (which asks for no access), writes no grant.
  if (!decision.approve || accountId === null || intent.access.length === 0) {
    return { ok: true, intent: stored, grants: [] };
  }
  const granted = await listClientGrants(db, owner, {
    accountId,
    clientId: intent.clientId,
    sessionId: intent.sessionId,
  });
  return { ok: true, intent: stored, grants: granted.filter((grant) => intent.access.includes(grant.access)) };
}
