import { durableCommit } from '../audit/audit.js';
import type { Principal } from '../auth/principal.js';
import { batchChanges, type SqlDatabase } from '../store/sql.js';
import type { CredentialVault, EncryptedCredential } from '../upstream/credential-vault.js';
import {
  OPENCODE_GO_INTEGRATION,
  OPENCODE_GO_KEY,
  OPENCODE_GO_PROVIDER,
  type OpenCodeGoFailure,
  openCodeGoErrorSnapshot,
  readOpenCodeGoUsage,
} from './opencode-go.js';
import type { SubscriptionSnapshot } from './snapshot.js';
import {
  type Denial,
  deciderGate,
  deny,
  note,
  refuse,
  type SubscriptionAccessContext,
  type SubscriptionAccessError,
} from './subscription-access.js';
import {
  GATEWAY_DEVICE_ID_PREFIX,
  getAccount,
  getBinding,
  linkBinding,
  MAX_PAGE,
  newSubscriptionId,
  type Page,
  recordSnapshot,
  registerBinding,
  renewBinding,
} from './subscription-store.js';

/**
 * The gateway-managed subscription source (#79, [ADR 0029](../../../../docs/adr/0029-gateway-managed-opencode-go.md)):
 * the owner's OpenCode Go API key, sealed at rest with the data keyring and bound to the owner and
 * the row's own id, so a sealed key opens only for that owner and that row. Its readings are
 * recorded through the ordinary `subscriptions/v1` store under a binding of source kind `gateway`,
 * so they merge with device readings by the rules of ADR 0027.
 *
 * - Only the owner's trusted decision surface (the console's decider gate) creates, rotates,
 *   refreshes, lists or deletes one. No agent, device or granted client reaches it.
 * - Creating and rotating need `SUBSCRIPTIONS_OPENCODE_GO_GATEWAY_ENABLED` and check the key
 *   against the fixed usage endpoint first; a refused key is never stored.
 * - The provider is contacted only on the owner's request (create, rotate, refresh), never on the
 *   scheduled path, at most once per {@link GATEWAY_REFRESH_INTERVAL_SECONDS} per source.
 * - Deleting wipes the sealed key in its first statement, then removes the binding, its readings and
 *   the row; when that cleanup fails the row stays `deleting` (holding no key) and deleting again
 *   finishes it. OpenCode documents no API to revoke a key, so the person revokes it in the
 *   OpenCode console; the answer says so.
 * - The key never appears in a response, an audit record, a log line or an error: records carry
 *   ids, reasons and HTTP statuses only.
 */

/** Most gateway sources one owner may hold. */
export const MAX_GATEWAY_SOURCES_PER_OWNER = 10;
/** Least time between two provider reads of one source, in seconds. */
export const GATEWAY_REFRESH_INTERVAL_SECONDS = 60;
/** The keyring purpose the sealed key is bound to, besides the owner and the row id. */
const SEAL_PURPOSE = 'subscription-gateway-credential';
/** The device id of a source's binding: fixed per source, under a prefix no device may use. */
export const gatewayBindingDeviceId = (sourceId: string) => `${GATEWAY_DEVICE_ID_PREFIX}${sourceId}`;

export const GATEWAY_SOURCE_PROVIDERS = [OPENCODE_GO_PROVIDER] as const;
export type GatewaySourceProvider = (typeof GATEWAY_SOURCE_PROVIDERS)[number];

/** The last provider read's outcome: `ok`, a provider failure, or why the reading was not stored. */
export const GATEWAY_READ_RESULTS = [
  'ok',
  'credential_rejected',
  'no_subscription',
  'redirect_refused',
  'provider_rate_limited',
  'provider_unavailable',
  'not_linked',
  'conflict',
] as const;
export type GatewayReadResult = (typeof GATEWAY_READ_RESULTS)[number];

export type GatewaySourceError =
  | SubscriptionAccessError
  | 'gateway_source_disabled'
  | 'limit_reached'
  | 'source_exists'
  | 'rate_limited'
  | 'cleanup_incomplete'
  | OpenCodeGoFailure;

