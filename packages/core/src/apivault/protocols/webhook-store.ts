import type { SqlDatabase } from '../../store/sql.js';
import type { CredentialVault, EncryptedCredential } from '../../upstream/credential-vault.js';
import type { ReceiverConfig } from './webhook-receivers.js';

/**
 * Storage of inbound webhook receivers and their deliveries (ADR 0044). A receiver's secret and every
 * delivery's payload are sealed under the owner and collection; a delivery is keyed by its receiver
 * and delivery id, so a duplicate is suppressed by the insert itself (one write, no read). Expired
 * deliveries are purged by scheduled maintenance in bounded batches.
 */
const SECRET_PURPOSE = 'api.webhook.secret';
const PAYLOAD_PURPOSE = 'api.webhook.payload';
/** Rows one purge statement removes. */
export const DELIVERY_PURGE_BATCH = 500;

export interface ReceiverRow {
  id: string;
  owner: string;
  connectionId: string;
  name: string;
  config: ReceiverConfig;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
}

interface RawReceiver {
  id: string;
  owner: string;
  connection_id: string;
  name: string;
  scheme: string;
  config: string;
  key_id: string;
  iv: string;
  ciphertext: string;
  enabled: number;
  created_at: number;
  updated_at: number;
}

export interface DeliveryRow {
  deliveryId: string;
  receivedAt: number;
  expiresAt: number;
  bytes: number;
  contentType: string | null;
}

const COLUMNS =
  'id, owner, connection_id, name, scheme, config, key_id, iv, ciphertext, enabled, created_at, updated_at';

