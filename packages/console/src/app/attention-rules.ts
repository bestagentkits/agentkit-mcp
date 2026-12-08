import type { AttentionRuleChange, AttentionRuleView } from '@agentkit-mcp/core/console-api';

/**
 * The Attention Inbox rule editor's form: text fields as typed, turned into the smallest
 * `PATCH /observability/attention/rules/{rule}` body. An empty field restores the default; a field
 * left as it was is not sent. Bounds are checked by the gateway, which answers with its own reason.
 */

export const SEVERITY_CHOICES = ['', 'info', 'warning', 'error'] as const;

export interface RuleForm {
  threshold: string;
  sustainMinutes: string;
  minSamples: string;
  severity: string;
  cooldownMinutes: string;
  snoozeMinutes: string;
  notify: boolean;
}

/** The form for a rule as stored now. A snooze is entered fresh each time, so it starts empty. */
export function ruleForm(rule: AttentionRuleView): RuleForm {
  return {
    threshold: rule.threshold === null || rule.threshold === rule.thresholdDefault ? '' : String(rule.threshold),
    sustainMinutes: rule.sustainMinutes ? String(rule.sustainMinutes) : '',
    minSamples: rule.minSamples === null || rule.minSamples === 1 ? '' : String(rule.minSamples),
    severity: rule.severity ?? '',
    cooldownMinutes: rule.cooldownMinutes ? String(rule.cooldownMinutes) : '',
    snoozeMinutes: '',
    notify: rule.notify,
  };
}

const number = (text: string, integer: boolean): number | null | 'invalid' => {
  const trimmed = text.trim();
  if (trimmed === '') return null;
  if (!/^\d+(\.\d+)?$/.test(trimmed)) return 'invalid';
  const value = Number(trimmed);
  if (!Number.isFinite(value) || (integer && !Number.isInteger(value))) return 'invalid';
  return value;
};

/** The change from `before` to `after`, or the first field that is not a valid number. */
export function ruleChange(
  rule: AttentionRuleView,
  before: RuleForm,
  after: RuleForm,
): { ok: true; change: AttentionRuleChange } | { ok: false; field: string; message: string } {
  const change: AttentionRuleChange = {};
  const numeric: [keyof RuleForm & keyof AttentionRuleChange, string, boolean][] = [
    ['threshold', 'Threshold', false],
    ['sustainMinutes', 'Sustain minutes', true],
    ['minSamples', 'Minimum samples', true],
    ['cooldownMinutes', 'Cooldown minutes', true],
    ['snoozeMinutes', 'Snooze minutes', true],
  ];
  for (const [key, label, integer] of numeric) {
    if (key === 'threshold' && rule.thresholdUnit === null) continue;
    if (key === 'minSamples' && rule.minSamples === null) continue;
    if (after[key] === before[key]) continue;
    const value = number(String(after[key]), integer);
    if (value === 'invalid') {
      return { ok: false, field: key, message: `${label} must be a ${integer ? 'whole ' : ''}number of 0 or more` };
    }
    (change as Record<string, number | null>)[key] = value;
  }
  if (after.severity !== before.severity) {
    const severity = SEVERITY_CHOICES.find((choice) => choice === after.severity);
    if (severity === undefined) return { ok: false, field: 'severity', message: 'Pick a listed severity' };
    change.severity = severity === '' ? null : severity;
  }
  if (after.notify !== before.notify) change.notify = after.notify;
  return { ok: true, change };
}
