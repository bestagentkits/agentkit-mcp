/** Pure display helpers: time, durations, status tones and data freshness. No DOM access. */

export type Tone = 'ok' | 'warn' | 'error' | 'unknown';

/** RFC 3339 UTC for a Date, epoch milliseconds or an ISO string; `unknown` for anything unreadable. */
export function isoTime(value: string | number | null | undefined): string | null {
  if (value === null || value === undefined || value === '') return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** `2026-12-06 12:01:05 UTC`, or null. */
export function formatTime(value: string | number | null | undefined): string | null {
  const iso = isoTime(value);
  return iso ? `${iso.slice(0, 10)} ${iso.slice(11, 19)} UTC` : null;
}

/** `just now`, `5 min ago`, `3 h ago`, `2 d ago` (or `in 5 min` for the future). */
export function relativeTime(value: string | number | null | undefined, now: number): string | null {
  const iso = isoTime(value);
  if (!iso) return null;
  const delta = now - new Date(iso).getTime();
  const abs = Math.abs(delta);
  const suffix = (text: string) => (delta >= 0 ? `${text} ago` : `in ${text}`);
  if (abs < 45_000) return 'just now';
  if (abs < 3_600_000) return suffix(`${Math.round(abs / 60_000)} min`);
  if (abs < 86_400_000) return suffix(`${Math.round(abs / 3_600_000)} h`);
  return suffix(`${Math.round(abs / 86_400_000)} d`);
}

/** `850 ms`, `1.2 s`, `3 min 4 s`. */
export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return 'unknown';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;
  const minutes = Math.floor(ms / 60_000);
  return `${minutes} min ${Math.round((ms % 60_000) / 1000)} s`;
}

/** Plain words for the codes the gateway reports: results, reasons, rules and health signals. */
const CODE_WORDS: Readonly<Record<string, string>> = {
  success: 'Done',
  allowed: 'Allowed',
  approval_required: 'Needs approval',
  denied: 'Refused',
  error: 'Failed',
  tool_error: 'Tool failed',
  jsonrpc_error: 'Request failed',
  policy_denied: 'Refused by policy',
  refused: 'Refused',
  refusal: 'Refused',
  rate_limited: 'Too many requests',
  outcome_unknown: 'Result unknown',
  unset: 'Not recorded',
  ok: 'OK',
  auth_required: 'Sign-in required',
  blocked_destination: 'Address not allowed',
  transport_error: 'No answer from the server',
  timeout: 'Timed out',
  renewal_busy: 'Sign-in is being renewed',
  protocol_error: 'Unreadable reply from the server',
  too_large: 'Reply too large',
  server_not_found: 'Server not found',
  schema_drift: 'Tools changed',
  connection_failure: 'Server failing',
  auth_stale: 'Sign-in not renewed',
  auth_expiring: 'Sign-in expiring',
  approval_waiting: 'Approval waiting',
  job_stuck: 'Job stuck',
  job_failed: 'Job failed',
  event_delivery_failure: 'Events not delivered',
  artifact_quota: 'File storage nearly full',
  exporter_failure: 'Telemetry export failing',
  breaking_change: 'Breaking tool change',
  api_error_rate: 'API errors are high',
  api_latency: 'API is slow',
  connections: 'Servers',
  auth: 'Sign-ins',
  catalog: 'Tool list',
  catalogRefresh: 'Tool list refresh',
  artifacts: 'Files',
  rateLimits: 'Rate limits',
  auditRecording: 'Audit recording',
  telemetryExporter: 'Telemetry export',
  localTraces: 'Local traces',
};

/** `some_code` or `someCode` spelled out: `Some code`. */
export function sentence(value: string): string {
  const words = value
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[._]+/g, ' ')
    .trim()
    .toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** A reported code as a person reads it. Keep the code itself in a `title` where an operator needs it. */
export function codeLabel(code: string | null | undefined): string {
  if (!code) return 'unknown';
  return Object.hasOwn(CODE_WORDS, code) ? (CODE_WORDS[code] as string) : sentence(code);
}

