import { describe, expect, it } from 'vitest';
import { sqlAuditSink } from '../../src/audit/audit.js';
import { effectiveScopes, type Principal } from '../../src/auth/principal.js';
import { SCOPES } from '../../src/auth/scopes.js';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import { ensureSchema, MIGRATIONS, type SqlDatabase } from '../../src/store/sql.js';
import {
  type DeviceGrant,
  decideDevicePairing,
  MIN_SUBMIT_INTERVAL_SECONDS,
  requestDevicePairing,
  submitDeviceSnapshot,
} from '../../src/subscriptions/device-grants.js';
import {
  bucketOf,
  HISTORY_BUCKET_SECONDS,
  historyStatements,
  MAX_HISTORY_ROWS_PER_ACCOUNT,
  settingsStatements,
} from '../../src/subscriptions/history-store.js';
import {
  deleteOwnerHistory,
  listOwnerAlerts,
  readOwnerAccountHistory,
  readOwnerHistorySettings,
  setOwnerAccountCost,
  updateOwnerHistorySettings,
} from '../../src/subscriptions/owner-history.js';
import {
  type AlertRow,
  evaluateAlerts,
  MAX_ALERT_WRITES,
  planAlertChanges,
  STALE_DEVICE_SECONDS,
} from '../../src/subscriptions/quota-alerts.js';
import { ACCOUNT_KEY_PREFIX, validateSnapshot } from '../../src/subscriptions/snapshot.js';
import type { SubscriptionAccessContext } from '../../src/subscriptions/subscription-access.js';
import { deleteSubscriptionAccount } from '../../src/subscriptions/subscription-access.js';
import { getBinding } from '../../src/subscriptions/subscription-store.js';
import { d1Shaped, unscopedReferences } from './sql-checks.js';

/**
 * Opt-in quota history, its retention and deletion, owner-entered cost and deduplicated quota
 * alerts (#80), through the owner's service on the trusted decision surface and the device
 * submission path that feeds them.
 */

const OWNER = 'user-owner-1';
const OTHER = 'user-owner-2';
const T0 = Date.parse('2026-12-11T10:00:00Z');
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const RESET = Date.parse('2026-12-15T00:00:00Z');

/** A synthetic keyed digest built at runtime, so no token-shaped literal lands in the repository. */
const digest = (seed: string) => `${ACCOUNT_KEY_PREFIX}${seed}${'A'.repeat(43 - seed.length)}`;
const KEY_A = digest('acctA');

function person(clientId: string, scopes: readonly string[], overrides: Partial<Principal> = {}): Principal {
  const kind = overrides.kind ?? 'user';
  return {
    subject: OWNER,
    clientId,
    expiresAt: 0,
    grantId: `session-${clientId}`,
    ...overrides,
    kind,
    scopes: effectiveScopes(kind, scopes),
  };
}

const device = (clientId = 'ak-cli') => person(clientId, [SCOPES.subscriptionsReport]);
const owner = (overrides: Partial<Principal> = {}) =>
  person('console-client', [SCOPES.subscriptionsManage, SCOPES.mcpManage], overrides);
const agent = () => person('agent-client', [SCOPES.subscriptionsRead, SCOPES.subscriptionsManage]);

async function setup() {
  const db = openNodeSqlite();
  await ensureSchema(db);
  const clock = { now: T0 };
  const ctx: SubscriptionAccessContext = { db, audit: sqlAuditSink(db), enabled: true, now: () => clock.now };
  return { db, ctx, clock };
}
type Env = { db: SqlDatabase; ctx: SubscriptionAccessContext; clock: { now: number } };

interface Reading {
  observedAt: number;
  remaining?: number | null;
  resetAt?: number | null;
  status?: string;
  groups?: string[];
}

