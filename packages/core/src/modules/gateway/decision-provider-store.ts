import * as z from 'zod/v4';
import { type AuditSink, recordWithChange } from '../../audit/audit.js';
import type { Principal } from '../../auth/verifier.js';
import { RERANK_FALLBACKS, type RerankFallback } from '../../decisions/decision-engine.js';
import { DEFAULT_RERANK_LIMITS, RerankProviderView, RerankSettings } from '../../decisions/rerank-provider.js';
import { logFailure } from '../../observability/log-line.js';
import { batchRows, type SqlDatabase } from '../../store/sql.js';
import type { CredentialVault, EncryptedCredential } from '../../upstream/credential-vault.js';

/**
 * Storage of each owner's bring-your-own-key rerank providers (migration `0028_decision_providers`):
 * one row per owner, absent until configured. The targets and limits are stored in clear; the keys
 * are sealed together with the data keyring, bound to the owner and a purpose of their own, so a
 * sealed key list can be opened for no other owner and as nothing else. Only the management change
 * writes or deletes a row, committed with its durable audit record; routing only re-seals the keys
 * under a rotated keyring and records the coarse last-failure status. Reads never cross owners and
 * no read returns a key.
 */

export const DECISION_PROVIDER_UPDATE_ACTION = 'gateway.decisions.provider.update';
export const DECISION_PROVIDER_DELETE_ACTION = 'gateway.decisions.provider.delete';

/** The binding the provider keys are sealed under: the owner and this fixed slot and purpose. */
const KEY_SLOT = 'decision-providers';
const KEY_PURPOSE = 'decision_provider_keys';

interface ProviderRow {
  change_id: string;
  config: string;
  key_id: string;
  iv: string;
  ciphertext: string;
  revision: number;
  updated_at: number;
  last_failure: string | null;
  last_failure_at: number | null;
}

const COLUMNS = 'change_id, config, key_id, iv, ciphertext, revision, updated_at, last_failure, last_failure_at';

/** The coarse reason and minute of the owner's last failed rerank: never provider error text. */
export interface ProviderFailure {
  reason: RerankFallback;
  at: string;
}

/** A stored provider config: its settings (null when they no longer parse) and its sealed keys. */
export interface StoredProviders {
  providerVersion: string;
  settings: RerankSettings | null;
  envelope: EncryptedCredential;
  revision: number;
  updatedAt: string;
  lastFailure: ProviderFailure | null;
}

const iso = (ms: number) => new Date(ms).toISOString();
const MINUTE_MS = 60_000;

function failureOf(row: ProviderRow): ProviderFailure | null {
  const reason = RERANK_FALLBACKS.find((known) => known === row.last_failure);
  return reason && row.last_failure_at !== null ? { reason, at: iso(row.last_failure_at) } : null;
}

function storedOf(row: ProviderRow | null | undefined): StoredProviders | null {
  if (!row) return null;
  let settings: RerankSettings | null = null;
  try {
    const parsed = RerankSettings.safeParse(JSON.parse(row.config));
    if (parsed.success) settings = parsed.data;
  } catch {
    // Reported below.
  }
  if (!settings) {
    // Routing then stays deterministic, which is always safe; the owner can replace or delete it.
    logFailure(
      'gateway.decisions',
      'provider_config_unreadable',
      new Error('stored rerank provider config does not parse'),
    );
  }
  return {
    settings,
    envelope: { keyId: row.key_id, iv: row.iv, ciphertext: row.ciphertext },
    revision: row.revision,
    providerVersion: row.change_id,
    updatedAt: iso(row.updated_at),
    lastFailure: failureOf(row),
  };
}

/** The owner's stored providers, or null when none is configured. One query. */
export async function readProviders(db: SqlDatabase, owner: string): Promise<StoredProviders | null> {
  const row = await db
    .prepare(`SELECT ${COLUMNS} FROM decision_providers WHERE owner = ?`)
    .bind(owner)
    .first<ProviderRow>();
  return storedOf(row);
}

const SealedKeys = z.object({ keys: z.array(z.string().min(1)) }).strict();

/** Open the owner's sealed provider keys, in provider order. Throws when they cannot be opened. */
export async function openProviderKeys(
  vault: CredentialVault,
  owner: string,
  envelope: EncryptedCredential,
): Promise<string[]> {
  const opened = SealedKeys.safeParse(await vault.openData(envelope, { owner, connectionId: KEY_SLOT }, KEY_PURPOSE));
  if (!opened.success) throw new Error('sealed provider keys have an unexpected shape');
  return opened.data.keys;
}

