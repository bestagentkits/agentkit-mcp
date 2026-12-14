import { batchChanges, type ChangeCommit, plainCommit, type SqlDatabase } from '../store/sql.js';
import type { ExecutionGrantRef, SchedulingPool } from './scheduling.js';
import {
  DEFAULT_FRESH_SECONDS,
  mergeObservations,
  OPAQUE_REF,
  type SourceKind,
  type WindowKind,
  type WindowObservation,
  type WindowStatus,
} from './snapshot.js';
import { newSubscriptionId, type SubscriptionAccount, SubscriptionStoreInputError } from './subscription-store.js';

/**
 * Storage of advisory scheduling (ADR 0028, migration `0036_subscription_scheduling`): the owner's
 * scheduling policy, the owner's device execution grants, and the bulk reads one recommendation
 * needs. Every statement binds the owner, and every table reference in it is bound to the owner;
 * lists travel as one JSON parameter through `json_each`, so no statement binds more than 13
 * values whatever it covers. Nothing here runs on the scheduled path.
 */

/** Most accounts the owner may keep out of scheduling. */
export const MAX_EXCLUDED_ACCOUNTS = 100;
/** Most accounts one recommendation considers. */
export const MAX_SCHEDULING_ACCOUNTS = 20;
/** Most window samples one recommendation reads across its accounts. */
export const MAX_SCHEDULING_ROWS = 4096;
/** Most window samples one recommendation reads for one account, so every account gets its share. */
export const MAX_SCHEDULING_ROWS_PER_ACCOUNT = Math.floor(MAX_SCHEDULING_ROWS / MAX_SCHEDULING_ACCOUNTS);
/** Most linked bindings one recommendation reads across its accounts. */
export const MAX_SCHEDULING_BINDINGS = 1000;
/** Longest a device execution grant lasts, and its default, in seconds. */
export const MAX_EXECUTION_GRANT_SECONDS = 86_400;
export const DEFAULT_EXECUTION_GRANT_SECONDS = 3_600;

const CLIENT_ID = /^[\x21-\x7e]{1,255}$/;
const iso = (ms: number) => new Date(ms).toISOString();
const sessionKey = (sessionId: string | null | undefined) => sessionId ?? '';

export interface SchedulingPolicy {
  /** Whether the owner opted in to scheduling recommendations at all. Off until they do. */
  optedIn: boolean;
  /** Accounts the owner keeps out of recommendations, in the order they were given. */
  excludedAccountIds: string[];
  /** When the owner last changed it, or null when they never did. */
  updatedAt: string | null;
}

/** The owner's scheduling policy; opted out with nothing excluded when they never set one. One query. */
export async function getSchedulingPolicy(db: SqlDatabase, owner: string): Promise<SchedulingPolicy> {
  const row = await db
    .prepare('SELECT opted_in, excluded_accounts, updated_at FROM subscription_scheduling_policies WHERE owner = ?')
    .bind(owner)
    .first<{ opted_in: number; excluded_accounts: string; updated_at: number }>();
  if (!row) return { optedIn: false, excludedAccountIds: [], updatedAt: null };
  let excluded: unknown;
  try {
    excluded = JSON.parse(row.excluded_accounts);
  } catch {
    excluded = [];
  }
  return {
    optedIn: row.opted_in === 1,
    excludedAccountIds: Array.isArray(excluded)
      ? excluded.filter((id): id is string => typeof id === 'string').slice(0, MAX_EXCLUDED_ACCOUNTS)
      : [],
    updatedAt: iso(row.updated_at),
  };
}

/** Replace the owner's scheduling policy. Ids are opaque and need not name an existing account. */
export async function setSchedulingPolicy(
  db: SqlDatabase,
  owner: string,
  input: { optedIn: boolean; excludedAccountIds: readonly string[] },
  now: number,
  commit: ChangeCommit = plainCommit(db),
): Promise<SchedulingPolicy> {
  if (typeof input.optedIn !== 'boolean') throw new SubscriptionStoreInputError('optedIn');
  const ids = [...new Set(input.excludedAccountIds)];
  if (ids.length > MAX_EXCLUDED_ACCOUNTS || ids.some((id) => typeof id !== 'string' || !OPAQUE_REF.test(id))) {
    throw new SubscriptionStoreInputError('excludedAccountIds');
  }
  await commit(
    [
      db
        .prepare(
          `INSERT INTO subscription_scheduling_policies (owner, opted_in, excluded_accounts, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT (owner) DO UPDATE SET opted_in = excluded.opted_in,
             excluded_accounts = excluded.excluded_accounts, updated_at = excluded.updated_at`,
        )
        .bind(owner, input.optedIn ? 1 : 0, JSON.stringify(ids), now),
    ],
    {
      detail: { optedIn: input.optedIn, excluded: ids.length },
      applied: (batch) => batchChanges(batch[0]) > 0,
    },
  );
  return { optedIn: input.optedIn, excludedAccountIds: ids, updatedAt: iso(now) };
}

