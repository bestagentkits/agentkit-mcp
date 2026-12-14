import type {
  OwnerAccountHistory,
  QuotaAlertView,
  SubscriptionAccountUsage,
  SubscriptionAccountView,
  SubscriptionIntentView,
} from '@agentkit-mcp/core/console-api';
import type { Tone } from './format.js';

/** Pure helpers of the subscription pages: wording, tones, local times and the decider rule. No DOM access. */

export const MANAGE_SUBSCRIPTIONS = 'subscriptions:manage';

/**
 * Scopes a session deciding for the owner must not hold: a token that can use quota access, report
 * as a device or invoke tools is an agent's or a device's, so the gateway refuses its decisions.
 */
export const DECIDER_FORBIDDEN_SCOPES = [
  'subscriptions:read',
  'subscriptions:refresh',
  'subscriptions:diagnose',
  'subscriptions:report',
  'mcp:invoke',
] as const;

/** Why this session cannot use the subscription pages, in words, or null when it can. */
export function deciderBlock(scopes: readonly string[]): string | null {
  if (!scopes.includes(MANAGE_SUBSCRIPTIONS)) {
    return `This session does not hold ${MANAGE_SUBSCRIPTIONS}. Sign out and sign in again so the console can ask for it.`;
  }
  const forbidden = DECIDER_FORBIDDEN_SCOPES.filter((scope) => scopes.includes(scope));
  if (forbidden.length > 0) {
    return `This session also holds ${forbidden.join(', ')}, so the gateway will not take its decisions: a token that can read quota or call tools could approve its own request. Sign in with the console's own sign-in instead.`;
  }
  return null;
}

/** `70%`, or `unknown`: unknown quota is never shown as zero or unlimited. */
export function percentLabel(value: number | null | undefined): string {
  return typeof value === 'number' && Number.isFinite(value) ? `${Math.round(value * 10) / 10}%` : 'unknown';
}

/** A percentage clamped to 0..100 for a meter, or null when unknown. */
export function meterValue(value: number | null | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.min(100, Math.max(0, value));
}

export type WindowFreshness = 'fresh' | 'stale' | 'expired';

/** Tone of a window's freshness: an expired window needs a new observation, a stale one is old. */
export function freshnessTone(freshness: string): Tone {
  if (freshness === 'fresh') return 'ok';
  if (freshness === 'stale') return 'warn';
  return 'unknown';
}

/** Tone of a remaining percentage; unknown or no longer current figures are never shown as good. */
export function remainingTone(remaining: number | null, freshness: string): Tone {
  if (remaining === null || freshness === 'expired') return 'unknown';
  if (remaining < 10) return 'error';
  if (remaining < 25 || freshness === 'stale') return 'warn';
  return 'ok';
}

/** Words for a window kind, such as `5-hour window` or `Weekly`. */
export function windowLabel(kind: string, durationSeconds: number | null): string {
  const named: Record<string, string> = {
    session: 'Session',
    five_hour: '5-hour window',
    daily: 'Daily',
    weekly: 'Weekly',
    monthly: 'Monthly',
  };
  if (named[kind]) return named[kind];
  if (durationSeconds && durationSeconds % 3600 === 0) return `${durationSeconds / 3600}-hour window`;
  return kind === 'other' ? 'Other window' : kind.replace(/_/g, ' ');
}

/**
 * A time in the person's own time zone with its zone name, such as `Dec 15, 2026, 01:00 GMT+1`;
 * `unknown` when missing or unreadable. `timeZone` and `locale` are for tests.
 */
export function localTime(
  value: string | null | undefined,
  options: { timeZone?: string; locale?: string } = {},
): string {
  if (!value) return 'unknown';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'unknown';
  return new Intl.DateTimeFormat(options.locale, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZoneName: 'short',
    ...(options.timeZone ? { timeZone: options.timeZone } : {}),
  }).format(date);
}

/** An account as people name it: its alias and provider, or the provider alone. */
export function accountTitle(account: Pick<SubscriptionAccountView, 'alias' | 'provider'>): string {
  return account.alias ? `${account.alias} (${account.provider})` : account.provider;
}

