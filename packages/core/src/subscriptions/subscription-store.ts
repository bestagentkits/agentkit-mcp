import {
  batchChanges,
  batchRows,
  type ChangeCommit,
  plainCommit,
  type SqlDatabase,
  type SqlStatement,
  type SqlValue,
} from '../store/sql.js';
import {
  ACCOUNT_KEY,
  DEFAULT_FRESH_SECONDS,
  LABEL,
  MAX_CLOCK_SKEW_SECONDS,
  mergeObservations,
  OPAQUE_REF,
  SLUG,
  type SnapshotStatus,
  type SourceKind,
  type SubscriptionSnapshot,
  snapshotReplaces,
  type UsagePool,
  type WindowKind,
  type WindowObservation,
  type WindowStatus,
} from './snapshot.js';

/**
 * Storage of subscription accounts, their bindings, pools, window samples and client grants
 * (migration `0029_subscriptions`, [ADR 0027](../../../../docs/adr/0027-subscriptions-v1-and-quota-storage.md)).
 * Every statement is bound to the owner it is called for, so no id of another owner can be read,
 * linked, written or revoked through it. Statements bind a constant number of values: lists travel
 * as one JSON parameter through `json_each`, never as a growing `IN (...)`.
 *
 * Changes take a {@link ChangeCommit} so the caller that exposes them can commit durable audit
 * evidence in the same batch; nothing here runs on the scheduled path.
 */

export const BINDING_STATUSES = ['pending', 'linked', 'unlinked'] as const;
export type BindingStatus = (typeof BINDING_STATUSES)[number];
export const GRANT_ACCESS = ['read', 'refresh', 'diagnose'] as const;
export type GrantAccess = (typeof GRANT_ACCESS)[number];

/** Most rows one page of accounts, bindings or grants returns. */
export const MAX_PAGE = 100;
/** Most window samples one usage read loads. */
export const MAX_USAGE_ROWS = 1024;

const ALIAS = /^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]{1,64}$/u;
const CLIENT_ID = /^[\x21-\x7e]{1,255}$/;

export class SubscriptionStoreInputError extends Error {
  constructor(readonly field: string) {
    super(`invalid subscription store input: ${field}`);
    this.name = 'SubscriptionStoreInputError';
  }
}

function check(value: string, pattern: RegExp, field: string): string {
  if (!pattern.test(value)) throw new SubscriptionStoreInputError(field);
  return value;
}

/**
 * The device-id prefix of the bindings the gateway itself writes for a gateway-managed source
 * (ADR 0029, `gw-<source id>`). Reserved: a device may never register, pair or plan a binding under
 * it, so no device can take over (or change the source kind of) a gateway binding.
 */
export const GATEWAY_DEVICE_ID_PREFIX = 'gw-';
export const isReservedDeviceId = (deviceId: string): boolean => deviceId.startsWith(GATEWAY_DEVICE_ID_PREFIX);

/** A gateway-assigned id: a short kind prefix and 128 random bits, base64url. Carries nothing else. */
export function newSubscriptionId(
  prefix: 'sa' | 'sb' | 'sp' | 'sg' | 'si' | 'sd' | 'sr' | 'ss' | 'sx' | 'sh' | 'sl' | 'sc',
): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const encoded = btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  return `${prefix}_${encoded}`;
}

const iso = (ms: number) => new Date(ms).toISOString();
const isoOrNull = (ms: number | null) => (ms === null ? null : iso(ms));

export interface SubscriptionAccount {
  id: string;
  provider: string;
  alias: string | null;
  plan: string | null;
  /** `provider`: matched by a stable provider identity; `manual`: created by the owner and linked by hand. */
  identity: 'provider' | 'manual';
  createdAt: string;
  updatedAt: string;
}

