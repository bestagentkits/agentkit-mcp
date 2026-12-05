import { REDACTED } from '../net/redact-url.js';
import type { SqlDatabase } from '../store/sql.js';
import type { CredentialVault, EncryptedCredential } from '../upstream/credential-vault.js';
import type { EventType } from './event-types.js';
import { generateWebhookSecret } from './webhook-signature.js';

/** Most webhook subscriptions (any status) one owner may hold. */
export const MAX_SUBSCRIPTIONS_PER_OWNER = 10;
/** An unverified subscription is deleted after this long. */
export const PENDING_SUBSCRIPTION_TTL_MS = 24 * 60 * 60_000;
/** Delivered, dead and cancelled deliveries, and their events, are kept this long for diagnostics. */
export const EVENT_RETENTION_MS = 7 * 24 * 60 * 60_000;
const SECRET_PURPOSE = 'event.webhook-secret';
const MAX_PAGE = 100;

export type SubscriptionStatus = 'pending_verification' | 'active';
export type DeliveryStatus = 'pending' | 'delivered' | 'dead' | 'cancelled';
export const DELIVERY_STATUSES: readonly DeliveryStatus[] = ['pending', 'delivered', 'dead', 'cancelled'];

export interface SubscriptionRow {
  id: string;
  owner: string;
  created_by_client_id: string;
  url: string;
  types: string;
  status: string;
  key_id: string;
  iv: string;
  ciphertext: string;
  created_at: number;
  updated_at: number;
  verified_at: number | null;
  last_delivery_at: number | null;
  last_error_code: string | null;
}

interface DeliveryRow {
  id: string;
  event_id: string;
  type: string;
  status: string;
  attempts: number;
  next_attempt_at: number;
  last_status: number | null;
  last_error_code: string | null;
  created_at: number;
  delivered_at: number | null;
  expires_at: number;
}

/**
 * The webhook URL as reads show it: scheme, host and port only, like the audit record, because a
 * path or query may carry the receiver's own token. A dropped path or query is marked with a
 * `/REDACTED` path; a URL that had none ends in `/`.
 */
export function redactWebhookUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return REDACTED;
  }
  const hidden = url.pathname !== '/' || url.search !== '';
  return `${url.origin}/${hidden ? REDACTED : ''}`;
}

/**
 * The owner's view of a subscription. The signing secret is never part of it, and the URL is
 * redacted ({@link redactWebhookUrl}): only the creation response, answered to the person who just
 * typed it, carries the full URL (`fullUrl`).
 */
export function subscriptionView(row: SubscriptionRow, options: { fullUrl?: boolean } = {}) {
  return {
    id: row.id,
    url: options.fullUrl === true ? row.url : redactWebhookUrl(row.url),
    types: JSON.parse(row.types) as string[],
    status: row.status as SubscriptionStatus,
    createdAt: row.created_at,
    verifiedAt: row.verified_at,
    lastDeliveryAt: row.last_delivery_at,
    lastErrorCode: row.last_error_code,
  };
}

/** Redacted delivery diagnostics: ids, states and codes, never the payload or the response body. */
export function deliveryView(row: DeliveryRow) {
  return {
    id: row.id,
    eventId: row.event_id,
    type: row.type,
    status: row.status as DeliveryStatus,
    attempts: row.attempts,
    nextAttemptAt: row.next_attempt_at,
    lastStatus: row.last_status,
    lastErrorCode: row.last_error_code,
    createdAt: row.created_at,
    deliveredAt: row.delivered_at,
    expiresAt: row.expires_at,
  };
}

export type SubscriptionView = ReturnType<typeof subscriptionView>;

function page(input: { limit: number; offset: number }) {
  return {
    limit: Math.min(Math.max(Math.trunc(input.limit), 1), MAX_PAGE),
    offset: Math.max(Math.trunc(input.offset), 0),
  };
}