export type GatewaySourceResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      error: GatewaySourceError;
      scopes?: string[];
      field?: string;
      retryAfterSeconds?: number;
    };

export interface GatewaySourceContext {
  access: SubscriptionAccessContext;
  vault: CredentialVault;
  /** `SUBSCRIPTIONS_OPENCODE_GO_GATEWAY_ENABLED`: creating, rotating and refreshing. */
  enabled: boolean;
  /** The guarded provider fetch; absent while the feature is off. */
  fetch: typeof fetch | undefined;
}

export interface GatewaySourceView {
  id: string;
  provider: GatewaySourceProvider;
  bindingId: string;
  /**
   * The account the key was stored for. It stays the source's account when its binding is
   * unlinked, so the source stays listed for it and can always be deleted.
   */
  accountId: string;
  /** `linked` while readings are recorded for `accountId`; anything else and a refresh answers `device_not_linked`. */
  bindingStatus: 'pending' | 'linked' | 'unlinked' | null;
  /** `deleting`: the key is already wiped and its cleanup did not finish; delete again. */
  state: 'active' | 'deleting';
  lastRefreshAt: string | null;
  lastResult: GatewayReadResult | null;
  createdAt: string;
  rotatedAt: string | null;
  updatedAt: string;
}

export interface GatewayReadOutcome {
  source: GatewaySourceView;
  /** `ok` when a reading was stored, else why not. */
  result: GatewayReadResult;
}

interface SourceRow {
  id: string;
  provider: GatewaySourceProvider;
  binding_id: string;
  state: 'active' | 'deleting';
  key_id: string | null;
  iv: string | null;
  ciphertext: string | null;
  last_refresh_at: number | null;
  last_result: GatewayReadResult | null;
  created_at: number;
  rotated_at: number | null;
  updated_at: number;
  account_id: string;
  binding_account_id: string | null;
  binding_status: 'pending' | 'linked' | 'unlinked' | null;
}

const COLUMNS = `c.id, c.provider, c.account_id, c.binding_id, c.state, c.key_id, c.iv, c.ciphertext,
  c.last_refresh_at, c.last_result, c.created_at, c.rotated_at, c.updated_at, b.account_id AS binding_account_id,
  b.status AS binding_status`;
const FROM = `subscription_gateway_credentials c
  LEFT JOIN subscription_bindings b ON b.owner = c.owner AND b.id = c.binding_id`;

/**
 * The binding's status as the source sees it: a binding the owner moved to another account reports
 * nothing for the source's own account, so it counts as unlinked.
 */
function bindingStatusOf(row: SourceRow): SourceRow['binding_status'] {
  return row.binding_status === 'linked' && row.binding_account_id !== row.account_id ? 'unlinked' : row.binding_status;
}

const iso = (ms: number) => new Date(ms).toISOString();
const isoOrNull = (ms: number | null) => (ms === null ? null : iso(ms));

function viewOf(row: SourceRow): GatewaySourceView {
  return {
    id: row.id,
    provider: row.provider,
    bindingId: row.binding_id,
    accountId: row.account_id,
    bindingStatus: bindingStatusOf(row),
    state: row.state,
    lastRefreshAt: isoOrNull(row.last_refresh_at),
    lastResult: row.last_result,
    createdAt: iso(row.created_at),
    rotatedAt: isoOrNull(row.rotated_at),
    updatedAt: iso(row.updated_at),
  };
}

async function readRow(db: SqlDatabase, owner: string, id: string): Promise<SourceRow | null> {
  return db.prepare(`SELECT ${COLUMNS} FROM ${FROM} WHERE c.owner = ? AND c.id = ?`).bind(owner, id).first<SourceRow>();
}

function envelopeOf(row: SourceRow): EncryptedCredential | null {
  return row.key_id && row.iv && row.ciphertext ? { keyId: row.key_id, iv: row.iv, ciphertext: row.ciphertext } : null;
}

const action = (name: string) => `gateway_source.${name}`;
const sealBinding = (owner: string, id: string) => ({ owner, connectionId: id });