/**
 * The lowest current remaining percentage of an account, for the overview: across every window that
 * is not expired and states one. Null when none does.
 */
export function lowestRemaining(usage: SubscriptionAccountUsage): { percent: number; freshness: string } | null {
  let lowest: { percent: number; freshness: string } | null = null;
  for (const pool of usage.pools) {
    for (const window of pool.windows) {
      if (window.remainingPercent === null || window.freshness === 'expired') continue;
      if (!lowest || window.remainingPercent < lowest.percent) {
        lowest = { percent: window.remainingPercent, freshness: window.freshness };
      }
    }
  }
  return lowest;
}

/** The model groups an account reports, in order of first appearance. */
export function groupsOf(usage: SubscriptionAccountUsage): string[] {
  return [...new Set(usage.pools.map((pool) => pool.group))];
}

/** The newest observation of an account, or null when nothing was reported. */
export function newestObservation(usage: SubscriptionAccountUsage): string | null {
  let newest: string | null = null;
  for (const pool of usage.pools) {
    for (const window of pool.windows) {
      const at = window.provenance.observedAt;
      if (!newest || at > newest) newest = at;
    }
  }
  return newest;
}

/** What each kind of access lets the requesting client do, in words. */
export const ACCESS_TEXT: Readonly<Record<string, string>> = {
  read: 'read the stored quota (remaining percentage, reset times, freshness)',
  refresh: 'ask your devices for a newer reading',
  diagnose: 'see which devices report the account and their health',
};

/** One sentence naming what approving the intent does. */
export function intentEffect(intent: Pick<SubscriptionIntentView, 'kind' | 'clientId' | 'provider'>): string {
  if (intent.kind === 'disconnect') {
    return `Approving disconnects this ${intent.provider} account: its devices are unlinked, its stored figures deleted and every client's grant on it revoked. The account's own sign-in on your devices is not touched.`;
  }
  if (intent.kind === 'connect') {
    return `Approving lets ${intent.clientId} use the ${intent.provider} subscription you connect now, with exactly the access listed below.`;
  }
  return `Approving lets ${intent.clientId} use one of your ${intent.provider} accounts, with exactly the access listed below. It grants no inference, shell or tool access.`;
}

/** The status the page shows: a pending intent past its expiry is expired even before the next read. */
export function intentStatus(intent: Pick<SubscriptionIntentView, 'status' | 'expiresAt'>, now: number): string {
  if (intent.status === 'pending' && Date.parse(intent.expiresAt) <= now) return 'expired';
  return intent.status;
}

/**
 * The status the overview lists: an approved disconnect is listed only while its account still
 * exists (its deletion did not finish), so it reads `unfinished`; anything else as {@link intentStatus}.
 */
export function listedIntentStatus(
  intent: Pick<SubscriptionIntentView, 'kind' | 'status' | 'expiresAt'>,
  now: number,
): string {
  if (intent.kind === 'disconnect' && intent.status === 'approved') return 'unfinished';
  return intentStatus(intent, now);
}

export function intentTone(status: string): Tone {
  if (status === 'unfinished') return 'warn';
  if (status === 'approved') return 'ok';
  if (status === 'pending') return 'warn';
  if (status === 'denied') return 'error';
  return 'unknown';
}

/** The word a person types to confirm a deletion; anything else keeps the button disabled. */
export const DELETE_CONFIRMATION = 'delete';

export function confirmationMatches(typed: string): boolean {
  return typed.trim().toLowerCase() === DELETE_CONFIRMATION;
}

const LOOPBACK = ['localhost', '127.0.0.1', '[::1]'];

/**
 * The page's own check of a decision's `continueUrl` before sending the person there, on top of the
 * gateway's: http(s) on a loopback host or https on this console's origin, without credentials or a
 * fragment. Null for anything else, so the page then stays put.
 */
export function continueTarget(value: string | null | undefined, origin: string): string | null {
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.username || url.password || url.hash) return null;
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (LOOPBACK.includes(url.hostname)) return url.href;
  return url.protocol === 'https:' && url.origin === origin ? url.href : null;
}