/**
 * Re-seal the owner's provider keys under the current data key after a keyring rotation, the way
 * connection credentials are re-sealed on use. Applies only while the row still holds the envelope
 * that was opened, so a concurrent management change wins. Best effort: a failure is logged and the
 * route goes on with the keys it already opened.
 */
export async function resealProviderKeys(
  db: SqlDatabase,
  vault: CredentialVault,
  owner: string,
  stored: StoredProviders,
  keys: readonly string[],
): Promise<void> {
  try {
    const envelope = await vault.sealData({ keys: [...keys] }, { owner, connectionId: KEY_SLOT }, KEY_PURPOSE);
    await db
      .prepare(
        `UPDATE decision_providers SET key_id = ?, iv = ?, ciphertext = ?
         WHERE owner = ? AND revision = ? AND key_id = ? AND ciphertext = ?`,
      )
      .bind(
        envelope.keyId,
        envelope.iv,
        envelope.ciphertext,
        owner,
        stored.revision,
        stored.envelope.keyId,
        stored.envelope.ciphertext,
      )
      .run();
  } catch (error) {
    logFailure('gateway.decisions', 'provider_keys_reseal_failed', error);
  }
}

/**
 * Record the coarse reason of a failed rerank with the time rounded down to the minute, for the
 * provider status. Writes only when the reason or the minute changed. Best effort: a failure is
 * logged and never fails the route.
 */
export async function recordProviderFailure(
  db: SqlDatabase,
  owner: string,
  reason: RerankFallback,
  now: number,
): Promise<void> {
  const at = now - (now % MINUTE_MS);
  try {
    await db
      .prepare(
        `UPDATE decision_providers SET last_failure = ?, last_failure_at = ?
         WHERE owner = ? AND (last_failure IS NOT ? OR last_failure_at IS NOT ?)`,
      )
      .bind(reason, at, owner, reason, at)
      .run();
  } catch (error) {
    logFailure('gateway.decisions', 'provider_failure_unrecorded', error);
  }
}

/** The non-secret status of an owner's providers, as the management API and MCP show it. */
export const ProviderVersion = z.union([z.uuid(), z.literal('empty')]);
export const DecisionProviderView = z.object({
  providerVersion: ProviderVersion.describe(
    'Opaque identity of this revision, distinct across deletion and recreation. Pass it back with revision.',
  ),
  configured: z.boolean().describe('The owner has stored a provider config that the gateway can read'),
  available: z
    .boolean()
    .describe(
      'Routes of this caller can be reranked: configured, and the caller is not a service or enterprise principal (those always route deterministically)',
    ),
  providers: z.array(RerankProviderView).describe('Primary provider first, then the fallbacks in order; never a key'),
  rerankByDefault: z.boolean(),
  maxCallsPerDay: z.number().int(),
  maxCandidates: z.number().int(),
  timeoutMs: z.number().int(),
  usedToday: z.number().int().min(0).describe('Provider calls counted against the budget this UTC day'),
  revision: z.number().int().min(0).describe('0 while nothing is stored; pass it back to change the config'),
  updatedAt: z.string().nullable(),
  lastFailure: z
    .object({
      reason: z.enum(RERANK_FALLBACKS).describe('Why the last reranked route fell back to the deterministic order'),
      at: z.string().describe('When it happened, rounded down to the minute'),
    })
    .nullable()
    .describe(
      'The last rerank failure since the config was last saved, or null: a reason code only, never provider error text',
    ),
});
export type DecisionProviderView = z.infer<typeof DecisionProviderView>;

/** The view of `stored` (null: nothing stored) for a caller that may or may not rerank. */
export function providerView(
  stored: StoredProviders | null,
  usedToday: number,
  callerMayRerank: boolean,
): DecisionProviderView {
  const settings = stored?.settings ?? null;
  const { providers: _providers, ...limits } = settings ?? { ...DEFAULT_RERANK_LIMITS, providers: [] };
  return {
    configured: settings !== null,
    available: settings !== null && callerMayRerank,
    providers: settings ? settings.providers.map((provider) => ({ ...provider })) : [],
    ...limits,
    usedToday,
    revision: stored?.revision ?? 0,
    providerVersion: stored?.providerVersion ?? 'empty',
    updatedAt: stored?.updatedAt ?? null,
    lastFailure: settings ? (stored?.lastFailure ?? null) : null,
  };
}

