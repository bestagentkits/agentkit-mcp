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
 * Retention is enforced on the write path and on reads, never on the scheduled path: a history
 * write that added a sample deletes up to {@link MAX_HISTORY_PRUNE_ROWS} of the owner's samples
 * older than the retention, and reads ignore anything older than the retention. Storage is bounded
 * by age alone: at most {@link MAX_HISTORY_WINDOWS} windows per snapshot, one sample per window and
 * bucket (two at a reset), for at most {@link MAX_RETENTION_DAYS} days. Statements bind the owner
 * and a constant number of values.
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
/** Windows of one snapshot the history keeps, in the snapshot's order; the rest are not recorded. */
export const MAX_HISTORY_WINDOWS = 16;
/** Expired samples one write deletes; a longer backlog is cleared by the next writes. */
export const MAX_HISTORY_PRUNE_ROWS = 500;
/** Points one series of a history read carries at most: longer periods are read at a coarser step. */
export const MAX_HISTORY_POINTS_PER_SERIES = 240;
/** Samples one history read returns, newest kept when there are more. */
export const MAX_HISTORY_READ_ROWS = 2 * MAX_HISTORY_POINTS_PER_SERIES * MAX_HISTORY_WINDOWS;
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
  alerts_evaluated_at: number | null;
}

/**
 * The owner's history and alert settings, the defaults (both off) when the owner never set them,
 * and when their alerts were last evaluated (null when never, or since the settings last changed).
 * One query.
 */
export async function loadHistorySettings(
  db: SqlDatabase,
  owner: string,
): Promise<{ settings: HistorySettings; alertsEvaluatedAt: number | null }> {
  const row = await db
    .prepare(
      `SELECT history_enabled, alerts_enabled, retention_days, low_quota_percent, updated_at, alerts_evaluated_at
       FROM subscription_history_settings WHERE owner = ?`,
    )
    .bind(owner)
    .first<SettingsRow>();
  if (!row) return { settings: { ...DEFAULT_HISTORY_SETTINGS }, alertsEvaluatedAt: null };
  return {
    settings: {
      historyEnabled: row.history_enabled === 1,
      alertsEnabled: row.alerts_enabled === 1,
      retentionDays: row.retention_days,
      lowQuotaPercent: row.low_quota_percent,
      updatedAt: iso(row.updated_at),
    },
    alertsEvaluatedAt: row.alerts_evaluated_at,
  };
}

