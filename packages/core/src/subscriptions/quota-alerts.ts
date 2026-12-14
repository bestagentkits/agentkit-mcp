import { batchChanges, type SqlDatabase, type SqlStatement } from '../store/sql.js';
import {
  DEFAULT_FRESH_SECONDS,
  effectiveRemaining,
  mergeObservations,
  type SourceKind,
  type WindowKind,
  type WindowObservation,
  type WindowStatus,
} from './snapshot.js';
import { newSubscriptionId } from './subscription-store.js';

/**
 * Deduplicated quota alerts of one owner (migration `0034_subscription_history`, ADR 0027 addendum
 * for #80), modelled on the Attention Inbox of #63: one row per condition fingerprint, opened when
 * the condition holds and resolved when it ends: `reset` when a low window's period ended, `removed`
 * when its binding is no longer linked, `recovered` otherwise. A condition that comes back after
 * `recovered` re-opens the same row and counts the return; after `reset` or `removed` it starts
 * afresh (a new period or a new link is not a return). Alerts are evaluated when their owner reads
 * them on the trusted surface, at most once per {@link ALERT_EVALUATION_INTERVAL_MS}, from stored
 * state only, never on the scheduled path and never by asking a device or provider. One evaluation
 * is three reads and one batch of at most {@link MAX_ALERT_WRITES} changes, two prunes and the
 * evaluation time.
 *
 * Rules, each from what the gateway already stores:
 * - `low_quota`: a window that has not reset reads at or below the owner's threshold.
 * - `window_reset`: a window that read at or below the threshold has passed its reset time, so its
 *   figures no longer apply until a device reports again.
 * - `stale_device`: a linked binding sent no reading for {@link STALE_DEVICE_SECONDS}.
 * - `reconnect_needed`: a linked binding's last report says it could not observe (`error` or
 *   `unknown`), which usually means the provider sign-in on the device needs renewing.
 *
 * An alert names the gateway's own account and binding ids, the window and the device id the owner
 * already sees on the console; never an identity digest, integration, token or exact reading time.
 */

export const ALERT_RULES = ['low_quota', 'window_reset', 'stale_device', 'reconnect_needed'] as const;
export type AlertRule = (typeof ALERT_RULES)[number];
export const ALERT_SEVERITIES = ['info', 'warning', 'error'] as const;
export type AlertSeverity = (typeof ALERT_SEVERITIES)[number];
export const ALERT_STATUSES = ['open', 'resolved'] as const;
export type AlertStatus = (typeof ALERT_STATUSES)[number];
export const ALERT_FILTERS = ['open', 'resolved', 'all'] as const;
export const ALERT_RESOLUTIONS = ['recovered', 'reset', 'removed'] as const;
export type AlertResolution = (typeof ALERT_RESOLUTIONS)[number];
export type AlertFilter = (typeof ALERT_FILTERS)[number];

/** A linked binding with no reading for this long raises `stale_device`. */
export const STALE_DEVICE_SECONDS = 86_400;
/** Most open alerts per owner; a new condition past it waits for one to resolve. */
export const MAX_OPEN_ALERTS = 100;
/** Most resolved alerts kept per owner; older ones are pruned on evaluation. */
export const MAX_RESOLVED_ALERTS = 100;
/** Days a resolved alert is kept. */
export const RESOLVED_ALERT_RETENTION_DAYS = 30;
/** Most alert rows one evaluation writes; the rest wait for the next evaluation. */
export const MAX_ALERT_WRITES = 30;
/** An alert read evaluates at most once in this interval per owner; reads in between list what is stored. */
export const ALERT_EVALUATION_INTERVAL_MS = 60_000;
/** How stale `lastSeenAt` of a persisting alert may get before an evaluation refreshes it. */
export const ALERT_SEEN_REFRESH_MS = 5 * 60_000;
/** Linked bindings and window samples one evaluation reads. */
export const MAX_EVALUATED_BINDINGS = 100;
export const MAX_EVALUATED_SAMPLES = 1024;

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
/** Times shown to the owner are cut to the minute. */
const minuteIso = (ms: number) => new Date(Math.floor(ms / MINUTE_MS) * MINUTE_MS).toISOString();