function snapshotText({ observedAt, remaining = 70, resetAt = RESET, status = 'ok', groups = ['default'] }: Reading) {
  const observable = status !== 'error' && status !== 'unknown';
  return JSON.stringify({
    schemaVersion: 'subscriptions/v1',
    provider: 'codex',
    plan: 'pro',
    accountKey: KEY_A,
    source: { kind: 'device', integration: 'codex_app_server' },
    observedAt: new Date(observedAt).toISOString(),
    status,
    pools: observable
      ? groups.map((group) => ({
          workspace: null,
          group,
          windows: [
            {
              kind: 'weekly',
              durationSeconds: 604_800,
              usedPercent: remaining === null ? null : 100 - remaining,
              remainingPercent: remaining,
              resetAt: resetAt === null ? null : new Date(resetAt).toISOString(),
              status: remaining === null ? 'unknown' : remaining === 0 ? 'exhausted' : 'ok',
            },
          ],
        }))
      : [],
  });
}

async function pair(env: Env, who: Principal, deviceId: string): Promise<DeviceGrant> {
  const asked = await requestDevicePairing(env.ctx, who, {
    deviceId,
    provider: 'codex',
    integration: 'codex_app_server',
    accountKey: KEY_A,
  });
  if (!asked.ok) throw new Error(`pairing refused: ${asked.error}`);
  const decided = await decideDevicePairing(env.ctx, owner(), asked.value.id, { approve: true });
  if (!decided.ok) throw new Error(`approval refused: ${decided.error}`);
  return decided.value;
}

/** Submits a reading from `grant` and moves the clock past the pacing interval. */
async function submit(env: Env, who: Principal, grant: DeviceGrant, reading: Reading) {
  const generation = (await getBinding(env.db, OWNER, grant.bindingId ?? ''))?.generation ?? 0;
  const result = await submitDeviceSnapshot(env.ctx, who, grant.id, generation, snapshotText(reading));
  env.clock.now += MIN_SUBMIT_INTERVAL_SECONDS * SECOND;
  return result;
}

async function accountOf(env: Env, grant: DeviceGrant): Promise<string> {
  return (await getBinding(env.db, OWNER, grant.bindingId ?? ''))?.accountId ?? '';
}

async function history(env: Env, accountId: string, who: Principal = owner()) {
  const read = await readOwnerAccountHistory(env.ctx, who, accountId);
  if (!read.ok) throw new Error(`history refused: ${read.error}`);
  return read.value;
}

async function rows(db: SqlDatabase, table: string) {
  return (await db.prepare(`SELECT * FROM ${table}`).all<Record<string, unknown>>()).results;
}

async function enable(env: Env, patch: Parameters<typeof updateOwnerHistorySettings>[2] = {}) {
  const updated = await updateOwnerHistorySettings(env.ctx, owner(), {
    historyEnabled: true,
    alertsEnabled: true,
    ...patch,
  });
  expect(updated.ok).toBe(true);
}

describe('migration 0034_subscription_history', () => {
  it('only adds tables and indexes, and applies idempotently', async () => {
    const env = await setup();
    const migration = MIGRATIONS.find((m) => m.id === '0034_subscription_history');
    expect(migration).toBeDefined();
    const statements = migration?.statements ?? [];
    expect(statements.join('\n')).not.toMatch(/\b(ALTER|DROP|DELETE|UPDATE)\b/i);
    expect(migration?.columns ?? []).toEqual([]);
    await env.db.batch(statements.map((sql) => env.db.prepare(sql)));
  });
});