function receiverOf(row: RawReceiver): ReceiverRow | null {
  let config: ReceiverConfig;
  try {
    config = JSON.parse(row.config) as ReceiverConfig;
  } catch {
    return null;
  }
  return {
    id: row.id,
    owner: row.owner,
    connectionId: row.connection_id,
    name: row.name,
    config,
    enabled: row.enabled === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** A fresh public receiver id: `whr_` and 128 random bits as hex. */
export function newReceiverId(): string {
  return `whr_${Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

export function createWebhookStore(db: SqlDatabase, vault: CredentialVault, now: () => number) {
  const binding = (owner: string, connectionId: string) => ({ owner, connectionId });
  return {
    async create(
      owner: string,
      connectionId: string,
      name: string,
      config: ReceiverConfig,
      secret: string,
      limit: number,
    ): Promise<ReceiverRow | 'limit' | 'name_taken'> {
      const id = newReceiverId();
      const sealed = await vault.sealData({ id, secret }, binding(owner, connectionId), SECRET_PURPOSE);
      const at = now();
      const existing = await db
        .prepare(
          'SELECT COUNT(*) AS n, SUM(name = ?) AS taken FROM api_webhook_receivers WHERE owner = ? AND connection_id = ?',
        )
        .bind(name, owner, connectionId)
        .first<{ n: number; taken: number | null }>();
      if ((existing?.taken ?? 0) > 0) return 'name_taken';
      // Conditional insert: a concurrent create cannot pass the per-collection limit.
      const result = await db
        .prepare(
          `INSERT INTO api_webhook_receivers (${COLUMNS})
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?
           WHERE (SELECT COUNT(*) FROM api_webhook_receivers WHERE owner = ? AND connection_id = ?) < ?
           ON CONFLICT DO NOTHING`,
        )
        .bind(
          id,
          owner,
          connectionId,
          name,
          config.scheme,
          JSON.stringify(config),
          sealed.keyId,
          sealed.iv,
          sealed.ciphertext,
          at,
          at,
          owner,
          connectionId,
          limit,
        )
        .run();
      if (result.meta.changes === 0) return 'limit';
      return { id, owner, connectionId, name, config, enabled: true, createdAt: at, updatedAt: at };
    },

    async list(owner: string, connectionId: string, limit: number, offset: number) {
      const [rows, total] = await Promise.all([
        db
          .prepare(
            `SELECT ${COLUMNS} FROM api_webhook_receivers WHERE owner = ? AND connection_id = ? ORDER BY name LIMIT ? OFFSET ?`,
          )
          .bind(owner, connectionId, limit, offset)
          .all(),
        db
          .prepare('SELECT COUNT(*) AS n FROM api_webhook_receivers WHERE owner = ? AND connection_id = ?')
          .bind(owner, connectionId)
          .first<{ n: number }>(),
      ]);
      return {
        items: (rows.results as unknown[] as RawReceiver[])
          .map(receiverOf)
          .filter((row): row is ReceiverRow => row !== null),
        total: Number(total?.n ?? 0),
      };
    },

    async get(owner: string, connectionId: string, id: string): Promise<ReceiverRow | null> {
      const row = await db
        .prepare(`SELECT ${COLUMNS} FROM api_webhook_receivers WHERE owner = ? AND connection_id = ? AND id = ?`)
        .bind(owner, connectionId, id)
        .first<RawReceiver>();
      return row ? receiverOf(row) : null;
    },

    /** The receiver behind a public id, with its opened secret; null when unknown, disabled or unreadable. */
    async open(id: string): Promise<{ receiver: ReceiverRow; secret: string } | null> {
      const row = await db
        .prepare(`SELECT ${COLUMNS} FROM api_webhook_receivers WHERE id = ?`)
        .bind(id)
        .first<RawReceiver>();
      if (!row) return null;
      if (row.enabled !== 1) return null;
      const receiver = receiverOf(row);
      if (!receiver) return null;
      try {
        const envelope: EncryptedCredential = { keyId: row.key_id, iv: row.iv, ciphertext: row.ciphertext };
        const opened = (await vault.openData(envelope, binding(row.owner, row.connection_id), SECRET_PURPOSE)) as {
          id?: unknown;
          secret?: unknown;
        };
        // A sealed secret copied onto another receiver row opens to nothing.
        if (opened.id !== id || typeof opened.secret !== 'string') return null;
        return { receiver, secret: opened.secret };
      } catch {
        return null;
      }
    },

    async remove(owner: string, connectionId: string, id: string): Promise<boolean> {
      const result = await db
        .prepare('DELETE FROM api_webhook_receivers WHERE owner = ? AND connection_id = ? AND id = ?')
        .bind(owner, connectionId, id)
        .run();
      return result.meta.changes > 0;
    },

    /** Store a verified delivery once; false when its delivery id was already stored (a duplicate). */
    async insertDelivery(
      receiver: ReceiverRow,
      deliveryId: string,
      payload: string,
      contentType: string | null,
    ): Promise<boolean> {
      const at = now();
      const sealed = await vault.sealData(
        { receiver: receiver.id, deliveryId, payload },
        binding(receiver.owner, receiver.connectionId),
        PAYLOAD_PURPOSE,
      );
      const result = await db
        .prepare(
          `INSERT INTO api_webhook_deliveries
             (receiver_id, delivery_id, owner, connection_id, received_at, expires_at, bytes, content_type, key_id, iv, ciphertext)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
        )
        .bind(
          receiver.id,
          deliveryId,
          receiver.owner,
          receiver.connectionId,
          at,
          at + receiver.config.retentionDays * 86_400_000,
          new TextEncoder().encode(payload).byteLength,
          contentType,
          sealed.keyId,
          sealed.iv,
          sealed.ciphertext,
        )
        .run();
      return result.meta.changes > 0;
    },

    async listDeliveries(receiver: ReceiverRow, limit: number, offset: number) {
      const at = now();
      const [rows, total] = await Promise.all([
        db
          .prepare(
            `SELECT delivery_id, received_at, expires_at, bytes, content_type FROM api_webhook_deliveries
             WHERE receiver_id = ? AND owner = ? AND expires_at > ? ORDER BY received_at DESC, delivery_id LIMIT ? OFFSET ?`,
          )
          .bind(receiver.id, receiver.owner, at, limit, offset)
          .all(),
        db
          .prepare(
            'SELECT COUNT(*) AS n FROM api_webhook_deliveries WHERE receiver_id = ? AND owner = ? AND expires_at > ?',
          )
          .bind(receiver.id, receiver.owner, at)
          .first<{ n: number }>(),
      ]);
      const items = (
        rows.results as unknown[] as {
          delivery_id: string;
          received_at: number;
          expires_at: number;
          bytes: number;
          content_type: string | null;
        }[]
      ).map(
        (row): DeliveryRow => ({
          deliveryId: row.delivery_id,
          receivedAt: row.received_at,
          expiresAt: row.expires_at,
          bytes: row.bytes,
          contentType: row.content_type,
        }),
      );
      return { items, total: Number(total?.n ?? 0) };
    },

    /** One unexpired delivery with its opened payload, or null. */
    async getDelivery(receiver: ReceiverRow, deliveryId: string): Promise<(DeliveryRow & { payload: string }) | null> {
      const row = await db
        .prepare(
          `SELECT delivery_id, received_at, expires_at, bytes, content_type, key_id, iv, ciphertext
           FROM api_webhook_deliveries WHERE receiver_id = ? AND owner = ? AND delivery_id = ? AND expires_at > ?`,
        )
        .bind(receiver.id, receiver.owner, deliveryId, now())
        .first<{
          delivery_id: string;
          received_at: number;
          expires_at: number;
          bytes: number;
          content_type: string | null;
          key_id: string;
          iv: string;
          ciphertext: string;
        }>();
      if (!row) return null;
      try {
        const opened = (await vault.openData(
          { keyId: row.key_id, iv: row.iv, ciphertext: row.ciphertext },
          binding(receiver.owner, receiver.connectionId),
          PAYLOAD_PURPOSE,
        )) as { receiver?: unknown; deliveryId?: unknown; payload?: unknown };
        if (opened.receiver !== receiver.id || opened.deliveryId !== deliveryId || typeof opened.payload !== 'string') {
          return null;
        }
        return {
          deliveryId: row.delivery_id,
          receivedAt: row.received_at,
          expiresAt: row.expires_at,
          bytes: row.bytes,
          contentType: row.content_type,
          payload: opened.payload,
        };
      } catch {
        return null;
      }
    },
  };
}

/** Remove up to {@link DELIVERY_PURGE_BATCH} expired deliveries; the count removed. */
export async function purgeExpiredDeliveries(db: SqlDatabase, at: number): Promise<number> {
  const result = await db
    .prepare(
      `DELETE FROM api_webhook_deliveries WHERE rowid IN
         (SELECT rowid FROM api_webhook_deliveries WHERE expires_at <= ? LIMIT ?)`,
    )
    .bind(at, DELIVERY_PURGE_BATCH)
    .run();
  return result.meta.changes;
}

export type WebhookStore = ReturnType<typeof createWebhookStore>;