interface AccountRow {
  id: string;
  provider: string;
  identity_key: string | null;
  alias: string | null;
  plan: string | null;
  created_at: number;
  updated_at: number;
}

/**
 * The owner's accounts of `provider` that `clientId`, in session `sessionId`, holds an active `read`
 * grant on, oldest first, at most {@link MAX_SCHEDULING_ACCOUNTS}; `truncated` when there are more.
 * Accounts without one are left out entirely. One query.
 */
export async function listSchedulableAccounts(
  db: SqlDatabase,
  owner: string,
  input: { clientId: string; sessionId?: string | null; provider: string },
): Promise<{ accounts: SubscriptionAccount[]; truncated: boolean }> {
  const { results } = await db
    .prepare(
      `SELECT a.id, a.provider, a.identity_key, a.alias, a.plan, a.created_at, a.updated_at
       FROM subscription_accounts a
       JOIN subscription_grants g ON g.owner = a.owner AND g.account_id = a.id
       WHERE a.owner = ? AND a.provider = ? AND g.client_id = ? AND g.session_id = ? AND g.access = 'read'
         AND g.revoked_at IS NULL
       ORDER BY a.created_at, a.id LIMIT ?`,
    )
    .bind(owner, input.provider, input.clientId, sessionKey(input.sessionId), MAX_SCHEDULING_ACCOUNTS + 1)
    .all<AccountRow>();
  return {
    accounts: results.slice(0, MAX_SCHEDULING_ACCOUNTS).map((row) => ({
      id: row.id,
      provider: row.provider,
      alias: row.alias,
      plan: row.plan,
      identity: row.identity_key === null ? 'manual' : 'provider',
      createdAt: iso(row.created_at),
      updatedAt: iso(row.updated_at),
    })),
    truncated: results.length > MAX_SCHEDULING_ACCOUNTS,
  };
}

interface SampleRow {
  account_id: string;
  workspace: string;
  quota_group: string;
  binding_id: string;
  kind: WindowKind;
  duration_seconds: number;
  used_percent: number | null;
  remaining_percent: number | null;
  reset_at: number | null;
  status: WindowStatus;
  source_kind: SourceKind;
  integration: string;
  observed_at: number;
  received_at: number;
  /** How many samples the account holds in all, of which at most the per-account cap are returned. */
  account_total: number;
}

const poolKey = (workspace: string | null, group: string) => `${workspace ?? ''}\u0000${group}`;

/**
 * The merged pools of each of `accountIds`, from the samples of their linked bindings only, as
 * `readUsage` merges them (a pool several bindings report counts once), each with the bindings that
 * reported it. Newest samples first, at most {@link MAX_SCHEDULING_ROWS_PER_ACCOUNT} per account, so
 * one account's samples never crowd out another's. `truncatedAccountIds` names the accounts that
 * hold more: a window left out could be stale or exhausted, so the caller must treat their quota as
 * unknown. One query.
 */