describe('quota history: opt-in', () => {
  it('is off by default: settings answer the defaults and accepted readings add nothing', async () => {
    const env = await setup();
    expect(await readOwnerHistorySettings(env.ctx, owner())).toEqual({
      ok: true,
      value: { historyEnabled: false, alertsEnabled: false, retentionDays: 30, lowQuotaPercent: 10, updatedAt: null },
    });
    const who = device();
    const grant = await pair(env, who, 'dev-a');
    expect(await submit(env, who, grant, { observedAt: T0 })).toMatchObject({ ok: true });
    expect(await rows(env.db, 'subscription_history_samples')).toEqual([]);
    const read = await history(env, await accountOf(env, grant));
    expect(read.providerReported).toEqual({ series: [], truncated: false });
    const alerts = await listOwnerAlerts(env.ctx, owner());
    expect(alerts).toEqual({ ok: true, value: { enabled: false, alerts: [], nextOffset: null } });
    expect(await rows(env.db, 'subscription_alerts')).toEqual([]);
  });

  it('serves only the trusted decision surface: no agent, quota or delegated token', async () => {
    const env = await setup();
    const who = device();
    const grant = await pair(env, who, 'dev-a');
    const accountId = await accountOf(env, grant);
    expect(await readOwnerAccountHistory(env.ctx, agent(), accountId)).toMatchObject({
      ok: false,
      error: 'separation_of_duties',
    });
    expect(await listOwnerAlerts(env.ctx, owner({ kind: 'delegated', actors: ['bot'] }))).toMatchObject({
      ok: false,
      error: 'principal_not_allowed',
    });
    expect(await updateOwnerHistorySettings(env.ctx, device(), { historyEnabled: true })).toMatchObject({
      ok: false,
      error: 'insufficient_scope',
    });
    // Another owner's account reads as not found, as a missing id does.
    const stranger = owner({ subject: OTHER });
    expect(await readOwnerAccountHistory(env.ctx, stranger, accountId)).toEqual(
      await readOwnerAccountHistory(env.ctx, owner(), 'sa_missing'),
    );
    expect(await readOwnerAccountHistory({ ...env.ctx, enabled: false }, owner(), accountId)).toEqual({
      ok: false,
      error: 'disabled',
    });
  });

  it('commits a settings change with its audit record, which carries no figure', async () => {
    const env = await setup();
    expect(await updateOwnerHistorySettings(env.ctx, owner(), { retentionDays: 0 })).toMatchObject({
      ok: false,
      error: 'invalid_request',
      field: 'retentionDays',
    });
    await enable(env, { retentionDays: 7, lowQuotaPercent: 20 });
    expect(await readOwnerHistorySettings(env.ctx, owner())).toMatchObject({
      ok: true,
      value: { historyEnabled: true, alertsEnabled: true, retentionDays: 7, lowQuotaPercent: 20 },
    });
    const audit = await env.db
      .prepare("SELECT detail FROM audit_events WHERE action = 'gateway.subscription.history.settings'")
      .all<{ detail: string }>();
    expect(audit.results).toHaveLength(1);
    expect(JSON.parse(audit.results[0]?.detail ?? '{}')).toMatchObject({ historyEnabled: true, retentionDays: 7 });
  });
});

