import { SafeFetchError } from '../net/errors.js';
import {
  type QuotaWindow,
  SUBSCRIPTIONS_SCHEMA_VERSION,
  type SubscriptionSnapshot,
  validateSnapshot,
} from './snapshot.js';

/**
 * The OpenCode Go usage adapter of the gateway-managed source
 * ([ADR 0029](../../../../docs/adr/0029-gateway-managed-opencode-go.md)). It reads the documented
 * usage endpoint (`GET https://opencode.ai/inference/go/v1/usage`, https://opencode.ai/docs/console/go/#usage)
 * with the owner's OpenCode Go API key and maps its rolling, weekly and monthly meters onto a
 * `subscriptions/v1` snapshot exactly as the `ak` CLI's device collector maps them, so a gateway
 * reading and a device reading of one subscription land in the same pool.
 *
 * The destination is a constant: no caller, owner or configuration can name another URL, and no
 * redirect is followed (any 3xx answer is refused), so the key is only ever sent to this origin.
 * Errors name a reason code and the HTTP status, never the key or the response body.
 */

/** The fixed usage endpoint. Never configurable. */
export const OPENCODE_GO_USAGE_URL = 'https://opencode.ai/inference/go/v1/usage';
/** The snapshot's provider and integration slugs, the device collector's own. */
export const OPENCODE_GO_PROVIDER = 'opencode_go';
export const OPENCODE_GO_INTEGRATION = 'opencode_go_usage';
/** Largest usage answer read, in bytes. The documented answer is a few hundred bytes. */
export const OPENCODE_GO_MAX_RESPONSE_BYTES = 16_384;
/** Longest wait on the usage endpoint, in milliseconds. */
export const OPENCODE_GO_TIMEOUT_MS = 10_000;

/** The documented length of the rolling meter (five hours) and the weekly meter (seven days). */
const ROLLING_SECONDS = 5 * 3600;
const WEEKLY_SECONDS = 7 * 86_400;

/**
 * An API key as a person pastes it: printable ASCII without whitespace, 16 to 512 characters. The
 * format OpenCode issues is not documented, so this only refuses what can never be a bearer key.
 */
export const OPENCODE_GO_KEY = /^[\x21-\x7e]{16,512}$/;

/** Why a usage read failed. None of them carries the key or the provider's answer. */
export type OpenCodeGoFailure =
  /** 401: the key is missing, invalid or revoked at OpenCode. */
  | 'credential_rejected'
  /** 403: the key is valid but no OpenCode Go subscription covers it. */
  | 'no_subscription'
  /** A 3xx answer: refused, never followed. */
  | 'redirect_refused'
  /** 429 from OpenCode. */
  | 'provider_rate_limited'
  /** Any other status, a malformed or oversized answer, a timeout or a network failure. */
  | 'provider_unavailable';

export type OpenCodeGoReading =
  | { ok: true; snapshot: SubscriptionSnapshot }
  | { ok: false; reason: OpenCodeGoFailure; status: number | null };

interface Meter {
  status?: unknown;
  percent?: unknown;
  resetsAt?: unknown;
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/**
 * `YYYY-MM-DDTHH:MM:SS[.fraction](Z|±HH:MM)`, the only shape Go's `time.Parse(time.RFC3339Nano, …)`
 * accepts, which the `ak` CLI's reader uses: an uppercase `T` and `Z`, a fraction of any length
 * (read to the millisecond here) and a numeric offset with a colon.
 */
const RFC3339 = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:Z|([+-])(\d{2}):(\d{2}))$/;

/** Milliseconds since the epoch of a strict RFC 3339 time with Go's range checks, or null. */
export function parseRfc3339(value: string): number | null {
  const match = RFC3339.exec(value);
  if (!match) return null;
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const daysInMonth = new Date(Date.UTC(2000, month, 0)).getUTCDate() - (month === 2 && !leap(year) ? 1 : 0);
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth || hour > 23 || minute > 59 || second > 59) return null;
  const offsetHours = match[9] === undefined ? 0 : Number(match[9]);
  const offsetMinutes = match[10] === undefined ? 0 : Number(match[10]);
  if (offsetHours > 23 || offsetMinutes > 59) return null;
  const sign = match[8] === '-' ? -1 : 1;
  const millis = Number((match[7] ?? '').padEnd(3, '0').slice(0, 3));
  const utc = new Date(0);
  utc.setUTCFullYear(year, month - 1, day);
  utc.setUTCHours(hour, minute, second, millis);
  return utc.getTime() - sign * (offsetHours * 60 + offsetMinutes) * 60_000;
}