/** What an alert row stores as JSON: the facts its condition rests on. */
export interface AlertDetail {
  workspace?: string | null;
  group?: string;
  kind?: WindowKind;
  durationSeconds?: number | null;
  remainingPercent?: number | null;
  resetAt?: string | null;
  deviceId?: string;
  lastStatus?: string | null;
}

/** One condition that holds now. */
export interface AlertCondition {
  fingerprint: string;
  rule: AlertRule;
  severity: AlertSeverity;
  accountId: string | null;
  bindingId: string | null;
  detail: AlertDetail;
}

export interface QuotaAlert {
  id: string;
  rule: AlertRule;
  severity: AlertSeverity;
  status: AlertStatus;
  accountId: string | null;
  bindingId: string | null;
  detail: AlertDetail;
  firstSeenAt: string;
  lastSeenAt: string;
  resolvedAt: string | null;
  resolution: AlertResolution | null;
  reopenCount: number;
}

/** A linked binding as evaluation reads it. */
export interface EvaluatedBinding {
  id: string;
  device_id: string;
  account_id: string;
  last_status: string | null;
  last_received_at: number | null;
  created_at: number;
}

/** A stored window sample as evaluation reads it, with the account it belongs to. */
export interface EvaluatedSample {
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
}

const iso = (ms: number) => new Date(ms).toISOString();

/**
 * The conditions that hold now, from the owner's linked bindings and stored samples. Pure: the
 * same input gives the same conditions in the same order. A pool several devices report is merged
 * first, so it raises one alert per window, not one per device.
 */