describe('quota history: recording', () => {
  it('keeps only the allowlisted window fields, bucketed, never a device, binding, digest or exact time', async () => {
    const env = await setup();
    await enable(env);
    const who = device();
    const grant = await pair(env, who, 'dev-a');
    const observedAt = T0 + 7 * MINUTE + 13 * SECOND;
    env.clock.now = observedAt + SECOND;
    expect(await submit(env, who, grant, { observedAt, remaining: 40 })).toMatchObject({ ok: true });
    const stored = await rows(env.db, 'subscription_history_samples');
    expect(stored).toHaveLength(1);
    expect(Object.keys(stored[0] ?? {}).sort()).toEqual(
      [
        'account_id',
        'bucket_at',
        'duration_seconds',
        'kind',
        'owner',
        'period_reset_at',
        'quota_group',
        'remaining_percent',
        'source_kind',
        'status',
        'used_percent',
        'workspace',
      ].sort(),
    );
    expect(stored[0]?.bucket_at).toBe(bucketOf(observedAt));
    const read = await history(env, await accountOf(env, grant));
    const text = JSON.stringify(read);
    for (const secret of [
      KEY_A,
      grant.bindingId ?? 'missing',
      grant.id,
      'dev-a',
      'codex_app_server',
      new Date(observedAt).toISOString(),
    ]) {
      expect(text).not.toContain(secret);
    }
    expect(read.providerReported.series).toEqual([
      {
        workspace: null,
        group: 'default',
        kind: 'weekly',
        durationSeconds: 604_800,
        points: [
          {
            at: new Date(bucketOf(observedAt)).toISOString(),
            periodResetAt: new Date(RESET).toISOString(),
            usedPercent: 60,
            remainingPercent: 40,
            status: 'ok',
            sourceKind: 'device',
          },
        ],
      },
    ]);
  });

  it('counts a pool several devices report once per bucket, and a retry adds nothing', async () => {
    const env = await setup();
    await enable(env);
    const first = device('ak-cli-1');
    const second = device('ak-cli-2');
    const a = await pair(env, first, 'dev-a');
    const b = await pair(env, second, 'dev-b');
    expect(await accountOf(env, a)).toBe(await accountOf(env, b));
    expect(await submit(env, first, a, { observedAt: T0, remaining: 70 })).toMatchObject({ ok: true });
    expect(await submit(env, second, b, { observedAt: T0 + SECOND, remaining: 69 })).toMatchObject({ ok: true });
    // The exact retry of the first reading is answered as a duplicate and stores nothing.
    const generation = (await getBinding(env.db, OWNER, a.bindingId ?? ''))?.generation ?? 0;
    expect(
      await submitDeviceSnapshot(env.ctx, first, a.id, generation, snapshotText({ observedAt: T0, remaining: 70 })),
    ).toMatchObject({ ok: true, value: { duplicate: true } });
    const read = await history(env, await accountOf(env, a));
    expect(read.providerReported.series).toHaveLength(1);
    expect(read.providerReported.series[0]?.points).toHaveLength(1);
    expect(read.providerReported.series[0]?.points[0]?.remainingPercent).toBe(70);
    // A later bucket adds one point.
    env.clock.now = T0 + HISTORY_BUCKET_SECONDS * SECOND + MINUTE;
    expect(await submit(env, second, b, { observedAt: env.clock.now, remaining: 60 })).toMatchObject({ ok: true });
    expect((await history(env, await accountOf(env, a))).providerReported.series[0]?.points).toHaveLength(2);
  });

  it('keeps the last reading before a reset and the first after it, even within one bucket', async () => {
    const env = await setup();
    await enable(env);
    const who = device();
    const grant = await pair(env, who, 'dev-a');
    const reset = T0 + 2 * MINUTE;
    expect(await submit(env, who, grant, { observedAt: T0, remaining: 3, resetAt: reset })).toMatchObject({ ok: true });
    env.clock.now = reset + MINUTE;
    const next = reset + 7 * DAY;
    expect(await submit(env, who, grant, { observedAt: env.clock.now, remaining: 100, resetAt: next })).toMatchObject({
      ok: true,
    });
    expect(bucketOf(T0)).toBe(bucketOf(reset + MINUTE));
    const points = (await history(env, await accountOf(env, grant))).providerReported.series[0]?.points ?? [];
    expect(points.map((point) => [point.periodResetAt, point.remainingPercent])).toEqual([
      [new Date(reset).toISOString(), 3],
      [new Date(next).toISOString(), 100],
    ]);
  });

  it('adds nothing for a reading that could not observe, and keeps unknown as null, never zero', async () => {
    const env = await setup();
    await enable(env);
    const who = device();
    const grant = await pair(env, who, 'dev-a');
    expect(await submit(env, who, grant, { observedAt: T0, status: 'error' })).toMatchObject({ ok: true });
    expect(await rows(env.db, 'subscription_history_samples')).toEqual([]);
    expect(await submit(env, who, grant, { observedAt: T0 + SECOND, remaining: null })).toMatchObject({ ok: true });
    const point = (await history(env, await accountOf(env, grant))).providerReported.series[0]?.points[0];
    expect(point).toMatchObject({ remainingPercent: null, usedPercent: null, status: 'unknown' });
  });
});

