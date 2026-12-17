import { batchChanges, type SqlDatabase, type SqlStatement } from '../../store/sql.js';
import type { ApiDevice, DeviceEnvironmentSecret, DeviceRoute, DeviceStatus, SecretScope } from './device-model.js';
import { DEVICE_LIMITS } from './device-model.js';

/**
 * Storage of the device route (ADR 0041, migration `0051_api_vault_device_route`). Every statement
 * binds the owner. State changes are compare-and-set on the state they leave, so a concurrent
 * revocation, rotation, expiry or answer leaves exactly one winner and never resurrects a job.
 */

interface DeviceRow {
  owner: string;
  id: string;
  name: string;
  status: string;
  key_id: string;
  public_key: string;
  enroll_client: string;
  created_at: number;
  expires_at: number;
  decided_at: number | null;
  revoked_at: number | null;
  rotated_at: number | null;
  last_seen_at: number | null;
}

const DEVICE_COLUMNS =
  'owner, id, name, status, key_id, public_key, enroll_client, created_at, expires_at, decided_at, revoked_at, rotated_at, last_seen_at';

function toDevice(row: DeviceRow): ApiDevice {
  return {
    owner: row.owner,
    id: row.id,
    name: row.name,
    status: row.status as DeviceStatus,
    keyId: row.key_id,
    publicKey: row.public_key,
    enrollClient: row.enroll_client,
    createdAt: Number(row.created_at),
    expiresAt: Number(row.expires_at),
    decidedAt: row.decided_at === null ? null : Number(row.decided_at),
    revokedAt: row.revoked_at === null ? null : Number(row.revoked_at),
    rotatedAt: row.rotated_at === null ? null : Number(row.rotated_at),
    lastSeenAt: row.last_seen_at === null ? null : Number(row.last_seen_at),
  };
}

export interface RouteRow {
  device_id: string;
  secret_scope: string;
  workspace_id: string | null;
  vault_id: string | null;
  environments: string;
  updated_at: number;
}

export type JobStatus = 'pending' | 'claimed' | 'started' | 'done' | 'expired' | 'refused' | 'lost';

export interface DeviceJob {
  id: string;
  owner: string;
  deviceId: string;
  connectionId: string;
  operation: string;
  keyId: string;
  grant: string;
  body: string | null;
  status: JobStatus;
  reason: string | null;
  claimBy: number;
  expiresAt: number;
  result: string | null;
}

interface JobRow {
  id: string;
  owner: string;
  device_id: string;
  connection_id: string;
  operation: string;
  key_id: string;
  grant_token: string;
  body: string | null;
  status: string;
  reason: string | null;
  claim_by: number;
  expires_at: number;
  result: string | null;
}

const JOB_COLUMNS =
  'id, owner, device_id, connection_id, operation, key_id, grant_token, body, status, reason, claim_by, expires_at, result';

function toJob(row: JobRow): DeviceJob {
  return {
    id: row.id,
    owner: row.owner,
    deviceId: row.device_id,
    connectionId: row.connection_id,
    operation: row.operation,
    keyId: row.key_id,
    grant: row.grant_token,
    body: row.body,
    status: row.status as JobStatus,
    reason: row.reason,
    claimBy: Number(row.claim_by),
    expiresAt: Number(row.expires_at),
    result: row.result,
  };
}