export interface SubscriptionBinding {
  id: string;
  deviceId: string;
  provider: string;
  integration: string;
  sourceKind: SourceKind;
  accountId: string | null;
  status: BindingStatus;
  generation: number;
  lastStatus: SnapshotStatus | null;
  lastObservedAt: string | null;
  lastReceivedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SubscriptionGrant {
  id: string;
  accountId: string;
  clientId: string;
  access: GrantAccess;
  createdAt: string;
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

interface BindingRow {
  id: string;
  device_id: string;
  provider: string;
  integration: string;
  source_kind: SourceKind;
  identity_key: string | null;
  account_id: string | null;
  status: BindingStatus;
  generation: number;
  last_status: SnapshotStatus | null;
  last_observed_at: number | null;
  last_received_at: number | null;
  created_at: number;
  updated_at: number;
}

interface GrantRow {
  id: string;
  account_id: string;
  client_id: string;
  access: GrantAccess;
  created_at: number;
}

const ACCOUNT_COLUMNS = 'id, provider, identity_key, alias, plan, created_at, updated_at';
const BINDING_COLUMNS =
  'id, device_id, provider, integration, source_kind, identity_key, account_id, status, generation, last_status, last_observed_at, last_received_at, created_at, updated_at';
const GRANT_COLUMNS = 'id, account_id, client_id, access, created_at';

function accountOf(row: AccountRow): SubscriptionAccount {
  return {
    id: row.id,
    provider: row.provider,
    alias: row.alias,
    plan: row.plan,
    identity: row.identity_key === null ? 'manual' : 'provider',
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function bindingOf(row: BindingRow): SubscriptionBinding {
  return {
    id: row.id,
    deviceId: row.device_id,
    provider: row.provider,
    integration: row.integration,
    sourceKind: row.source_kind,
    accountId: row.account_id,
    status: row.status,
    generation: row.generation,
    lastStatus: row.last_status,
    lastObservedAt: isoOrNull(row.last_observed_at),
    lastReceivedAt: isoOrNull(row.last_received_at),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function grantOf(row: GrantRow): SubscriptionGrant {
  return {
    id: row.id,
    accountId: row.account_id,
    clientId: row.client_id,
    access: row.access,
    createdAt: iso(row.created_at),
  };
}

export interface Page<T> {
  items: T[];
  /** The offset of the next page, or null when this one is the last. */
  nextOffset: number | null;
}

function page<T>(rows: T[], limit: number, offset: number): Page<T> {
  return { items: rows.slice(0, limit), nextOffset: rows.length > limit ? offset + limit : null };
}

/** A whole number from `value`, or `fallback` when it is absent, NaN or infinite. */
function whole(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : fallback;
}

function bounds(options: { limit?: number; offset?: number }): { limit: number; offset: number } {
  const limit = Math.min(Math.max(whole(options.limit, 50), 1), MAX_PAGE);
  const offset = Math.min(Math.max(whole(options.offset, 0), 0), Number.MAX_SAFE_INTEGER);
  return { limit, offset };
}

async function readAccountRow(db: SqlDatabase, owner: string, id: string): Promise<AccountRow | null> {
  return db
    .prepare(`SELECT ${ACCOUNT_COLUMNS} FROM subscription_accounts WHERE owner = ? AND id = ?`)
    .bind(owner, id)
    .first<AccountRow>();
}

async function readBindingRow(db: SqlDatabase, owner: string, id: string): Promise<BindingRow | null> {
  return db
    .prepare(`SELECT ${BINDING_COLUMNS} FROM subscription_bindings WHERE owner = ? AND id = ?`)
    .bind(owner, id)
    .first<BindingRow>();
}

/** One of the owner's accounts, or null (also for another owner's id). One query. */
export async function getAccount(db: SqlDatabase, owner: string, id: string): Promise<SubscriptionAccount | null> {
  const row = await readAccountRow(db, owner, id);
  return row ? accountOf(row) : null;
}

/** A page of the owner's accounts, all or those of one provider, oldest first. One query. */
export async function listAccounts(
  db: SqlDatabase,
  owner: string,
  options: { provider?: string; limit?: number; offset?: number } = {},
): Promise<Page<SubscriptionAccount>> {
  const { limit, offset } = bounds(options);
  const provider = options.provider ?? null;
  const { results } = await db
    .prepare(
      `SELECT ${ACCOUNT_COLUMNS} FROM subscription_accounts WHERE owner = ? AND (? IS NULL OR provider = ?)
       ORDER BY created_at, id LIMIT ? OFFSET ?`,
    )
    .bind(owner, provider, provider, limit + 1, offset)
    .all<AccountRow>();
  return page(results.map(accountOf), limit, offset);
}

/** One of the owner's bindings, or null (also for another owner's id). One query. */
export async function getBinding(db: SqlDatabase, owner: string, id: string): Promise<SubscriptionBinding | null> {
  const row = await readBindingRow(db, owner, id);
  return row ? bindingOf(row) : null;
}

/** A page of the owner's bindings, all or those linked to `accountId`, oldest first. One query. */
export async function listBindings(
  db: SqlDatabase,
  owner: string,
  options: { accountId?: string; limit?: number; offset?: number } = {},
): Promise<Page<SubscriptionBinding>> {
  const { limit, offset } = bounds(options);
  const accountId = options.accountId ?? null;
  const { results } = await db
    .prepare(
      `SELECT ${BINDING_COLUMNS} FROM subscription_bindings
       WHERE owner = ? AND (? IS NULL OR account_id = ?) ORDER BY created_at, id LIMIT ? OFFSET ?`,
    )
    .bind(owner, accountId, accountId, limit + 1, offset)
    .all<BindingRow>();
  return page(results.map(bindingOf), limit, offset);
}

/**
 * Create an account the owner links bindings to by hand: for a provider with no stable identity,
 * or to group sources the owner knows are one subscription.
 */
export async function createAccount(
  db: SqlDatabase,
  owner: string,
  input: { provider: string; alias?: string | null; plan?: string | null },
  now: number,
  commit: ChangeCommit = plainCommit(db),
): Promise<SubscriptionAccount> {
  const provider = check(input.provider, SLUG, 'provider');
  const alias = input.alias == null ? null : check(input.alias, ALIAS, 'alias');
  const plan = input.plan == null ? null : check(input.plan, LABEL, 'plan');
  const id = newSubscriptionId('sa');
  const [result] = await commit(
    [
      db
        .prepare(
          `INSERT INTO subscription_accounts (owner, id, provider, identity_key, alias, plan, created_at, updated_at)
           VALUES (?, ?, ?, NULL, ?, ?, ?, ?) RETURNING ${ACCOUNT_COLUMNS}`,
        )
        .bind(owner, id, provider, alias, plan, now, now),
    ],
    { detail: { accountId: id, provider } },
  );
  const row = batchRows<AccountRow>(result)[0];
  if (!row) throw new Error('subscription account insert returned no row');
  return accountOf(row);
}

/** The owner's account for a stable provider identity, created when it does not exist yet. */
export async function accountForIdentity(
  db: SqlDatabase,
  owner: string,
  provider: string,
  identityKey: string,
  now: number,
  commit: ChangeCommit,
): Promise<string> {
  await commit([
    db
      .prepare(
        `INSERT OR IGNORE INTO subscription_accounts (owner, id, provider, identity_key, alias, plan, created_at, updated_at)
         VALUES (?, ?, ?, ?, NULL, NULL, ?, ?)`,
      )
      .bind(owner, newSubscriptionId('sa'), provider, identityKey, now, now),
  ]);
  // Read after the commit: the insert is ignored when the account already exists or a concurrent
  // registration created it first, and the stored row answers either way.
  const id = (
    await db
      .prepare('SELECT id FROM subscription_accounts WHERE owner = ? AND provider = ? AND identity_key = ?')
      .bind(owner, provider, identityKey)
      .first<{ id: string }>()
  )?.id;
  if (!id) throw new Error('subscription account for identity not found after insert');
  return id;
}

/** Who reports for a binding: the integration, the source kind and the stable identity digest. */
interface Reporter {
  integration: string;
  sourceKind: SourceKind;
  identityKey: string | null;
}

const reporterOf = (row: BindingRow): Reporter => ({
  integration: row.integration,
  sourceKind: row.source_kind,
  identityKey: row.identity_key,
});

/**
 * Point a binding at `accountId` (`linked`), at nothing (`unlinked`) or leave it `pending`, and set
 * who reports for it, only while it is still at `generation`. The binding's samples are deleted in
 * the same batch, because they describe the account or reporter it is leaving, and its generation
 * grows, so a write prepared before the change is refused.
 */
async function applyLink(
  db: SqlDatabase,
  owner: string,
  binding: BindingRow,
  accountId: string | null,
  now: number,
  commit: ChangeCommit,
  reporter: Reporter = reporterOf(binding),
  status: BindingStatus = accountId === null ? 'unlinked' : 'linked',
): Promise<SubscriptionBinding | null> {
  // The change's own token in `last_write` tells its audit evidence, in the same batch, that this
  // change applied (a snapshot write sets a new token before it can be read again).
  const write = crypto.randomUUID();
  const results = await commit(
    [
      db
        .prepare(
          `DELETE FROM subscription_window_samples WHERE owner = ? AND binding_id = ?
           AND EXISTS (SELECT 1 FROM subscription_bindings WHERE owner = ? AND id = ? AND generation = ?)`,
        )
        .bind(owner, binding.id, owner, binding.id, binding.generation),
      db
        .prepare(
          `UPDATE subscription_bindings SET account_id = ?, status = ?, integration = ?, source_kind = ?,
             identity_key = ?, generation = generation + 1, last_status = NULL, last_observed_at = NULL,
             last_received_at = NULL, plan_observed_at = NULL, last_write = ?, updated_at = ?
           WHERE owner = ? AND id = ? AND generation = ? RETURNING ${BINDING_COLUMNS}`,
        )
        .bind(
          accountId,
          status,
          reporter.integration,
          reporter.sourceKind,
          reporter.identityKey,
          write,
          now,
          owner,
          binding.id,
          binding.generation,
        ),
    ],
    {
      detail: { bindingId: binding.id, accountId, status, generation: binding.generation + 1 },
      guard: {
        sql: 'EXISTS (SELECT 1 FROM subscription_bindings WHERE owner = ? AND id = ? AND last_write = ?)',
        params: [owner, binding.id, write],
      },
      applied: (batch) => batchRows(batch[1]).length > 0,
    },
  );
  const row = batchRows<BindingRow>(results[1])[0];
  return row ? bindingOf(row) : null;
}

export interface BindingRegistration {
  /** The authenticated device (or gateway adapter) identity: an opaque id, never a host name or path. */
  deviceId: string;
  provider: string;
  integration: string;
  sourceKind: SourceKind;
  /** The reporter's keyed digest of the provider's stable account identity, when it has one. */
  identityKey: string | null;
}

/**
 * Register (or refresh) the binding of one device and provider. With a stable identity key the
 * binding is linked to the owner's account for that identity, created on first sight; a device
 * whose signed-in account changed moves to the other account. Without one the binding stays
 * `pending` until the owner links it by hand. The owner's own decisions win: a binding the owner
 * unlinked stays unlinked, and one the owner linked by hand to a manual account stays there.
 */
export async function registerBinding(
  db: SqlDatabase,
  owner: string,
  input: BindingRegistration,
  now: number,
  commit: ChangeCommit = plainCommit(db),
): Promise<SubscriptionBinding> {
  const deviceId = check(input.deviceId, OPAQUE_REF, 'deviceId');
  const provider = check(input.provider, SLUG, 'provider');
  const integration = check(input.integration, SLUG, 'integration');
  if (input.sourceKind !== 'device' && input.sourceKind !== 'gateway')
    throw new SubscriptionStoreInputError('sourceKind');
  if (input.sourceKind !== 'gateway' && isReservedDeviceId(deviceId)) throw new SubscriptionStoreInputError('deviceId');
  const identityKey = input.identityKey === null ? null : check(input.identityKey, ACCOUNT_KEY, 'identityKey');

  const existing = await db
    .prepare(
      `SELECT ${BINDING_COLUMNS.split(', ')
        .map((column) => `b.${column}`)
        .join(', ')}, a.identity_key AS account_identity
       FROM subscription_bindings b
       LEFT JOIN subscription_accounts a ON a.owner = b.owner AND a.id = b.account_id
       WHERE b.owner = ? AND b.device_id = ? AND b.provider = ?`,
    )
    .bind(owner, deviceId, provider)
    .first<BindingRow & { account_identity: string | null }>();

  if (!existing) {
    const accountId = identityKey ? await accountForIdentity(db, owner, provider, identityKey, now, commit) : null;
    const id = newSubscriptionId('sb');
    await commit(
      [
        db
          .prepare(
            `INSERT OR IGNORE INTO subscription_bindings (owner, id, device_id, provider, integration, source_kind,
               identity_key, account_id, status, generation, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
          )
          .bind(
            owner,
            id,
            deviceId,
            provider,
            integration,
            input.sourceKind,
            identityKey,
            accountId,
            accountId ? 'linked' : 'pending',
            now,
            now,
          ),
      ],
      { detail: { bindingId: id, accountId, status: accountId ? 'linked' : 'pending' } },
    );
    // A concurrent registration of the same device may have won; either way the stored row answers.
    const row = await db
      .prepare(
        `SELECT ${BINDING_COLUMNS} FROM subscription_bindings WHERE owner = ? AND device_id = ? AND provider = ?`,
      )
      .bind(owner, deviceId, provider)
      .first<BindingRow>();
    if (!row) throw new Error('subscription binding not found after insert');
    return bindingOf(row);
  }

  const reporter: Reporter = { integration, sourceKind: input.sourceKind, identityKey };
  const follows =
    identityKey !== null &&
    existing.status !== 'unlinked' &&
    !(
      existing.status === 'linked' &&
      (existing.account_identity === null || existing.account_identity === identityKey)
    );
  const reporterChanged =
    existing.integration !== integration ||
    existing.source_kind !== input.sourceKind ||
    existing.identity_key !== identityKey;
  if (!follows && !reporterChanged) return bindingOf(existing);
  // Moving to the identity's account, or a new reporter (integration, source kind or identity) on
  // the same link, is one generation change: the earlier samples and any write prepared against the
  // earlier reporter are refused from here on.
  const accountId = follows
    ? await accountForIdentity(db, owner, provider, identityKey, now, commit)
    : existing.account_id;
  const status: BindingStatus = follows ? 'linked' : existing.status;
  await applyLink(db, owner, existing, accountId, now, commit, reporter, status);
  // A concurrent change may have won the generation race; either way the stored row answers.
  const row = await readBindingRow(db, owner, existing.id);
  if (!row) throw new Error('subscription binding disappeared during registration');
  return bindingOf(row);
}

export type LinkResult =
  | { ok: true; binding: SubscriptionBinding }
  | { ok: false; error: 'not_found' | 'provider_mismatch' | 'identity_mismatch' | 'conflict' };

/**
 * The owner links one of their bindings to one of their accounts by hand. Both must belong to the
 * owner (another owner's id answers `not_found`) and name the same provider. A binding whose
 * reporter knows a stable identity cannot be linked to an account of a different stable identity.
 * With `expectedGeneration` the link applies only while the binding is still at it.
 */
export async function linkBinding(
  db: SqlDatabase,
  owner: string,
  bindingId: string,
  accountId: string,
  now: number,
  options: { expectedGeneration?: number; commit?: ChangeCommit } = {},
): Promise<LinkResult> {
  const [binding, account] = await Promise.all([
    readBindingRow(db, owner, bindingId),
    readAccountRow(db, owner, accountId),
  ]);
  if (!binding || !account) return { ok: false, error: 'not_found' };
  if (binding.provider !== account.provider) return { ok: false, error: 'provider_mismatch' };
  if (binding.identity_key !== null && account.identity_key !== null && binding.identity_key !== account.identity_key) {
    return { ok: false, error: 'identity_mismatch' };
  }
  if (options.expectedGeneration !== undefined && options.expectedGeneration !== binding.generation) {
    return { ok: false, error: 'conflict' };
  }
  if (binding.status === 'linked' && binding.account_id === accountId) return { ok: true, binding: bindingOf(binding) };
  const linked = await applyLink(db, owner, binding, accountId, now, options.commit ?? plainCommit(db));
  return linked ? { ok: true, binding: linked } : { ok: false, error: 'conflict' };
}

/**
 * Start a new generation of a binding without changing its link or reporter: its samples go and a
 * write prepared before is refused. A gateway credential's rotation uses it, so a reading taken with
 * the replaced key can never land after the new one (ADR 0029). Null when the binding is not the
 * owner's or changed concurrently.
 */
export async function renewBinding(
  db: SqlDatabase,
  owner: string,
  bindingId: string,
  now: number,
  commit: ChangeCommit = plainCommit(db),
): Promise<SubscriptionBinding | null> {
  const binding = await readBindingRow(db, owner, bindingId);
  if (!binding) return null;
  return applyLink(db, owner, binding, binding.account_id, now, commit, reporterOf(binding), binding.status);
}

export type UnlinkResult = { ok: true; binding: SubscriptionBinding } | { ok: false; error: 'not_found' | 'conflict' };

/**
 * The owner unlinks a binding: it keeps its device and provider but reports for no account, its
 * samples are deleted and its generation grows, so a late write is refused. It stays unlinked,
 * even when its reporter later sends a stable identity, until the owner links it again. Unlinking
 * an unlinked binding changes nothing.
 */
export async function unlinkBinding(
  db: SqlDatabase,
  owner: string,
  bindingId: string,
  now: number,
  options: { expectedGeneration?: number; commit?: ChangeCommit } = {},
): Promise<UnlinkResult> {
  const binding = await readBindingRow(db, owner, bindingId);
  if (!binding) return { ok: false, error: 'not_found' };
  if (options.expectedGeneration !== undefined && options.expectedGeneration !== binding.generation) {
    return { ok: false, error: 'conflict' };
  }
  if (binding.status === 'unlinked') return { ok: true, binding: bindingOf(binding) };
  const unlinked = await applyLink(db, owner, binding, null, now, options.commit ?? plainCommit(db));
  return unlinked ? { ok: true, binding: unlinked } : { ok: false, error: 'conflict' };
}

/** A SQL condition and its values, which every statement of a planned change also requires. */
export interface ChangeCondition {
  sql: string;
  params: SqlValue[];
}

/**
 * The statements that unlink `bindingId` (as {@link unlinkBinding} does: samples deleted, generation
 * grown) only while `when` holds and the binding is not unlinked yet, so a caller can commit the
 * unlink in the same batch as another change it depends on. `status` is what the binding becomes:
 * `unlinked`, the owner's decision that only the owner reverses, or `pending`, when the device
 * itself gives the binding up (`ak subscriptions disconnect`) and may connect it again later. A
 * binding the owner already unlinked is left as it is either way.
 */
export function unlinkStatements(
  db: SqlDatabase,
  owner: string,
  bindingId: string,
  now: number,
  when: ChangeCondition,
  status: 'unlinked' | 'pending' = 'unlinked',
): SqlStatement[] {
  return [
    db
      .prepare(
        `DELETE FROM subscription_window_samples WHERE owner = ? AND binding_id = ? AND ${when.sql}
         AND EXISTS (SELECT 1 FROM subscription_bindings WHERE owner = ? AND id = ? AND status <> 'unlinked')`,
      )
      .bind(owner, bindingId, ...when.params, owner, bindingId),
    db
      .prepare(
        `UPDATE subscription_bindings SET account_id = NULL, status = ?, generation = generation + 1,
           last_status = NULL, last_observed_at = NULL, last_received_at = NULL, plan_observed_at = NULL,
           last_write = ?, updated_at = ?
         WHERE owner = ? AND id = ? AND status <> 'unlinked' AND ${when.sql}`,
      )
      .bind(status, crypto.randomUUID(), now, owner, bindingId, ...when.params),
  ];
}

/** Whether `condition` holds now. */
async function holds(db: SqlDatabase, condition: ChangeCondition): Promise<boolean> {
  const row = await db
    .prepare(`SELECT 1 AS found WHERE ${condition.sql}`)
    .bind(...condition.params)
    .first<{ found: number }>();
  return row !== null;
}

/**
 * A device's binding linked as an approved pairing leaves it, planned without writing anything: the
 * binding of `input`'s device and provider, registered with `input`'s reporter, linked to `accountId`
 * or else to the account it is linked to (when the reporter's identity still fits it) or to the
 * account of the reporter's stable identity (created when missing). `precondition` holds while the
 * binding and the target account are as they were read (the account still exists, or the identity
 * still has none when the plan creates it), so a concurrent deletion or registration can never leave
 * the binding linked to a missing account or to another account than the plan records;
 * `statements(when)` apply the plan only while `when` holds, so the caller commits it in the same
 * batch as the decision it belongs to, or not at all.
 */
export type DeviceLinkPlan =
  | {
      ok: true;
      bindingId: string;
      accountId: string;
      /** The account of the reporter's identity is created by the plan. */
      accountCreated: boolean;
      /** The binding is created, moved or given a new reporter (its generation grows). */
      changes: boolean;
      precondition: ChangeCondition;
      statements: (when: ChangeCondition) => SqlStatement[];
    }
  | {
      ok: false;
      error:
        | 'account_required'
        | 'not_found'
        | 'provider_mismatch'
        | 'identity_mismatch'
        /** `respectUnlinked`: the owner unlinked the binding. */
        | 'unlinked'
        /** `limits`: the plan would create a binding or account past its cap. */
        | 'limit_reached';
    };

/** What {@link planDeviceLink} must leave to the owner, for a caller that is not the owner's decision surface. */
export interface DeviceLinkOptions {
  /**
   * Plan nothing for a binding the owner unlinked (`unlinked`). Read in the same row as the
   * generation the precondition pins, so an unlink that lands after the read fails the batch.
   */
  respectUnlinked?: boolean;
  /**
   * Caps on what the plan may create: a new binding only while the owner holds fewer than
   * `bindings`, a new account only while they hold fewer than `accountsPerProvider` of the
   * provider (`limit_reached`). Both are checked when planning and again in the precondition.
   */
  limits?: { bindings: number; accountsPerProvider: number };
}

export async function planDeviceLink(
  db: SqlDatabase,
  owner: string,
  input: BindingRegistration,
  accountId: string | null,
  now: number,
  options: DeviceLinkOptions = {},
): Promise<DeviceLinkPlan> {
  const deviceId = check(input.deviceId, OPAQUE_REF, 'deviceId');
  if (isReservedDeviceId(deviceId)) throw new SubscriptionStoreInputError('deviceId');
  const provider = check(input.provider, SLUG, 'provider');
  const integration = check(input.integration, SLUG, 'integration');
  const identityKey = input.identityKey === null ? null : check(input.identityKey, ACCOUNT_KEY, 'identityKey');
  const existing = await db
    .prepare(
      `SELECT ${BINDING_COLUMNS.split(', ')
        .map((column) => `b.${column}`)
        .join(', ')}, a.identity_key AS account_identity
       FROM subscription_bindings b
       LEFT JOIN subscription_accounts a ON a.owner = b.owner AND a.id = b.account_id
       WHERE b.owner = ? AND b.device_id = ? AND b.provider = ?`,
    )
    .bind(owner, deviceId, provider)
    .first<BindingRow & { account_identity: string | null }>();
  if (options.respectUnlinked && existing?.status === 'unlinked') return { ok: false, error: 'unlinked' };

  // The account to link to, and the condition that it is still the one the plan read.
  let target: { id: string; condition: ChangeCondition };
  let accountCreated = false;
  const exists = (id: string): ChangeCondition => ({
    sql: 'EXISTS (SELECT 1 FROM subscription_accounts WHERE owner = ? AND id = ?)',
    params: [owner, id],
  });
  if (accountId !== null) {
    const account = await readAccountRow(db, owner, accountId);
    if (!account) return { ok: false, error: 'not_found' };
    if (account.provider !== provider) return { ok: false, error: 'provider_mismatch' };
    if (identityKey !== null && account.identity_key !== null && account.identity_key !== identityKey) {
      return { ok: false, error: 'identity_mismatch' };
    }
    target = { id: account.id, condition: exists(account.id) };
  } else if (
    existing?.status === 'linked' &&
    existing.account_id !== null &&
    (identityKey === null || existing.account_identity === null || existing.account_identity === identityKey)
  ) {
    target = { id: existing.account_id, condition: exists(existing.account_id) };
  } else if (identityKey !== null) {
    const found = await db
      .prepare('SELECT id FROM subscription_accounts WHERE owner = ? AND provider = ? AND identity_key = ?')
      .bind(owner, provider, identityKey)
      .first<{ id: string }>();
    accountCreated = !found;
    target = found
      ? { id: found.id, condition: exists(found.id) }
      : {
          id: newSubscriptionId('sa'),
          condition: {
            sql: 'NOT EXISTS (SELECT 1 FROM subscription_accounts WHERE owner = ? AND provider = ? AND identity_key = ?)',
            params: [owner, provider, identityKey],
          },
        };
  } else {
    // A device without a stable identity (agy, OpenCode Go) links to the owner's account of the
    // provider. Their first one is created for them, so a first pairing never dead-ends. Once they
    // have one, the caller names it (`account_required`): the console asks the owner, and the
    // automatic connect (`device-grants.ts`) names it only when it is the owner's only account of
    // the provider, because the gateway cannot tell which subscription the device signed in to.
    const any = await db
      .prepare('SELECT 1 AS found FROM subscription_accounts WHERE owner = ? AND provider = ? LIMIT 1')
      .bind(owner, provider)
      .first<{ found: number }>();
    if (any) return { ok: false, error: 'account_required' };
    accountCreated = true;
    target = {
      id: newSubscriptionId('sa'),
      condition: {
        sql: 'NOT EXISTS (SELECT 1 FROM subscription_accounts WHERE owner = ? AND provider = ?)',
        params: [owner, provider],
      },
    };
  }

  const bindingId = existing?.id ?? newSubscriptionId('sb');
  const changes =
    existing?.status !== 'linked' ||
    existing.account_id !== target.id ||
    existing.integration !== integration ||
    existing.source_kind !== input.sourceKind ||
    existing.identity_key !== identityKey;
  const binding: ChangeCondition = existing
    ? {
        sql: 'EXISTS (SELECT 1 FROM subscription_bindings WHERE owner = ? AND id = ? AND generation = ?)',
        params: [owner, existing.id, existing.generation],
      }
    : {
        sql: 'NOT EXISTS (SELECT 1 FROM subscription_bindings WHERE owner = ? AND device_id = ? AND provider = ?)',
        params: [owner, deviceId, provider],
      };
  const caps: ChangeCondition[] = [];
  if (options.limits && !existing) {
    const cap: ChangeCondition = {
      sql: '(SELECT COUNT(*) FROM subscription_bindings WHERE owner = ?) < ?',
      params: [owner, options.limits.bindings],
    };
    if (!(await holds(db, cap))) return { ok: false, error: 'limit_reached' };
    caps.push(cap);
  }
  if (options.limits && accountCreated) {
    const cap: ChangeCondition = {
      sql: '(SELECT COUNT(*) FROM subscription_accounts WHERE owner = ? AND provider = ?) < ?',
      params: [owner, provider, options.limits.accountsPerProvider],
    };
    if (!(await holds(db, cap))) return { ok: false, error: 'limit_reached' };
    caps.push(cap);
  }
  const precondition: ChangeCondition = {
    sql: [binding.sql, target.condition.sql, ...caps.map((cap) => cap.sql)].join(' AND '),
    params: [...binding.params, ...target.condition.params, ...caps.flatMap((cap) => cap.params)],
  };
  const statements = (when: ChangeCondition): SqlStatement[] => {
    const list: SqlStatement[] = [];
    if (accountCreated) {
      list.push(
        db
          .prepare(
            `INSERT OR IGNORE INTO subscription_accounts (owner, id, provider, identity_key, alias, plan, created_at,
               updated_at)
             SELECT ?, ?, ?, ?, NULL, NULL, ?, ? WHERE ${when.sql}`,
          )
          .bind(owner, target.id, provider, identityKey, now, now, ...when.params),
      );
    }
    if (!existing) {
      list.push(
        db
          .prepare(
            `INSERT INTO subscription_bindings (owner, id, device_id, provider, integration, source_kind, identity_key,
               account_id, status, generation, created_at, updated_at)
             SELECT ?, ?, ?, ?, ?, ?, ?, ?, 'linked', 1, ?, ? WHERE ${when.sql}`,
          )
          .bind(
            owner,
            bindingId,
            deviceId,
            provider,
            integration,
            input.sourceKind,
            identityKey,
            target.id,
            now,
            now,
            ...when.params,
          ),
      );
    } else if (changes) {
      list.push(
        db
          .prepare(
            `DELETE FROM subscription_window_samples WHERE owner = ? AND binding_id = ? AND ${when.sql}
             AND EXISTS (SELECT 1 FROM subscription_bindings WHERE owner = ? AND id = ? AND generation = ?)`,
          )
          .bind(owner, existing.id, ...when.params, owner, existing.id, existing.generation),
        db
          .prepare(
            `UPDATE subscription_bindings SET account_id = ?, status = 'linked', integration = ?,
               source_kind = ?, identity_key = ?, generation = generation + 1, last_status = NULL,
               last_observed_at = NULL, last_received_at = NULL, plan_observed_at = NULL, last_write = ?, updated_at = ?
             WHERE owner = ? AND id = ? AND generation = ? AND ${when.sql}`,
          )
          .bind(
            target.id,
            integration,
            input.sourceKind,
            identityKey,
            crypto.randomUUID(),
            now,
            owner,
            existing.id,
            existing.generation,
            ...when.params,
          ),
      );
    }
    return list;
  };
  return { ok: true, bindingId, accountId: target.id, accountCreated, changes, precondition, statements };
}

export type RecordResult =
  | { ok: true; binding: SubscriptionBinding }
  | {
      ok: false;
      error:
        | 'not_found'
        | 'not_linked'
        | 'generation_mismatch'
        | 'provider_mismatch'
        | 'source_mismatch'
        | 'identity_mismatch'
        | 'skew'
        | 'stale'
        | 'conflict';
    };

/**
 * Store a validated snapshot that `bindingId` submitted at `generation`, in one batch. What it does
 * to the binding's earlier samples follows {@link snapshotReplaces}: `ok` and `unsupported` replace
 * them all, `partial` replaces those of the pools it names, and `unknown` and `error` keep them (they
 * age to stale) and only record the status and the time. It is refused unless the binding is the
 * owner's, linked, still at `generation`, for the same provider, source kind, integration and
 * identity (the snapshot's `accountKey` equals the binding's registered identity, and the linked
 * account's when that account has one), the observation is at most {@link MAX_CLOCK_SKEW_SECONDS}
 * after `receivedAt` (`skew`), and newer than the last one it stored (a retry of the same observation
 * is `stale` and changes nothing). The account's plan follows its newest observation that names one,
 * not the last arrival; `unknown` and `error` never set it and never hold it back. Two reads and one
 * batch of five statements, whatever the snapshot's size.
 */
export async function recordSnapshot(
  db: SqlDatabase,
  owner: string,
  bindingId: string,
  generation: number,
  snapshot: SubscriptionSnapshot,
  receivedAt: number,
  commit: ChangeCommit = plainCommit(db),
): Promise<RecordResult> {
  const binding = await db
    .prepare(
      `SELECT ${BINDING_COLUMNS.split(', ')
        .map((column) => `b.${column}`)
        .join(', ')}, a.identity_key AS account_identity
       FROM subscription_bindings b
       LEFT JOIN subscription_accounts a ON a.owner = b.owner AND a.id = b.account_id
       WHERE b.owner = ? AND b.id = ?`,
    )
    .bind(owner, bindingId)
    .first<BindingRow & { account_identity: string | null }>();
  if (!binding) return { ok: false, error: 'not_found' };
  if (binding.status !== 'linked' || binding.account_id === null) return { ok: false, error: 'not_linked' };
  if (binding.generation !== generation) return { ok: false, error: 'generation_mismatch' };
  if (binding.provider !== snapshot.provider) return { ok: false, error: 'provider_mismatch' };
  if (binding.source_kind !== snapshot.source.kind || binding.integration !== snapshot.source.integration) {
    return { ok: false, error: 'source_mismatch' };
  }
  if (
    snapshot.accountKey !== binding.identity_key ||
    (binding.account_identity !== null &&
      snapshot.accountKey !== null &&
      snapshot.accountKey !== binding.account_identity)
  ) {
    return { ok: false, error: 'identity_mismatch' };
  }
  const observedAt = Date.parse(snapshot.observedAt);
  if (observedAt > receivedAt + MAX_CLOCK_SKEW_SECONDS * 1000) return { ok: false, error: 'skew' };
  if (binding.last_observed_at !== null && observedAt <= binding.last_observed_at) return { ok: false, error: 'stale' };

  const accountId = binding.account_id;
  const replaces = snapshotReplaces(snapshot.status);
  const stored = replaces === 'none' ? [] : snapshot.pools;
  // `unknown` and `error` do not state the plan: they leave it and the time it was observed.
  const plan = replaces === 'none' ? null : snapshot.plan;
  const write = crypto.randomUUID();
  const token = `EXISTS (SELECT 1 FROM subscription_bindings WHERE owner = ? AND id = ? AND last_write = ?)`;
  const pools = JSON.stringify(
    stored.map((pool) => ({ id: newSubscriptionId('sp'), workspace: pool.workspace ?? '', group: pool.group })),
  );
  const windows = JSON.stringify(
    stored.flatMap((pool) =>
      pool.windows.map((window) => ({
        workspace: pool.workspace ?? '',
        group: pool.group,
        kind: window.kind,
        duration: window.durationSeconds ?? 0,
        used: window.usedPercent,
        remaining: window.remainingPercent,
        reset: window.resetAt === null ? null : Date.parse(window.resetAt),
        status: window.status,
      })),
    ),
  );
  const results = await commit(
    [
      // The guard re-checks everything validated above, so a link, unlink or reporter change that
      // lands between the read and this batch leaves the whole batch without effect.
      db
        .prepare(
          `UPDATE subscription_bindings SET last_status = ?, last_observed_at = ?, last_received_at = ?, last_write = ?,
             plan_observed_at = CASE WHEN ? IS NULL THEN plan_observed_at ELSE ? END, updated_at = ?
           WHERE owner = ? AND id = ? AND generation = ? AND status = 'linked' AND account_id = ? AND provider = ?
             AND source_kind = ? AND integration = ? AND identity_key IS ?
             AND (last_observed_at IS NULL OR last_observed_at < ?)`,
        )
        .bind(
          snapshot.status,
          observedAt,
          receivedAt,
          write,
          plan,
          observedAt,
          receivedAt,
          owner,
          bindingId,
          generation,
          accountId,
          snapshot.provider,
          snapshot.source.kind,
          snapshot.source.integration,
          snapshot.accountKey,
          observedAt,
        ),
      // `all` deletes every earlier sample; `named` only those of the pools this snapshot names
      // (`none` names none, so nothing goes).
      db
        .prepare(
          `DELETE FROM subscription_window_samples WHERE owner = ? AND binding_id = ? AND ${token}
             AND (? = 'all' OR pool_id IN (
               SELECT p.id FROM subscription_pools p JOIN json_each(?) AS j
                 ON p.workspace = json_extract(j.value, '$.workspace') AND p.quota_group = json_extract(j.value, '$.group')
               WHERE p.owner = ? AND p.account_id = ?))`,
        )
        .bind(owner, bindingId, owner, bindingId, write, replaces, pools, owner, accountId),
      db
        .prepare(
          `INSERT OR IGNORE INTO subscription_pools (owner, id, account_id, workspace, quota_group, created_at)
           SELECT ?, json_extract(value, '$.id'), ?, json_extract(value, '$.workspace'), json_extract(value, '$.group'), ?
           FROM json_each(?) WHERE ${token}`,
        )
        .bind(owner, accountId, receivedAt, pools, owner, bindingId, write),
      db
        .prepare(
          `INSERT INTO subscription_window_samples (owner, pool_id, binding_id, kind, duration_seconds, used_percent,
             remaining_percent, reset_at, status, source_kind, integration, observed_at, received_at)
           SELECT ?, p.id, ?, json_extract(w.value, '$.kind'), json_extract(w.value, '$.duration'),
             json_extract(w.value, '$.used'), json_extract(w.value, '$.remaining'), json_extract(w.value, '$.reset'),
             json_extract(w.value, '$.status'), ?, ?, ?, ?
           FROM json_each(?) AS w
           JOIN subscription_pools p ON p.owner = ? AND p.account_id = ?
             AND p.workspace = json_extract(w.value, '$.workspace') AND p.quota_group = json_extract(w.value, '$.group')
           WHERE ${token}`,
        )
        .bind(
          owner,
          bindingId,
          snapshot.source.kind,
          snapshot.source.integration,
          observedAt,
          receivedAt,
          windows,
          owner,
          accountId,
          owner,
          bindingId,
          write,
        ),
      // The plan follows the account's newest observation that stated one: an older one that arrives
      // late, from another binding, leaves the plan a newer one set. An `unknown` or `error` observation
      // neither sets the plan nor advances `plan_observed_at`, so it cannot hold one back.
      db
        .prepare(
          `UPDATE subscription_accounts SET plan = COALESCE(?, plan), updated_at = ? WHERE owner = ? AND id = ? AND ${token}
             AND NOT EXISTS (SELECT 1 FROM subscription_bindings WHERE owner = ? AND account_id = ? AND status = 'linked'
               AND plan_observed_at > ?)`,
        )
        .bind(plan, receivedAt, owner, accountId, owner, bindingId, write, owner, accountId, observedAt),
    ],
    {
      detail: { bindingId, accountId, generation, pools: stored.length },
      applied: (batch) => batchChanges(batch[0]) > 0,
    },
  );
  if (batchChanges(results[0]) === 0) return { ok: false, error: 'conflict' };
  const row = await readBindingRow(db, owner, bindingId);
  return row ? { ok: true, binding: bindingOf(row) } : { ok: false, error: 'conflict' };
}

export interface AccountUsage {
  account: SubscriptionAccount;
  pools: UsagePool[];
  /** True when the account held more than {@link MAX_USAGE_ROWS} samples and the oldest were left out. */
  truncated: boolean;
}

interface SampleRow {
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
}

/**
 * The owner's account with its pools merged across every linked binding: a pool several devices
 * report counts once, each window from its newest observation, with provenance and freshness.
 * Reads only stored samples (it never asks a device or provider to refresh). Two queries.
 */
export async function readUsage(
  db: SqlDatabase,
  owner: string,
  accountId: string,
  now: number,
  maxAgeMs: number = DEFAULT_FRESH_SECONDS * 1000,
): Promise<AccountUsage | null> {
  const account = await readAccountRow(db, owner, accountId);
  if (!account) return null;
  const { results } = await db
    .prepare(
      `SELECT p.workspace, p.quota_group, s.binding_id, s.kind, s.duration_seconds, s.used_percent, s.remaining_percent,
         s.reset_at, s.status, s.source_kind, s.integration, s.observed_at, s.received_at
       FROM subscription_pools p
       JOIN subscription_window_samples s ON s.owner = p.owner AND s.pool_id = p.id
       JOIN subscription_bindings b ON b.owner = s.owner AND b.id = s.binding_id
       WHERE p.owner = ? AND p.account_id = ? AND b.account_id = ? AND b.status = 'linked'
       ORDER BY s.observed_at DESC, s.binding_id LIMIT ?`,
    )
    .bind(owner, accountId, accountId, MAX_USAGE_ROWS + 1)
    .all<SampleRow>();
  const truncated = results.length > MAX_USAGE_ROWS;
  const observations: WindowObservation[] = results.slice(0, MAX_USAGE_ROWS).map((row) => ({
    workspace: row.workspace === '' ? null : row.workspace,
    group: row.quota_group,
    window: {
      kind: row.kind,
      durationSeconds: row.duration_seconds === 0 ? null : row.duration_seconds,
      usedPercent: row.used_percent,
      remainingPercent: row.remaining_percent,
      resetAt: isoOrNull(row.reset_at),
      status: row.status,
    },
    provenance: {
      sourceKind: row.source_kind,
      integration: row.integration,
      bindingId: row.binding_id,
      observedAt: iso(row.observed_at),
      receivedAt: iso(row.received_at),
    },
  }));
  return { account: accountOf(account), pools: mergeObservations(observations, now, maxAgeMs), truncated };
}

/**
 * A grant's session key: the authorization-server grant (`grant_id`) of the session the owner
 * approved, or `''` for a token that names none. Grants are bound to client **and** session, so a
 * session revoked at the authorization server never regains access by signing in again.
 */
const sessionKey = (sessionId: string | null | undefined) => sessionId ?? '';

/**
 * Grant `clientId` one kind of access to one of the owner's accounts, for one session of that
 * client (`sessionId`, the token's grant id; none means tokens naming no grant). Granting an access
 * the session already holds returns the existing grant. Null when the account is not the owner's.
 * Records the grant only: enforcing it on reads is the caller's job.
 */
export async function grantAccess(
  db: SqlDatabase,
  owner: string,
  input: { accountId: string; clientId: string; access: GrantAccess; sessionId?: string | null },
  now: number,
  commit: ChangeCommit = plainCommit(db),
): Promise<SubscriptionGrant | null> {
  const clientId = check(input.clientId, CLIENT_ID, 'clientId');
  if (!GRANT_ACCESS.includes(input.access)) throw new SubscriptionStoreInputError('access');
  const id = newSubscriptionId('sg');
  const session = sessionKey(input.sessionId);
  await commit(
    [
      db
        .prepare(
          `INSERT OR IGNORE INTO subscription_grants (owner, id, account_id, client_id, session_id, access, created_at,
             revoked_at)
           SELECT ?, ?, ?, ?, ?, ?, ?, NULL
           WHERE EXISTS (SELECT 1 FROM subscription_accounts WHERE owner = ? AND id = ?)`,
        )
        .bind(owner, id, input.accountId, clientId, session, input.access, now, owner, input.accountId),
    ],
    {
      detail: { grantId: id, accountId: input.accountId, access: input.access },
      guard: { sql: 'EXISTS (SELECT 1 FROM subscription_grants WHERE owner = ? AND id = ?)', params: [owner, id] },
      applied: (batch) => batchChanges(batch[0]) > 0,
    },
  );
  const row = await db
    .prepare(
      `SELECT ${GRANT_COLUMNS} FROM subscription_grants
       WHERE owner = ? AND account_id = ? AND client_id = ? AND session_id = ? AND access = ? AND revoked_at IS NULL`,
    )
    .bind(owner, input.accountId, clientId, session, input.access)
    .first<GrantRow>();
  return row ? grantOf(row) : null;
}

/** Revoke one of the owner's active grants. False when there was none (or it is another owner's). */
export async function revokeGrant(
  db: SqlDatabase,
  owner: string,
  grantId: string,
  now: number,
  commit: ChangeCommit = plainCommit(db),
): Promise<boolean> {
  const [result] = await commit(
    [
      db
        .prepare('UPDATE subscription_grants SET revoked_at = ? WHERE owner = ? AND id = ? AND revoked_at IS NULL')
        .bind(now, owner, grantId),
    ],
    {
      detail: { grantId },
      // Evidence first, written only while the grant is still active: the revocation that follows
      // in the same batch is then exactly the change it records.
      guard: {
        sql: 'EXISTS (SELECT 1 FROM subscription_grants WHERE owner = ? AND id = ? AND revoked_at IS NULL)',
        params: [owner, grantId],
      },
      before: true,
      applied: (batch) => batchChanges(batch[0]) > 0,
    },
  );
  return batchChanges(result) > 0;
}

/** A page of the owner's active grants, all or those of one account, oldest first. One query. */
export async function listGrants(
  db: SqlDatabase,
  owner: string,
  options: { accountId?: string; limit?: number; offset?: number } = {},
): Promise<Page<SubscriptionGrant>> {
  const { limit, offset } = bounds(options);
  const accountId = options.accountId ?? null;
  const { results } = await db
    .prepare(
      `SELECT ${GRANT_COLUMNS} FROM subscription_grants
       WHERE owner = ? AND revoked_at IS NULL AND (? IS NULL OR account_id = ?)
       ORDER BY created_at, id LIMIT ? OFFSET ?`,
    )
    .bind(owner, accountId, accountId, limit + 1, offset)
    .all<GrantRow>();
  return page(results.map(grantOf), limit, offset);
}

/** One of the owner's active grants, or null (revoked, missing or another owner's). One query. */
export async function getActiveGrant(
  db: SqlDatabase,
  owner: string,
  grantId: string,
): Promise<SubscriptionGrant | null> {
  const row = await db
    .prepare(`SELECT ${GRANT_COLUMNS} FROM subscription_grants WHERE owner = ? AND id = ? AND revoked_at IS NULL`)
    .bind(owner, grantId)
    .first<GrantRow>();
  return row ? grantOf(row) : null;
}

/**
 * Whether `clientId`, in session `sessionId`, holds an active `access` grant on one of the owner's
 * accounts. The account must still exist, so a grant left behind by anything never answers yes for
 * a missing account. One query.
 */
export async function hasActiveGrant(
  db: SqlDatabase,
  owner: string,
  input: { accountId: string; clientId: string; sessionId?: string | null; access: GrantAccess },
): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT 1 AS granted FROM subscription_grants g
       JOIN subscription_accounts a ON a.owner = g.owner AND a.id = g.account_id
       WHERE g.owner = ? AND g.account_id = ? AND g.client_id = ? AND g.session_id = ? AND g.access = ?
         AND g.revoked_at IS NULL`,
    )
    .bind(owner, input.accountId, input.clientId, sessionKey(input.sessionId), input.access)
    .first<{ granted: number }>();
  return row !== null;
}

/**
 * A page of the owner's accounts that `clientId`, in session `sessionId`, holds an active `access`
 * grant on, oldest first. Accounts without one are left out entirely, so the page says nothing
 * about them. One query.
 */
export async function listGrantedAccounts(
  db: SqlDatabase,
  owner: string,
  input: { clientId: string; sessionId?: string | null; access: GrantAccess; limit?: number; offset?: number },
): Promise<Page<SubscriptionAccount>> {
  const { limit, offset } = bounds(input);
  const { results } = await db
    .prepare(
      `SELECT ${ACCOUNT_COLUMNS.split(', ')
        .map((column) => `a.${column}`)
        .join(', ')}
       FROM subscription_accounts a
       JOIN subscription_grants g ON g.owner = a.owner AND g.account_id = a.id
       WHERE a.owner = ? AND g.client_id = ? AND g.session_id = ? AND g.access = ? AND g.revoked_at IS NULL
       ORDER BY a.created_at, a.id LIMIT ? OFFSET ?`,
    )
    .bind(owner, input.clientId, sessionKey(input.sessionId), input.access, limit + 1, offset)
    .all<AccountRow>();
  return page(results.map(accountOf), limit, offset);
}

/**
 * Revoke every active grant the owner gave `clientId`, on every account and in every session, and
 * its device execution grants in the same batch: the client loses all subscription access at once.
 * Other clients' grants stay. Returns how many access grants were revoked.
 */
export async function revokeClientGrants(
  db: SqlDatabase,
  owner: string,
  clientId: string,
  now: number,
  commit: ChangeCommit = plainCommit(db),
): Promise<number> {
  const client = check(clientId, CLIENT_ID, 'clientId');
  const [result] = await commit(
    [
      db
        .prepare(
          'UPDATE subscription_grants SET revoked_at = ? WHERE owner = ? AND client_id = ? AND revoked_at IS NULL',
        )
        .bind(now, owner, client),
      db
        .prepare(
          `UPDATE subscription_execution_grants SET revoked_at = ?
           WHERE owner = ? AND client_id = ? AND revoked_at IS NULL`,
        )
        .bind(now, owner, client),
    ],
    {
      detail: { clientId: client },
      guard: {
        sql: `EXISTS (SELECT 1 FROM subscription_grants WHERE owner = ? AND client_id = ? AND revoked_at IS NULL)
          OR EXISTS (SELECT 1 FROM subscription_execution_grants WHERE owner = ? AND client_id = ? AND revoked_at IS NULL)`,
        params: [owner, client, owner, client],
      },
      before: true,
      applied: (batch) => batchChanges(batch[0]) > 0 || batchChanges(batch[1]) > 0,
    },
  );
  return batchChanges(result);
}

/**
 * Delete one of the owner's accounts in one batch: every binding linked to it is unlinked (its
 * generation grows, so a late write is refused, and it stays unlinked until the owner links it
 * again), its window samples and pools go, every grant on it, device execution grants included, is
 * revoked (the rows stay with their revocation time), pending consent intents that name it are
 * denied, its quota history, alerts and owner-entered cost are deleted, and every gateway-managed
 * credential stored for it is deleted with its sealed key, its `gw-` binding and that binding's
 * samples, whether or not the binding is still linked (ADR 0029: removing the last managed
 * credential binding removes the reference). False when the account is not the owner's. Thirteen
 * statements, a constant number of bound values.
 */
export async function deleteAccount(
  db: SqlDatabase,
  owner: string,
  accountId: string,
  now: number,
  commit: ChangeCommit = plainCommit(db),
): Promise<boolean> {
  const removeAccount = db
    .prepare('DELETE FROM subscription_accounts WHERE owner = ? AND id = ?')
    .bind(owner, accountId);
  const statements = [
    // First, while the credential rows still name their bindings: the gateway-managed sources
    // stored for the account, linked or not, with their own `gw-` bindings and those bindings'
    // samples, so no binding is left behind without a writer.
    db
      .prepare(
        `DELETE FROM subscription_window_samples WHERE owner = ? AND binding_id IN (
           SELECT c.binding_id FROM subscription_gateway_credentials c WHERE c.owner = ? AND c.account_id = ?)`,
      )
      .bind(owner, owner, accountId),
    db
      .prepare(
        `DELETE FROM subscription_bindings WHERE owner = ? AND source_kind = 'gateway' AND id IN (
           SELECT c.binding_id FROM subscription_gateway_credentials c WHERE c.owner = ? AND c.account_id = ?)`,
      )
      .bind(owner, owner, accountId),
    db
      .prepare('DELETE FROM subscription_gateway_credentials WHERE owner = ? AND account_id = ?')
      .bind(owner, accountId),
    db
      .prepare(
        `DELETE FROM subscription_window_samples WHERE owner = ? AND pool_id IN (
           SELECT p.id FROM subscription_pools p WHERE p.owner = ? AND p.account_id = ?)`,
      )
      .bind(owner, owner, accountId),
    db.prepare('DELETE FROM subscription_pools WHERE owner = ? AND account_id = ?').bind(owner, accountId),
    db
      .prepare(
        `UPDATE subscription_bindings SET account_id = NULL, status = 'unlinked', generation = generation + 1,
           last_status = NULL, last_observed_at = NULL, last_received_at = NULL, plan_observed_at = NULL,
           last_write = NULL, updated_at = ?
         WHERE owner = ? AND account_id = ?`,
      )
      .bind(now, owner, accountId),
    db
      .prepare(
        'UPDATE subscription_grants SET revoked_at = ? WHERE owner = ? AND account_id = ? AND revoked_at IS NULL',
      )
      .bind(now, owner, accountId),
    db
      .prepare(
        `UPDATE subscription_execution_grants SET revoked_at = ?
         WHERE owner = ? AND account_id = ? AND revoked_at IS NULL`,
      )
      .bind(now, owner, accountId),
    db
      .prepare(
        `UPDATE subscription_intents SET status = 'denied', decided_at = ?
         WHERE owner = ? AND account_id = ? AND status = 'pending'`,
      )
      .bind(now, owner, accountId),
    removeAccount,
    // The account's quota history, alerts and owner-entered cost go with it.
    db.prepare('DELETE FROM subscription_history_samples WHERE owner = ? AND account_id = ?').bind(owner, accountId),
    db.prepare('DELETE FROM subscription_alerts WHERE owner = ? AND account_id = ?').bind(owner, accountId),
    db.prepare('DELETE FROM subscription_costs WHERE owner = ? AND account_id = ?').bind(owner, accountId),
  ];
  // The account's own DELETE says whether anything was deleted, wherever it sits in the batch.
  const accountDeleted = statements.indexOf(removeAccount);
  const results = await commit(statements, {
    detail: { accountId },
    // Evidence first, written only while the account exists: the deletion that follows in the same
    // batch is then exactly the change it records.
    guard: {
      sql: 'EXISTS (SELECT 1 FROM subscription_accounts WHERE owner = ? AND id = ?)',
      params: [owner, accountId],
    },
    before: true,
    applied: (batch) => batchChanges(batch[accountDeleted]) > 0,
  });
  return batchChanges(results[accountDeleted]) > 0;
}

/**
 * The owner's active grants to `clientId` in session `sessionId` on one account, oldest first (at
 * most one per access). One query.
 */
export async function listClientGrants(
  db: SqlDatabase,
  owner: string,
  input: { accountId: string; clientId: string; sessionId?: string | null },
): Promise<SubscriptionGrant[]> {
  const { results } = await db
    .prepare(
      `SELECT ${GRANT_COLUMNS} FROM subscription_grants
       WHERE owner = ? AND account_id = ? AND client_id = ? AND session_id = ? AND revoked_at IS NULL
       ORDER BY created_at, id`,
    )
    .bind(owner, input.accountId, input.clientId, sessionKey(input.sessionId))
    .all<GrantRow>();
  return results.map(grantOf);
}
