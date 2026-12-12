import { describe, expect, it, vi } from 'vitest';
import { sqlAuditSink } from '../../src/audit/audit.js';
import { effectiveScopes, type Principal } from '../../src/auth/principal.js';
import { SCOPES } from '../../src/auth/scopes.js';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import { ensureSchema, MIGRATIONS, type SqlDatabase, type SqlStatement, type SqlValue } from '../../src/store/sql.js';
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
  historyPruneStatement,
  historyStatement,
  MAX_HISTORY_POINTS_PER_SERIES,
  MAX_HISTORY_PRUNE_ROWS,
  readHistory,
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
  ALERT_EVALUATION_INTERVAL_MS,
  type AlertRow,
  evaluateAlerts,
  MAX_ALERT_WRITES,
  planAlertChanges,
  STALE_DEVICE_SECONDS,
} from '../../src/subscriptions/quota-alerts.js';
import { ACCOUNT_KEY_PREFIX, validateSnapshot } from '../../src/subscriptions/snapshot.js';
import type { SubscriptionAccessContext } from '../../src/subscriptions/subscription-access.js';
import { deleteSubscriptionAccount, unlinkSubscriptionBinding } from '../../src/subscriptions/subscription-access.js';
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

async function history(env: Env, accountId: string, who: Principal = owner(), days?: number) {
  const read = await readOwnerAccountHistory(env.ctx, who, accountId, days === undefined ? {} : { days });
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
    expect(read.providerReported).toEqual({ series: [], stepSeconds: 0, truncated: false });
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

  it('writes and records nothing for a change that changes nothing', async () => {
    const env = await setup();
    const auditCount = async () =>
      (
        await env.db
          .prepare("SELECT COUNT(*) AS n FROM audit_events WHERE action = 'gateway.subscription.history.settings'")
          .first<{ n: number }>()
      )?.n;
    // The defaults, never set: nothing is stored.
    expect(await updateOwnerHistorySettings(env.ctx, owner(), {})).toMatchObject({
      ok: true,
      value: { updatedAt: null },
    });
    expect(await rows(env.db, 'subscription_history_settings')).toEqual([]);
    await enable(env);
    const stored = await readOwnerHistorySettings(env.ctx, owner());
    env.clock.now += HOUR;
    expect(await updateOwnerHistorySettings(env.ctx, owner(), {})).toEqual(stored);
    expect(await updateOwnerHistorySettings(env.ctx, owner(), { historyEnabled: true })).toEqual(stored);
    expect(await auditCount()).toBe(1);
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
    expect((await history(env, await accountOf(env, a), owner(), 1)).providerReported.series[0]?.points).toHaveLength(
      2,
    );
  });

  it('keeps one period when devices report its reset time a second or so apart', async () => {
    const env = await setup();
    await enable(env);
    const first = device('ak-cli-1');
    const second = device('ak-cli-2');
    const a = await pair(env, first, 'dev-a');
    const b = await pair(env, second, 'dev-b');
    // Reset times derived from "resets in N seconds" drift by a second between readings.
    const reset = RESET + 20 * SECOND;
    expect(await submit(env, first, a, { observedAt: T0, remaining: 70, resetAt: reset })).toMatchObject({ ok: true });
    expect(
      await submit(env, second, b, { observedAt: T0 + SECOND, remaining: 69, resetAt: reset + SECOND }),
    ).toMatchObject({ ok: true });
    env.clock.now = T0 + HISTORY_BUCKET_SECONDS * SECOND;
    expect(
      await submit(env, first, a, { observedAt: env.clock.now, remaining: 60, resetAt: reset - SECOND }),
    ).toMatchObject({ ok: true });
    const stored = await rows(env.db, 'subscription_history_samples');
    expect(stored).toHaveLength(2);
    expect(new Set(stored.map((row) => row.period_reset_at))).toEqual(new Set([RESET]));
    const points = (await history(env, await accountOf(env, a), owner(), 1)).providerReported.series[0]?.points ?? [];
    expect(points.map((point) => point.periodResetAt)).toEqual([
      new Date(RESET).toISOString(),
      new Date(RESET).toISOString(),
    ]);
  });

  it('keeps one period when the reset time jitters across the half minute', async () => {
    const env = await setup();
    await enable(env);
    const who = device();
    const grant = await pair(env, who, 'dev-a');
    // A reset at :30 seen a second apart rounds to two different minutes; each bucket must still
    // land in the period stored first.
    const reset = RESET + 30 * SECOND;
    const readings = [reset + 400, reset - 400, reset + SECOND, reset - SECOND];
    for (const [index, resetAt] of readings.entries()) {
      env.clock.now = T0 + index * HISTORY_BUCKET_SECONDS * SECOND;
      expect(
        await submit(env, who, grant, { observedAt: env.clock.now, remaining: 70 - index, resetAt }),
      ).toMatchObject({ ok: true });
    }
    const stored = await rows(env.db, 'subscription_history_samples');
    expect(stored).toHaveLength(readings.length);
    expect(new Set(stored.map((row) => row.period_reset_at))).toEqual(new Set([RESET + MINUTE]));
    // A reset far from the stored one still starts a new period.
    env.clock.now = T0 + readings.length * HISTORY_BUCKET_SECONDS * SECOND;
    await submit(env, who, grant, { observedAt: env.clock.now, remaining: 100, resetAt: RESET + 7 * DAY });
    const periods = (await rows(env.db, 'subscription_history_samples')).map((row) => row.period_reset_at);
    expect(new Set(periods)).toEqual(new Set([RESET + MINUTE, RESET + 7 * DAY]));
  });

  it('never refuses a submission because its history write failed, and logs no value', async () => {
    const env = await setup();
    await enable(env);
    const who = device();
    const grant = await pair(env, who, 'dev-a');
    // A database that fails every batch touching the history samples, and nothing else.
    const sqlOf = new WeakMap<SqlStatement, string>();
    const track = (statement: SqlStatement, sql: string): SqlStatement => {
      sqlOf.set(statement, sql);
      const bind = statement.bind.bind(statement);
      statement.bind = (...values: SqlValue[]) => track(bind(...values), sql);
      return statement;
    };
    const failing: SqlDatabase = {
      prepare: (sql) => track(env.db.prepare(sql), sql),
      batch: async (list) => {
        if (list.some((statement) => sqlOf.get(statement)?.includes('subscription_history_samples'))) {
          throw new Error(`injected failure remaining 37 ${KEY_A}`);
        }
        return env.db.batch(list);
      },
    };
    const failEnv = { ...env, db: failing, ctx: { ...env.ctx, db: failing } };
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(await submit(failEnv, who, grant, { observedAt: T0, remaining: 37 })).toMatchObject({ ok: true });
      const lines = logged.mock.calls.map((call) => String(call[0]));
      const line = lines.find((text) => text.includes('history_write_failed'));
      expect(line).toBeDefined();
      for (const secret of ['remaining', KEY_A, 'injected', grant.bindingId ?? 'missing', 'dev-a']) {
        expect(line).not.toContain(secret);
      }
    } finally {
      logged.mockRestore();
    }
    // The snapshot is stored; only its history sample is missing.
    expect(await rows(env.db, 'subscription_window_samples')).toMatchObject([{ remaining_percent: 37 }]);
    expect(await rows(env.db, 'subscription_history_samples')).toEqual([]);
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

  it('keeps the whole retention for an account with three windows, and reads all of it', async () => {
    const env = await setup();
    const db = env.db;
    await db.batch(
      settingsStatements(
        db,
        OWNER,
        { historyEnabled: true, alertsEnabled: false, retentionDays: 30, lowQuotaPercent: 10 },
        T0,
      ),
    );
    const snapshot = (observedAt: number) =>
      validateSnapshot(JSON.parse(snapshotText({ observedAt, groups: ['g1', 'g2', 'g3'] })));
    // Every 15-minute bucket of 30 days fills, as a device polling every minute fills it.
    const buckets = (30 * DAY) / (HISTORY_BUCKET_SECONDS * SECOND);
    const start = T0 - 30 * DAY + HISTORY_BUCKET_SECONDS * SECOND;
    const now = start + (buckets - 1) * HISTORY_BUCKET_SECONDS * SECOND;
    for (let i = 0; i < buckets; i += 1) {
      const at = start + i * HISTORY_BUCKET_SECONDS * SECOND;
      const insert = historyStatement(db, OWNER, 'sa_x', snapshot(at));
      if (!insert) throw new Error('no history statement');
      await db.batch([insert, historyPruneStatement(db, OWNER, at)]);
    }
    const { count } = (await db
      .prepare('SELECT COUNT(*) AS count FROM subscription_history_samples WHERE owner = ?')
      .bind(OWNER)
      .first<{ count: number }>()) ?? { count: 0 };
    expect(count).toBe(buckets * 3);
    const answered = await readHistory(db, OWNER, 'sa_x', now, 30);
    expect(answered.truncated).toBe(false);
    expect(answered.series).toHaveLength(3);
    for (const series of answered.series) {
      expect(series.points.length).toBeLessThanOrEqual(MAX_HISTORY_POINTS_PER_SERIES);
      // The oldest point is within one step of the start of the retention: all 30 days are answered.
      expect(Date.parse(series.points[0]?.at ?? '')).toBeLessThan(now - 30 * DAY + answered.stepSeconds * SECOND * 2);
      expect(series.points[series.points.length - 1]?.at).toBe(new Date(now).toISOString());
    }
  });

  it('prunes by age only after a write that added a sample, a bounded number of rows at a time', async () => {
    const env = await setup();
    await enable(env, { retentionDays: 1 });
    const statements: string[] = [];
    const recording: SqlDatabase = {
      prepare: (sql) => {
        statements.push(sql);
        return env.db.prepare(sql);
      },
      batch: (list) => env.db.batch(list),
    };
    const recEnv = { ...env, db: recording, ctx: { ...env.ctx, db: recording } };
    const who = device();
    const grant = await pair(env, who, 'dev-a');
    const prunes = () => statements.filter((sql) => /DELETE FROM subscription_history_samples/.test(sql)).length;
    expect(await submit(recEnv, who, grant, { observedAt: env.clock.now })).toMatchObject({ ok: true });
    expect(prunes()).toBe(1);
    // A second reading in the same bucket adds nothing, so nothing is pruned.
    expect(await submit(recEnv, who, grant, { observedAt: env.clock.now })).toMatchObject({ ok: true });
    expect(prunes()).toBe(1);
    // A backlog older than the retention is cleared a bounded batch at a time.
    const old = T0 - 10 * DAY;
    const backlog = MAX_HISTORY_PRUNE_ROWS + 20;
    for (let i = 0; i < backlog; i += 1) {
      const insert = historyStatement(
        env.db,
        OWNER,
        'sa_old',
        validateSnapshot(JSON.parse(snapshotText({ observedAt: old + i * HISTORY_BUCKET_SECONDS * SECOND }))),
      );
      if (insert) await env.db.batch([insert]);
    }
    const count = async () =>
      (
        await env.db
          .prepare("SELECT COUNT(*) AS n FROM subscription_history_samples WHERE account_id = 'sa_old'")
          .first<{ n: number }>()
      )?.n;
    expect(await count()).toBe(backlog);
    await env.db.batch([historyPruneStatement(env.db, OWNER, env.clock.now)]);
    expect(await count()).toBe(20);
    await env.db.batch([historyPruneStatement(env.db, OWNER, env.clock.now)]);
    expect(await count()).toBe(0);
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
  /** Lists the alerts a minute later, so this read evaluates (reads evaluate at most once a minute). */
  async function alerts(env: Env, status: 'open' | 'resolved' | 'all' = 'all') {
    env.clock.now += ALERT_EVALUATION_INTERVAL_MS;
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
    // The low window's period ended: that is a reset, not a recovery.
    expect(await alerts(env, 'resolved')).toMatchObject([{ rule: 'low_quota', resolution: 'reset' }]);
    await submit(env, who, grant, { observedAt: env.clock.now, remaining: 100, resetAt: reset + 7 * DAY });
    expect(await alerts(env, 'open')).toEqual([]);
    expect(await alerts(env, 'resolved')).toMatchObject([
      { rule: 'window_reset', resolution: 'recovered' },
      { rule: 'low_quota', resolution: 'reset' },
    ]);
  });

  it('starts a low-quota alert afresh in a new period, never counting it as a return', async () => {
    const env = await setup();
    await enable(env);
    const who = device();
    const grant = await pair(env, who, 'dev-a');
    const reset = T0 + HOUR;
    await submit(env, who, grant, { observedAt: env.clock.now, remaining: 5, resetAt: reset });
    const [first] = await alerts(env, 'open');
    // Read straight into the next period, still low, without an evaluation at the reset.
    env.clock.now = reset + MINUTE;
    await submit(env, who, grant, { observedAt: env.clock.now, remaining: 4, resetAt: reset + 7 * DAY });
    const [renewed] = await alerts(env, 'open');
    expect(renewed).toMatchObject({ id: first?.id, rule: 'low_quota', reopenCount: 0 });
    expect(Date.parse(renewed?.firstSeenAt ?? '')).toBeGreaterThan(Date.parse(first?.firstSeenAt ?? ''));
    // Through a reset seen in between: the reset closes it, the next low period opens it afresh.
    const next = reset + 7 * DAY;
    // A reading just before that period ends keeps the device from going stale.
    env.clock.now = next - 2 * MINUTE;
    await submit(env, who, grant, { observedAt: env.clock.now, remaining: 4, resetAt: next });
    env.clock.now = next;
    expect(await alerts(env, 'open')).toMatchObject([{ rule: 'window_reset' }]);
    await submit(env, who, grant, { observedAt: env.clock.now, remaining: 3, resetAt: next + 7 * DAY });
    expect(await alerts(env, 'open')).toMatchObject([{ id: first?.id, rule: 'low_quota', reopenCount: 0 }]);
  });

  it('starts a recovered low-quota alert afresh when it comes back in a new period', async () => {
    const env = await setup();
    await enable(env);
    const who = device();
    const grant = await pair(env, who, 'dev-a');
    const reset = T0 + HOUR;
    await submit(env, who, grant, { observedAt: env.clock.now, remaining: 5, resetAt: reset });
    const [first] = await alerts(env, 'open');
    // Recovered within its period, for example after a top-up.
    await submit(env, who, grant, { observedAt: env.clock.now, remaining: 60, resetAt: reset });
    expect(await alerts(env, 'resolved')).toMatchObject([{ id: first?.id, resolution: 'recovered' }]);
    // Low again only in the next period: a new alert, not a return.
    env.clock.now = reset + MINUTE;
    await submit(env, who, grant, { observedAt: env.clock.now, remaining: 4, resetAt: reset + 7 * DAY });
    expect(await alerts(env, 'open')).toMatchObject([{ id: first?.id, rule: 'low_quota', reopenCount: 0 }]);
    // Low again within that same period after a recovery: a return.
    await submit(env, who, grant, { observedAt: env.clock.now, remaining: 60, resetAt: reset + 7 * DAY });
    expect(await alerts(env, 'open')).toEqual([]);
    await submit(env, who, grant, { observedAt: env.clock.now, remaining: 3, resetAt: reset + 7 * DAY });
    expect(await alerts(env, 'open')).toMatchObject([{ id: first?.id, rule: 'low_quota', reopenCount: 1 }]);
  });

  it('resolves a device alert as removed when its binding is unlinked', async () => {
    const env = await setup();
    await enable(env);
    const who = device();
    const grant = await pair(env, who, 'dev-a');
    await submit(env, who, grant, { observedAt: env.clock.now, status: 'error' });
    expect(await alerts(env, 'open')).toMatchObject([{ rule: 'reconnect_needed', bindingId: grant.bindingId }]);
    expect((await unlinkSubscriptionBinding(env.ctx, owner(), grant.bindingId ?? '')).ok).toBe(true);
    expect(await alerts(env, 'open')).toEqual([]);
    expect(await alerts(env, 'resolved')).toMatchObject([{ rule: 'reconnect_needed', resolution: 'removed' }]);
  });

  it("moves a binding's alert to the account it is linked to now", async () => {
    const env = await setup();
    await enable(env);
    const who = device();
    const grant = await pair(env, who, 'dev-a');
    const accountId = await accountOf(env, grant);
    await submit(env, who, grant, { observedAt: env.clock.now, status: 'error' });
    expect(await alerts(env, 'open')).toMatchObject([{ rule: 'reconnect_needed', accountId }]);
    // As if the binding had been relinked from another account: the alert row still names that one.
    await env.db.prepare("UPDATE subscription_alerts SET account_id = 'sa_previous' WHERE owner = ?").bind(OWNER).run();
    expect(await alerts(env, 'open')).toMatchObject([{ rule: 'reconnect_needed', accountId }]);
    await env.db
      .prepare(
        "UPDATE subscription_alerts SET account_id = 'sa_previous', status = 'resolved', resolution = 'recovered' WHERE owner = ?",
      )
      .bind(OWNER)
      .run();
    expect(await alerts(env, 'open')).toMatchObject([{ rule: 'reconnect_needed', accountId, reopenCount: 1 }]);
  });

  it('evaluates at most once a minute per owner, and at once after a settings change', async () => {
    const env = await setup();
    await enable(env);
    const who = device();
    const grant = await pair(env, who, 'dev-a');
    const list = async () => {
      const listed = await listOwnerAlerts(env.ctx, owner(), { status: 'open' });
      if (!listed.ok) throw new Error(listed.error);
      return listed.value.alerts;
    };
    expect(await list()).toEqual([]);
    await submit(env, who, grant, { observedAt: env.clock.now, remaining: 5 });
    // Within the minute the read lists what is stored and writes nothing.
    expect(await list()).toEqual([]);
    expect(await rows(env.db, 'subscription_alerts')).toEqual([]);
    env.clock.now += ALERT_EVALUATION_INTERVAL_MS;
    expect(await list()).toMatchObject([{ rule: 'low_quota' }]);
    // A threshold change takes effect on the next read.
    await enable(env, { lowQuotaPercent: 2 });
    expect(await list()).toEqual([]);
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
    expect(planAlertChanges(existing, [], T0, { samplesTruncated: true })).toEqual([
      { op: 'resolve', id: 'b', resolution: 'recovered' },
    ]);
    expect(planAlertChanges(existing, [], T0, { bindingsTruncated: true })).toEqual([
      { op: 'resolve', id: 'a', resolution: 'recovered' },
    ]);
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