describe('quota history: retention and deletion', () => {
  it('prunes samples beyond the retention on the next write and ignores them on reads', async () => {
    const env = await setup();
    await enable(env, { retentionDays: 1 });
    const who = device();
    const grant = await pair(env, who, 'dev-a');
    const accountId = await accountOf(env, grant);
    expect(await submit(env, who, grant, { observedAt: T0 })).toMatchObject({ ok: true });
    env.clock.now = T0 + DAY + HOUR;
    // Before any write, the read already leaves the expired sample out.
    expect((await history(env, accountId)).providerReported.series).toEqual([]);
    expect(await rows(env.db, 'subscription_history_samples')).toHaveLength(1);
    expect(await submit(env, who, grant, { observedAt: env.clock.now })).toMatchObject({ ok: true });
    const stored = await rows(env.db, 'subscription_history_samples');
    expect(stored.map((row) => row.bucket_at)).toEqual([bucketOf(T0 + DAY + HOUR)]);
  });

  it('shortening the retention deletes what falls outside it', async () => {
    const env = await setup();
    await enable(env, { retentionDays: 30 });
    const who = device();
    const grant = await pair(env, who, 'dev-a');
    expect(await submit(env, who, grant, { observedAt: T0 })).toMatchObject({ ok: true });
    env.clock.now = T0 + 3 * DAY;
    expect(await submit(env, who, grant, { observedAt: env.clock.now })).toMatchObject({ ok: true });
    expect(await rows(env.db, 'subscription_history_samples')).toHaveLength(2);
    await enable(env, { retentionDays: 2 });
    expect(await rows(env.db, 'subscription_history_samples')).toHaveLength(1);
  });

  it('caps the samples one account keeps, deleting the oldest buckets on write', async () => {
    const env = await setup();
    const db = env.db;
    await db.batch(
      settingsStatements(
        db,
        OWNER,
        { historyEnabled: true, alertsEnabled: false, retentionDays: 90, lowQuotaPercent: 10 },
        T0,
      ),
    );
    const snapshot = (observedAt: number) =>
      validateSnapshot(JSON.parse(snapshotText({ observedAt, groups: ['g1', 'g2', 'g3', 'g4', 'g5'] })));
    const buckets = Math.ceil(MAX_HISTORY_ROWS_PER_ACCOUNT / 5) + 3;
    for (let i = 0; i < buckets; i += 1) {
      const observedAt = T0 - (buckets - i) * HISTORY_BUCKET_SECONDS * SECOND;
      await db.batch(historyStatements(db, OWNER, 'sa_x', snapshot(observedAt), T0));
    }
    const { count } = (await db
      .prepare('SELECT COUNT(*) AS count FROM subscription_history_samples WHERE owner = ?')
      .bind(OWNER)
      .first<{ count: number }>()) ?? { count: 0 };
    expect(count).toBeLessThanOrEqual(MAX_HISTORY_ROWS_PER_ACCOUNT + 5);
    expect(count).toBeGreaterThanOrEqual(MAX_HISTORY_ROWS_PER_ACCOUNT);
  });

  it('deletes on request, on opt-out and with the account, with its audit record', async () => {
    const env = await setup();
    await enable(env);
    const who = device();
    const grant = await pair(env, who, 'dev-a');
    const accountId = await accountOf(env, grant);
    const reading = async () => {
      expect(await submit(env, who, grant, { observedAt: env.clock.now, remaining: 5 })).toMatchObject({ ok: true });
      env.clock.now += HISTORY_BUCKET_SECONDS * SECOND;
    };
    await reading();
    // Another owner's deletion touches nothing of this owner.
    expect(await deleteOwnerHistory(env.ctx, owner({ subject: OTHER }))).toEqual({ ok: true, value: { deleted: 0 } });
    expect(await deleteOwnerHistory(env.ctx, owner(), { accountId })).toEqual({ ok: true, value: { deleted: 1 } });
    await reading();
    expect(await deleteOwnerHistory(env.ctx, owner())).toEqual({ ok: true, value: { deleted: 1 } });
    const audit = await env.db
      .prepare("SELECT COUNT(*) AS n FROM audit_events WHERE action = 'gateway.subscription.history.delete'")
      .first<{ n: number }>();
    // Every deletion is recorded, the other owner's empty one included (under that owner).
    expect(audit?.n).toBe(3);
    // Opting out deletes the history and the alerts.
    await reading();
    expect((await listOwnerAlerts(env.ctx, owner())).ok).toBe(true);
    expect(await rows(env.db, 'subscription_alerts')).toHaveLength(1);
    expect(
      await updateOwnerHistorySettings(env.ctx, owner(), { historyEnabled: false, alertsEnabled: false }),
    ).toMatchObject({ ok: true });
    expect(await rows(env.db, 'subscription_history_samples')).toEqual([]);
    expect(await rows(env.db, 'subscription_alerts')).toEqual([]);
    // Deleting the account deletes its history, alerts and cost.
    await enable(env);
    await reading();
    await listOwnerAlerts(env.ctx, owner());
    expect(
      await setOwnerAccountCost(env.ctx, owner(), accountId, { amount: 20, currency: 'USD', period: 'monthly' }),
    ).toMatchObject({
      ok: true,
    });
    expect(await deleteSubscriptionAccount(env.ctx, owner(), accountId)).toEqual({
      ok: true,
      value: { deleted: true },
    });
    expect(await rows(env.db, 'subscription_history_samples')).toEqual([]);
    expect(await rows(env.db, 'subscription_alerts')).toEqual([]);
    expect(await rows(env.db, 'subscription_costs')).toEqual([]);
  });
});

