import type {
  DiagnosticsExport,
  DiagnosticsExportArtifact,
  DiagnosticsExportJob,
  JobEnvelope,
} from '@agentkit-mcp/core/console-api';
import { sinceFor, WINDOW_PRESETS } from './format.js';

/**
 * Diagnostics export and sharing helpers: the request bodies the export and share screen sends, the
 * recipient list it accepts and how it reads an export job. Pure, so they are tested without a
 * browser. The gateway validates every field again; these only keep a request from leaving the page
 * when it would certainly be refused.
 */

export const EXPORT_SOURCES = ['audit', 'traces'] as const;
export type ExportSource = (typeof EXPORT_SOURCES)[number];
export const EXPORT_FORMATS = ['json', 'csv'] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

export const OUTCOMES = ['success', 'allowed', 'approval_required', 'denied', 'error'] as const;
export const SEVERITIES = ['info', 'warning', 'error'] as const;

/** Filters the screen applies, kept in the URL so the Audit Explorer can link here with its own. */
export interface DiagnosticsFilters {
  source: ExportSource;
  hours: number;
  outcome: string;
  severity: string;
  action: string;
  connectionId: string;
  errorCode: string;
}

export function readDiagnosticsFilters(query: URLSearchParams): DiagnosticsFilters {
  const hours = Number(query.get('hours'));
  return {
    source: EXPORT_SOURCES.find((value) => value === query.get('source')) ?? 'audit',
    hours: WINDOW_PRESETS.some((preset) => preset.hours === hours) ? hours : 24,
    outcome: OUTCOMES.find((value) => value === query.get('outcome')) ?? '',
    severity: SEVERITIES.find((value) => value === query.get('severity')) ?? '',
    action: query.get('action') ?? '',
    connectionId: query.get('connectionId') ?? '',
    errorCode: query.get('errorCode') ?? '',
  };
}

/**
 * The `filters` object of an export or share: the window anchored at `now` and only the filters set.
 * A traces export takes the window and the connection only, the filters both explorers share.
 */
export function requestFilters(filters: DiagnosticsFilters, now: number): Record<string, string> {
  const set = (entries: [string, string][]) =>
    Object.fromEntries(entries.map(([key, value]) => [key, value.trim()]).filter(([, value]) => value !== ''));
  const since = sinceFor(filters.hours, now);
  if (filters.source === 'traces')
    return set([
      ['since', since],
      ['connectionId', filters.connectionId],
    ]);
  return set([
    ['since', since],
    ['outcome', filters.outcome],
    ['severity', filters.severity],
    ['action', filters.action],
    ['connectionId', filters.connectionId],
    ['errorCode', filters.errorCode],
  ]);
}

export function exportBody(filters: DiagnosticsFilters, format: ExportFormat, now: number) {
  return { source: filters.source, format, filters: requestFilters(filters, now) };
}

/** Recipients of one share, and how long it lasts; the gateway's own limits. */
export const MAX_RECIPIENTS = 10;
const RECIPIENT = /^[\x21-\x7e]{1,256}$/;
export const SHARE_DURATIONS: readonly { label: string; seconds: number }[] = [
  { label: '1 hour', seconds: 3600 },
  { label: '24 hours', seconds: 86_400 },
  { label: '7 days', seconds: 604_800 },
];

/**
 * The token subjects a person typed, one per line or separated by commas, without duplicates; or why
 * the list cannot be sent. Recipients are not looked up, so a typo shares with nobody.
 */
export function parseRecipients(
  text: string,
  self: string,
): { ok: true; recipients: string[] } | { ok: false; reason: string } {
  const recipients = [...new Set(text.split(/[\s,]+/).filter((entry) => entry !== ''))];
  if (recipients.length === 0) return { ok: false, reason: 'Name at least one recipient by token subject' };
  if (recipients.length > MAX_RECIPIENTS) {
    return { ok: false, reason: `A share names at most ${MAX_RECIPIENTS} recipients` };
  }
  const invalid = recipients.find((entry) => !RECIPIENT.test(entry));
  if (invalid !== undefined) return { ok: false, reason: 'A recipient is a token subject: visible ASCII, no spaces' };
  if (recipients.includes(self)) return { ok: false, reason: 'You cannot share with yourself; name other people' };
  return { ok: true, recipients };
}

export function shareBody(filters: DiagnosticsFilters, recipients: string[], expiresInSeconds: number, now: number) {
  return { source: filters.source, filters: requestFilters(filters, now), recipients, expiresInSeconds };
}

export const isInlineExport = (answer: DiagnosticsExport | DiagnosticsExportJob): answer is DiagnosticsExport =>
  answer.delivery === 'inline';

/** Where an export job stands, as the console shows it. */
export type ExportJobState =
  | { state: 'running'; message: string | null }
  | { state: 'ready'; artifact: DiagnosticsExportArtifact }
  | { state: 'failed'; message: string };

export function exportJobState(job: JobEnvelope['job']): ExportJobState {
  if (job.status === 'completed') {
    const result = job.result as Partial<DiagnosticsExportArtifact> | null | undefined;
    if (result?.delivery === 'artifact' && typeof result.artifact?.id === 'string') {
      return { state: 'ready', artifact: result as DiagnosticsExportArtifact };
    }
    const error = (job.result as { error?: { message?: unknown } } | null | undefined)?.error?.message;
    return { state: 'failed', message: typeof error === 'string' ? error : 'The export finished without an artifact' };
  }
  if (job.status === 'failed' || job.status === 'cancelled') {
    return { state: 'failed', message: job.error?.message ?? `The export job was ${job.status}` };
  }
  return { state: 'running', message: job.statusMessage };
}

/** Polls of one export job before the screen stops and offers a manual check. */
export const MAX_EXPORT_POLLS = 60;
/** Never poll faster than this, whatever the job suggests. */
export const MIN_POLL_MS = 2000;

/**
 * Where the console fetches an artifact download from: the target when it is on this origin, which
 * the page's `connect-src 'self'` allows. A gateway reached at another of its addresses names the
 * configured one, so its own transfer path is asked on the address in use. Anything else is null.
 */
export function downloadTarget(url: string, origin: string): string | null {
  try {
    const target = new URL(url);
    if (target.origin === origin) return target.href;
    return target.pathname.startsWith('/api/v1/artifact-transfers/') ? origin + target.pathname + target.search : null;
  } catch {
    return null;
  }
}
