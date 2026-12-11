import type { SqlDatabase, SqlStatement } from '../store/sql.js';
import {
  type SourceKind,
  type SubscriptionSnapshot,
  snapshotReplaces,
  type WindowKind,
  type WindowStatus,
} from './snapshot.js';
import { newSubscriptionId } from './subscription-store.js';

/**
 * Opt-in quota history, its retention and deletion, and the owner-entered subscription cost
 * (migration `0034_subscription_history`, ADR 0027 addendum for #80). History is off until the owner
 * turns it on; while it is off nothing is written, and turning it off deletes what was kept.
 *
 * A history sample keeps only the allowlisted window fields of a stored snapshot: the gateway's own
 * account id, the pool's workspace and group, the window's kind and duration, used and remaining
 * percentages, status, source kind and the reset time that names its period. It never keeps a
 * binding or device id, an integration, an identity digest or the exact observation time: the time
 * is cut to a {@link HISTORY_BUCKET_SECONDS} bucket, and one sample per window, bucket and reset
 * period is kept (the first to arrive), so the same pool reported by three devices counts once and a
 * retry adds nothing. A reset inside a bucket starts a new period, so the last reading before the
 * reset and the first after it are both kept.
 *
 * Retention is enforced on the write path and on reads, never on the scheduled path: every history
 * write deletes the owner's samples older than the retention and the account's samples beyond
 * {@link MAX_HISTORY_ROWS_PER_ACCOUNT}, and reads ignore anything older than the retention.
 * Statements bind the owner and a constant number of values.
 */

/** Width of a history bucket: one sample per window, bucket and reset period. */
export const HISTORY_BUCKET_SECONDS = 900;
export const DEFAULT_RETENTION_DAYS = 30;
export const MIN_RETENTION_DAYS = 1;
export const MAX_RETENTION_DAYS = 90;
/** Remaining share at or below which a window raises a `low_quota` alert, unless the owner sets another. */
export const DEFAULT_LOW_QUOTA_PERCENT = 10;
export const MIN_LOW_QUOTA_PERCENT = 1;
export const MAX_LOW_QUOTA_PERCENT = 50;
/** Samples kept per account: the oldest buckets beyond it are deleted on the next write. */
export const MAX_HISTORY_ROWS_PER_ACCOUNT = 5000;
/** Samples one history read returns, newest kept when there are more. */
export const MAX_HISTORY_READ_ROWS = 2000;
/** The periods a subscription cost is stated for. */
export const COST_PERIODS = ['monthly', 'yearly'] as const;
export type CostPeriod = (typeof COST_PERIODS)[number];
/** Largest cost amount accepted, so a typo cannot produce an absurd figure. */
export const MAX_COST_AMOUNT = 1_000_000;
const CURRENCY = /^[A-Z]{3}$/;

const DAY_MS = 86_400_000;
const BUCKET_MS = HISTORY_BUCKET_SECONDS * 1000;
const iso = (ms: number) => new Date(ms).toISOString();

export interface HistorySettings {
  historyEnabled: boolean;
  alertsEnabled: boolean;
  retentionDays: number;
  lowQuotaPercent: number;
  /** When the owner last changed them, or null while they are the defaults. */
  updatedAt: string | null;
}

export type HistorySettingsPatch = Partial<Omit<HistorySettings, 'updatedAt'>>;

export const DEFAULT_HISTORY_SETTINGS: HistorySettings = {
  historyEnabled: false,
  alertsEnabled: false,
  retentionDays: DEFAULT_RETENTION_DAYS,
  lowQuotaPercent: DEFAULT_LOW_QUOTA_PERCENT,
  updatedAt: null,
};

interface SettingsRow {
  history_enabled: number;
  alerts_enabled: number;
  retention_days: number;
  low_quota_percent: number;
  updated_at: number;
}

