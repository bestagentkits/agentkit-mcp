import { type AuditSink, recordWithChange } from '../../audit/audit.js';
import type { Principal } from '../../auth/verifier.js';
import {
  type AttentionRuleSettings,
  type AttentionRuleUpdate,
  INCIDENT_RULES,
  INCIDENT_SEVERITIES,
  type IncidentRule,
  type IncidentSeverity,
  RULE_THRESHOLDS,
  SAMPLED_RULES,
  UNNOTIFIED_RULES,
} from '../../observability/attention-views.js';
import { batchRows, type SqlDatabase, type SqlValue } from '../../store/sql.js';

/**
 * Per-owner Attention Inbox rule settings: thresholds, sustained windows, minimum samples, severity
 * overrides, cooldown, snooze and notification. One row per owner and rule, absent while every value
 * is the default; changed only through {@link updateRuleSettings}, which commits each change with its
 * durable audit record.
 */

const MINUTE_MS = 60_000;

export interface RuleSettingsRow {
  owner: string;
  rule: string;
  threshold: number | null;
  sustain_ms: number | null;
  min_samples: number | null;
  severity: string | null;
  cooldown_ms: number | null;
  snoozed_until: number | null;
  notify: number;
  updated_at: number;
}

const COLUMNS =
  'owner, rule, threshold, sustain_ms, min_samples, severity, cooldown_ms, snoozed_until, notify, updated_at';

/** The settings an evaluation applies to one rule, defaults filled in. */
export interface EffectiveRuleSettings {
  /** The threshold in the rule's unit; only for rules in {@link RULE_THRESHOLDS}. */
  threshold: number | null;
  sustainMs: number;
  minSamples: number;
  severity: IncidentSeverity | null;
  cooldownMs: number;
  snoozedUntil: number | null;
  notify: boolean;
}

export type RuleSettings = Record<IncidentRule, EffectiveRuleSettings>;

const isRule = (value: string): value is IncidentRule => (INCIDENT_RULES as readonly string[]).includes(value);
const isSeverity = (value: string | null): value is IncidentSeverity =>
  value !== null && (INCIDENT_SEVERITIES as readonly string[]).includes(value);

function effective(rule: IncidentRule, row: RuleSettingsRow | undefined): EffectiveRuleSettings {
  const threshold = RULE_THRESHOLDS[rule];
  return {
    threshold: threshold ? (row?.threshold ?? threshold.default) : null,
    sustainMs: row?.sustain_ms ?? 0,
    minSamples: row?.min_samples ?? 1,
    severity: isSeverity(row?.severity ?? null) ? (row?.severity as IncidentSeverity) : null,
    cooldownMs: row?.cooldown_ms ?? 0,
    snoozedUntil: row?.snoozed_until ?? null,
    notify: !UNNOTIFIED_RULES.includes(rule) && (row ? row.notify !== 0 : true),
  };
}

/** Every rule's settings with no row: the defaults. */
export const DEFAULT_RULE_SETTINGS: RuleSettings = Object.fromEntries(
  INCIDENT_RULES.map((rule) => [rule, effective(rule, undefined)]),
) as RuleSettings;

/** The owner's stored rows (at most one per rule). Throws when storage does not answer. */
export async function readRuleSettingRows(db: SqlDatabase, owner: string): Promise<RuleSettingsRow[]> {
  const { results } = await db
    .prepare(`SELECT ${COLUMNS} FROM attention_rule_settings WHERE owner = ?`)
    .bind(owner)
    .all<RuleSettingsRow>();
  return results;
}

/** The settings an evaluation applies, from the owner's stored rows. */
export function ruleSettingsOf(rows: readonly RuleSettingsRow[]): RuleSettings {
  const byRule = new Map(rows.filter((row) => isRule(row.rule)).map((row) => [row.rule as IncidentRule, row]));
  return Object.fromEntries(INCIDENT_RULES.map((rule) => [rule, effective(rule, byRule.get(rule))])) as RuleSettings;
}

const isoOrNull = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

/** One rule's settings as the API answers them. */
export function ruleSettingsView(
  rule: IncidentRule,
  row: RuleSettingsRow | undefined,
  now: number,
): AttentionRuleSettings {
  const value = effective(rule, row);
  const threshold = RULE_THRESHOLDS[rule];
  return {
    rule,
    threshold: value.threshold,
    thresholdDefault: threshold?.default ?? null,
    thresholdUnit: threshold?.unit ?? null,
    sustainMinutes: Math.round(value.sustainMs / MINUTE_MS),
    minSamples: SAMPLED_RULES.includes(rule) ? value.minSamples : null,
    severity: value.severity,
    cooldownMinutes: Math.round(value.cooldownMs / MINUTE_MS),
    snoozedUntil: value.snoozedUntil !== null && value.snoozedUntil > now ? isoOrNull(value.snoozedUntil) : null,
    notify: value.notify,
    updatedAt: isoOrNull(row?.updated_at ?? null),
  };
}