/** The words for codes that appear inside a sentence the gateway wrote. */
export function plainSentence(text: string): string {
  return text.replace(/\b[a-z]+(?:(?:_|(?=[A-Z]))[A-Za-z][a-z]*)+\b/g, (code) =>
    Object.hasOwn(CODE_WORDS, code) ? (CODE_WORDS[code] as string).toLowerCase() : code,
  );
}

/** `1 person`, `3 people`. */
export function countOf(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** Tone of an audit outcome. */
export function outcomeTone(outcome: string): Tone {
  if (outcome === 'success' || outcome === 'allowed') return 'ok';
  if (outcome === 'denied' || outcome === 'approval_required') return 'warn';
  if (outcome === 'error') return 'error';
  return 'unknown';
}

/** Tone of a connection status as the API reports it. */
export function connectionTone(status: string, enabled: boolean): Tone {
  if (!enabled) return 'unknown';
  if (status === 'connected') return 'ok';
  if (status === 'pending' || status === 'auth_required') return 'warn';
  if (status === 'error') return 'error';
  return 'unknown';
}

/** A server's connection status in words. */
export function serverStatus({ status, enabled }: { status: string; enabled: boolean }): string {
  if (!enabled) return 'Off';
  const words: Readonly<Record<string, string>> = {
    connected: 'Connected',
    auth_required: 'Sign-in required',
    error: 'Error',
    pending: 'Not checked',
  };
  return words[status] ?? sentence(status);
}

/** Tone of a health signal (`healthy`, `degraded`, `failing`, `unknown`, `disabled`). */
export function signalTone(status: string): Tone {
  if (status === 'healthy') return 'ok';
  if (status === 'degraded') return 'warn';
  if (status === 'failing') return 'error';
  return 'unknown';
}

export type Freshness = 'fresh' | 'stale' | 'unknown';

/**
 * Whether shown data is current: `unknown` before any success; `stale` when the last attempt failed
 * after an earlier success, or the success is older than `maxAgeMs`; else `fresh`.
 */
export function freshness(
  lastSuccessAt: number | undefined,
  lastAttemptFailed: boolean,
  now: number,
  maxAgeMs: number,
): Freshness {
  if (lastSuccessAt === undefined) return 'unknown';
  if (lastAttemptFailed || now - lastSuccessAt > maxAgeMs) return 'stale';
  return 'fresh';
}

/** Window presets offered by the explorers, in hours. */
export const WINDOW_PRESETS: readonly { label: string; hours: number }[] = [
  { label: 'Last hour', hours: 1 },
  { label: 'Last 24 hours', hours: 24 },
  { label: 'Last 7 days', hours: 24 * 7 },
];

/** `since` for a preset, as RFC 3339 UTC truncated to the second. */
export function sinceFor(hours: number, now: number): string {
  return new Date(Math.floor((now - hours * 3_600_000) / 1000) * 1000).toISOString().replace('.000Z', 'Z');
}

/**
 * Waterfall geometry of a span as percentages of the shown range; widths never fall below a hair so
 * instant spans stay visible, and nothing runs past the track.
 */
export function barGeometry(offsetMs: number, durationMs: number, totalMs: number): { left: number; width: number } {
  if (!(totalMs > 0)) return { left: 0, width: 100 };
  const left = Math.min(100, Math.max(0, (offsetMs / totalMs) * 100));
  const width = Math.min(100 - left, Math.max(0.5, (durationMs / totalMs) * 100));
  return { left: Math.round(left * 100) / 100, width: Math.round(width * 100) / 100 };
}

/** Whether the session holds a scope. */
export function holds(scopes: readonly string[] | undefined, scope: string): boolean {
  return scopes?.includes(scope) === true;
}

/**
 * A version as the console shows it, with exactly one leading `v`: the gateway reports whatever its
 * deployment set (`0.1.0`, `v0.1.0`), so the label never doubles the prefix. Blank reads as `unknown`.
 */
export function versionLabel(version: string | null | undefined): string {
  const value = (version ?? '').trim().replace(/^v(?=\d)/i, '');
  return value ? `v${value}` : 'unknown';
}
