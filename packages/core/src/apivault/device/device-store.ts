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
  poll_until: number | null;
  poll_ts: number | null;
}

/** Devices one list answers at most: every device in use fits, since at most 20 are. */
export const DEVICE_LIST_LIMIT = 100;

const DEVICE_COLUMNS =
  'owner, id, name, status, key_id, public_key, enroll_client, created_at, expires_at, decided_at, revoked_at, rotated_at, last_seen_at, poll_until, poll_ts';

const nullable = (value: number | null | undefined) => (value === null || value === undefined ? null : Number(value));

/** Rows one maintenance statement touches at most. */
export const DEVICE_SWEEP_BATCH = 500;
/** A device's `last_seen_at` is rewritten by a request other than a poll at most this often. */
const SEEN_REFRESH_MS = 15_000;
/** How long an ended job is kept after its grant expired. */
const ENDED_JOB_RETENTION_MS = 3_600_000;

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
    decidedAt: nullable(row.decided_at),
    revokedAt: nullable(row.revoked_at),
    rotatedAt: nullable(row.rotated_at),
    lastSeenAt: nullable(row.last_seen_at),
    pollUntil: nullable(row.poll_until),
    pollTs: nullable(row.poll_ts),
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

    /**
     * The owner's devices, in use first (active, then pending), then revoked ones, newest first
     * within each; at most {@link DEVICE_LIST_LIMIT}.
     */
    async listDevices(owner: string): Promise<ApiDevice[]> {
      const { results } = await db
        .prepare(
          `SELECT ${DEVICE_COLUMNS} FROM api_devices WHERE owner = ?
           ORDER BY CASE status WHEN 'active' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END, created_at DESC, id LIMIT ?`,
        )
        .bind(owner, DEVICE_LIST_LIMIT)
        .all<DeviceRow>();
      return results.map(toDevice);
    },

    /**
     * Insert a pending device while the owner stays under both caps (checked in the statement). Only
     * devices in use count: active ones and enrollments still waiting; revoked devices and expired
     * enrollments never do. Run after {@link forgetExpiredEnrollments} in one batch.
     */
    insertPending(device: ApiDevice, now: number): SqlStatement {
      return db
        .prepare(
          `INSERT INTO api_devices (${DEVICE_COLUMNS})
           SELECT ?, ?, ?, 'pending', ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL
           WHERE (SELECT COUNT(*) FROM api_devices
                  WHERE owner = ? AND (status = 'active' OR (status = 'pending' AND expires_at > ?))) < ?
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
          now,
          DEVICE_LIMITS.maxDevicesPerOwner,
          device.owner,
          now,
          DEVICE_LIMITS.maxPendingPerOwner,
        );
    },

    /** Forget the owner's enrollments that expired undecided (and their nonces): nothing can use them. */
    forgetExpiredEnrollments(owner: string, now: number): SqlStatement[] {
      const expired = "SELECT id FROM api_devices WHERE owner = ? AND status = 'pending' AND expires_at <= ?";
      return [
        db
          .prepare(`DELETE FROM api_device_nonces WHERE owner = ? AND device_id IN (${expired})`)
          .bind(owner, owner, now),
        db
          .prepare("DELETE FROM api_devices WHERE owner = ? AND status = 'pending' AND expires_at <= ?")
          .bind(owner, now),
      ];
    },

    /**
     * Remove a revoked device or an expired enrollment with what it left behind (its ended jobs and
     * nonces): compare-and-set on that state, so an active device or a live enrollment is never
     * removed. Its routes stay and refuse every call (`device_unavailable`).
     */
    remove(owner: string, id: string, now: number): SqlStatement[] {
      const removable = `EXISTS (SELECT 1 FROM api_devices WHERE owner = ? AND id = ?
        AND (status = 'revoked' OR (status = 'pending' AND expires_at <= ?)))`;
      return [
        db
          .prepare(
            `DELETE FROM api_device_jobs WHERE owner = ? AND device_id = ?
               AND status NOT IN ('pending', 'claimed', 'started') AND ${removable}`,
          )
          .bind(owner, id, owner, id, now),
        db
          .prepare(`DELETE FROM api_device_nonces WHERE owner = ? AND device_id = ? AND ${removable}`)
          .bind(owner, id, owner, id, now),
        db
          .prepare(
            `DELETE FROM api_devices WHERE owner = ? AND id = ?
               AND (status = 'revoked' OR (status = 'pending' AND expires_at <= ?))`,
          )
          .bind(owner, id, now),
      ];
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
        // Seen at most once per `SEEN_REFRESH_MS`: a job's own requests do not rewrite the row each time.
        ...(seen
          ? [
              db
                .prepare(
                  'UPDATE api_devices SET last_seen_at = ? WHERE owner = ? AND id = ? AND (last_seen_at IS NULL OR last_seen_at < ?)',
                )
                .bind(now, owner, deviceId, now - SEEN_REFRESH_MS),
            ]
          : []),
        ...extra,
      ]);
      return batchChanges(results[1]) === 1;
    },

    async getRoute(owner: string, connectionId: string): Promise<DeviceRoute | null> {
      return routeOf(await routeStatement(db, owner, connectionId).first<RouteRow>());
    },

    /** Every device route of the owner by connection id, in one query (one per collection). */
    async listRoutes(owner: string): Promise<Map<string, DeviceRoute>> {
      const { results } = await db
        .prepare(
          `SELECT connection_id, device_id, secret_scope, workspace_id, vault_id, environments, updated_at
           FROM api_connection_routes WHERE owner = ? AND runtime = 'device'`,
        )
        .bind(owner)
        .all<RouteRow & { connection_id: string }>();
      return new Map(results.map((row) => [row.connection_id, routeOf(row) as DeviceRoute]));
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

    /** `stopOwner`: whose stop of every agent covers the caller (ADR 0061), or null. */
    enqueue(job: Omit<DeviceJob, 'status' | 'reason' | 'result'>, stopOwner: string | null, now: number): SqlStatement {
      return db
        .prepare(
          `INSERT INTO api_device_jobs
             (id, owner, device_id, connection_id, operation, key_id, grant_token, body, status, created_at, claim_by, expires_at,
              stop_owner)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`,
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
          stopOwner,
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
     * the start window, while the device is still active and the caller's owner has not stopped every
     * agent. Anything else sends nothing.
     */
    start(owner: string, deviceId: string, keyId: string, id: string, startBy: number, now: number): SqlStatement {
      return db
        .prepare(
          `UPDATE api_device_jobs SET status = 'started', started_at = ?
           WHERE owner = ? AND id = ? AND device_id = ? AND key_id = ? AND status = 'claimed' AND claimed_at >= ?
             AND expires_at > ?
             AND EXISTS (SELECT 1 FROM api_devices d WHERE d.owner = ? AND d.id = ? AND d.status = 'active' AND d.key_id = ?)
             AND NOT EXISTS (SELECT 1 FROM owner_stops s WHERE s.owner = api_device_jobs.stop_owner)`,
        )
        .bind(now, owner, id, deviceId, keyId, startBy, now, owner, deviceId, keyId);
    },

    /**
     * Store the answer of a started grant, while the device is still active and the grant has not
     * expired: exactly once. An answer after `exp` is refused even when nothing ended the job (its
     * waiting call is gone); the job ends `lost` instead (see {@link loseOrphaned}).
     */
    finish(owner: string, deviceId: string, id: string, result: string, now: number): SqlStatement {
      return db
        .prepare(
          `UPDATE api_device_jobs SET status = 'done', result = ?, finished_at = ?
           WHERE owner = ? AND id = ? AND device_id = ? AND status = 'started' AND expires_at > ?
             AND EXISTS (SELECT 1 FROM api_devices d WHERE d.owner = ? AND d.id = ? AND d.status = 'active')`,
        )
        .bind(result, now, owner, id, deviceId, now, owner, deviceId);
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

    /**
     * Take the device's poll lease (ADR 0041 §6): one compare-and-set on the device row, the only
     * row an idle poll writes. It succeeds only for the active device with this key, whose previous
     * poll proof is older than `ts` (so a captured poll proof never replays), whose lease has run out
     * (one poll at a time, at most one start per `DEVICE_TIMING.minPollIntervalMs`), while fewer than
     * `maxPollingDevicesPerOwner` other devices of the owner hold one. It also marks the device seen.
     */
    acquirePoll(owner: string, id: string, keyId: string, ts: number, now: number, until: number): SqlStatement {
      return db
        .prepare(
          `UPDATE api_devices SET poll_until = ?, poll_ts = ?, last_seen_at = ?
           WHERE owner = ? AND id = ? AND status = 'active' AND key_id = ?
             AND (poll_ts IS NULL OR poll_ts < ?)
             AND (poll_until IS NULL OR poll_until <= ?)
             AND (SELECT COUNT(*) FROM api_devices o
                  WHERE o.owner = ? AND o.id != ? AND o.status = 'active' AND o.poll_until > ?) < ?`,
        )
        .bind(until, ts, now, owner, id, keyId, ts, now, owner, id, now, DEVICE_LIMITS.maxPollingDevicesPerOwner);
    },

    /** Give the poll lease back early (the poll handed out a job), so the device may poll again. */
    releasePoll(owner: string, id: string, now: number): SqlStatement {
      return db
        .prepare('UPDATE api_devices SET poll_until = ? WHERE owner = ? AND id = ? AND poll_until > ?')
        .bind(now, owner, id, now);
    },

    /**
     * The device's own upkeep, batched with its poll lease (writes only when there is something to
     * end or forget): a started job past its grant's `exp` whose waiting call is gone ends `lost`;
     * a job that ended (or expired) over an hour ago is forgotten.
     */
    upkeep(owner: string, deviceId: string, now: number): SqlStatement[] {
      return [
        db
          .prepare(
            `UPDATE api_device_jobs SET status = 'lost', reason = 'timeout', finished_at = ?
             WHERE owner = ? AND device_id = ? AND status = 'started' AND expires_at <= ?`,
          )
          .bind(now, owner, deviceId, now),
        db
          .prepare('DELETE FROM api_device_jobs WHERE owner = ? AND device_id = ? AND expires_at < ?')
          .bind(owner, deviceId, now - ENDED_JOB_RETENTION_MS),
      ];
    },
  };
}

/**
 * Scheduled maintenance of the device route across owners (ADR 0041), each statement bounded by
 * {@link DEVICE_SWEEP_BATCH} rows, so a backlog continues on the next run:
 *
 * - started jobs past their grant's `exp` end `lost` (their waiting call is gone: a late answer is
 *   refused), and pending or claimed ones past it end `expired` (never sent);
 * - jobs ended over an hour ago, nonces that can no longer verify, enrollments that expired
 *   undecided and devices revoked over `revokedRetentionMs` ago are deleted.
 */
export function deviceSweepStatements(db: SqlDatabase, now: number): SqlStatement[] {
  const limit = DEVICE_SWEEP_BATCH;
  return [
    db
      .prepare(
        `UPDATE api_device_jobs SET status = 'lost', reason = 'timeout', finished_at = ?
         WHERE rowid IN (SELECT rowid FROM api_device_jobs WHERE status = 'started' AND expires_at <= ? LIMIT ?)`,
      )
      .bind(now, now, limit),
    db
      .prepare(
        `UPDATE api_device_jobs SET status = 'expired', reason = 'not_claimed', finished_at = ?
         WHERE rowid IN (SELECT rowid FROM api_device_jobs
                         WHERE status IN ('pending', 'claimed') AND expires_at <= ? LIMIT ?)`,
      )
      .bind(now, now, limit),
    db
      .prepare(
        `DELETE FROM api_device_jobs WHERE rowid IN (SELECT rowid FROM api_device_jobs
           WHERE status NOT IN ('pending', 'claimed', 'started') AND expires_at < ? LIMIT ?)`,
      )
      .bind(now - ENDED_JOB_RETENTION_MS, limit),
    db
      .prepare(
        'DELETE FROM api_device_nonces WHERE rowid IN (SELECT rowid FROM api_device_nonces WHERE expires_at < ? LIMIT ?)',
      )
      .bind(now, limit),
    db
      .prepare(
        `DELETE FROM api_devices WHERE rowid IN (SELECT rowid FROM api_devices
           WHERE (status = 'pending' AND expires_at <= ?) OR (status = 'revoked' AND revoked_at < ?) LIMIT ?)`,
      )
      .bind(now, now - DEVICE_LIMITS.revokedRetentionMs, limit),
  ];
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

/** Why a job ended when the owner of its caller stopped every agent (ADR 0061). */
export const STOPPED_REASON = 'stopped';

/** Ends every call that waits for a device and that `owner`'s stop covers; one already sending is left. */
export function endStoppedJobsStatement(db: SqlDatabase, owner: string, now: number): SqlStatement {
  return db
    .prepare(
      `UPDATE api_device_jobs SET status = 'expired', reason = ?, finished_at = ?
       WHERE stop_owner = ? AND status IN ('pending', 'claimed')`,
    )
    .bind(STOPPED_REASON, now, owner);
}