describe('subscription cost', () => {
  it('keeps the owner-entered cost apart from provider-reported usage and out of the audit record', async () => {
    const env = await setup();
    const who = device();
    const grant = await pair(env, who, 'dev-a');
    const accountId = await accountOf(env, grant);
    expect(
      await setOwnerAccountCost(env.ctx, owner(), accountId, { amount: 1, currency: 'usd', period: 'monthly' }),
    ).toMatchObject({ ok: false, error: 'invalid_request', field: 'currency' });
    expect(
      await setOwnerAccountCost(env.ctx, owner({ subject: OTHER }), accountId, {
        amount: 1,
        currency: 'USD',
        period: 'monthly',
      }),
    ).toMatchObject({ ok: false, error: 'not_found' });
    expect(
      await setOwnerAccountCost(env.ctx, owner(), accountId, { amount: 123.45, currency: 'EUR', period: 'yearly' }),
    ).toMatchObject({ ok: true, value: { subscriptionCost: { amount: 123.45, currency: 'EUR', period: 'yearly' } } });
    const read = await history(env, accountId);
    expect(read.subscriptionCost).toMatchObject({ amount: 123.45, currency: 'EUR', period: 'yearly' });
    expect(read.localEstimate.available).toBe(false);
    expect(read.providerReported.series).toEqual([]);
    const audit = await env.db
      .prepare(
        "SELECT detail FROM audit_events WHERE action = 'gateway.subscription.account.cost' AND outcome = 'success'",
      )
      .all<{ detail: string }>();
    expect(audit.results).toHaveLength(1);
    expect(audit.results[0]?.detail).not.toContain('123.45');
    expect(audit.results[0]?.detail).not.toContain('EUR');
    expect(await setOwnerAccountCost(env.ctx, owner(), accountId, null)).toEqual({
      ok: true,
      value: { subscriptionCost: null },
    });
    expect((await history(env, accountId)).subscriptionCost).toBeNull();
  });
});