export function alertConditions(input: {
  samples: readonly EvaluatedSample[];
  bindings: readonly EvaluatedBinding[];
  now: number;
  lowQuotaPercent: number;
}): AlertCondition[] {
  const conditions: AlertCondition[] = [];
  const byAccount = new Map<string, WindowObservation[]>();
  for (const row of input.samples) {
    const list = byAccount.get(row.account_id) ?? [];
    list.push({
      workspace: row.workspace === '' ? null : row.workspace,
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
  for (const accountId of [...byAccount.keys()].sort()) {
    const pools = mergeObservations(byAccount.get(accountId) ?? [], input.now, DEFAULT_FRESH_SECONDS * 1000);
    for (const pool of pools) {
      for (const window of pool.windows) {
        const remaining = effectiveRemaining(window);
        if (remaining === null || remaining > input.lowQuotaPercent) continue;
        const expired = window.freshness === 'expired';
        const rule: AlertRule = expired ? 'window_reset' : 'low_quota';
        conditions.push({
          fingerprint: [
            rule,
            accountId,
            pool.workspace ?? '',
            pool.group,
            window.kind,
            window.durationSeconds ?? 0,
          ].join(':'),
          rule,
          severity: expired ? 'info' : remaining === 0 ? 'error' : 'warning',
          accountId,
          bindingId: null,
          detail: {
            workspace: pool.workspace,
            group: pool.group,
            kind: window.kind,
            durationSeconds: window.durationSeconds,
            remainingPercent: remaining,
            resetAt: window.resetAt,
          },
        });
      }
    }
  }
  const staleBefore = input.now - STALE_DEVICE_SECONDS * 1000;
  for (const binding of input.bindings) {
    const lastSeen = binding.last_received_at ?? binding.created_at;
    if (lastSeen < staleBefore) {
      conditions.push({
        fingerprint: `stale_device:${binding.id}`,
        rule: 'stale_device',
        severity: 'warning',
        accountId: binding.account_id,
        bindingId: binding.id,
        detail: { deviceId: binding.device_id },
      });
    }
    if (binding.last_status === 'error' || binding.last_status === 'unknown') {
      conditions.push({
        fingerprint: `reconnect_needed:${binding.id}`,
        rule: 'reconnect_needed',
        severity: 'error',
        accountId: binding.account_id,
        bindingId: binding.id,
        detail: { deviceId: binding.device_id, lastStatus: binding.last_status },
      });
    }
  }
  return conditions;
}

/** A stored alert row. */
export interface AlertRow {
  id: string;
  fingerprint: string;
  rule: AlertRule;
  severity: AlertSeverity;
  account_id: string | null;
  binding_id: string | null;
  detail: string;
  status: AlertStatus;
  first_seen_at: number;
  last_seen_at: number;
  resolved_at: number | null;
  resolution: string | null;
  reopen_count: number;
}

const ALERT_COLUMNS =
  'id, fingerprint, rule, severity, account_id, binding_id, detail, status, first_seen_at, last_seen_at, resolved_at, resolution, reopen_count';

/**
 * One change an evaluation makes. `reopen` counts a return after recovery; `renew` starts a row over
 * (new first-seen time, no return counted) for a new period or a new link.
 */
export type AlertChange =
  | { op: 'open'; condition: AlertCondition }
  | { op: 'reopen'; id: string; condition: AlertCondition }
  | { op: 'renew'; id: string; condition: AlertCondition }
  | { op: 'touch'; id: string; condition: AlertCondition }
  | { op: 'resolve'; id: string; resolution: AlertResolution };

const SAMPLE_RULES: ReadonlySet<AlertRule> = new Set(['low_quota', 'window_reset']);

/** The reset time stored with an alert row, in ms, or null. */
function storedResetAt(row: AlertRow): number | null {
  try {
    const resetAt = (JSON.parse(row.detail) as AlertDetail).resetAt;
    return typeof resetAt === 'string' ? Date.parse(resetAt) : null;
  } catch {
    return null;
  }
}

/** Whether a `low_quota` row names a period that has ended by `now`. */
function periodEnded(row: AlertRow, now: number): boolean {
  const resetAt = storedResetAt(row);
  return row.rule === 'low_quota' && resetAt !== null && resetAt <= now;
}

/** Whether a `low_quota` row's period has ended and the condition names another period. */
function inNewPeriod(row: AlertRow, condition: AlertCondition, now: number): boolean {
  return periodEnded(row, now) && storedResetAt(row) !== Date.parse(condition.detail.resetAt ?? '');
}

/** Why an open row whose condition no longer holds ends. */
function resolutionOf(row: AlertRow, now: number, linked: ReadonlySet<string> | undefined): AlertResolution {
  if (periodEnded(row, now)) return 'reset';
  if (row.binding_id !== null && linked && !linked.has(row.binding_id)) return 'removed';
  return 'recovered';
}

/**
 * The changes that bring the stored alerts in line with the conditions that hold now. Recovery
 * first, then new and returning conditions, then refreshes, at most {@link MAX_ALERT_WRITES} in all.
 * A rule whose input was cut at its read bound (`samplesTruncated`, `bindingsTruncated`) never
 * resolves, because a condition it did not see may still hold. `linkedBindings`, the bindings read
 * as linked, tells a binding that was unlinked or revoked (`removed`) from one that recovered.
 */
export function planAlertChanges(
  existing: readonly AlertRow[],
  conditions: readonly AlertCondition[],
  now: number,
  options: { samplesTruncated?: boolean; bindingsTruncated?: boolean; linkedBindings?: ReadonlySet<string> } = {},
): AlertChange[] {
  const byFingerprint = new Map(existing.map((row) => [row.fingerprint, row]));
  const holding = new Set(conditions.map((condition) => condition.fingerprint));
  const resolves: AlertChange[] = [];
  for (const row of existing) {
    if (row.status !== 'open' || holding.has(row.fingerprint)) continue;
    const truncated = SAMPLE_RULES.has(row.rule) ? options.samplesTruncated : options.bindingsTruncated;
    if (!truncated)
      resolves.push({ op: 'resolve', id: row.id, resolution: resolutionOf(row, now, options.linkedBindings) });
  }
  let open = existing.filter((row) => row.status === 'open').length - resolves.length;
  const arrivals: AlertChange[] = [];
  const touches: AlertChange[] = [];
  for (const condition of conditions) {
    const row = byFingerprint.get(condition.fingerprint);
    if (!row || row.status === 'resolved') {
      if (open >= MAX_OPEN_ALERTS) continue;
      open += 1;
      if (!row) arrivals.push({ op: 'open', condition });
      else if (row.resolution === 'recovered' && !inNewPeriod(row, condition, now))
        arrivals.push({ op: 'reopen', id: row.id, condition });
      else arrivals.push({ op: 'renew', id: row.id, condition });
      continue;
    }
    // A low window still low in a new period is a new alert, not the same one going on.
    if (inNewPeriod(row, condition, now)) {
      arrivals.push({ op: 'renew', id: row.id, condition });
      continue;
    }
    const changed =
      row.severity !== condition.severity ||
      row.detail !== JSON.stringify(condition.detail) ||
      row.account_id !== condition.accountId;
    if (changed || now - row.last_seen_at >= ALERT_SEEN_REFRESH_MS)
      touches.push({ op: 'touch', id: row.id, condition });
  }
  return [...resolves, ...arrivals, ...touches].slice(0, MAX_ALERT_WRITES);
}

function changeStatement(db: SqlDatabase, owner: string, change: AlertChange, now: number): SqlStatement {
  if (change.op === 'resolve') {
    return db
      .prepare(
        `UPDATE subscription_alerts SET status = 'resolved', resolved_at = ?, resolution = ?
         WHERE owner = ? AND id = ? AND status = 'open'`,
      )
      .bind(now, change.resolution, owner, change.id);
  }
  const { condition } = change;
  const detail = JSON.stringify(condition.detail);
  if (change.op === 'open') {
    // A concurrent evaluation that opened the same fingerprint first wins; this one changes nothing.
    return db
      .prepare(
        `INSERT OR IGNORE INTO subscription_alerts (owner, id, fingerprint, rule, severity, account_id, binding_id, detail,
           status, first_seen_at, last_seen_at, resolved_at, resolution, reopen_count)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, NULL, NULL, 0)`,
      )
      .bind(
        owner,
        newSubscriptionId('sl'),
        condition.fingerprint,
        condition.rule,
        condition.severity,
        condition.accountId,
        condition.bindingId,
        detail,
        now,
        now,
      );
  }
  if (change.op === 'reopen') {
    return db
      .prepare(
        `UPDATE subscription_alerts SET status = 'open', severity = ?, detail = ?, account_id = ?, last_seen_at = ?,
           resolved_at = NULL, resolution = NULL, reopen_count = reopen_count + 1
         WHERE owner = ? AND id = ? AND status = 'resolved'`,
      )
      .bind(condition.severity, detail, condition.accountId, now, owner, change.id);
  }
  if (change.op === 'renew') {
    return db
      .prepare(
        `UPDATE subscription_alerts SET status = 'open', severity = ?, detail = ?, account_id = ?, first_seen_at = ?,
           last_seen_at = ?, resolved_at = NULL, resolution = NULL
         WHERE owner = ? AND id = ?`,
      )
      .bind(condition.severity, detail, condition.accountId, now, now, owner, change.id);
  }
  return db
    .prepare(
      `UPDATE subscription_alerts SET severity = ?, detail = ?, account_id = ?, last_seen_at = ?
       WHERE owner = ? AND id = ? AND status = 'open'`,
    )
    .bind(condition.severity, detail, condition.accountId, now, owner, change.id);
}

/**
 * Evaluates the owner's alerts against stored state and applies the changes in one batch, with the
 * pruning of resolved alerts past {@link RESOLVED_ALERT_RETENTION_DAYS} days or beyond
 * {@link MAX_RESOLVED_ALERTS} and the evaluation time (read back by {@link alertsDue}). Three reads
 * and one batch. Answers the rows changed.
 */
export async function evaluateAlerts(
  db: SqlDatabase,
  owner: string,
  now: number,
  lowQuotaPercent: number,
): Promise<number> {
  const bindings = await db
    .prepare(
      `SELECT id, device_id, account_id, last_status, last_received_at, created_at FROM subscription_bindings
       WHERE owner = ? AND status = 'linked' AND account_id IS NOT NULL ORDER BY created_at, id LIMIT ?`,
    )
    .bind(owner, MAX_EVALUATED_BINDINGS + 1)
    .all<EvaluatedBinding>();
  const samples = await db
    .prepare(
      `SELECT p.account_id, p.workspace, p.quota_group, s.binding_id, s.kind, s.duration_seconds, s.used_percent,
         s.remaining_percent, s.reset_at, s.status, s.source_kind, s.integration, s.observed_at, s.received_at
       FROM subscription_pools p
       JOIN subscription_window_samples s ON s.owner = p.owner AND s.pool_id = p.id
       JOIN subscription_bindings b ON b.owner = s.owner AND b.id = s.binding_id
       WHERE p.owner = ? AND b.account_id = p.account_id AND b.status = 'linked'
       ORDER BY s.observed_at DESC, s.binding_id LIMIT ?`,
    )
    .bind(owner, MAX_EVALUATED_SAMPLES + 1)
    .all<EvaluatedSample>();
  const existing = await db
    .prepare(
      `SELECT ${ALERT_COLUMNS} FROM subscription_alerts WHERE owner = ? ORDER BY status, last_seen_at DESC LIMIT ?`,
    )
    .bind(owner, MAX_OPEN_ALERTS + MAX_RESOLVED_ALERTS + MAX_ALERT_WRITES)
    .all<AlertRow>();
  const samplesTruncated = samples.results.length > MAX_EVALUATED_SAMPLES;
  const bindingsTruncated = bindings.results.length > MAX_EVALUATED_BINDINGS;
  const conditions = alertConditions({
    samples: samples.results.slice(0, MAX_EVALUATED_SAMPLES),
    bindings: bindings.results.slice(0, MAX_EVALUATED_BINDINGS),
    now,
    lowQuotaPercent,
  });
  const changes = planAlertChanges(existing.results, conditions, now, {
    samplesTruncated,
    bindingsTruncated,
    linkedBindings: new Set(bindings.results.map((binding) => binding.id)),
  });
  const statements = [
    ...changes.map((change) => changeStatement(db, owner, change, now)),
    db
      .prepare(`DELETE FROM subscription_alerts WHERE owner = ? AND status = 'resolved' AND resolved_at < ?`)
      .bind(owner, now - RESOLVED_ALERT_RETENTION_DAYS * DAY_MS),
    db
      .prepare(
        `DELETE FROM subscription_alerts WHERE owner = ? AND status = 'resolved' AND resolved_at < (
           SELECT resolved_at FROM subscription_alerts WHERE owner = ? AND status = 'resolved'
           ORDER BY resolved_at DESC LIMIT 1 OFFSET ?)`,
      )
      .bind(owner, owner, MAX_RESOLVED_ALERTS - 1),
    db.prepare('UPDATE subscription_history_settings SET alerts_evaluated_at = ? WHERE owner = ?').bind(now, owner),
  ];
  const results = await db.batch(statements);
  return results.slice(0, changes.length).reduce<number>((sum, result) => sum + batchChanges(result), 0);
}

/** Whether an alert read at `now` evaluates, given when the owner's alerts were last evaluated. */
export const alertsDue = (evaluatedAt: number | null, now: number) =>
  evaluatedAt === null || now - evaluatedAt >= ALERT_EVALUATION_INTERVAL_MS || now < evaluatedAt;

function alertOf(row: AlertRow): QuotaAlert {
  let detail: AlertDetail = {};
  try {
    detail = JSON.parse(row.detail) as AlertDetail;
  } catch {
    // A row this build cannot read shows no detail rather than failing the list.
  }
  return {
    id: row.id,
    rule: row.rule,
    severity: row.severity,
    status: row.status,
    accountId: row.account_id,
    bindingId: row.binding_id,
    detail,
    firstSeenAt: minuteIso(row.first_seen_at),
    lastSeenAt: minuteIso(row.last_seen_at),
    resolvedAt: row.resolved_at === null ? null : minuteIso(row.resolved_at),
    resolution: (ALERT_RESOLUTIONS as readonly string[]).includes(row.resolution ?? '')
      ? (row.resolution as AlertResolution)
      : null,
    reopenCount: row.reopen_count,
  };
}

/** A page of the owner's alerts, most recently seen first. One query. */
export async function listAlerts(
  db: SqlDatabase,
  owner: string,
  options: { status: AlertFilter; limit: number; offset: number },
): Promise<{ items: QuotaAlert[]; nextOffset: number | null }> {
  const { results } = await db
    .prepare(
      `SELECT ${ALERT_COLUMNS} FROM subscription_alerts WHERE owner = ? AND (? = 'all' OR status = ?)
       ORDER BY last_seen_at DESC, id LIMIT ? OFFSET ?`,
    )
    .bind(owner, options.status, options.status, options.limit + 1, options.offset)
    .all<AlertRow>();
  const more = results.length > options.limit;
  return {
    items: results.slice(0, options.limit).map(alertOf),
    nextOffset: more ? options.offset + options.limit : null,
  };
}