/** Per-owner webhook subscriptions. Every query filters on `owner`. */
export function createSubscriptionStore(db: SqlDatabase, vault: CredentialVault, now: () => number) {
  const binding = (owner: string, id: string) => ({ owner, connectionId: id });

  async function get(owner: string, id: string): Promise<SubscriptionRow | null> {
    return db
      .prepare('SELECT * FROM event_subscriptions WHERE owner = ? AND id = ?')
      .bind(owner, id)
      .first<SubscriptionRow>();
  }

  return {
    get,

    /**
     * Store an unverified subscription with a fresh sealed secret and return the secret, which is
     * never readable again through the API. Null when the owner is at {@link MAX_SUBSCRIPTIONS_PER_OWNER}.
     */
    async create(
      owner: string,
      clientId: string,
      url: string,
      types: readonly EventType[],
    ): Promise<{ row: SubscriptionRow; secret: string } | null> {
      const id = `sub_${crypto.randomUUID().replaceAll('-', '')}`;
      const secret = generateWebhookSecret();
      const sealed = await vault.sealData(secret, binding(owner, id), SECRET_PURPOSE);
      const at = now();
      // One statement, so concurrent creations cannot pass the cap together.
      const inserted = await db
        .prepare(
          `INSERT INTO event_subscriptions (id, owner, created_by_client_id, url, types, status, key_id, iv, ciphertext,
             created_at, updated_at)
           SELECT ?, ?, ?, ?, ?, 'pending_verification', ?, ?, ?, ?, ?
           WHERE (SELECT COUNT(*) FROM event_subscriptions WHERE owner = ?) < ?`,
        )
        .bind(
          id,
          owner,
          clientId,
          url,
          JSON.stringify([...new Set(types)]),
          sealed.keyId,
          sealed.iv,
          sealed.ciphertext,
          at,
          at,
          owner,
          MAX_SUBSCRIPTIONS_PER_OWNER,
        )
        .run();
      if (inserted.meta.changes === 0) return null;
      const row = await get(owner, id);
      if (!row) throw new Error('Subscription was not stored');
      return { row, secret };
    },

    async list(owner: string, input: { limit: number; offset: number }) {
      const { limit, offset } = page(input);
      const { results } = await db
        .prepare('SELECT * FROM event_subscriptions WHERE owner = ? ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?')
        .bind(owner, limit + 1, offset)
        .all<SubscriptionRow>();
      return {
        items: results.slice(0, limit).map((row) => subscriptionView(row)),
        nextOffset: results.length > limit ? offset + limit : null,
      };
    },

    /** The subscription's signing secret, opened under its own owner and id binding. */
    async secret(row: Pick<SubscriptionRow, 'owner' | 'id' | 'key_id' | 'iv' | 'ciphertext'>): Promise<string> {
      const envelope: EncryptedCredential = { keyId: row.key_id, iv: row.iv, ciphertext: row.ciphertext };
      const value = await vault.openData(envelope, binding(row.owner, row.id), SECRET_PURPOSE);
      if (typeof value !== 'string') throw new TypeError('sealed webhook secret has an unexpected shape');
      return value;
    },

    /** Activate a verified subscription; returns the updated row. Only an unverified one changes. */
    async activate(owner: string, id: string): Promise<SubscriptionRow | null> {
      const at = now();
      return db
        .prepare(
          `UPDATE event_subscriptions SET status = 'active', verified_at = ?, updated_at = ?, last_error_code = NULL
           WHERE owner = ? AND id = ? AND status = 'pending_verification' RETURNING *`,
        )
        .bind(at, at, owner, id)
        .first<SubscriptionRow>();
    },

    async recordVerificationFailure(owner: string, id: string, code: string): Promise<void> {
      await db
        .prepare('UPDATE event_subscriptions SET last_error_code = ?, updated_at = ? WHERE owner = ? AND id = ?')
        .bind(code, now(), owner, id)
        .run();
    },

    /** Delete a subscription and cancel its waiting deliveries in one batch. False when absent. */
    async remove(owner: string, id: string): Promise<boolean> {
      if (!(await get(owner, id))) return false;
      const at = now();
      await db.batch([
        db
          .prepare(
            `UPDATE event_deliveries SET status = 'cancelled', last_error_code = 'subscription_deleted', lease_until = NULL,
               updated_at = ?
             WHERE owner = ? AND subscription_id = ? AND status = 'pending'`,
          )
          .bind(at, owner, id),
        db.prepare('DELETE FROM event_subscriptions WHERE owner = ? AND id = ?').bind(owner, id),
      ]);
      return true;
    },

    async deliveries(
      owner: string,
      id: string,
      status: DeliveryStatus | undefined,
      input: { limit: number; offset: number },
    ) {
      const { limit, offset } = page(input);
      const filter = status ? ' AND d.status = ?' : '';
      const { results } = await db
        .prepare(
          `SELECT d.id, d.event_id, e.type, d.status, d.attempts, d.next_attempt_at, d.last_status, d.last_error_code,
             d.created_at, d.delivered_at, d.expires_at
           FROM event_deliveries d JOIN event_outbox e ON e.id = d.event_id AND e.owner = d.owner
           WHERE d.owner = ? AND d.subscription_id = ?${filter}
           ORDER BY d.created_at DESC, d.id DESC LIMIT ? OFFSET ?`,
        )
        .bind(owner, id, ...(status ? [status] : []), limit + 1, offset)
        .all<DeliveryRow>();
      return {
        items: results.slice(0, limit).map(deliveryView),
        nextOffset: results.length > limit ? offset + limit : null,
      };
    },
  };
}