/** The decider gate, then the feature flag for changes that reach the provider. */
function gateOf(ctx: GatewaySourceContext, principal: Principal | undefined, needsProvider: boolean): Denial | null {
  const denied = deciderGate(ctx.access, principal);
  if (denied) return denied;
  if (needsProvider && (!ctx.enabled || !ctx.fetch)) return deny('disabled');
  return null;
}

/** A gate refusal: `disabled` while subscriptions are on means this feature's own flag is off. */
async function refused<T>(
  ctx: GatewaySourceContext,
  principal: Principal | undefined,
  name: string,
  denial: Denial,
  target?: string,
): Promise<GatewaySourceResult<T>> {
  if (denial.error === 'disabled' && ctx.access.enabled) return { ok: false, error: 'gateway_source_disabled' };
  return refuse<T>(ctx.access, principal, action(name), denial, target);
}

/** A refusal of this module's own, recorded best effort with its reason and the provider's status. */
async function failed<T>(
  ctx: GatewaySourceContext,
  principal: Principal,
  name: string,
  error: GatewaySourceError,
  target: string | undefined,
  extra: { status?: number | null; retryAfterSeconds?: number } = {},
): Promise<GatewaySourceResult<T>> {
  await note(ctx.access, principal, action(name), 'denied', target, {
    reason: error,
    ...(extra.status ? { status: extra.status } : {}),
  });
  return {
    ok: false,
    error,
    ...(extra.retryAfterSeconds !== undefined ? { retryAfterSeconds: extra.retryAfterSeconds } : {}),
  };
}

/** The owner's gateway sources, oldest first, without any key material. One query. */
export async function listGatewaySources(
  ctx: GatewaySourceContext,
  principal: Principal | undefined,
  page: { limit?: number; offset?: number } = {},
): Promise<GatewaySourceResult<Page<GatewaySourceView>>> {
  const denied = gateOf(ctx, principal, false);
  if (denied || !principal) return refused(ctx, principal, 'list', denied ?? deny('principal_not_allowed'));
  const limit = Math.min(Math.max(page.limit ?? 50, 1), MAX_PAGE);
  const offset = Math.max(page.offset ?? 0, 0);
  const { results } = await ctx.access.db
    .prepare(`SELECT ${COLUMNS} FROM ${FROM} WHERE c.owner = ? ORDER BY c.created_at, c.id LIMIT ? OFFSET ?`)
    .bind(principal.subject, limit + 1, offset)
    .all<SourceRow>();
  return {
    ok: true,
    value: { items: results.slice(0, limit).map(viewOf), nextOffset: results.length > limit ? offset + limit : null },
  };
}

export interface NewGatewaySource {
  provider: GatewaySourceProvider;
  /** One of the owner's accounts of `provider`; the source's readings are recorded for it. */
  accountId: string;
  apiKey: string;
}

/**
 * The owner stores a provider key for one of their accounts: the key is checked against the fixed
 * usage endpoint first (a refused key is never stored), sealed, and its first reading recorded. A
 * half-finished deletion of the account's source (`deleting`) is finished first; when that cleanup
 * fails again the answer is `cleanup_incomplete` and nothing else happens.
 */