export async function readAccountPools(
  db: SqlDatabase,
  owner: string,
  accountIds: readonly string[],
  now: number,
  maxAgeMs: number = DEFAULT_FRESH_SECONDS * 1000,
): Promise<{ pools: Map<string, SchedulingPool[]>; truncatedAccountIds: Set<string> }> {
  const pools = new Map<string, SchedulingPool[]>();
  const truncatedAccountIds = new Set<string>();
  if (accountIds.length === 0) return { pools, truncatedAccountIds };
  const { results } = await db
    .prepare(
      `SELECT account_id, workspace, quota_group, binding_id, kind, duration_seconds, used_percent,
         remaining_percent, reset_at, status, source_kind, integration, observed_at, received_at, account_total
       FROM (
         SELECT p.account_id, p.workspace, p.quota_group, s.binding_id, s.kind, s.duration_seconds, s.used_percent,
           s.remaining_percent, s.reset_at, s.status, s.source_kind, s.integration, s.observed_at, s.received_at,
           ROW_NUMBER() OVER (PARTITION BY p.account_id ORDER BY s.observed_at DESC, s.binding_id) AS account_row,
           COUNT(*) OVER (PARTITION BY p.account_id) AS account_total
         FROM subscription_pools p
         JOIN subscription_window_samples s ON s.owner = p.owner AND s.pool_id = p.id
         JOIN subscription_bindings b ON b.owner = s.owner AND b.id = s.binding_id
         WHERE p.owner = ? AND p.account_id IN (SELECT value FROM json_each(?))
           AND b.account_id = p.account_id AND b.status = 'linked'
       )
       WHERE account_row <= ?
       ORDER BY account_id, account_row`,
    )
    .bind(owner, JSON.stringify(accountIds), MAX_SCHEDULING_ROWS_PER_ACCOUNT)
    .all<SampleRow>();
  const byAccount = new Map<string, WindowObservation[]>();
  const reporters = new Map<string, Map<string, Set<string>>>();
  for (const row of results) {
    if (Number(row.account_total) > MAX_SCHEDULING_ROWS_PER_ACCOUNT) truncatedAccountIds.add(row.account_id);
    const workspace = row.workspace === '' ? null : row.workspace;
    const accountReporters = reporters.get(row.account_id) ?? new Map<string, Set<string>>();
    const key = poolKey(workspace, row.quota_group);
    accountReporters.set(key, (accountReporters.get(key) ?? new Set()).add(row.binding_id));
    reporters.set(row.account_id, accountReporters);
    const list = byAccount.get(row.account_id) ?? [];
    list.push({
      workspace,
      group: row.quota_group,
      window: {
        kind: row.kind,
        durationSeconds: row.duration_seconds === 0 ? null : row.duration_seconds,
        usedPercent: row.used_percent,
        remainingPercent: row.remaining_percent,
        resetAt: row.reset_at === null ? null : iso(row.reset_at),
        status: row.status,
      },
      provenance: {
        sourceKind: row.source_kind,
        integration: row.integration,
        bindingId: row.binding_id,
        observedAt: iso(row.observed_at),
        receivedAt: iso(row.received_at),
      },
    });
    byAccount.set(row.account_id, list);
  }
  for (const id of accountIds) {
    const accountReporters = reporters.get(id);
    pools.set(
      id,
      mergeObservations(byAccount.get(id) ?? [], now, maxAgeMs).map((pool) => ({
        ...pool,
        bindings: [...(accountReporters?.get(poolKey(pool.workspace, pool.group)) ?? [])].sort(),
      })),
    );
  }
  return { pools, truncatedAccountIds };
}

/**
 * For each of `accountIds`: which of its linked bindings have an active device grant whose device
 * polled at or after `onlineSince` (a paired device seen recently). One query.
 */
export async function readDeviceAvailability(
  db: SqlDatabase,
  owner: string,
  accountIds: readonly string[],
  onlineSince: number,
): Promise<Map<string, { online: string[] }>> {
  const availability = new Map<string, { online: string[] }>();
  for (const id of accountIds) availability.set(id, { online: [] });
  if (accountIds.length === 0) return availability;
  const { results } = await db
    .prepare(
      `SELECT b.account_id, b.id,
         EXISTS (SELECT 1 FROM subscription_device_grants g WHERE g.owner = b.owner AND g.binding_id = b.id
           AND g.status = 'active' AND g.last_seen_at >= ?) AS online
       FROM subscription_bindings b
       WHERE b.owner = ? AND b.account_id IN (SELECT value FROM json_each(?)) AND b.status = 'linked'
       ORDER BY b.created_at, b.id LIMIT ?`,
    )
    .bind(onlineSince, owner, JSON.stringify(accountIds), MAX_SCHEDULING_BINDINGS)
    .all<{ account_id: string; id: string; online: number }>();
  for (const row of results) {
    const entry = availability.get(row.account_id);
    if (!entry) continue;
    if (Number(row.online) === 1) entry.online.push(row.id);
  }
  return availability;
}

export interface ExecutionGrant {
  id: string;
  accountId: string;
  bindingId: string;
  bindingGeneration: number;
  clientId: string;
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
}

