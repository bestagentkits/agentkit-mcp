import { assertPublicDestination, assertPublicUrl, type DestinationPolicy } from '../net/destination-policy.js';
import { SafeFetchError } from '../net/errors.js';
import { createSafeFetch } from '../net/safe-fetch.js';
import type { SqlDatabase, SqlStatement } from '../store/sql.js';
import { EVENT_TYPE_NAMES, EVENT_TYPES } from './event-types.js';
import {
  EVENT_PURGE_TABLES,
  type EventPurgeTable,
  purgeExpiredEvents,
  type SubscriptionRow,
  type SubscriptionStore,
} from './subscription-store.js';
import { constantTimeEqual, signWebhook } from './webhook-signature.js';

/** Longest accepted webhook URL. */
export const MAX_WEBHOOK_URL_LENGTH = 2048;
/** Attempts before a delivery becomes a dead letter (`max_attempts`). */
export const MAX_DELIVERY_ATTEMPTS = 5;
/** First retry delay; it doubles per failed attempt up to {@link MAX_RETRY_DELAY_MS}. */
export const RETRY_BASE_MS = 60_000;
export const MAX_RETRY_DELAY_MS = 6 * 60 * 60_000;
/** One webhook request (DNS check, connect, response headers) is cut after this long. */
export const WEBHOOK_TIMEOUT_MS = 5_000;
/**
 * Most deliveries one scheduled run attempts by default; a budgeted run attempts fewer when its
 * budget covers fewer ({@link EVENT_DELIVERY_COST}, {@link EVENT_DELIVERY_STEP_COST}).
 */
export const DEFAULT_DELIVERIES_PER_RUN = 5;
/** One delivery: its outcome statement, and the POST with its DNS-over-HTTPS A and AAAA lookups. */
export const EVENT_DELIVERY_COST = { queries: 1, fetches: 3 } as const;
/**
 * The scheduled delivery step's own statements when it claims anything: the claim, the load and the
 * one subscription update. With nothing to claim it runs only the claim.
 */
export const EVENT_DELIVERY_STEP_COST = { queries: 3, fetches: 0 } as const;
/** How a scheduled run cleans expired events data: every table, or the one whose turn it is. */
export type EventPurgeMode = 'all' | 'rotate';
/** The events retention step's statements: one bounded delete per table it cleans. */
export function eventRetentionCost(mode: EventPurgeMode): { queries: number; fetches: number } {
  return { queries: mode === 'all' ? EVENT_PURGE_TABLES.length : 1, fetches: 0 };
}
/**
 * Pause before the second immediate attempt of a delivery whose first attempt failed in a way worth
 * retrying; after that the scheduled backoff applies.
 */
export const IMMEDIATE_RETRY_DELAY_MS = 3_000;
export const MAX_DELIVERIES_PER_RUN = 100;
/** Most deliveries of one owner a run attempts, so one busy tenant cannot starve the others. */
export const DELIVERIES_PER_OWNER_PER_RUN = 2;
const CHALLENGE_RESPONSE_BYTES = 4096;
/** A scheduled run purges one events table; the turn moves on every maintenance interval. */
const PURGE_ROTATION_MS = 15 * 60_000;
const USER_AGENT = 'agentkit-mcp-events/1';

export type WebhookUrlError = 'invalid_url' | 'insecure_scheme' | 'blocked_destination' | 'dns_failed';

/** Thrown for a webhook URL the gateway refuses; the message names at most the scheme and host. */
export class WebhookUrlRefusedError extends Error {
  override name = 'WebhookUrlRefusedError';
  constructor(
    readonly code: WebhookUrlError,
    message: string,
  ) {
    super(message);
  }
}

/**
 * The destination policy for webhooks: the gateway's own (its hosts and the default denied zones,
 * DNS check included) with private networks always refused, whatever the upstream opt-in says.
 */
export function webhookPolicy(policy: DestinationPolicy): DestinationPolicy {
  return { ...policy, allowPrivateNetworks: false };
}