/** The rules that judge API Vault call history (ADR 0046): offered only while API Vault is on. */
export const API_VAULT_RULES: readonly IncidentRule[] = ['api_error_rate', 'api_latency'];

/** Whether `rule` is offered on this instance: an API Vault rule only while API Vault is on. */
export const ruleOffered = (rule: IncidentRule, apiVault: boolean): boolean =>
  apiVault || !API_VAULT_RULES.includes(rule);

/** Every offered rule's settings of the owner, in rule order. */
export async function listRuleSettings(
  db: SqlDatabase,
  owner: string,
  now: number,
  apiVault: boolean,
): Promise<AttentionRuleSettings[]> {
  const rows = new Map((await readRuleSettingRows(db, owner)).map((row) => [row.rule, row]));
  return INCIDENT_RULES.filter((rule) => ruleOffered(rule, apiVault)).map((rule) =>
    ruleSettingsView(rule, rows.get(rule), now),
  );
}

export type RuleSettingsUpdateResult =
  | { ok: true; rule: AttentionRuleSettings }
  | { ok: false; error: 'invalid_setting'; message: string };

/** Why an update does not fit the rule, or null when it does. */
function refusal(rule: IncidentRule, update: AttentionRuleUpdate): string | null {
  const threshold = RULE_THRESHOLDS[rule];
  if (update.threshold !== undefined && update.threshold !== null) {
    if (!threshold) return `Rule ${rule} has no threshold; omit threshold`;
    if (update.threshold < threshold.min || update.threshold > threshold.max) {
      return `threshold of ${rule} must be between ${threshold.min} and ${threshold.max} ${threshold.unit}`;
    }
  }
  if (update.minSamples !== undefined && update.minSamples !== null && !SAMPLED_RULES.includes(rule)) {
    return `Rule ${rule} counts no items; omit minSamples`;
  }
  if (update.notify === true && UNNOTIFIED_RULES.includes(rule)) {
    return `Rule ${rule} is never notified: its incident is about event delivery itself`;
  }
  return null;
}

/**
 * Change one rule's settings for the principal, committed with its durable audit record
 * (`gateway.observability.attention_rule.update`); a change whose record cannot be stored is not
 * applied (it throws `AuditWriteError`). Only the named settings change; null restores a default.
 */
export async function updateRuleSettings(
  db: SqlDatabase,
  audit: AuditSink,
  principal: Principal,
  rule: IncidentRule,
  update: AttentionRuleUpdate,
  now: number,
): Promise<RuleSettingsUpdateResult> {
  const refused = refusal(rule, update);
  if (refused) return { ok: false, error: 'invalid_setting', message: refused };
  const minutes = (value: number | null | undefined) =>
    value === undefined ? undefined : value === null || value === 0 ? null : value * MINUTE_MS;
  const columns: [string, SqlValue | undefined][] = [
    ['threshold', update.threshold],
    ['sustain_ms', minutes(update.sustainMinutes)],
    ['min_samples', update.minSamples],
    ['severity', update.severity],
    ['cooldown_ms', minutes(update.cooldownMinutes)],
    [
      'snoozed_until',
      update.snoozeMinutes === undefined
        ? undefined
        : update.snoozeMinutes === null || update.snoozeMinutes === 0
          ? null
          : now + update.snoozeMinutes * MINUTE_MS,
    ],
    ['notify', update.notify === undefined ? undefined : update.notify ? 1 : 0],
  ];
  const named = columns.filter((entry): entry is [string, SqlValue] => entry[1] !== undefined);
  const insertValues = columns.map(([column, value]) =>
    value === undefined ? (column === 'notify' ? 1 : null) : value,
  );
  const owner = principal.subject;
  const [result] = await recordWithChange(db, audit, principal, {
    statements: [
      db
        .prepare(
          `INSERT INTO attention_rule_settings (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (owner, rule) DO UPDATE SET ${[...named.map(([column]) => `${column} = ?`), 'updated_at = ?'].join(', ')}
           RETURNING ${COLUMNS}`,
        )
        .bind(owner, rule, ...insertValues, now, ...named.map(([, value]) => value), now),
    ],
    event: {
      action: 'gateway.observability.attention_rule.update',
      outcome: 'success',
      target: rule,
      detail: { rule, ...update },
    },
  });
  const [row] = batchRows<RuleSettingsRow>(result);
  return { ok: true, rule: ruleSettingsView(rule, row, now) };
}
