import { csvCell, csvDocument } from './csv.js';
import type { UsageReport } from './usage-views.js';

/**
 * CSV serialization of a usage report. The report is already sanitized (aggregates of the owner's
 * own records, names scrubbed and neutralized); the shared CSV writer (`csv.ts`) adds the
 * spreadsheet safety every observability export gets.
 */

export const USAGE_CSV_COLUMNS = [
  'section',
  'measure',
  'key',
  'value',
  'unit',
  'availability',
  'provenance',
  'freshness',
  'coverage',
] as const;

type Cell = string | number | null;

export { csvCell };

const COUNT_FIELDS = ['attempted', 'direct', 'succeeded', 'toolError', 'failed', 'denied', 'approvalRequired'] as const;
const DAY_FIELDS = ['attempted', 'succeeded', 'toolError', 'failed', 'denied'] as const;

export function toCsv(report: UsageReport): string {
  const rows: Cell[][] = [];
  const meta = (measure: string, key: string | number) =>
    rows.push(['meta', measure, key, null, null, null, null, null, null]);
  meta('schema', report.schema);
  meta('dictionaryVersion', report.dictionaryVersion);
  meta('since', report.window.since);
  meta('until', report.window.until);
  meta('computedAt', report.computedAt);
  meta('partialReasons', report.partialReasons.join(' '));
  for (const figure of report.figures) {
    rows.push([
      'figure',
      figure.measure,
      figure.sampleSize === null ? null : `n=${figure.sampleSize}`,
      figure.value,
      figure.unit,
      figure.availability,
      figure.provenance,
      figure.freshness,
      figure.coverage.reasons.join(' '),
    ]);
  }
  const counts = (section: string, key: string, values: Record<(typeof COUNT_FIELDS)[number], number>) => {
    for (const field of COUNT_FIELDS) {
      rows.push([section, `tools.${field}`, key, values[field], 'count', 'measured', 'audit_events', 'live', null]);
    }
  };
  for (const tool of report.tools.items) counts('tool', `${tool.connectionId ?? ''}/${tool.tool ?? ''}`, tool);
  if (report.tools.other) counts('tool', 'other', report.tools.other);
  for (const code of [
    ...report.errorCodes.items,
    ...(report.errorCodes.other ? [{ errorCode: 'other', ...report.errorCodes.other }] : []),
  ]) {
    rows.push([
      'error_code',
      'audit.errors',
      code.errorCode,
      code.errors,
      'count',
      'measured',
      'audit_events',
      'live',
      null,
    ]);
    rows.push([
      'error_code',
      'audit.denials',
      code.errorCode,
      code.denials,
      'count',
      'measured',
      'audit_events',
      'live',
      null,
    ]);
  }
  for (const entry of report.daily) {
    for (const field of DAY_FIELDS) {
      rows.push(['day', `tools.${field}`, entry.day, entry[field], 'count', 'measured', 'audit_events', 'live', null]);
    }
  }
  if (report.comparison) {
    for (const change of report.comparison.changes) {
      rows.push([
        'previous',
        change.measure,
        report.comparison.window.since,
        change.previous,
        'count',
        null,
        'audit_events',
        null,
        null,
      ]);
      rows.push(['delta', change.measure, null, change.delta, 'count', null, 'audit_events', null, null]);
    }
  }
  // Every cost row is an estimate from the rate card (its version in `key`), never a bill.
  const { cost } = report;
  meta('cost.status', cost.status);
  if (cost.currency !== null) meta('cost.currency', cost.currency);
  for (const entry of cost.lines) {
    rows.push([
      'cost',
      entry.measure,
      cost.rateVersion,
      entry.amount,
      'currency',
      entry.amount === null ? 'unavailable' : 'estimated',
      'rate_card',
      null,
      `quantity=${entry.quantity ?? ''} unitRate=${entry.unitRate}`,
    ]);
  }
  // Kept from the first usage/v1 export, with the same shape, so existing parsers still find it.
  rows.push([
    'cost',
    'cost.attributed',
    cost.status,
    null,
    'currency',
    cost.status === 'estimate' ? 'estimated' : 'unavailable',
    cost.status === 'estimate' ? 'rate_card' : 'none',
    'not_applicable',
    'not_recorded',
  ]);
  rows.push([
    'cost',
    'cost.provider',
    cost.providerUsage.status,
    null,
    'currency',
    'unavailable',
    'none',
    'not_applicable',
    'not_recorded',
  ]);
  return csvDocument(USAGE_CSV_COLUMNS, rows);
}