export type ProviderWriteResult = { ok: true; stored: StoredProviders } | { ok: false; error: 'conflict' };

/**
 * Replace the principal's providers and sealed keys, committed in one batch with the durable audit
 * record (a change whose record cannot be stored is not applied; it throws `AuditWriteError`). With
 * `expectedRevision` the write applies only while the stored revision still equals it (0: nothing
 * stored yet). The audit detail names the provider kinds and limits only: never a key, a key hint,
 * a model, a base URL or an account id.
 */
export async function writeProviders(
  db: SqlDatabase,
  audit: AuditSink,
  vault: CredentialVault,
  principal: Principal,
  change: { settings: RerankSettings; keys: readonly string[]; keysReplaced: number },
  expectedRevision: number | undefined,
  now: number,
  providerVersion?: string,
): Promise<ProviderWriteResult> {
  const owner = principal.subject;
  const envelope = await vault.sealData({ keys: [...change.keys] }, { owner, connectionId: KEY_SLOT }, KEY_PURPOSE);
  const changeId = crypto.randomUUID();
  const expected = expectedRevision ?? null;
  const [result] = await recordWithChange(db, audit, principal, {
    statements: [
      db
        .prepare(
          `INSERT INTO decision_providers (owner, config, key_id, iv, ciphertext, revision, change_id, updated_at)
           SELECT ?, ?, ?, ?, ?, 1, ?, ?
           WHERE ? IS NULL OR ? = 0 OR EXISTS (SELECT 1 FROM decision_providers WHERE owner = ?)
           ON CONFLICT (owner) DO UPDATE SET config = excluded.config, key_id = excluded.key_id, iv = excluded.iv,
             ciphertext = excluded.ciphertext, revision = decision_providers.revision + 1,
             change_id = excluded.change_id, updated_at = excluded.updated_at,
             last_failure = NULL, last_failure_at = NULL
             WHERE (? IS NULL OR decision_providers.revision = ?)
               AND (? IS NULL OR decision_providers.change_id = ?)
           RETURNING ${COLUMNS}`,
        )
        .bind(
          owner,
          JSON.stringify(change.settings),
          envelope.keyId,
          envelope.iv,
          envelope.ciphertext,
          changeId,
          now,
          expected,
          expected,
          owner,
          expected,
          expected,
          providerVersion ?? null,
          providerVersion ?? null,
        ),
    ],
    event: {
      action: DECISION_PROVIDER_UPDATE_ACTION,
      outcome: 'success',
      target: 'decision_provider',
      detail: {
        providers: change.settings.providers.map((provider) => provider.provider).join(','),
        keysReplaced: change.keysReplaced,
        rerankByDefault: change.settings.rerankByDefault,
        maxCallsPerDay: change.settings.maxCallsPerDay,
        maxCandidates: change.settings.maxCandidates,
        timeoutMs: change.settings.timeoutMs,
      },
    },
    guard: {
      sql: 'EXISTS (SELECT 1 FROM decision_providers WHERE owner = ? AND change_id = ?)',
      params: [owner, changeId],
    },
    applied: (results) => batchRows<ProviderRow>(results[0]).length > 0,
  });
  const stored = storedOf(batchRows<ProviderRow>(result)[0]);
  return stored ? { ok: true, stored } : { ok: false, error: 'conflict' };
}

/**
 * Delete the principal's providers and sealed keys with the durable audit record, in one batch.
 * The record is guarded on the row existing before the delete, so deleting nothing records
 * nothing. Returns whether a row was deleted.
 */
export async function deleteProviders(
  db: SqlDatabase,
  audit: AuditSink,
  principal: Principal,
  revision?: number,
  providerVersion?: string,
): Promise<boolean> {
  const owner = principal.subject;
  const match = 'owner = ? AND (? IS NULL OR revision = ?) AND (? IS NULL OR change_id = ?)';
  const params = [owner, revision ?? null, revision ?? null, providerVersion ?? null, providerVersion ?? null];
  const [result] = await recordWithChange(db, audit, principal, {
    statements: [db.prepare(`DELETE FROM decision_providers WHERE ${match} RETURNING owner`).bind(...params)],
    event: { action: DECISION_PROVIDER_DELETE_ACTION, outcome: 'success', target: 'decision_provider' },
    guard: { sql: `EXISTS (SELECT 1 FROM decision_providers WHERE ${match})`, params },
    before: true,
    applied: (results) => batchRows<{ owner: string }>(results[0]).length > 0,
  });
  return batchRows<{ owner: string }>(result).length > 0;
}