/**
 * The account a picker starts with: the only one when there is exactly one, otherwise none, so the
 * person chooses explicitly before Approve or Link is enabled.
 */
export function initialChoice(ids: readonly string[]): string {
  return ids.length === 1 ? (ids[0] ?? '') : '';
}

/** Tone of an alert: its severity, and resolved ones read as fine. */
export function alertTone(alert: Pick<QuotaAlertView, 'severity' | 'status'>): Tone {
  if (alert.status === 'resolved') return 'ok';
  if (alert.severity === 'error') return 'error';
  return alert.severity === 'warning' ? 'warn' : 'unknown';
}

/** One sentence naming what an alert says and what to do about it. */
export function alertText(alert: Pick<QuotaAlertView, 'rule' | 'detail'>): string {
  const d = alert.detail;
  const window = d.kind ? `${windowLabel(d.kind, d.durationSeconds ?? null)} of group ${d.group ?? 'unknown'}` : '';
  switch (alert.rule) {
    case 'low_quota':
      return `${window}: ${percentLabel(d.remainingPercent)} left, at or below your threshold. It resets ${localTime(d.resetAt)}.`;
    case 'window_reset':
      return `${window} has reset since its last low reading; ask your devices for a new reading to see the new figures.`;
    case 'stale_device':
      return `Device ${d.deviceId ?? 'unknown'} sent no reading for more than a day. Check that it is online and still signed in.`;
    default:
      return `Device ${d.deviceId ?? 'unknown'} could not read the quota (${d.lastStatus ?? 'unknown'}). Sign in to the provider again on that device.`;
  }
}

/** Words for an alert rule. */
export const ALERT_RULE_LABELS: Readonly<Record<string, string>> = {
  low_quota: 'Low quota',
  window_reset: 'Window reset',
  stale_device: 'Stale device',
  reconnect_needed: 'Reconnect needed',
};

/** The owner-entered cost in words, such as `20 USD per month`, or `not set`. */
export function costLabel(cost: OwnerAccountHistory['subscriptionCost']): string {
  if (!cost) return 'not set';
  const amount = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(cost.amount);
  return `${amount} ${cost.currency} per ${cost.period === 'yearly' ? 'year' : 'month'}`;
}

/** The remaining share a history point stands for: as reported, else `100 - used`, else unknown (null). */
export function pointRemaining(point: { remainingPercent: number | null; usedPercent: number | null }): number | null {
  if (typeof point.remainingPercent === 'number') return point.remainingPercent;
  return typeof point.usedPercent === 'number' ? 100 - point.usedPercent : null;
}

/**
 * SVG coordinates for a history series in a `width` x `height` box: time on x (from the first
 * point to `until`), remaining share on y (100% at the top), read as {@link pointRemaining}. Unknown
 * readings are left out, never drawn as zero; null when no point is known.
 */
export function sparklinePoints(
  points: OwnerAccountHistory['providerReported']['series'][number]['points'],
  until: number,
  width = 160,
  height = 32,
): { x: number; y: number }[] | null {
  const known = points.flatMap((point) => {
    const remaining = pointRemaining(point);
    return remaining === null ? [] : [{ at: Date.parse(point.at), remaining }];
  });
  if (known.length === 0) return null;
  const start = known[0]?.at ?? until;
  const span = Math.max(until - start, 1);
  const round = (value: number) => Math.round(value * 10) / 10;
  return known.map((point) => ({
    x: round(Math.min(width, Math.max(0, ((point.at - start) / span) * width))),
    y: round(height - (Math.min(100, Math.max(0, point.remaining)) / 100) * height),
  }));
}

/** The time between two points of a history read, in words, such as `15 minutes` or `3 hours`. */
export function stepLabel(seconds: number): string {
  if (seconds < 3600) return `${Math.round(seconds / 60)} minutes`;
  const hours = Math.round(seconds / 360) / 10;
  return hours === 1 ? '1 hour' : `${hours} hours`;
}