describe('quota alerts', () => {
  async function alerts(env: Env, status: 'open' | 'resolved' | 'all' = 'all') {
    const listed = await listOwnerAlerts(env.ctx, owner(), { status });
    if (!listed.ok) throw new Error(`alerts refused: ${listed.error}`);
    return listed.value.alerts;
  }

  it('raises one low-quota alert per window, however many devices report it or reads evaluate it', async () => {
    const env = await setup();
    await enable(env);
    const first = device('ak-cli-1');
    const second = device('ak-cli-2');
    const a = await pair(env, first, 'dev-a');
    const b = await pair(env, second, 'dev-b');
    expect(await submit(env, first, a, { observedAt: env.clock.now, remaining: 8 })).toMatchObject({ ok: true });
    expect(await submit(env, second, b, { observedAt: env.clock.now, remaining: 7 })).toMatchObject({ ok: true });
    const once = await alerts(env);
    expect(once).toHaveLength(1);
    expect(once[0]).toMatchObject({
      rule: 'low_quota',
      severity: 'warning',
      status: 'open',
      accountId: await accountOf(env, a),
      bindingId: null,
      detail: { group: 'default', kind: 'weekly', remainingPercent: 7 },
      reopenCount: 0,
    });
    // Evaluating again changes nothing.
    expect(await evaluateAlerts(env.db, OWNER, env.clock.now, 10)).toBe(0);
    expect(await alerts(env)).toEqual(once);
    // Exhausted turns the same alert into an error, still one row.
    expect(await submit(env, first, a, { observedAt: env.clock.now, remaining: 0 })).toMatchObject({ ok: true });
    const exhausted = await alerts(env);
    expect(exhausted).toHaveLength(1);
    expect(exhausted[0]).toMatchObject({ id: once[0]?.id, severity: 'error' });
  });

  it('resolves as recovered when the condition ends and re-opens the same alert when it returns', async () => {
    const env = await setup();
    await enable(env);
    const who = device();
    const grant = await pair(env, who, 'dev-a');
    await submit(env, who, grant, { observedAt: env.clock.now, remaining: 5 });
    const [opened] = await alerts(env);
    await submit(env, who, grant, { observedAt: env.clock.now, remaining: 50 });
    expect(await alerts(env, 'open')).toEqual([]);
    expect(await alerts(env, 'resolved')).toMatchObject([
      { id: opened?.id, status: 'resolved', resolution: 'recovered' },
    ]);
    await submit(env, who, grant, { observedAt: env.clock.now, remaining: 4 });
    expect(await alerts(env)).toMatchObject([{ id: opened?.id, status: 'open', resolution: null, reopenCount: 1 }]);
  });

  it('turns a low window into a reset alert once its reset passes, cleared by a reading after the reset', async () => {
    const env = await setup();
    await enable(env);
    const who = device();
    const grant = await pair(env, who, 'dev-a');
    const reset = T0 + HOUR;
    await submit(env, who, grant, { observedAt: env.clock.now, remaining: 2, resetAt: reset });
    expect(await alerts(env, 'open')).toMatchObject([{ rule: 'low_quota' }]);
    env.clock.now = reset;
    expect(await alerts(env, 'open')).toMatchObject([{ rule: 'window_reset', severity: 'info' }]);
    expect(await alerts(env, 'resolved')).toMatchObject([{ rule: 'low_quota', resolution: 'recovered' }]);
    env.clock.now = reset + MINUTE;
    await submit(env, who, grant, { observedAt: env.clock.now, remaining: 100, resetAt: reset + 7 * DAY });
    expect(await alerts(env, 'open')).toEqual([]);
  });

  it('flags a device that stopped reporting or cannot observe, and clears it when it reports again', async () => {
    const env = await setup();
    await enable(env);
    const who = device();
    const grant = await pair(env, who, 'dev-a');
    await submit(env, who, grant, { observedAt: env.clock.now, remaining: 80 });
    expect(await alerts(env)).toEqual([]);
    env.clock.now += STALE_DEVICE_SECONDS * SECOND + MINUTE;
    expect(await alerts(env, 'open')).toMatchObject([
      { rule: 'stale_device', bindingId: grant.bindingId, detail: { deviceId: 'dev-a' } },
    ]);
    await submit(env, who, grant, { observedAt: env.clock.now, status: 'error' });
    expect((await alerts(env, 'open')).map((alert) => alert.rule)).toEqual(['reconnect_needed']);
    await submit(env, who, grant, { observedAt: env.clock.now, remaining: 80 });
    expect(await alerts(env, 'open')).toEqual([]);
    expect((await alerts(env, 'resolved')).map((alert) => alert.rule).sort()).toEqual([
      'reconnect_needed',
      'stale_device',
    ]);
  });

  it('never resolves a rule whose input was cut at its read bound, and caps the writes of one evaluation', () => {
    const row = (id: string, rule: AlertRow['rule']): AlertRow => ({
      id,
      fingerprint: `${rule}:${id}`,
      rule,
      severity: 'warning',
      account_id: 'sa_x',
      binding_id: null,
      detail: '{}',
      status: 'open',
      first_seen_at: T0,
      last_seen_at: T0,
      resolved_at: null,
      resolution: null,
      reopen_count: 0,
    });
    const existing = [row('a', 'low_quota'), row('b', 'stale_device')];
    expect(planAlertChanges(existing, [], T0, { samplesTruncated: true })).toEqual([{ op: 'resolve', id: 'b' }]);
    expect(planAlertChanges(existing, [], T0, { bindingsTruncated: true })).toEqual([{ op: 'resolve', id: 'a' }]);
    const many = Array.from({ length: MAX_ALERT_WRITES + 10 }, (_, i) => ({
      fingerprint: `stale_device:sb_${i}`,
      rule: 'stale_device' as const,
      severity: 'warning' as const,
      accountId: 'sa_x',
      bindingId: `sb_${i}`,
      detail: {},
    }));
    expect(planAlertChanges([], many, T0)).toHaveLength(MAX_ALERT_WRITES);
  });
});