export async function createGatewaySource(
  ctx: GatewaySourceContext,
  principal: Principal | undefined,
  input: NewGatewaySource,
): Promise<GatewaySourceResult<GatewayReadOutcome>> {
  const name = 'create';
  const denied = gateOf(ctx, principal, true);
  if (denied || !principal || !ctx.fetch) {
    return refused(ctx, principal, name, denied ?? deny('principal_not_allowed'), input.accountId);
  }
  const { db } = ctx.access;
  const owner = principal.subject;
  if (input.provider !== OPENCODE_GO_PROVIDER) {
    return refuse(ctx.access, principal, action(name), deny('invalid_request', { field: 'provider' }));
  }
  if (!OPENCODE_GO_KEY.test(input.apiKey)) {
    return refuse(ctx.access, principal, action(name), deny('invalid_request', { field: 'apiKey' }));
  }
  const account = await getAccount(db, owner, input.accountId);
  if (!account) return refuse(ctx.access, principal, action(name), deny('not_found'), input.accountId);
  if (account.provider !== input.provider) {
    return refuse(ctx.access, principal, action(name), deny('provider_mismatch'), input.accountId);
  }
  // A deletion of this account's source that did not finish is finished first: the owner already
  // asked for it, and its key-less row would otherwise hold the account (`source_exists`).
  const pending = await db
    .prepare(
      `SELECT id, binding_id FROM subscription_gateway_credentials
       WHERE owner = ? AND account_id = ? AND state = 'deleting'`,
    )
    .bind(owner, input.accountId)
    .first<{ id: string; binding_id: string }>();
  if (pending) {
    try {
      await finishDeletion(db, owner, pending.id, pending.binding_id);
    } catch {
      return failed(ctx, principal, name, 'cleanup_incomplete', input.accountId);
    }
  }
  // Counted on the credential rows themselves, so a source whose binding was unlinked still counts.
  const held = await db
    .prepare(
      `SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN account_id = ? THEN 1 ELSE 0 END), 0) AS here
       FROM subscription_gateway_credentials WHERE owner = ?`,
    )
    .bind(input.accountId, owner)
    .first<{ total: number; here: number }>();
  if (Number(held?.here ?? 0) > 0) return failed(ctx, principal, name, 'source_exists', input.accountId);
  if (Number(held?.total ?? 0) >= MAX_GATEWAY_SOURCES_PER_OWNER) {
    return failed(ctx, principal, name, 'limit_reached', input.accountId);
  }

  const reading = await readOpenCodeGoUsage(ctx.fetch, input.apiKey, ctx.access.now);
  if (!reading.ok) return failed(ctx, principal, name, reading.reason, input.accountId, { status: reading.status });

  const now = ctx.access.now();
  const id = newSubscriptionId('sc');
  const sealed = await ctx.vault.sealData({ apiKey: input.apiKey }, sealBinding(owner, id), SEAL_PURPOSE);
  // The binding first, then the key: a failure in between leaves a binding with no writer, never a
  // stored key the owner was told was not stored.
  const registered = await registerBinding(
    db,
    owner,
    {
      deviceId: gatewayBindingDeviceId(id),
      provider: input.provider,
      integration: OPENCODE_GO_INTEGRATION,
      sourceKind: 'gateway',
      identityKey: null,
    },
    now,
  );
  const linked = await linkBinding(db, owner, registered.id, input.accountId, now, {
    commit: durableCommit(db, ctx.access.audit, principal, {
      action: 'gateway.subscription.binding.link',
      outcome: 'success',
      target: registered.id,
    }),
  });
  if (!linked.ok) return refuse(ctx.access, principal, action(name), deny(linked.error), input.accountId);
  // Insert-if-absent on the unique (owner, account_id) index: of two creates for one account that
  // both passed the count above, one stores its key and the other removes its own binding again.
  const inserted = await durableCommit(db, ctx.access.audit, principal, {
    action: `gateway.subscription.${action(name)}`,
    outcome: 'success',
    target: id,
    detail: { provider: input.provider, accountId: input.accountId, bindingId: registered.id },
  })(
    [
      db
        .prepare(
          `INSERT INTO subscription_gateway_credentials (owner, id, provider, account_id, binding_id, state, key_id, iv,
             ciphertext, last_refresh_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
        )
        .bind(
          owner,
          id,
          input.provider,
          input.accountId,
          registered.id,
          sealed.keyId,
          sealed.iv,
          sealed.ciphertext,
          now,
          now,
          now,
        ),
    ],
    { applied: (batch) => batchChanges(batch[0]) > 0 },
  );
  if (batchChanges(inserted[0]) === 0) {
    await removeBinding(db, owner, id, registered.id);
    return failed(ctx, principal, name, 'source_exists', input.accountId);
  }
  const result = await storeReading(
    ctx,
    owner,
    id,
    linked.binding.id,
    linked.binding.generation,
    reading.snapshot,
    now,
  );
  const row = await readRow(db, owner, id);
  if (!row) return { ok: false, error: 'conflict' };
  return { ok: true, value: { source: viewOf(row), result } };
}

/**
 * Record a reading for the source's binding at `generation` and keep its outcome on the row (with
 * the key sealed again under the current keyring key, when it was not). A reading the store refuses
 * (the binding unlinked, deleted or renewed meanwhile) changes no figure.
 *
 * With `opened`, the envelope the reading's key came from, the row changes only while it still
 * holds that envelope (compare-and-swap): a rotation that committed during the provider call keeps
 * its new key and its own outcome, and a re-seal of the old key can never put the old key back.
 */
async function storeReading(
  ctx: GatewaySourceContext,
  owner: string,
  id: string,
  bindingId: string,
  generation: number,
  snapshot: SubscriptionSnapshot,
  now: number,
  readResult: GatewayReadResult = 'ok',
  key: { opened?: EncryptedCredential; resealed?: EncryptedCredential | undefined } = {},
): Promise<GatewayReadResult> {
  const { db } = ctx.access;
  const recorded = await recordSnapshot(db, owner, bindingId, generation, snapshot, now);
  let result = readResult;
  if (!recorded.ok && readResult === 'ok') {
    result = recorded.error === 'not_linked' || recorded.error === 'not_found' ? 'not_linked' : 'conflict';
  }
  await setLastResult(db, owner, id, result, now, key);
  return result;
}

/** Keep a read's outcome on the row (and a re-sealed key), only while it holds `key.opened` when given. */
async function setLastResult(
  db: SqlDatabase,
  owner: string,
  id: string,
  result: GatewayReadResult,
  now: number,
  key: { opened?: EncryptedCredential; resealed?: EncryptedCredential | undefined } = {},
): Promise<void> {
  const { opened, resealed } = key;
  const rekey = resealed ? ', key_id = ?, iv = ?, ciphertext = ?' : '';
  const same = opened ? ' AND key_id = ? AND iv = ? AND ciphertext = ?' : '';
  await db
    .prepare(
      `UPDATE subscription_gateway_credentials SET last_result = ?, updated_at = ?${rekey}
       WHERE owner = ? AND id = ? AND state = 'active'${same}`,
    )
    .bind(
      result,
      now,
      ...(resealed ? [resealed.keyId, resealed.iv, resealed.ciphertext] : []),
      owner,
      id,
      ...(opened ? [opened.keyId, opened.iv, opened.ciphertext] : []),
    )
    .run();
}

/**
 * The owner replaces a source's key: the new key is checked first (a refused one changes nothing),
 * sealed in place of the old one, and the binding starts a new generation, so the old key's readings
 * go and a reading still in flight with it is refused.
 */
export async function rotateGatewaySource(
  ctx: GatewaySourceContext,
  principal: Principal | undefined,
  id: string,
  apiKey: string,
): Promise<GatewaySourceResult<GatewayReadOutcome>> {
  const name = 'rotate';
  const denied = gateOf(ctx, principal, true);
  if (denied || !principal || !ctx.fetch) {
    return refused(ctx, principal, name, denied ?? deny('principal_not_allowed'), id);
  }
  const { db } = ctx.access;
  const owner = principal.subject;
  if (!OPENCODE_GO_KEY.test(apiKey)) {
    return refuse(ctx.access, principal, action(name), deny('invalid_request', { field: 'apiKey' }), id);
  }
  const row = await readRow(db, owner, id);
  if (row?.state !== 'active') return refuse(ctx.access, principal, action(name), deny('not_found'), id);

  const reading = await readOpenCodeGoUsage(ctx.fetch, apiKey, ctx.access.now);
  if (!reading.ok) return failed(ctx, principal, name, reading.reason, id, { status: reading.status });

  const now = ctx.access.now();
  const sealed = await ctx.vault.sealData({ apiKey }, sealBinding(owner, id), SEAL_PURPOSE);
  const results = await durableCommit(db, ctx.access.audit, principal, {
    action: `gateway.subscription.${action(name)}`,
    outcome: 'success',
    target: id,
    detail: { provider: row.provider, bindingId: row.binding_id },
  })(
    [
      db
        .prepare(
          `UPDATE subscription_gateway_credentials SET key_id = ?, iv = ?, ciphertext = ?, rotated_at = ?,
             last_refresh_at = ?, updated_at = ? WHERE owner = ? AND id = ? AND state = 'active'`,
        )
        .bind(sealed.keyId, sealed.iv, sealed.ciphertext, now, now, now, owner, id),
    ],
    { applied: (batch) => batchChanges(batch[0]) > 0 },
  );
  if (batchChanges(results[0]) === 0) return refuse(ctx.access, principal, action(name), deny('not_found'), id);
  // After the key changed: a reading taken with the old key, still in flight, is refused from here.
  const renewed = await renewBinding(db, owner, row.binding_id, now);
  let result: GatewayReadResult = 'conflict';
  if (renewed && renewed.status === 'linked' && renewed.accountId === row.account_id) {
    result = await storeReading(ctx, owner, id, renewed.id, renewed.generation, reading.snapshot, now);
  } else if (renewed) {
    result = 'not_linked';
    await setLastResult(db, owner, id, result, now);
  }
  const updated = await readRow(db, owner, id);
  if (!updated) return { ok: false, error: 'conflict' };
  return { ok: true, value: { source: viewOf(updated), result } };
}

/**
 * The owner asks for a new reading now: at most once per {@link GATEWAY_REFRESH_INTERVAL_SECONDS}
 * per source (`rate_limited` with `retryAfterSeconds` otherwise). A provider failure is stored as an
 * `error` report, which keeps the last good figures (ADR 0027 item 7), and answered as that failure.
 */
export async function refreshGatewaySource(
  ctx: GatewaySourceContext,
  principal: Principal | undefined,
  id: string,
): Promise<GatewaySourceResult<GatewayReadOutcome>> {
  const name = 'refresh';
  const denied = gateOf(ctx, principal, true);
  if (denied || !principal || !ctx.fetch) {
    return refused(ctx, principal, name, denied ?? deny('principal_not_allowed'), id);
  }
  const { db } = ctx.access;
  const owner = principal.subject;
  const row = await readRow(db, owner, id);
  const envelope = row && row.state === 'active' ? envelopeOf(row) : null;
  if (!row || !envelope) return refuse(ctx.access, principal, action(name), deny('not_found'), id);

  const now = ctx.access.now();
  const interval = GATEWAY_REFRESH_INTERVAL_SECONDS * 1000;
  const claimed = await db
    .prepare(
      `UPDATE subscription_gateway_credentials SET last_refresh_at = ?
       WHERE owner = ? AND id = ? AND state = 'active' AND (last_refresh_at IS NULL OR last_refresh_at <= ?)`,
    )
    .bind(now, owner, id, now - interval)
    .run();
  if (claimed.meta.changes === 0) {
    const wait = Math.max(1, Math.ceil(((row.last_refresh_at ?? now) + interval - now) / 1000));
    return failed(ctx, principal, name, 'rate_limited', id, { retryAfterSeconds: wait });
  }
  const binding = await getBinding(db, owner, row.binding_id);
  // Readings are recorded only for the account the key was stored for.
  if (binding?.status !== 'linked' || binding.accountId !== row.account_id) {
    await setLastResult(db, owner, id, 'not_linked', now, { opened: envelope });
    return failed(ctx, principal, name, 'device_not_linked', id);
  }

  let apiKey: string;
  try {
    const opened = (await ctx.vault.openData(envelope, sealBinding(owner, id), SEAL_PURPOSE)) as { apiKey?: unknown };
    if (typeof opened?.apiKey !== 'string') throw new Error('sealed source holds no key');
    apiKey = opened.apiKey;
  } catch {
    // A key that no longer opens (the keyring lost its key) is the operator's to fix; it names
    // nothing. The row says so, so the console no longer shows the previous outcome.
    await setLastResult(db, owner, id, 'provider_unavailable', now, { opened: envelope });
    return failed(ctx, principal, name, 'provider_unavailable', id);
  }
  const resealed = ctx.vault.needsRotation(envelope)
    ? await ctx.vault.sealData({ apiKey }, sealBinding(owner, id), SEAL_PURPOSE)
    : undefined;
  const reading = await readOpenCodeGoUsage(ctx.fetch, apiKey, ctx.access.now);
  const observed = ctx.access.now();
  const result = await storeReading(
    ctx,
    owner,
    id,
    binding.id,
    binding.generation,
    reading.ok ? reading.snapshot : openCodeGoErrorSnapshot(observed),
    observed,
    reading.ok ? 'ok' : reading.reason,
    { opened: envelope, resealed },
  );
  if (!reading.ok) return failed(ctx, principal, name, reading.reason, id, { status: reading.status });
  await note(ctx.access, principal, action(name), result === 'ok' ? 'allowed' : 'denied', id, { result });
  const updated = await readRow(db, owner, id);
  if (!updated) return refuse(ctx.access, principal, action(name), deny('not_found'), id);
  return { ok: true, value: { source: viewOf(updated), result } };
}

export interface GatewaySourceDeletion {
  deleted: true;
  /** OpenCode documents no key revocation API: the person revokes the key in the OpenCode console. */
  providerRevoked: false;
}

/**
 * The owner deletes a source. The first batch wipes the sealed key (with its durable audit record);
 * the second removes the binding, its readings and the row. When the second fails the row stays
 * `deleting`, holding no key, and `cleanup_incomplete` says so; deleting again finishes it. Works
 * whether or not the feature flag is on, so an owner can always remove a stored key.
 */
export async function deleteGatewaySource(
  ctx: GatewaySourceContext,
  principal: Principal | undefined,
  id: string,
): Promise<GatewaySourceResult<GatewaySourceDeletion>> {
  const name = 'delete';
  const denied = gateOf(ctx, principal, false);
  if (denied || !principal) return refused(ctx, principal, name, denied ?? deny('principal_not_allowed'), id);
  const { db } = ctx.access;
  const owner = principal.subject;
  const row = await readRow(db, owner, id);
  if (!row) return refuse(ctx.access, principal, action(name), deny('not_found'), id);
  if (row.state === 'active') {
    await durableCommit(db, ctx.access.audit, principal, {
      action: `gateway.subscription.${action(name)}`,
      outcome: 'success',
      target: id,
      detail: { provider: row.provider, bindingId: row.binding_id, providerRevoked: false },
    })(
      [
        db
          .prepare(
            `UPDATE subscription_gateway_credentials SET state = 'deleting', key_id = NULL, iv = NULL,
               ciphertext = NULL, updated_at = ? WHERE owner = ? AND id = ? AND state = 'active'`,
          )
          .bind(ctx.access.now(), owner, id),
      ],
      { applied: (batch) => batchChanges(batch[0]) > 0 },
    );
  }
  try {
    await finishDeletion(db, owner, id, row.binding_id);
  } catch {
    return failed(ctx, principal, name, 'cleanup_incomplete', id);
  }
  return { ok: true, value: { deleted: true, providerRevoked: false } };
}

/** Remove a source's own `gw-` binding and its samples (a create that lost the race for its account). */
async function removeBinding(db: SqlDatabase, owner: string, id: string, bindingId: string): Promise<void> {
  await db.batch(bindingCleanup(db, owner, id, bindingId));
}

function bindingCleanup(db: SqlDatabase, owner: string, id: string, bindingId: string) {
  return [
    db.prepare('DELETE FROM subscription_window_samples WHERE owner = ? AND binding_id = ?').bind(owner, bindingId),
    db
      .prepare(
        "DELETE FROM subscription_bindings WHERE owner = ? AND id = ? AND source_kind = 'gateway' AND device_id = ?",
      )
      .bind(owner, bindingId, gatewayBindingDeviceId(id)),
  ];
}

/**
 * The cleanup of a deleted source, in one batch: its binding's readings, the binding (only the
 * gateway binding this source created) and the row (only once its key was wiped). A reading still in
 * flight then finds no binding and is refused.
 */
async function finishDeletion(db: SqlDatabase, owner: string, id: string, bindingId: string): Promise<void> {
  await db.batch([
    ...bindingCleanup(db, owner, id, bindingId),
    db
      .prepare("DELETE FROM subscription_gateway_credentials WHERE owner = ? AND id = ? AND state = 'deleting'")
      .bind(owner, id),
  ]);
}