/** The owner's history and alert settings; the defaults (both off) when the owner never set them. One query. */
export async function getHistorySettings(db: SqlDatabase, owner: string): Promise<HistorySettings> {
  const row = await db
    .prepare(
      `SELECT history_enabled, alerts_enabled, retention_days, low_quota_percent, updated_at
       FROM subscription_history_settings WHERE owner = ?`,
    )
    .bind(owner)
    .first<SettingsRow>();
  if (!row) return { ...DEFAULT_HISTORY_SETTINGS };
  return {
    historyEnabled: row.history_enabled === 1,
    alertsEnabled: row.alerts_enabled === 1,
    retentionDays: row.retention_days,
    lowQuotaPercent: row.low_quota_percent,
    updatedAt: iso(row.updated_at),
  };
}

const whole = (value: number, min: number, max: number) => Number.isInteger(value) && value >= min && value <= max;

/** The field of `patch` that is out of range, or null. */
export function invalidSettingsField(patch: HistorySettingsPatch): string | null {
  if (patch.retentionDays !== undefined && !whole(patch.retentionDays, MIN_RETENTION_DAYS, MAX_RETENTION_DAYS)) {
    return 'retentionDays';
  }
  if (
    patch.lowQuotaPercent !== undefined &&
    !whole(patch.lowQuotaPercent, MIN_LOW_QUOTA_PERCENT, MAX_LOW_QUOTA_PERCENT)
  ) {
    return 'lowQuotaPercent';
  }
  return null;
}

/**
 * The statements that store `next` as the owner's settings: an upsert, and the deletions the change
 * implies. Turning history off deletes every stored sample; turning alerts off deletes every alert;
 * a shorter retention deletes the samples now outside it. Statement 0 is the upsert.
 */
export function settingsStatements(
  db: SqlDatabase,
  owner: string,
  next: Omit<HistorySettings, 'updatedAt'>,
  now: number,
): SqlStatement[] {
  const statements = [
    db
      .prepare(
        `INSERT INTO subscription_history_settings (owner, id, history_enabled, alerts_enabled, retention_days,
           low_quota_percent, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (owner) DO UPDATE SET history_enabled = excluded.history_enabled,
           alerts_enabled = excluded.alerts_enabled, retention_days = excluded.retention_days,
           low_quota_percent = excluded.low_quota_percent, updated_at = excluded.updated_at`,
      )
      .bind(
        owner,
        newSubscriptionId('sh'),
        next.historyEnabled ? 1 : 0,
        next.alertsEnabled ? 1 : 0,
        next.retentionDays,
        next.lowQuotaPercent,
        now,
        now,
      ),
  ];
  if (!next.historyEnabled) {
    statements.push(db.prepare('DELETE FROM subscription_history_samples WHERE owner = ?').bind(owner));
  } else {
    statements.push(
      db
        .prepare('DELETE FROM subscription_history_samples WHERE owner = ? AND bucket_at < ?')
        .bind(owner, now - next.retentionDays * DAY_MS),
    );
  }
  if (!next.alertsEnabled) {
    statements.push(db.prepare('DELETE FROM subscription_alerts WHERE owner = ?').bind(owner));
  }
  return statements;
}

/** The bucket an observation falls in: its time cut to {@link HISTORY_BUCKET_SECONDS}. */
export const bucketOf = (ms: number) => Math.floor(ms / BUCKET_MS) * BUCKET_MS;

/**
 * The statements that add a stored snapshot to the owner's history, or none when the snapshot
 * stores no window (`unknown` and `error` keep the last figures and add nothing). Each statement
 * re-checks that the owner turned history on, so the write is a no-op while it is off, and the
 * pruning of the owner's samples beyond the retention and of the account's beyond
 * {@link MAX_HISTORY_ROWS_PER_ACCOUNT} rides on the same batch. Three statements at most.
 */