/**
 * Check a webhook URL before it is stored: `https` only, no credentials or fragment, a public host
 * that is not this gateway, and (when the policy has a resolver) public addresses only. Returns the
 * normalized URL. Delivery checks again on every request, so a later DNS change is still refused.
 */
export async function checkWebhookUrl(raw: string, policy: DestinationPolicy): Promise<string> {
  if (raw.length > MAX_WEBHOOK_URL_LENGTH) {
    throw new WebhookUrlRefusedError('invalid_url', `The URL is longer than ${MAX_WEBHOOK_URL_LENGTH} characters`);
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new WebhookUrlRefusedError('invalid_url', 'The URL is not an absolute URL');
  }
  if (url.protocol !== 'https:') throw new WebhookUrlRefusedError('insecure_scheme', 'A webhook URL must use https');
  if (url.hash) throw new WebhookUrlRefusedError('invalid_url', 'A webhook URL must not carry a fragment');
  try {
    assertPublicUrl(url, policy);
    await assertPublicDestination(url, policy);
  } catch (error) {
    if (error instanceof SafeFetchError) {
      const code = error.code === 'insecure_scheme' || error.code === 'dns_failed' ? error.code : 'blocked_destination';
      throw new WebhookUrlRefusedError(code, error.message);
    }
    throw error;
  }
  return url.href;
}

/** A fresh Standard Webhooks message id (`webhook-id`). */
export function newMessageId(): string {
  return `msg_${crypto.randomUUID().replaceAll('-', '')}`;
}

interface SendOptions {
  fetch: typeof fetch;
  url: string;
  secret: string;
  subscriptionId: string;
  messageId: string;
  body: string;
  nowMs: number;
}

/** POST one signed message. The timestamp and signature are regenerated on every attempt. */
async function sendSigned(options: SendOptions): Promise<Response> {
  const timestamp = Math.floor(options.nowMs / 1000);
  return options.fetch(options.url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'user-agent': USER_AGENT,
      'webhook-id': options.messageId,
      'webhook-timestamp': String(timestamp),
      'webhook-signature': await signWebhook(options.secret, options.messageId, timestamp, options.body),
      'x-mcp-subscription-id': options.subscriptionId,
    },
    body: options.body,
  });
}

/** Why a request failed, as a stored code; `permanent` codes are not retried. */
function failureCode(error: unknown): { code: string; permanent: boolean } {
  if (error instanceof SafeFetchError) {
    switch (error.code) {
      case 'blocked_destination':
      case 'insecure_scheme':
      case 'cross_origin_redirect':
        return { code: error.code, permanent: true };
      case 'too_many_redirects':
        return { code: 'redirect_refused', permanent: true };
      default:
        return { code: error.code, permanent: false };
    }
  }
  return { code: 'transport_error', permanent: false };
}

export interface EventDeliveryResult {
  /** Deliveries claimed by this run. */
  claimed: number;
  delivered: number;
  /** Failed attempts rescheduled with backoff. */
  retried: number;
  /** Dead letters: expired, out of attempts, refused for good or refused by the endpoint. */
  dead: number;
  /** Deliveries dropped because the subscription or the event subject is no longer accessible. */
  cancelled: number;
  purged: { deliveriesDeleted: number; eventsDeleted: number; subscriptionsDeleted: number };
}

/** The outcome of an immediate attempt at the deliveries of just-committed events. */
export type EventDispatchResult = Omit<EventDeliveryResult, 'purged'>;

interface DueRow {
  id: string;
  event_id: string;
  owner: string;
  attempts: number;
  expires_at: number;
  event_owner: string;
  type: string;
  version: number;
  subject: string;
  data: string;
  occurred_at: number;
  subject_visible: number;
  subscription_id: string;
  sub_id: string | null;
  sub_owner: string | null;
  sub_status: string | null;
  url: string | null;
  key_id: string | null;
  iv: string | null;
  ciphertext: string | null;
}