describe('statement bounds', () => {
  it('binds the owner in every statement and stays within D1 limits', async () => {
    const env = await setup();
    const statements: string[] = [];
    const seen = { maxBound: 0 };
    const shaped = d1Shaped(env.db, seen);
    const recording: SqlDatabase = {
      prepare: (sql) => {
        statements.push(sql);
        return shaped.prepare(sql);
      },
      batch: (list) => shaped.batch(list),
    };
    const ctx = { ...env.ctx, db: recording, audit: sqlAuditSink(recording) };
    const recEnv = { ...env, ctx, db: recording };
    await enable(recEnv);
    const who = device();
    const grant = await pair(recEnv, who, 'dev-a');
    const accountId = await accountOf(recEnv, grant);
    await submit(recEnv, who, grant, {
      observedAt: env.clock.now,
      remaining: 5,
      groups: Array.from({ length: 32 }, (_, i) => `g${i}`),
    });
    await listOwnerAlerts(ctx, owner());
    await readOwnerAccountHistory(ctx, owner(), accountId);
    await setOwnerAccountCost(ctx, owner(), accountId, { amount: 1, currency: 'USD', period: 'monthly' });
    await deleteOwnerHistory(ctx, owner(), { accountId });
    await updateOwnerHistorySettings(ctx, owner(), { historyEnabled: false, alertsEnabled: false });
    expect(seen.maxBound).toBeLessThanOrEqual(20);
    const ours = [...new Set(statements)].filter((sql) => /subscription_(history|alerts|costs)/.test(sql));
    expect(ours.length).toBeGreaterThan(8);
    for (const sql of ours) {
      expect(unscopedReferences(sql), sql).toEqual([]);
      expect(sql, sql).not.toMatch(/IN \(\?/);
    }
  });
});