export function historyStatements(
  db: SqlDatabase,
  owner: string,
  accountId: string,
  snapshot: Pick<SubscriptionSnapshot, 'status' | 'observedAt' | 'pools' | 'source'>,
  now: number,
): SqlStatement[] {
  if (snapshotReplaces(snapshot.status) === 'none') return [];
  const bucket = bucketOf(Date.parse(snapshot.observedAt));
  // The allowlist: nothing else of the snapshot reaches the history.
  const windows = snapshot.pools.flatMap((pool) =>
    pool.windows.map((window) => ({
      workspace: pool.workspace ?? '',
      group: pool.group,
      kind: window.kind,
      duration: window.durationSeconds ?? 0,
      period: window.resetAt === null ? 0 : Date.parse(window.resetAt),
      used: window.usedPercent,
      remaining: window.remainingPercent,
      status: window.status,
    })),
  );
  if (windows.length === 0) return [];
  const enabled = 'EXISTS (SELECT 1 FROM subscription_history_settings WHERE owner = ? AND history_enabled = 1)';
  return [
    db
      .prepare(
        `INSERT OR IGNORE INTO subscription_history_samples (owner, account_id, workspace, quota_group, kind,
           duration_seconds, period_reset_at, bucket_at, used_percent, remaining_percent, status, source_kind)
         SELECT ?, ?, json_extract(value, '$.workspace'), json_extract(value, '$.group'), json_extract(value, '$.kind'),
           json_extract(value, '$.duration'), json_extract(value, '$.period'), ?, json_extract(value, '$.used'),
           json_extract(value, '$.remaining'), json_extract(value, '$.status'), ?
         FROM json_each(?) WHERE ${enabled}`,
      )
      .bind(owner, accountId, bucket, snapshot.source.kind, JSON.stringify(windows), owner),
    db
      .prepare(
        `DELETE FROM subscription_history_samples WHERE owner = ? AND bucket_at < ? - ${DAY_MS} * COALESCE(
           (SELECT retention_days FROM subscription_history_settings WHERE owner = ?), ${DEFAULT_RETENTION_DAYS})`,
      )
      .bind(owner, now, owner),
    db
      .prepare(
        `DELETE FROM subscription_history_samples WHERE owner = ? AND account_id = ? AND bucket_at < (
           SELECT bucket_at FROM subscription_history_samples WHERE owner = ? AND account_id = ?
           ORDER BY bucket_at DESC LIMIT 1 OFFSET ?)`,
      )
      .bind(owner, accountId, owner, accountId, MAX_HISTORY_ROWS_PER_ACCOUNT),
  ];
}

/** One stored point of a window's history. */
export interface HistoryPoint {
  /** Start of the bucket the reading fell in, never the exact observation time. */
  at: string;
  /** The reset time of the period the reading belongs to, or null when the provider gave none. */
  periodResetAt: string | null;
  usedPercent: number | null;
  remainingPercent: number | null;
  status: WindowStatus;
  sourceKind: SourceKind;
}

/** One window's history, oldest point first. */
export interface HistorySeries {
  workspace: string | null;
  group: string;
  kind: WindowKind;
  durationSeconds: number | null;
  points: HistoryPoint[];
}

export interface AccountHistory {
  series: HistorySeries[];
  /** True when more than {@link MAX_HISTORY_READ_ROWS} samples matched and the oldest were left out. */
  truncated: boolean;
}

interface HistoryRow {
  workspace: string;
  quota_group: string;
  kind: WindowKind;
  duration_seconds: number;
  period_reset_at: number;
  bucket_at: number;
  used_percent: number | null;
  remaining_percent: number | null;
  status: WindowStatus;
  source_kind: SourceKind;
}

/**
 * The account's history since `since` (ms, already bounded by the retention), one series per pool
 * window, oldest point first. One query of at most {@link MAX_HISTORY_READ_ROWS} rows, newest kept.
 */