export interface ExecutionGrantRow {
  id: string;
  account_id: string;
  binding_id: string;
  binding_generation: number;
  client_id: string;
  session_id: string;
  created_at: number;
  expires_at: number;
  revoked_at: number | null;
}

const EXECUTION_COLUMNS =
  'id, account_id, binding_id, binding_generation, client_id, session_id, created_at, expires_at, revoked_at';

function executionGrantOf(row: ExecutionGrantRow): ExecutionGrant {
  return {
    id: row.id,
    accountId: row.account_id,
    bindingId: row.binding_id,
    bindingGeneration: row.binding_generation,
    clientId: row.client_id,
    createdAt: iso(row.created_at),
    expiresAt: iso(row.expires_at),
    revokedAt: row.revoked_at === null ? null : iso(row.revoked_at),
  };
}

/**
 * The caller's active, unexpired execution grants on `accountIds` whose binding is still linked to
 * the granted account at the granted generation. Grants that fail any of those are left out. One query.
 */
export async function listValidExecutionGrants(
  db: SqlDatabase,
  owner: string,
  input: { clientId: string; sessionId?: string | null; accountIds: readonly string[] },
  now: number,
): Promise<Map<string, ExecutionGrantRef[]>> {
  const grants = new Map<string, ExecutionGrantRef[]>();
  if (input.accountIds.length === 0) return grants;
  const { results } = await db
    .prepare(
      `SELECT x.id, x.account_id, x.binding_id, x.expires_at FROM subscription_execution_grants x
       JOIN subscription_bindings b ON b.owner = x.owner AND b.id = x.binding_id
       WHERE x.owner = ? AND x.client_id = ? AND x.session_id = ? AND x.revoked_at IS NULL AND x.expires_at > ?
         AND x.account_id IN (SELECT value FROM json_each(?))
         AND b.account_id = x.account_id AND b.status = 'linked' AND b.generation = x.binding_generation
       ORDER BY x.created_at, x.id LIMIT ?`,
    )
    .bind(
      owner,
      input.clientId,
      sessionKey(input.sessionId),
      now,
      JSON.stringify(input.accountIds),
      MAX_SCHEDULING_BINDINGS,
    )
    .all<{ id: string; account_id: string; binding_id: string; expires_at: number }>();
  for (const row of results) {
    const list = grants.get(row.account_id) ?? [];
    list.push({ id: row.id, bindingId: row.binding_id, expiresAt: iso(row.expires_at) });
    grants.set(row.account_id, list);
  }
  return grants;
}

/**
 * Grant `clientId`, in session `sessionId`, execution on one binding of one of the owner's accounts
 * until `expiresAt`. Written only while the binding is linked to the account; the grant records the
 * binding's generation then, so any later link, relink or unlink voids it. Null when the binding is
 * not linked to the account (or either is not the owner's). Never derived from another grant.
 */
export async function createExecutionGrant(
  db: SqlDatabase,
  owner: string,
  input: { accountId: string; bindingId: string; clientId: string; sessionId?: string | null; expiresAt: number },
  now: number,
  commit: ChangeCommit = plainCommit(db),
): Promise<ExecutionGrant | null> {
  if (typeof input.clientId !== 'string' || !CLIENT_ID.test(input.clientId)) {
    throw new SubscriptionStoreInputError('clientId');
  }
  if (input.sessionId != null && (typeof input.sessionId !== 'string' || !CLIENT_ID.test(input.sessionId))) {
    throw new SubscriptionStoreInputError('sessionId');
  }
  const id = newSubscriptionId('sx');
  const [inserted] = await commit(
    [
      db
        .prepare(
          `INSERT INTO subscription_execution_grants (owner, id, account_id, binding_id, binding_generation, client_id,
             session_id, created_at, expires_at, revoked_at)
           SELECT ?, ?, ?, b.id, b.generation, ?, ?, ?, ?, NULL FROM subscription_bindings b
           WHERE b.owner = ? AND b.id = ? AND b.account_id = ? AND b.status = 'linked'`,
        )
        .bind(
          owner,
          id,
          input.accountId,
          input.clientId,
          sessionKey(input.sessionId),
          now,
          input.expiresAt,
          owner,
          input.bindingId,
          input.accountId,
        ),
    ],
    {
      detail: {
        executionGrantId: id,
        accountId: input.accountId,
        bindingId: input.bindingId,
        clientId: input.clientId,
      },
      guard: {
        sql: 'EXISTS (SELECT 1 FROM subscription_execution_grants WHERE owner = ? AND id = ?)',
        params: [owner, id],
      },
      applied: (batch) => batchChanges(batch[0]) > 0,
    },
  );
  if (batchChanges(inserted) === 0) return null;
  return getExecutionGrant(db, owner, id);
}