export interface EventsServiceOptions {
  db: SqlDatabase;
  subscriptions: SubscriptionStore;
  /** The gateway destination policy; private networks are refused for webhooks regardless. */
  policy: DestinationPolicy;
  /** Underlying fetch behind the SSRF guard (the Node adapter passes its address-pinning fetch). */
  fetch?: typeof fetch;
  now: () => number;
  /** `source` named in every envelope: this instance's public origin. */
  source: string;
  /** Waits before the immediate retry; defaults to a timer. Tests inject one that does not wait. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Webhook verification and delivery. Every request goes through the SSRF guard with redirects
 * refused, a short timeout and private networks refused; the DNS check runs again per request.
 */
export function createEventDelivery(options: EventsServiceOptions) {
  const { db, subscriptions, now } = options;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const policy = webhookPolicy(options.policy);
  const guarded = (maxResponseBytes: number) =>
    createSafeFetch({
      ...policy,
      maxRedirects: 0,
      timeoutMs: WEBHOOK_TIMEOUT_MS,
      maxResponseBytes,
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });

  /**
   * Prove the endpoint wants this subscription: POST the signed control envelope
   * `{"type":"verification","challenge":<nonce>}` and require a 2xx JSON answer echoing the nonce.
   */
  async function verify(row: SubscriptionRow): Promise<{ ok: true } | { ok: false; code: string; message: string }> {
    const challenge = `chl_${crypto.randomUUID().replaceAll('-', '')}`;
    let response: Response;
    try {
      response = await sendSigned({
        fetch: guarded(CHALLENGE_RESPONSE_BYTES),
        url: row.url,
        secret: await subscriptions.secret(row),
        subscriptionId: row.id,
        messageId: newMessageId(),
        body: JSON.stringify({ type: 'verification', challenge }),
        nowMs: now(),
      });
    } catch (error) {
      const { code } = failureCode(error);
      return { ok: false, code, message: `The endpoint could not be reached (${code})` };
    }
    let answer: unknown;
    try {
      answer = response.ok ? JSON.parse(await response.text()) : undefined;
    } catch {
      answer = undefined;
    }
    if (!response.ok) response.body?.cancel().catch(() => undefined);
    const echoed =
      answer !== null && typeof answer === 'object' ? (answer as { challenge?: unknown }).challenge : undefined;
    if (typeof echoed === 'string' && constantTimeEqual(echoed, challenge)) return { ok: true };
    return {
      ok: false,
      code: response.ok ? 'challenge_mismatch' : `http_${response.status}`,
      message:
        'The endpoint must answer the verification POST with 2xx and the JSON body {"challenge": "<the challenge it received>"}',
    };
  }

  /**
   * Claim up to `limit` due deliveries, fairly across owners, optionally only those of some events
   * or some delivery ids.
   * One D1 query. A claimed delivery holds a lease, so a concurrent run (the cron and an immediate
   * dispatch) never attempts it twice, and a settled one is no longer `pending` for anyone.
   */
  async function claim(
    at: number,
    limit: number,
    filter?: { column: 'event_id' | 'id'; values: readonly string[] },
  ): Promise<string[]> {
    const lease = at + limit * (WEBHOOK_TIMEOUT_MS * 2) + 60_000;
    const only = filter ? ` AND ${filter.column} IN (${filter.values.map(() => '?').join(', ')})` : '';
    const { results } = await db
      .prepare(
        `UPDATE event_deliveries SET lease_until = ?, updated_at = ?
         WHERE id IN (
           SELECT id FROM (
             SELECT id, next_attempt_at,
               ROW_NUMBER() OVER (PARTITION BY owner ORDER BY next_attempt_at, id) AS owner_rank
             FROM event_deliveries
             WHERE status = 'pending' AND next_attempt_at <= ? AND (lease_until IS NULL OR lease_until <= ?)${only}
           ) WHERE owner_rank <= ? ORDER BY owner_rank, next_attempt_at, id LIMIT ?
         ) AND status = 'pending' AND (lease_until IS NULL OR lease_until <= ?)
         RETURNING id`,
      )
      .bind(lease, at, at, at, ...(filter?.values ?? []), DELIVERIES_PER_OWNER_PER_RUN, limit, at)
      .all<{ id: string }>();
    return results.map((row) => row.id);
  }

  /** The claimed deliveries with their event, subscription and the subject visibility. One D1 query. */
  async function load(ids: readonly string[]): Promise<DueRow[]> {
    const visible = EVENT_TYPE_NAMES.map((type) => `WHEN '${type}' THEN ${EVENT_TYPES[type].subjectVisibleSql}`).join(
      ' ',
    );
    const { results } = await db
      .prepare(
        `SELECT d.id, d.event_id, d.owner, d.attempts, d.expires_at, d.subscription_id,
           e.owner AS event_owner, e.type, e.version, e.subject, e.data, e.occurred_at,
           CASE e.type ${visible} ELSE 0 END AS subject_visible,
           s.id AS sub_id, s.owner AS sub_owner, s.status AS sub_status, s.url, s.key_id, s.iv, s.ciphertext
         FROM event_deliveries d
         JOIN event_outbox e ON e.id = d.event_id
         LEFT JOIN event_subscriptions s ON s.id = d.subscription_id AND s.owner = d.owner
         WHERE d.id IN (${ids.map(() => '?').join(', ')})`,
      )
      .bind(...ids)
      .all<DueRow>();
    return results;
  }

  function envelope(row: DueRow): string {
    return JSON.stringify({
      eventId: row.event_id,
      name: row.type,
      timestamp: new Date(row.occurred_at).toISOString(),
      data: JSON.parse(row.data) as unknown,
      cursor: null,
      _meta: { 'best.agentkit/event': { version: row.version, source: options.source, subject: row.subject } },
    });
  }

  /** `sent` is false when the run decided without contacting the endpoint (no attempt counted). */
  type Outcome =
    | { kind: 'delivered'; status: number; sent: true }
    | { kind: 'retry' | 'dead' | 'cancelled'; status: number | null; code: string; sent: boolean };

  async function attempt(row: DueRow, at: number): Promise<Outcome> {
    // Access is checked again now: the subscription must still be active and the owner's, and the
    // event must be the same owner's with its subject still visible to that owner.
    if (
      row.sub_id === null ||
      row.sub_status !== 'active' ||
      row.sub_owner !== row.owner ||
      row.event_owner !== row.owner
    ) {
      return { kind: 'cancelled', status: null, code: 'subscription_inactive', sent: false };
    }
    if (Number(row.subject_visible) !== 1)
      return { kind: 'cancelled', status: null, code: 'access_revoked', sent: false };
    if (at >= row.expires_at) return { kind: 'dead', status: null, code: 'expired', sent: false };
    let secret: string;
    try {
      secret = await subscriptions.secret({
        owner: row.owner,
        id: row.sub_id,
        key_id: row.key_id as string,
        iv: row.iv as string,
        ciphertext: row.ciphertext as string,
      });
    } catch {
      return { kind: 'dead', status: null, code: 'secret_unavailable', sent: false };
    }
    let response: Response;
    try {
      response = await sendSigned({
        fetch: guarded(64 * 1024),
        url: row.url as string,
        secret,
        subscriptionId: row.sub_id,
        messageId: row.id,
        body: envelope(row),
        nowMs: now(),
      });
    } catch (error) {
      const failure = failureCode(error);
      return failure.permanent
        ? { kind: 'dead', status: null, code: failure.code, sent: true }
        : { kind: 'retry', status: null, code: failure.code, sent: true };
    }
    response.body?.cancel().catch(() => undefined);
    if (response.status >= 200 && response.status < 300)
      return { kind: 'delivered', status: response.status, sent: true };
    // Standard Webhooks: 410 Gone and 413 Payload Too Large are not retried.
    if (response.status === 410 || response.status === 413) {
      return { kind: 'dead', status: response.status, code: `http_${response.status}`, sent: true };
    }
    return { kind: 'retry', status: response.status, code: `http_${response.status}`, sent: true };
  }

  /**
   * The delivery's new state. `retryDelayMs` replaces the backoff of a retried attempt (the short
   * pause before the second immediate attempt).
   */
  function resultStatement(row: DueRow, outcome: Outcome, at: number, retryDelayMs?: number): SqlStatement {
    const attempts = row.attempts + (outcome.sent ? 1 : 0);
    if (outcome.kind === 'delivered') {
      return db
        .prepare(
          `UPDATE event_deliveries SET status = 'delivered', attempts = ?, last_status = ?, last_error_code = NULL,
             delivered_at = ?, lease_until = NULL, updated_at = ? WHERE id = ? AND status = 'pending'`,
        )
        .bind(attempts, outcome.status, at, at, row.id);
    }
    if (outcome.kind === 'retry' && attempts < MAX_DELIVERY_ATTEMPTS) {
      const delay = retryDelayMs ?? Math.min(RETRY_BASE_MS * 2 ** (attempts - 1), MAX_RETRY_DELAY_MS);
      return db
        .prepare(
          `UPDATE event_deliveries SET attempts = ?, next_attempt_at = ?, last_status = ?, last_error_code = ?,
             lease_until = NULL, updated_at = ? WHERE id = ? AND status = 'pending'`,
        )
        .bind(attempts, at + delay, outcome.status, outcome.code, at, row.id);
    }
    const status = outcome.kind === 'retry' ? 'dead' : outcome.kind;
    const code = outcome.kind === 'retry' ? 'max_attempts' : outcome.code;
    return db
      .prepare(
        `UPDATE event_deliveries SET status = ?, attempts = ?, last_status = ?, last_error_code = ?,
           lease_until = NULL, updated_at = ? WHERE id = ? AND status = 'pending'`,
      )
      .bind(status, attempts, outcome.status, code, at, row.id);
  }

  /**
   * One statement recording, per touched subscription, when it last had an attempt and its error
   * code (null after a success), whatever the number of deliveries in the run.
   */
  function subscriptionStatement(latest: Map<string, { owner: string; code: string | null }>, at: number) {
    const entries = [...latest];
    const codes = entries.map(() => 'WHEN ? THEN ?').join(' ');
    const match = entries.map(() => '(owner = ? AND id = ?)').join(' OR ');
    return db
      .prepare(
        `UPDATE event_subscriptions SET last_delivery_at = ?, updated_at = ?, last_error_code = CASE id ${codes} END
         WHERE ${match}`,
      )
      .bind(
        at,
        at,
        ...entries.flatMap(([id, entry]) => [id, entry.code]),
        ...entries.flatMap(([id, entry]) => [entry.owner, id]),
      );
  }

  /**
   * Attempt claimed deliveries one at a time and record every outcome in one batch. Returns the
   * counts and the ids whose attempt failed in a way worth retrying.
   */
  async function runClaimed(
    ids: readonly string[],
    at: number,
    retryDelayMs?: number,
  ): Promise<EventDispatchResult & { retriable: string[] }> {
    const result = { claimed: ids.length, delivered: 0, retried: 0, dead: 0, cancelled: 0, retriable: [] as string[] };
    if (ids.length === 0) return result;
    const statements: SqlStatement[] = [];
    const rows = await load(ids);
    // A delivery whose event row is gone can never be sent; cancel it instead of re-claiming it.
    const loaded = new Set(rows.map((row) => row.id));
    for (const id of ids.filter((claimed) => !loaded.has(claimed))) {
      result.cancelled += 1;
      statements.push(
        db
          .prepare(
            `UPDATE event_deliveries SET status = 'cancelled', last_error_code = 'event_missing', lease_until = NULL,
               updated_at = ? WHERE id = ? AND status = 'pending'`,
          )
          .bind(at, id),
      );
    }
    const latest = new Map<string, { owner: string; code: string | null }>();
    let lastAt = at;
    for (const row of rows) {
      const attemptAt = now();
      lastAt = attemptAt;
      const outcome = await attempt(row, attemptAt);
      if (outcome.kind === 'delivered') result.delivered += 1;
      else if (outcome.kind === 'cancelled') result.cancelled += 1;
      else if (outcome.kind === 'retry' && row.attempts + 1 < MAX_DELIVERY_ATTEMPTS) {
        result.retried += 1;
        result.retriable.push(row.id);
      } else result.dead += 1;
      statements.push(resultStatement(row, outcome, attemptAt, retryDelayMs));
      if (row.sub_id !== null && outcome.kind !== 'cancelled') {
        latest.set(row.sub_id, { owner: row.owner, code: outcome.kind === 'delivered' ? null : outcome.code });
      }
    }
    if (latest.size > 0) statements.push(subscriptionStatement(latest, lastAt));
    await db.batch(statements);
    return result;
  }

  /**
   * One scheduled delivery run: purge expired events data (`purge`: every table, by default the one
   * table whose turn it is, so each table is cleaned every third run, or `none`), claim due
   * deliveries (at most {@link DELIVERIES_PER_OWNER_PER_RUN} per owner, at most `limit`; 0 claims
   * none), attempt them one at a time and record every outcome in one batch. At-least-once: a run
   * killed after a POST leaves the claim to expire and the delivery is sent again with the same
   * `webhook-id`, which the receiver deduplicates.
   */
  async function deliverDue(run: {
    now: number;
    limit?: number;
    purge?: EventPurgeMode | 'none';
  }): Promise<EventDeliveryResult> {
    const limit = run.limit ?? DEFAULT_DELIVERIES_PER_RUN;
    if (!Number.isSafeInteger(limit) || limit < 0 || limit > MAX_DELIVERIES_PER_RUN) {
      throw new RangeError(`event delivery limit must be an integer from 0 to ${MAX_DELIVERIES_PER_RUN}`);
    }
    const tables: readonly EventPurgeTable[] =
      run.purge === 'none'
        ? []
        : run.purge === 'all'
          ? EVENT_PURGE_TABLES
          : [
              EVENT_PURGE_TABLES[
                Math.floor(run.now / PURGE_ROTATION_MS) % EVENT_PURGE_TABLES.length
              ] as EventPurgeTable,
            ];
    const purged = await purgeExpiredEvents(db, run.now, 500, tables);
    const ids = limit === 0 ? [] : await claim(run.now, limit);
    const { retriable: _retriable, ...counts } = await runClaimed(ids, run.now);
    return { ...counts, purged };
  }

  /**
   * Attempt the deliveries of events a request just committed, right away instead of at the next
   * scheduled run. The same claim, access recheck, SSRF guard, signature and outcome rules apply; at
   * most {@link DELIVERIES_PER_OWNER_PER_RUN} deliveries are attempted. A delivery whose attempt failed
   * in a way worth retrying is attempted once more after {@link IMMEDIATE_RETRY_DELAY_MS}; anything
   * left after that (more subscriptions, a second failure) waits for the scheduled backoff. At most 6
   * D1 calls (10 statements) and 12 fetches.
   */
  async function deliverEvents(eventIds: readonly string[]): Promise<EventDispatchResult> {
    const unique = [...new Set(eventIds)];
    const total: EventDispatchResult = { claimed: 0, delivered: 0, retried: 0, dead: 0, cancelled: 0 };
    if (unique.length === 0) return total;
    const add = (part: EventDispatchResult) => {
      for (const key of Object.keys(total) as (keyof EventDispatchResult)[]) total[key] += part[key];
    };
    const first = await runClaimed(
      await claim(now(), DELIVERIES_PER_OWNER_PER_RUN, { column: 'event_id', values: unique }),
      now(),
      IMMEDIATE_RETRY_DELAY_MS,
    );
    const { retriable, ...firstCounts } = first;
    add(firstCounts);
    if (retriable.length === 0) return total;
    await sleep(IMMEDIATE_RETRY_DELAY_MS);
    const ids = await claim(now(), retriable.length, { column: 'id', values: retriable });
    const { retriable: _left, ...second } = await runClaimed(ids, now());
    // A retried delivery counts once, by its final outcome.
    total.retried -= second.claimed;
    total.claimed -= second.claimed;
    add(second);
    return total;
  }

  return { verify, deliverDue, deliverEvents, policy };
}

export type EventDelivery = ReturnType<typeof createEventDelivery>;