function leap(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

/** A reset time the CLI also reads, as RFC 3339 UTC with `Z` and at most milliseconds, or null. */
function resetOf(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const ms = parseRfc3339(value.trim());
  return ms === null ? null : new Date(ms).toISOString();
}

function windowOf(meter: unknown, kind: QuotaWindow['kind'], durationSeconds: number | null): QuotaWindow | null {
  if (typeof meter !== 'object' || meter === null) return null;
  const { status, percent, resetsAt } = meter as Meter;
  if (typeof percent !== 'number' || !Number.isFinite(percent)) return null;
  const used = round3(Math.min(Math.max(percent, 0), 100));
  const remaining = round3(100 - used);
  const limited = typeof status === 'string' && status.toLowerCase().includes('limit');
  return {
    kind,
    durationSeconds,
    usedPercent: used,
    remainingPercent: remaining,
    resetAt: resetOf(resetsAt),
    status: remaining === 0 ? 'exhausted' : limited ? 'limited' : 'ok',
  };
}

/**
 * The snapshot of one usage answer observed at `observedAt`: one pool (no workspace, group
 * `default`) with the rolling meter as `five_hour`, the weekly one as `weekly` and the monthly one
 * as `monthly` (no fixed duration: it follows the billing month). A meter that is absent or carries
 * no percent is left out; an answer with no usable meter is an `error` report, which keeps the last
 * good figures. Nothing else the provider answered is read.
 */
export function openCodeGoSnapshot(body: unknown, observedAt: number): SubscriptionSnapshot {
  const usage = typeof body === 'object' && body !== null ? (body as { usage?: unknown }).usage : undefined;
  const meters = typeof usage === 'object' && usage !== null ? (usage as Record<string, unknown>) : {};
  const windows = [
    windowOf(meters.rolling, 'five_hour', ROLLING_SECONDS),
    windowOf(meters.weekly, 'weekly', WEEKLY_SECONDS),
    windowOf(meters.monthly, 'monthly', null),
  ].filter((window): window is QuotaWindow => window !== null);
  return validateSnapshot({
    schemaVersion: SUBSCRIPTIONS_SCHEMA_VERSION,
    provider: OPENCODE_GO_PROVIDER,
    plan: null,
    accountKey: null,
    source: { kind: 'gateway', integration: OPENCODE_GO_INTEGRATION },
    observedAt: new Date(observedAt).toISOString(),
    status: windows.length > 0 ? 'ok' : 'error',
    pools: windows.length > 0 ? [{ workspace: null, group: 'default', windows }] : [],
  });
}

/** The `error` report of a failed read: it keeps the binding's last good figures (ADR 0027 item 7). */
export function openCodeGoErrorSnapshot(observedAt: number): SubscriptionSnapshot {
  return openCodeGoSnapshot(null, observedAt);
}

function failure(reason: OpenCodeGoFailure, status: number | null = null): OpenCodeGoReading {
  return { ok: false, reason, status };
}

/**
 * Read the usage of one key. `fetchImpl` is the gateway's guarded provider fetch (public
 * destinations only, no redirect, a capped answer); the request also says `redirect: 'manual'` and
 * any 3xx is refused here as well, so no layer can bounce the key to another host.
 */
export async function readOpenCodeGoUsage(
  fetchImpl: typeof fetch,
  apiKey: string,
  observedAt: () => number,
): Promise<OpenCodeGoReading> {
  let response: Response;
  try {
    response = await fetchImpl(OPENCODE_GO_USAGE_URL, {
      method: 'GET',
      headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json' },
      redirect: 'manual',
      signal: AbortSignal.timeout(OPENCODE_GO_TIMEOUT_MS),
    });
  } catch (error) {
    if (
      error instanceof SafeFetchError &&
      (error.code === 'too_many_redirects' || error.code === 'cross_origin_redirect')
    ) {
      return failure('redirect_refused');
    }
    return failure('provider_unavailable');
  }
  const status = response.status;
  // `opaqueredirect` (status 0) is what a manual redirect looks like in a browser-like runtime.
  if (response.type === 'opaqueredirect' || (status >= 300 && status < 400)) {
    await response.body?.cancel().catch(() => undefined);
    return failure('redirect_refused', status || null);
  }
  if (status !== 200) {
    await response.body?.cancel().catch(() => undefined);
    if (status === 401) return failure('credential_rejected', status);
    if (status === 403) return failure('no_subscription', status);
    if (status === 429) return failure('provider_rate_limited', status);
    return failure('provider_unavailable', status);
  }
  let text: string;
  try {
    text = await response.text();
  } catch {
    return failure('provider_unavailable', status);
  }
  if (new TextEncoder().encode(text).length > OPENCODE_GO_MAX_RESPONSE_BYTES) {
    return failure('provider_unavailable', status);
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return failure('provider_unavailable', status);
  }
  const snapshot = openCodeGoSnapshot(body, observedAt());
  return snapshot.status === 'ok' ? { ok: true, snapshot } : failure('provider_unavailable', status);
}