/** The owner's history and alert settings; the defaults (both off) when the owner never set them. One query. */
export async function getHistorySettings(db: SqlDatabase, owner: string): Promise<HistorySettings> {
  return (await loadHistorySettings(db, owner)).settings;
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
 * The statements that store `next` as the owner's settings: an upsert, which also makes the next
 * alert read evaluate, and the deletions the change implies. Turning history off deletes every stored sample; turning alerts off deletes every alert;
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
           low_quota_percent = excluded.low_quota_percent, updated_at = excluded.updated_at,
           alerts_evaluated_at = NULL`,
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

const MINUTE_MS = 60_000;
/**
 * How far apart, in milliseconds, two reset times of one window may be and still name the same
 * period: a write snaps to the window's latest stored period when it is this close.
 */
export const PERIOD_SNAP_MS = 90_000;
/**
 * The period a reset time names, rounded to the minute: integrations that derive the reset time
 * from a relative "resets in N seconds" report it a second or so apart from one reading to the next,
 * and that jitter must not start a new period. Rounding alone still splits a reset near `:30` s, so
 * {@link historyStatement} also snaps to the window's latest stored period within
 * {@link PERIOD_SNAP_MS}.
 */
export const periodOf = (resetAt: string | null) =>
  resetAt === null ? 0 : Math.round(Date.parse(resetAt) / MINUTE_MS) * MINUTE_MS;

/**
 * The step, in buckets, a read of `days` uses so one series carries at most
 * {@link MAX_HISTORY_POINTS_PER_SERIES} points (steps align to the epoch, so a period may touch one
 * more step than it spans): 1, every bucket, up to two and a half days.
 */
export const historyStepBuckets = (days: number) =>
  Math.max(1, Math.ceil((days * DAY_MS) / BUCKET_MS / (MAX_HISTORY_POINTS_PER_SERIES - 1)));

/**
 * The statement that adds a stored snapshot to the owner's history, or null when the snapshot
 * stores no window (`unknown` and `error` keep the last figures and add nothing). It re-checks that
 * the owner turned history on, so the write is a no-op while it is off. Its change count says
 * whether a new sample was added: only then is {@link historyPruneStatement} worth running.
 */
export function historyStatement(
  db: SqlDatabase,
  owner: string,
  accountId: string,
  snapshot: Pick<SubscriptionSnapshot, 'status' | 'observedAt' | 'pools' | 'source'>,
): SqlStatement | null {
  if (snapshotReplaces(snapshot.status) === 'none') return null;
  const bucket = bucketOf(Date.parse(snapshot.observedAt));
  // The allowlist: nothing else of the snapshot reaches the history.
  const windows = snapshot.pools
    .flatMap((pool) =>
      pool.windows.map((window) => ({
        workspace: pool.workspace ?? '',
        group: pool.group,
        kind: window.kind,
        duration: window.durationSeconds ?? 0,
        period: periodOf(window.resetAt),
        used: window.usedPercent,
        remaining: window.remainingPercent,
        status: window.status,
      })),
    )
    .slice(0, MAX_HISTORY_WINDOWS);
  if (windows.length === 0) return null;
  const enabled = 'EXISTS (SELECT 1 FROM subscription_history_settings WHERE owner = ? AND history_enabled = 1)';
  // The window's latest stored period, kept when the new reset time is within PERIOD_SNAP_MS of it
  // (one primary-key lookup per window).
  const snapped = `COALESCE((SELECT CASE WHEN ABS(s.period_reset_at - w.period) <= ${PERIOD_SNAP_MS}
         THEN s.period_reset_at END
       FROM subscription_history_samples s WHERE s.owner = ? AND s.account_id = ? AND s.workspace = w.workspace
         AND s.quota_group = w.quota_group AND s.kind = w.kind AND s.duration_seconds = w.duration
       ORDER BY s.bucket_at DESC LIMIT 1), w.period)`;
  return db
    .prepare(
      `INSERT OR IGNORE INTO subscription_history_samples (owner, account_id, workspace, quota_group, kind,
         duration_seconds, period_reset_at, bucket_at, used_percent, remaining_percent, status, source_kind)
       SELECT ?, ?, w.workspace, w.quota_group, w.kind, w.duration, ${snapped}, ?, w.used, w.remaining, w.status, ?
       FROM (SELECT json_extract(value, '$.workspace') AS workspace, json_extract(value, '$.group') AS quota_group,
           json_extract(value, '$.kind') AS kind, json_extract(value, '$.duration') AS duration,
           json_extract(value, '$.period') AS period, json_extract(value, '$.used') AS used,
           json_extract(value, '$.remaining') AS remaining, json_extract(value, '$.status') AS status
         FROM json_each(?)) w
       WHERE ${enabled}`,
    )
    .bind(owner, accountId, owner, accountId, bucket, snapshot.source.kind, JSON.stringify(windows), owner);
}

/**
 * Deletes up to {@link MAX_HISTORY_PRUNE_ROWS} of the owner's samples older than their retention,
 * through the `(owner, bucket_at)` index. Run after a write that added a sample, so at most once per
 * bucket and window, never on every submission.
 */
export function historyPruneStatement(db: SqlDatabase, owner: string, now: number): SqlStatement {
  return db
    .prepare(
      `DELETE FROM subscription_history_samples WHERE owner = ? AND rowid IN (
         SELECT rowid FROM subscription_history_samples WHERE owner = ? AND bucket_at < ? - ${DAY_MS} * COALESCE(
           (SELECT retention_days FROM subscription_history_settings WHERE owner = ?), ${DEFAULT_RETENTION_DAYS})
         LIMIT ${MAX_HISTORY_PRUNE_ROWS})`,
    )
    .bind(owner, owner, now, owner);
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
  /** Seconds between two points of a series: the latest reading of each step is kept. */
  stepSeconds: number;
  /** True when more than {@link MAX_HISTORY_READ_ROWS} samples matched and the oldest were left out. */
  truncated: boolean;
}

interface HistoryRow {
  workspace: string;
  quota_group: string;
  kind: WindowKind;
  duration_seconds: number;
  period_reset_at: number;
  latest_at: number;
  used_percent: number | null;
  remaining_percent: number | null;
  status: WindowStatus;
  source_kind: SourceKind;
}

/**
 * The account's history over the last `days` before `now` (already bounded by the retention), one
 * series per pool window, oldest point first. A period longer than
 * {@link MAX_HISTORY_POINTS_PER_SERIES} buckets is read at a coarser step ({@link historyStepBuckets}),
 * keeping the latest reading of each step and period, so the whole period is answered. One query
 * of at most {@link MAX_HISTORY_READ_ROWS} rows, newest kept.
 */
export async function readHistory(
  db: SqlDatabase,
  owner: string,
  accountId: string,
  now: number,
  days: number,
): Promise<AccountHistory> {
  const step = historyStepBuckets(days) * BUCKET_MS;
  // SQLite answers the other columns of a MAX() group from the row holding the maximum.
  const { results } = await db
    .prepare(
      `SELECT workspace, quota_group, kind, duration_seconds, period_reset_at, MAX(bucket_at) AS latest_at,
         used_percent, remaining_percent, status, source_kind
       FROM subscription_history_samples WHERE owner = ? AND account_id = ? AND bucket_at >= ?
       GROUP BY workspace, quota_group, kind, duration_seconds, period_reset_at, bucket_at / CAST(? AS INTEGER)
       ORDER BY latest_at DESC, period_reset_at DESC LIMIT ?`,
    )
    .bind(owner, accountId, now - days * DAY_MS, step, MAX_HISTORY_READ_ROWS + 1)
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
      at: iso(row.latest_at),
      periodResetAt: row.period_reset_at === 0 ? null : iso(row.period_reset_at),
      usedPercent: row.used_percent,
      remainingPercent: row.remaining_percent,
      status: row.status,
      sourceKind: row.source_kind,
    });
  }
  return { series: [...series.values()], stepSeconds: step / 1000, truncated };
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