/** One of the owner's execution grants, whatever its state, or null. One query. */
export async function getExecutionGrant(db: SqlDatabase, owner: string, id: string): Promise<ExecutionGrant | null> {
  const row = await readExecutionGrantRow(db, owner, id);
  return row ? executionGrantOf(row) : null;
}

/** The grant row with the session it is bound to, which {@link ExecutionGrant} does not show. */
export async function readExecutionGrantRow(
  db: SqlDatabase,
  owner: string,
  id: string,
): Promise<ExecutionGrantRow | null> {
  return db
    .prepare(`SELECT ${EXECUTION_COLUMNS} FROM subscription_execution_grants WHERE owner = ? AND id = ?`)
    .bind(owner, id)
    .first<ExecutionGrantRow>();
}

/** Revoke one of the owner's active execution grants. False when there was none. */
export async function revokeExecutionGrant(
  db: SqlDatabase,
  owner: string,
  id: string,
  now: number,
  commit: ChangeCommit = plainCommit(db),
): Promise<boolean> {
  const [result] = await commit(
    [
      db
        .prepare(
          'UPDATE subscription_execution_grants SET revoked_at = ? WHERE owner = ? AND id = ? AND revoked_at IS NULL',
        )
        .bind(now, owner, id),
    ],
    {
      detail: { executionGrantId: id },
      guard: {
        sql: 'EXISTS (SELECT 1 FROM subscription_execution_grants WHERE owner = ? AND id = ? AND revoked_at IS NULL)',
        params: [owner, id],
      },
      before: true,
      applied: (batch) => batchChanges(batch[0]) > 0,
    },
  );
  return batchChanges(result) > 0;
}

/** What a dispatch recheck reads about one execution grant's binding, account and caller. */
export interface DispatchFacts {
  accountExists: boolean;
  bindingCurrent: boolean;
  readGranted: boolean;
  deviceOnline: boolean;
}

/**
 * Everything a dispatch recheck needs about `grant` besides the grant itself, in one query: the
 * account still exists, the binding is still linked to it at the granted generation, the grant's
 * client and session still hold an active `read` grant on it, and the binding's paired device polled
 * at or after `onlineSince`.
 */
export async function readDispatchFacts(
  db: SqlDatabase,
  owner: string,
  grant: { account_id: string; binding_id: string; binding_generation: number; client_id: string; session_id: string },
  onlineSince: number,
): Promise<DispatchFacts> {
  const row = await db
    .prepare(
      `SELECT
         EXISTS (SELECT 1 FROM subscription_accounts a WHERE a.owner = ? AND a.id = ?) AS account_exists,
         EXISTS (SELECT 1 FROM subscription_bindings b WHERE b.owner = ? AND b.id = ? AND b.account_id = ?
           AND b.status = 'linked' AND b.generation = ?) AS binding_current,
         EXISTS (SELECT 1 FROM subscription_grants r WHERE r.owner = ? AND r.account_id = ? AND r.client_id = ?
           AND r.session_id = ? AND r.access = 'read' AND r.revoked_at IS NULL) AS read_granted,
         EXISTS (SELECT 1 FROM subscription_device_grants d WHERE d.owner = ? AND d.binding_id = ?
           AND d.status = 'active' AND d.last_seen_at >= ?) AS device_online`,
    )
    .bind(
      owner,
      grant.account_id,
      owner,
      grant.binding_id,
      grant.account_id,
      grant.binding_generation,
      owner,
      grant.account_id,
      grant.client_id,
      grant.session_id,
      owner,
      grant.binding_id,
      onlineSince,
    )
    .first<{ account_exists: number; binding_current: number; read_granted: number; device_online: number }>();
  return {
    accountExists: Number(row?.account_exists ?? 0) === 1,
    bindingCurrent: Number(row?.binding_current ?? 0) === 1,
    readGranted: Number(row?.read_granted ?? 0) === 1,
    deviceOnline: Number(row?.device_online ?? 0) === 1,
  };
}