export function createDeviceStore(db: SqlDatabase) {
  return {
    async getDevice(owner: string, id: string): Promise<ApiDevice | null> {
      const row = await db
        .prepare(`SELECT ${DEVICE_COLUMNS} FROM api_devices WHERE owner = ? AND id = ?`)
        .bind(owner, id)
        .first<DeviceRow>();
      return row ? toDevice(row) : null;
    },

    async listDevices(owner: string): Promise<ApiDevice[]> {
      const { results } = await db
        .prepare(`SELECT ${DEVICE_COLUMNS} FROM api_devices WHERE owner = ? ORDER BY created_at, id LIMIT ?`)
        .bind(owner, DEVICE_LIMITS.maxDevicesPerOwner)
        .all<DeviceRow>();
      return results.map(toDevice);
    },

    /** Insert a pending device while the owner stays under both caps (checked in the statement). */
    insertPending(device: ApiDevice, now: number): SqlStatement {
      return db
        .prepare(
          `INSERT INTO api_devices (${DEVICE_COLUMNS})
           SELECT ?, ?, ?, 'pending', ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL
           WHERE (SELECT COUNT(*) FROM api_devices WHERE owner = ?) < ?
             AND (SELECT COUNT(*) FROM api_devices WHERE owner = ? AND status = 'pending' AND expires_at > ?) < ?`,
        )
        .bind(
          device.owner,
          device.id,
          device.name,
          device.keyId,
          device.publicKey,
          device.enrollClient,
          device.createdAt,
          device.expiresAt,
          device.owner,
          DEVICE_LIMITS.maxDevicesPerOwner,
          device.owner,
          now,
          DEVICE_LIMITS.maxPendingPerOwner,
        );
    },

    /** Activate a pending, unexpired device whose key is the one the person confirmed. */
    approve(owner: string, id: string, keyId: string, now: number): SqlStatement {
      return db
        .prepare(
          `UPDATE api_devices SET status = 'active', decided_at = ?
           WHERE owner = ? AND id = ? AND status = 'pending' AND key_id = ? AND expires_at > ?`,
        )
        .bind(now, owner, id, keyId, now);
    },

    /** Deny a pending enrollment: the row is removed. */
    deny(owner: string, id: string): SqlStatement {
      return db.prepare("DELETE FROM api_devices WHERE owner = ? AND id = ? AND status = 'pending'").bind(owner, id);
    },

    /**
     * Revoke a device and end its work in one batch: queued and claimed grants were never sent
     * (`expired`), a started one may be sending and its answer will be refused (`lost`).
     */
    revoke(owner: string, id: string, now: number): SqlStatement[] {
      return [
        db
          .prepare(
            `UPDATE api_devices SET status = 'revoked', revoked_at = ? WHERE owner = ? AND id = ? AND status != 'revoked'`,
          )
          .bind(now, owner, id),
        db
          .prepare(
            `UPDATE api_device_jobs SET status = 'expired', reason = 'device_revoked', finished_at = ?
             WHERE owner = ? AND device_id = ? AND status IN ('pending', 'claimed')`,
          )
          .bind(now, owner, id),
        db
          .prepare(
            `UPDATE api_device_jobs SET status = 'lost', reason = 'device_revoked', finished_at = ?
             WHERE owner = ? AND device_id = ? AND status = 'started'`,
          )
          .bind(now, owner, id),
      ];
    },

    /**
     * Replace an active device's key (compare-and-set on the old key). Grants issued to the old key
     * and not yet confirmed end unsent; a started one is answered with the new key.
     */
    rotate(owner: string, id: string, oldKeyId: string, keyId: string, publicKey: string, now: number) {
      return [
        db
          .prepare(
            `UPDATE api_devices SET key_id = ?, public_key = ?, rotated_at = ?
             WHERE owner = ? AND id = ? AND status = 'active' AND key_id = ?`,
          )
          .bind(keyId, publicKey, now, owner, id, oldKeyId),
        db
          .prepare(
            `UPDATE api_device_jobs SET status = 'expired', reason = 'device_key_rotated', finished_at = ?
             WHERE owner = ? AND device_id = ? AND key_id = ? AND status IN ('pending', 'claimed')`,
          )
          .bind(now, owner, id, oldKeyId),
      ];
    },

    /**
     * Remember a proof's nonce and that the device was seen, forgetting nonces that can no longer
     * verify: one batch. False when the nonce was used already (a replayed proof).
     */
    async acceptProof(
      owner: string,
      deviceId: string,
      nonce: string,
      now: number,
      seen: boolean,
      extra: SqlStatement[] = [],
    ): Promise<boolean> {
      const results = await db.batch([
        db
          .prepare('DELETE FROM api_device_nonces WHERE owner = ? AND device_id = ? AND expires_at < ?')
          .bind(owner, deviceId, now),
        db
          .prepare('INSERT OR IGNORE INTO api_device_nonces (owner, device_id, nonce, expires_at) VALUES (?, ?, ?, ?)')
          .bind(owner, deviceId, nonce, now + DEVICE_LIMITS.nonceTtlMs),
        ...(seen
          ? [
              db
                .prepare('UPDATE api_devices SET last_seen_at = ? WHERE owner = ? AND id = ?')
                .bind(now, owner, deviceId),
            ]
          : []),
        ...extra,
      ]);
      return batchChanges(results[1]) === 1;
    },

    async getRoute(owner: string, connectionId: string): Promise<DeviceRoute | null> {
      return routeOf(await routeStatement(db, owner, connectionId).first<RouteRow>());
    },

    putRoute(owner: string, connectionId: string, route: DeviceRoute): SqlStatement {
      return db
        .prepare(
          `INSERT INTO api_connection_routes
             (owner, connection_id, runtime, device_id, secret_scope, workspace_id, vault_id, environments, updated_at)
           VALUES (?, ?, 'device', ?, ?, ?, ?, ?, ?)
           ON CONFLICT (owner, connection_id) DO UPDATE SET runtime = 'device', device_id = excluded.device_id,
             secret_scope = excluded.secret_scope, workspace_id = excluded.workspace_id, vault_id = excluded.vault_id,
             environments = excluded.environments, updated_at = excluded.updated_at`,
        )
        .bind(
          owner,
          connectionId,
          route.deviceId,
          route.secretScope,
          route.workspaceId,
          route.vaultId,
          JSON.stringify(route.environments),
          route.updatedAt,
        );
    },

    deleteRoute(owner: string, connectionId: string): SqlStatement {
      return db
        .prepare('DELETE FROM api_connection_routes WHERE owner = ? AND connection_id = ?')
        .bind(owner, connectionId);
    },

    /** The ids of the owner's connections routed to `deviceId`. */
    async routedConnections(owner: string, deviceId: string): Promise<string[]> {
      const { results } = await db
        .prepare('SELECT connection_id FROM api_connection_routes WHERE owner = ? AND device_id = ? LIMIT 1000')
        .bind(owner, deviceId)
        .all<{ connection_id: string }>();
      return results.map((row) => row.connection_id);
    },

    enqueue(job: Omit<DeviceJob, 'status' | 'reason' | 'result'>, now: number): SqlStatement {
      return db
        .prepare(
          `INSERT INTO api_device_jobs
             (id, owner, device_id, connection_id, operation, key_id, grant_token, body, status, created_at, claim_by, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
        )
        .bind(
          job.id,
          job.owner,
          job.deviceId,
          job.connectionId,
          job.operation,
          job.keyId,
          job.grant,
          job.body,
          now,
          job.claimBy,
          job.expiresAt,
        );
    },

    /**
     * Claim the device's oldest grant still claimable for its current key: one statement, so two
     * polls never claim the same grant. Also forgets this device's jobs ended over an hour ago.
     */
    async claimNext(owner: string, deviceId: string, keyId: string, now: number): Promise<DeviceJob | null> {
      const row = await db
        .prepare(
          `UPDATE api_device_jobs SET status = 'claimed', claimed_at = ?
           WHERE id = (SELECT id FROM api_device_jobs WHERE owner = ? AND device_id = ? AND status = 'pending'
                         AND key_id = ? AND claim_by > ? ORDER BY created_at LIMIT 1)
             AND status = 'pending'
           RETURNING ${JOB_COLUMNS}`,
        )
        .bind(now, owner, deviceId, keyId, now)
        .first<JobRow>();
      return row ? toJob(row) : null;
    },

    async getJob(owner: string, id: string): Promise<DeviceJob | null> {
      const row = await db
        .prepare(`SELECT ${JOB_COLUMNS} FROM api_device_jobs WHERE owner = ? AND id = ?`)
        .bind(owner, id)
        .first<JobRow>();
      return row ? toJob(row) : null;
    },

    /**
     * The device confirms it is about to send: only a grant it claimed, for its current key, within
     * the start window, while the device is still active. Anything else sends nothing.
     */
    start(owner: string, deviceId: string, keyId: string, id: string, startBy: number, now: number): SqlStatement {
      return db
        .prepare(
          `UPDATE api_device_jobs SET status = 'started', started_at = ?
           WHERE owner = ? AND id = ? AND device_id = ? AND key_id = ? AND status = 'claimed' AND claimed_at >= ?
             AND expires_at > ?
             AND EXISTS (SELECT 1 FROM api_devices d WHERE d.owner = ? AND d.id = ? AND d.status = 'active' AND d.key_id = ?)`,
        )
        .bind(now, owner, id, deviceId, keyId, startBy, now, owner, deviceId, keyId);
    },

    /** Store the answer of a started grant, while the device is still active: exactly once. */
    finish(owner: string, deviceId: string, id: string, result: string, now: number): SqlStatement {
      return db
        .prepare(
          `UPDATE api_device_jobs SET status = 'done', result = ?, finished_at = ?
           WHERE owner = ? AND id = ? AND device_id = ? AND status = 'started'
             AND EXISTS (SELECT 1 FROM api_devices d WHERE d.owner = ? AND d.id = ? AND d.status = 'active')`,
        )
        .bind(result, now, owner, id, deviceId, owner, deviceId);
    },

    /** The device refused a claimed grant before sending anything. */
    refuse(owner: string, deviceId: string, id: string, reason: string, now: number): SqlStatement {
      return db
        .prepare(
          `UPDATE api_device_jobs SET status = 'refused', reason = ?, finished_at = ?
           WHERE owner = ? AND id = ? AND device_id = ? AND status = 'claimed'`,
        )
        .bind(reason, now, owner, id, deviceId);
    },

    /** End a job still in one of `from` (compare-and-set): the caller learns whether it won. */
    async end(owner: string, id: string, from: readonly JobStatus[], to: JobStatus, reason: string, now: number) {
      const result = await db
        .prepare(
          `UPDATE api_device_jobs SET status = ?, reason = ?, finished_at = ?
           WHERE owner = ? AND id = ? AND status IN (${from.map(() => '?').join(', ')})`,
        )
        .bind(to, reason, now, owner, id, ...from)
        .run();
      return batchChanges(result) === 1;
    },

    /** Forget jobs that ended (or expired) over an hour ago: one statement. */
    prune(owner: string, deviceId: string, now: number): SqlStatement {
      return db
        .prepare('DELETE FROM api_device_jobs WHERE owner = ? AND device_id = ? AND expires_at < ?')
        .bind(owner, deviceId, now - 3_600_000);
    },
  };
}

export type DeviceStore = ReturnType<typeof createDeviceStore>;

/** The statement that reads a connection's device route (none for a cloud route). */
export function routeStatement(db: SqlDatabase, owner: string, connectionId: string): SqlStatement {
  return db
    .prepare(
      `SELECT device_id, secret_scope, workspace_id, vault_id, environments, updated_at
       FROM api_connection_routes WHERE owner = ? AND connection_id = ? AND runtime = 'device'`,
    )
    .bind(owner, connectionId);
}

/** The device route a {@link routeStatement} row holds, or null. */
export function routeOf(row: RouteRow | null | undefined): DeviceRoute | null {
  if (!row) return null;
  return {
    runtime: 'device',
    deviceId: row.device_id,
    secretScope: row.secret_scope as SecretScope,
    workspaceId: row.workspace_id,
    vaultId: row.vault_id,
    environments: JSON.parse(row.environments) as Record<string, DeviceEnvironmentSecret>,
    updatedAt: Number(row.updated_at),
  };
}