export async function readHistory(
  db: SqlDatabase,
  owner: string,
  accountId: string,
  since: number,
): Promise<AccountHistory> {
  const { results } = await db
    .prepare(
      `SELECT workspace, quota_group, kind, duration_seconds, period_reset_at, bucket_at, used_percent,
         remaining_percent, status, source_kind
       FROM subscription_history_samples WHERE owner = ? AND account_id = ? AND bucket_at >= ?
       ORDER BY bucket_at DESC, period_reset_at DESC LIMIT ?`,
    )
    .bind(owner, accountId, since, MAX_HISTORY_READ_ROWS + 1)
    .all<HistoryRow>();
  const truncated = results.length > MAX_HISTORY_READ_ROWS;
  const series = new Map<string, HistorySeries>();
  for (const row of results.slice(0, MAX_HISTORY_READ_ROWS).reverse()) {
    const key = JSON.stringify([row.workspace, row.quota_group, row.kind, row.duration_seconds]);
    let entry = series.get(key);
    if (!entry) {
      entry = {
        workspace: row.workspace === '' ? null : row.workspace,
        group: row.quota_group,
        kind: row.kind,
        durationSeconds: row.duration_seconds === 0 ? null : row.duration_seconds,
        points: [],
      };
      series.set(key, entry);
    }
    entry.points.push({
      at: iso(row.bucket_at),
      periodResetAt: row.period_reset_at === 0 ? null : iso(row.period_reset_at),
      usedPercent: row.used_percent,
      remainingPercent: row.remaining_percent,
      status: row.status,
      sourceKind: row.source_kind,
    });
  }
  return { series: [...series.values()], truncated };
}

/** Deletes the owner's history, of one account or of all. Statement 0 reports the rows deleted. */
export function deleteHistoryStatement(db: SqlDatabase, owner: string, accountId?: string): SqlStatement {
  return accountId
    ? db.prepare('DELETE FROM subscription_history_samples WHERE owner = ? AND account_id = ?').bind(owner, accountId)
    : db.prepare('DELETE FROM subscription_history_samples WHERE owner = ?').bind(owner);
}

/** What the owner says they pay for a subscription: their own figure, never a provider's bill. */
export interface SubscriptionCost {
  amount: number;
  currency: string;
  period: CostPeriod;
  updatedAt: string;
}

export interface SubscriptionCostInput {
  amount: number;
  currency: string;
  period: CostPeriod;
}

/** The field of a cost that is invalid, or null. */
export function invalidCostField(input: SubscriptionCostInput): string | null {
  if (!Number.isFinite(input.amount) || input.amount < 0 || input.amount > MAX_COST_AMOUNT) return 'amount';
  if (!CURRENCY.test(input.currency)) return 'currency';
  if (!(COST_PERIODS as readonly string[]).includes(input.period)) return 'period';
  return null;
}

/** The cost the owner entered for an account, or null. One query. */
export async function getCost(db: SqlDatabase, owner: string, accountId: string): Promise<SubscriptionCost | null> {
  const row = await db
    .prepare('SELECT amount, currency, period, updated_at FROM subscription_costs WHERE owner = ? AND account_id = ?')
    .bind(owner, accountId)
    .first<{ amount: number; currency: string; period: CostPeriod; updated_at: number }>();
  return row
    ? { amount: row.amount, currency: row.currency, period: row.period, updatedAt: iso(row.updated_at) }
    : null;
}

/**
 * Stores (or, with null, clears) the cost of one of the owner's accounts, only while the account
 * exists. Statement 0 reports whether it applied.
 */
export function costStatement(
  db: SqlDatabase,
  owner: string,
  accountId: string,
  cost: SubscriptionCostInput | null,
  now: number,
): SqlStatement {
  if (cost === null) {
    return db.prepare('DELETE FROM subscription_costs WHERE owner = ? AND account_id = ?').bind(owner, accountId);
  }
  return db
    .prepare(
      `INSERT INTO subscription_costs (owner, account_id, amount, currency, period, updated_at)
       SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM subscription_accounts WHERE owner = ? AND id = ?)
       ON CONFLICT (owner, account_id) DO UPDATE SET amount = excluded.amount, currency = excluded.currency,
         period = excluded.period, updated_at = excluded.updated_at`,
    )
    .bind(owner, accountId, cost.amount, cost.currency, cost.period, now, owner, accountId);
}