export type SubscriptionStore = ReturnType<typeof createSubscriptionStore>;

/** The tables {@link purgeExpiredEvents} cleans; a scheduled run may clean one per run. */
export type EventPurgeTable = 'deliveries' | 'events' | 'subscriptions';
export const EVENT_PURGE_TABLES: readonly EventPurgeTable[] = ['deliveries', 'events', 'subscriptions'];

/**
 * Delete expired events data, one bounded statement per table: finished deliveries and events older
 * than {@link EVENT_RETENTION_MS} (an event only once no delivery of it is pending), and
 * subscriptions left unverified past {@link PENDING_SUBSCRIPTION_TTL_MS}. `tables` limits the run to
 * some of them (one D1 query each).
 */
export async function purgeExpiredEvents(
  db: SqlDatabase,
  now: number,
  batch = 500,
  tables: readonly EventPurgeTable[] = EVENT_PURGE_TABLES,
) {
  const cutoff = now - EVENT_RETENTION_MS;
  const result = { deliveriesDeleted: 0, eventsDeleted: 0, subscriptionsDeleted: 0 };
  if (tables.includes('deliveries')) {
    const deliveries = await db
      .prepare(
        `DELETE FROM event_deliveries WHERE id IN (SELECT id FROM event_deliveries
           WHERE status IN ('delivered', 'dead', 'cancelled') AND updated_at < ? LIMIT ?)`,
      )
      .bind(cutoff, batch)
      .run();
    result.deliveriesDeleted = deliveries.meta.changes;
  }
  if (tables.includes('events')) {
    const events = await db
      .prepare(
        `DELETE FROM event_outbox WHERE id IN (SELECT o.id FROM event_outbox o WHERE o.occurred_at < ?
           AND NOT EXISTS (SELECT 1 FROM event_deliveries d WHERE d.event_id = o.id AND d.status = 'pending') LIMIT ?)`,
      )
      .bind(cutoff, batch)
      .run();
    result.eventsDeleted = events.meta.changes;
  }
  if (tables.includes('subscriptions')) {
    const subscriptions = await db
      .prepare(
        `DELETE FROM event_subscriptions WHERE id IN (SELECT id FROM event_subscriptions
           WHERE status = 'pending_verification' AND created_at < ? LIMIT ?)`,
      )
      .bind(now - PENDING_SUBSCRIPTION_TTL_MS, batch)
      .run();
    result.subscriptionsDeleted = subscriptions.meta.changes;
  }
  return result;
}
