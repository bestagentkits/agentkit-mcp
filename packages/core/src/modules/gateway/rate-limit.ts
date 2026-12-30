import type { CallToolResult } from '@modelcontextprotocol/server';
import type { AuditSink } from '../../audit/audit.js';
import { rateLimitKey } from '../../auth/principal.js';
import type { Principal } from '../../auth/verifier.js';
import type { SqlDatabase } from '../../store/sql.js';
import { toolError } from '../../tools/tool-results.js';
import {
  API_MUTATIONS_PER_DAY,
  API_MUTATIONS_PER_MINUTE,
  API_WEBHOOKS_PER_MINUTE,
  ARTIFACT_TRANSFERS_PER_DAY,
  ARTIFACT_TRANSFERS_PER_MINUTE,
  CALL_WAIT_MS,
  CATALOG_REFRESHES_PER_DAY,
  CATALOG_REFRESHES_PER_MINUTE,
  COMPLETIONS_PER_DAY,
  COMPLETIONS_PER_MINUTE,
  DAY_MS,
  DECISION_QUERIES_PER_DAY,
  DECISION_QUERIES_PER_MINUTE,
  EMA_TOKEN_REQUESTS_PER_MINUTE,
  HOUR_MS,
  LISTEN_OPENS_PER_HOUR,
  MAX_WAITING_CALLS,
  MINUTE_MS,
  OAUTH_CALLBACKS_PER_MINUTE,
  OAUTH_STARTS_PER_HOUR,
  OBSERVABILITY_QUERIES_PER_DAY,
  OBSERVABILITY_QUERIES_PER_MINUTE,
  PURGE_COUNTER_ROUNDS,
  SWARM_REPOSITORY_LOOKUPS_PER_DAY,
  SWARM_REPOSITORY_LOOKUPS_PER_MINUTE,
  TOOL_CALL_WINDOW_MS,
  TOOL_CALLS_PER_DAY,
  TOOL_CALLS_PER_WINDOW,
} from './limits.js';
import { pause } from './pause.js';

/**
 * What a limit counts: `mcp_call_tool` calls (and federated resource reads and prompt gets),
 * federated completions, management API changes, `mcp_refresh_catalog` calls, upstream OAuth starts,
 * `subscriptions/listen` stream opens, artifact transfer requests, observability queries or capability searches and routing
 * decisions and Swarm repository lookups per owner, or requests to the
 * unauthenticated OAuth callback routes or enterprise token endpoint per client address.
 */
export type RateLimitBucket =
  | 'tool_call'
  | 'completion'
  | 'api_mutation'
  | 'catalog_refresh'
  | 'oauth_start'
  | 'oauth_callback'
  | 'ema_token'
  | 'signin'
  | 'signin_register'
  | 'signin_token'
  | 'listen'
  | 'artifact_transfer'
  | 'observability_query'
  | 'decision_query'
  | 'swarm_repository_lookup'
  | 'api_webhook';

export const RATE_LIMIT_BUCKETS: readonly RateLimitBucket[] = [
  'tool_call',
  'completion',
  'api_mutation',
  'catalog_refresh',
  'oauth_start',
  'oauth_callback',
  'ema_token',
  'signin',
  'signin_register',
  'signin_token',
  'listen',
  'artifact_transfer',
  'observability_query',
  'decision_query',
  'swarm_repository_lookup',
  'api_webhook',
];

/** At most `limit` consumptions per owner in each fixed, epoch-aligned window of `windowMs`. */
export interface RateLimitRule {
  windowMs: number;
  limit: number;
}

export type RateLimitRules = Readonly<Record<RateLimitBucket, readonly RateLimitRule[]>>;

/** Default rules: a rate limit per minute (tool calls: per 10 s) plus a per-UTC-day budget for each bucket. */
export const DEFAULT_RATE_LIMITS: RateLimitRules = {
  tool_call: [
    { windowMs: TOOL_CALL_WINDOW_MS, limit: TOOL_CALLS_PER_WINDOW },
    { windowMs: DAY_MS, limit: TOOL_CALLS_PER_DAY },
  ],
  // Hosts complete as the user types, so completions never spend the tool call limit.
  completion: [
    { windowMs: MINUTE_MS, limit: COMPLETIONS_PER_MINUTE },
    { windowMs: DAY_MS, limit: COMPLETIONS_PER_DAY },
  ],
  api_mutation: [
    { windowMs: MINUTE_MS, limit: API_MUTATIONS_PER_MINUTE },
    { windowMs: DAY_MS, limit: API_MUTATIONS_PER_DAY },
  ],
  // Agents refresh from MCP; never charged to `api_mutation`, which a person's controls depend on.
  catalog_refresh: [
    { windowMs: MINUTE_MS, limit: CATALOG_REFRESHES_PER_MINUTE },
    { windowMs: DAY_MS, limit: CATALOG_REFRESHES_PER_DAY },
  ],
  // Each start may discover and register at a third-party authorization server.
  oauth_start: [{ windowMs: HOUR_MS, limit: OAUTH_STARTS_PER_HOUR }],
  // Keyed by a hash of the client address: anyone can reach these routes, and each costs D1 reads.
  oauth_callback: [{ windowMs: MINUTE_MS, limit: OAUTH_CALLBACKS_PER_MINUTE }],
  // Same keying for the enterprise token endpoint, reached with no gateway token at all.
  ema_token: [{ windowMs: MINUTE_MS, limit: EMA_TOKEN_REQUESTS_PER_MINUTE }],
  // Community sign-in, apart so that anonymous page or registration traffic cannot stop token
  // refresh. Pages and registration are keyed by network, tokens by network and client.
  signin: [{ windowMs: MINUTE_MS, limit: 120 }],
  signin_register: [{ windowMs: MINUTE_MS, limit: 20 }],
  signin_token: [{ windowMs: MINUTE_MS, limit: 60 }],
  // Bounds an owner's listen streams across runtime instances, which the per-instance cap cannot.
  listen: [{ windowMs: HOUR_MS, limit: LISTEN_OPENS_PER_HOUR }],
  // Keyed by the artifact's owner once the intent checks out, so a bad intent costs no counter.
  artifact_transfer: [
    { windowMs: MINUTE_MS, limit: ARTIFACT_TRANSFERS_PER_MINUTE },
    { windowMs: DAY_MS, limit: ARTIFACT_TRANSFERS_PER_DAY },
  ],
  observability_query: [
    { windowMs: MINUTE_MS, limit: OBSERVABILITY_QUERIES_PER_MINUTE },
    { windowMs: DAY_MS, limit: OBSERVABILITY_QUERIES_PER_DAY },
  ],
  decision_query: [
    { windowMs: MINUTE_MS, limit: DECISION_QUERIES_PER_MINUTE },
    { windowMs: DAY_MS, limit: DECISION_QUERIES_PER_DAY },
  ],
  // Looking up a repository must leave the owner's budget for setting or lowering a limit intact.
  swarm_repository_lookup: [
    { windowMs: MINUTE_MS, limit: SWARM_REPOSITORY_LOOKUPS_PER_MINUTE },
    { windowMs: DAY_MS, limit: SWARM_REPOSITORY_LOOKUPS_PER_DAY },
  ],
  // Keyed by the receiver's public id once it is found, so an unknown id costs no counter.
  api_webhook: [{ windowMs: MINUTE_MS, limit: API_WEBHOOKS_PER_MINUTE }],
};

const MIN_WINDOW_MS = 1_000;
const MAX_WINDOW_MS = 31 * DAY_MS;
const MAX_RULES_PER_BUCKET = 4;

/** A rate limit option that cannot be used; thrown when the gateway module is created. */
export class RateLimitConfigError extends TypeError {
  override name = 'RateLimitConfigError';
}

/**
 * Merge per-bucket overrides over the defaults. An override replaces that bucket's rules; an empty
 * list turns the bucket's limits off (for example a single-user self-hosted instance). Rules are
 * validated here, at module creation, so a bad deployment option fails at startup, not mid-request.
 */
export function resolveRateLimitRules(overrides: Partial<Record<RateLimitBucket, readonly RateLimitRule[]>> = {}) {
  if (typeof overrides !== 'object' || overrides === null || Array.isArray(overrides)) {
    throw new RateLimitConfigError('rateLimits must be an object keyed by bucket');
  }
  const rules: Record<RateLimitBucket, readonly RateLimitRule[]> = { ...DEFAULT_RATE_LIMITS };
  for (const [bucket, list] of Object.entries(overrides) as [RateLimitBucket, unknown][]) {
    if (!RATE_LIMIT_BUCKETS.includes(bucket)) throw new RateLimitConfigError(`Unknown rate limit bucket "${bucket}"`);
    if (!Array.isArray(list)) throw new RateLimitConfigError(`Rate limit rules of bucket "${bucket}" must be an array`);
    if (list.length > MAX_RULES_PER_BUCKET) {
      throw new RateLimitConfigError(`At most ${MAX_RULES_PER_BUCKET} rate limit rules per bucket`);
    }
    const parsed = list.map((rule: unknown) => {
      const { windowMs, limit } = (typeof rule === 'object' && rule !== null ? rule : {}) as Partial<RateLimitRule>;
      if (
        !Number.isSafeInteger(windowMs) ||
        (windowMs as number) < MIN_WINDOW_MS ||
        (windowMs as number) > MAX_WINDOW_MS
      ) {
        throw new RateLimitConfigError(
          `Rate limit windowMs must be an integer from ${MIN_WINDOW_MS} to ${MAX_WINDOW_MS}`,
        );
      }
      if (!Number.isSafeInteger(limit) || (limit as number) < 1) {
        throw new RateLimitConfigError('Rate limit must be a positive integer');
      }
      return { windowMs: windowMs as number, limit: limit as number };
    });
    if (new Set(parsed.map((rule) => rule.windowMs)).size !== parsed.length) {
      throw new RateLimitConfigError(`Rate limit rules of bucket "${bucket}" must use distinct windows`);
    }
    rules[bucket] = parsed;
  }
  return rules as RateLimitRules;
}

export type RateLimitDecision =
  | { ok: true }
  | {
      ok: false;
      error: 'rate_limited';
      bucket: RateLimitBucket;
      /** Whole seconds (at least 1) until the exhausted window ends and the call can succeed. */
      retryAfter: number;
      limit: number;
      windowMs: number;
      /** True only for the first refusal in this window, so callers audit a flood once. */
      firstRefusal: boolean;
    };

export type RateLimitRefusal = Extract<RateLimitDecision, { ok: false }>;

export interface RateLimiter {
  /**
   * Count `units` uses (default 1) of `bucket` by `owner` against every rule of the bucket, or refuse
   * without counting them when any rule's current window has no room for them. A charge larger than
   * a rule's whole limit costs that rule's whole window, so an expensive call stays possible.
   * A refusal that ends within `patienceMs` is one the caller waits out, so it is not marked as the
   * window's first.
   */
  checkAndConsume(
    owner: string,
    bucket: RateLimitBucket,
    units?: number,
    patienceMs?: number,
  ): Promise<RateLimitDecision>;
  /**
   * Give back `units` (default 1) just consumed from every rule of `bucket`, for a request refused
   * before it did anything (a busy sandbox). Conditional, so a count never drops below zero; a
   * charge made in a window that has since ended is not given back. Optional for test doubles.
   */
  release?(owner: string, bucket: RateLimitBucket, units?: number): Promise<void>;
  /**
   * What is left of the bucket's longest window, which a caller cannot wait out, read without counting
   * a use; null when the bucket has no limit. Optional for test doubles.
   */
  left?(owner: string, bucket: RateLimitBucket): Promise<{ left: number; resetsAt: number } | null>;
  /**
   * True for the first call per owner, `key` and fixed window of `windowMs`; false afterwards. Used
   * to record a repeated refusal once per window instead of once per request.
   */
  firstInWindow(owner: string, key: string, windowMs: number): Promise<boolean>;
  /**
   * True for the first call per owner and `key` until `expiresAt` (Unix milliseconds); false
   * afterwards. Used to record one event per short-lived token instead of one per request.
   */
  firstUntil(owner: string, key: string, expiresAt: number): Promise<boolean>;
}

/**
 * Atomic upsert of one window counter by a number of units. The increment is conditional on the
 * stored count, inside a single statement, so concurrent isolates (D1 has no shared memory) can
 * never push a window past its limit: a window without room updates no row, and RETURNING then
 * yields nothing.
 */
const CONSUME_SQL = `INSERT INTO rate_limit_counters (owner, bucket, window_ms, window_start, count, expires_at)
  SELECT ?, ?, ?, ?, ?, ? WHERE ? <= ?
  ON CONFLICT (owner, bucket, window_ms, window_start) DO UPDATE SET count = count + excluded.count
    WHERE count + excluded.count <= ?
  RETURNING count`;

/** Gives back counts; conditional, so a lost race or a retry can never drive a count below zero. */
const RELEASE_SQL = `UPDATE rate_limit_counters SET count = MAX(count - ?, 0)
  WHERE owner = ? AND bucket = ? AND window_ms = ? AND window_start = ? AND count > 0`;

/** Flags the first refusal of a full window; later refusals match no row and write nothing. */
const MARK_REFUSED_SQL = `UPDATE rate_limit_counters SET refused = 1
  WHERE owner = ? AND bucket = ? AND window_ms = ? AND window_start = ? AND refused = 0
  RETURNING 1 AS first`;

const PEEK_SQL = `SELECT count FROM rate_limit_counters
  WHERE owner = ? AND bucket = ? AND window_ms = ? AND window_start = ?`;

const FIRST_IN_WINDOW_SQL = `INSERT INTO rate_limit_counters (owner, bucket, window_ms, window_start, count, expires_at)
  VALUES (?, ?, ?, ?, 1, ?)
  ON CONFLICT (owner, bucket, window_ms, window_start) DO NOTHING
  RETURNING 1 AS first`;

function windowOf(now: number, windowMs: number) {
  const start = now - (now % windowMs);
  return { start, end: start + windowMs };
}

/**
 * Fixed-window limiter backed by the database. Windows are aligned to the Unix epoch, so a day
 * budget resets at 00:00 UTC.
 *
 * Rules are consumed shortest window first, so the common flood (a full minute window) is refused
 * by one upsert that changes nothing. When a longer window refuses, the shorter windows taken for
 * this attempt are given back. A refusal reports the longest window that is full, so an exhausted
 * day budget says when it resets instead of a short delay that would only fail again.
 *
 * Fail closed: a database error propagates, and callers answer 500 or `internal_error` rather than
 * letting the call through unmetered. An error between consuming and giving back can leave one
 * count taken; it is never more than the attempts actually made.
 */
export function createRateLimiter(
  db: SqlDatabase,
  options: { now: () => number; rules?: RateLimitRules },
): RateLimiter {
  const rules = options.rules ?? DEFAULT_RATE_LIMITS;
  const ordered = Object.fromEntries(
    RATE_LIMIT_BUCKETS.map((bucket) => [bucket, [...rules[bucket]].sort((a, b) => a.windowMs - b.windowMs)]),
  ) as Record<RateLimitBucket, RateLimitRule[]>;

  /** Whether a rule's current window has no room left for `cost` more units. */
  async function isFull(owner: string, bucket: RateLimitBucket, rule: RateLimitRule, now: number, cost: number) {
    const row = await db
      .prepare(PEEK_SQL)
      .bind(owner, bucket, rule.windowMs, windowOf(now, rule.windowMs).start)
      .first<{ count: number }>();
    return (row?.count ?? 0) + cost > rule.limit;
  }

  return {
    async left(owner, bucket) {
      const rule = ordered[bucket].at(-1);
      if (!rule) return null;
      const window = windowOf(options.now(), rule.windowMs);
      const row = await db
        .prepare(PEEK_SQL)
        .bind(owner, bucket, rule.windowMs, window.start)
        .first<{ count: number }>();
      return { left: Math.max(0, rule.limit - (row?.count ?? 0)), resetsAt: window.end };
    },

    async checkAndConsume(owner, bucket, units = 1, patienceMs = 0) {
      if (!Number.isSafeInteger(units) || units < 1) throw new RangeError('units must be a positive integer');
      const now = options.now();
      const list = ordered[bucket];
      const charged = (rule: RateLimitRule) => Math.min(units, rule.limit);
      const taken: number[] = [];
      for (const [index, rule] of list.entries()) {
        const window = windowOf(now, rule.windowMs);
        const cost = charged(rule);
        const row = await db
          .prepare(CONSUME_SQL)
          .bind(owner, bucket, rule.windowMs, window.start, cost, window.end, cost, rule.limit, rule.limit)
          .first<{ count: number }>();
        if (row) {
          taken.push(index);
          continue;
        }
        if (taken.length > 0) {
          await db.batch(
            taken.map((i) => {
              const given = list[i] as RateLimitRule;
              return db
                .prepare(RELEASE_SQL)
                .bind(charged(given), owner, bucket, given.windowMs, windowOf(now, given.windowMs).start);
            }),
          );
        }
        // Report the longest full window (reads only), so retryAfter is when the call can succeed.
        let reported = rule;
        for (const longer of list.slice(index + 1)) {
          if (await isFull(owner, bucket, longer, now, charged(longer))) reported = longer;
        }
        const retryAfter = Math.max(1, Math.ceil((windowOf(now, reported.windowMs).end - now) / 1000));
        const marked =
          retryAfter * 1000 <= patienceMs
            ? null
            : await db
                .prepare(MARK_REFUSED_SQL)
                .bind(owner, bucket, rule.windowMs, window.start)
                .first<{ first: number }>();
        return {
          ok: false,
          error: 'rate_limited',
          bucket,
          retryAfter,
          limit: reported.limit,
          windowMs: reported.windowMs,
          firstRefusal: marked !== null,
        };
      }
      return { ok: true };
    },

    async release(owner, bucket, units = 1) {
      if (!Number.isSafeInteger(units) || units < 1) throw new RangeError('units must be a positive integer');
      const now = options.now();
      const list = ordered[bucket];
      if (list.length === 0) return;
      await db.batch(
        list.map((rule) =>
          db
            .prepare(RELEASE_SQL)
            .bind(Math.min(units, rule.limit), owner, bucket, rule.windowMs, windowOf(now, rule.windowMs).start),
        ),
      );
    },

    async firstUntil(owner, key, expiresAt) {
      // A window of 0 ms starting at 0 marks a key that is not a time window; the purge removes the
      // row once `expiresAt` has passed, like an ended window.
      const row = await db.prepare(FIRST_IN_WINDOW_SQL).bind(owner, key, 0, 0, expiresAt).first<{ first: number }>();
      return row !== null;
    },

    async firstInWindow(owner, key, windowMs) {
      const window = windowOf(options.now(), windowMs);
      const row = await db
        .prepare(FIRST_IN_WINDOW_SQL)
        .bind(owner, key, windowMs, window.start, window.end)
        .first<{ first: number }>();
      return row !== null;
    },
  };
}

/**
 * Count one use of a budget whose limit the owner chose (not one of the deployment's buckets), in
 * the same counter table and with the same atomic conditional upsert: false, and nothing counted,
 * when the current window has no room. `key` names the budget; the purge removes ended windows.
 */
export async function consumeOwnerBudget(
  db: SqlDatabase,
  owner: string,
  key: string,
  rule: RateLimitRule,
  now: number,
  units = 1,
): Promise<boolean> {
  const window = windowOf(now, rule.windowMs);
  const row = await db
    .prepare(CONSUME_SQL)
    .bind(owner, key, rule.windowMs, window.start, units, window.end, units, rule.limit, rule.limit)
    .first<{ count: number }>();
  return row !== null;
}

/**
 * Give back `units` of an owner-chosen budget counted at `now` (a call refused after its budget was
 * taken). Conditional, so a count never drops below zero.
 */
export async function releaseOwnerBudget(
  db: SqlDatabase,
  owner: string,
  key: string,
  rule: RateLimitRule,
  now: number,
  units = 1,
): Promise<void> {
  await db.prepare(RELEASE_SQL).bind(units, owner, key, rule.windowMs, windowOf(now, rule.windowMs).start).run();
}

/** Seconds (at least 1) until the window of `windowMs` holding `now` ends. */
export function windowRetryAfter(now: number, windowMs: number): number {
  return Math.max(1, Math.ceil((windowOf(now, windowMs).end - now) / 1000));
}

/** Uses of an owner-chosen budget counted in the current window of `windowMs`. One query. */
export async function peekOwnerBudget(
  db: SqlDatabase,
  owner: string,
  key: string,
  windowMs: number,
  now: number,
): Promise<number> {
  const row = await db
    .prepare(PEEK_SQL)
    .bind(owner, key, windowMs, windowOf(now, windowMs).start)
    .first<{ count: number }>();
  return row?.count ?? 0;
}

/** Rows one counter purge statement deletes. */
const COUNTER_PURGE_BATCH = 500;

/**
 * Delete counters whose window has ended, in bounded batches (at most `maxRounds` statements).
 * `complete` is false when ended counters may remain; the next run continues.
 */
export async function purgeExpiredRateLimits(
  db: SqlDatabase,
  now: number,
  maxRounds = PURGE_COUNTER_ROUNDS,
): Promise<{ deleted: number; complete: boolean }> {
  let deleted = 0;
  for (let round = 0; round < maxRounds; round++) {
    const { changes } = (
      await db
        .prepare(
          'DELETE FROM rate_limit_counters WHERE rowid IN (SELECT rowid FROM rate_limit_counters WHERE expires_at <= ? LIMIT ?)',
        )
        .bind(now, COUNTER_PURGE_BATCH)
        .run()
    ).meta;
    deleted += changes;
    if (changes < COUNTER_PURGE_BATCH) return { deleted, complete: true };
  }
  return { deleted, complete: false };
}

/** Human-readable reason, naming the limit and when to retry. Never carries owner data. */
export function rateLimitMessage(refusal: RateLimitRefusal): string {
  const what = {
    tool_call: 'tool calls',
    completion: 'completions',
    api_mutation: 'management changes',
    catalog_refresh: 'catalog refreshes',
    oauth_start: 'OAuth authorization starts',
    oauth_callback: 'OAuth callback requests from one address',
    ema_token: 'enterprise token requests from one address',
    signin: 'sign-in requests from one address',
    signin_register: 'client registrations from one address',
    signin_token: 'token requests of one client',
    listen: 'listen streams opened',
    artifact_transfer: 'artifact transfer requests',
    observability_query: 'observability queries',
    decision_query: 'capability searches and routing decisions',
    swarm_repository_lookup: 'Swarm repository lookups',
    api_webhook: 'webhook deliveries to one receiver',
  }[refusal.bucket];
  return `Rate limit reached: at most ${refusal.limit} ${what} per ${describeWindow(refusal.windowMs)}; retry after ${refusal.retryAfter} s`;
}

function describeWindow(windowMs: number): string {
  if (windowMs % DAY_MS === 0) return windowMs === DAY_MS ? 'day' : `${windowMs / DAY_MS} days`;
  if (windowMs % HOUR_MS === 0) return windowMs === HOUR_MS ? 'hour' : `${windowMs / HOUR_MS} hours`;
  if (windowMs % MINUTE_MS === 0) return windowMs === MINUTE_MS ? 'minute' : `${windowMs / MINUTE_MS} minutes`;
  return `${windowMs / 1000} s`;
}

/**
 * Audit a refusal with the bucket, limit and retry delay. Only the first refusal per window is
 * recorded; later ones in the same window write nothing.
 */
export async function auditRateLimited(
  audit: AuditSink,
  principal: Principal,
  action: string,
  refusal: RateLimitRefusal,
  target?: string,
  correlation: Record<string, string> = {},
): Promise<void> {
  if (!refusal.firstRefusal) return;
  await audit.record(principal, {
    action,
    outcome: 'denied',
    ...(target !== undefined ? { target } : {}),
    detail: {
      ...correlation,
      reason: 'rate_limited',
      bucket: refusal.bucket,
      limit: refusal.limit,
      windowMs: refusal.windowMs,
      retryAfter: refusal.retryAfter,
    },
  });
}

/** The `rate_limited` tool error: the usual `{error: {code, message, remediation}}` plus `retryAfter`. */
export function rateLimitedToolResult(refusal: RateLimitRefusal): CallToolResult {
  return toolError(
    refusal.error,
    rateLimitMessage(refusal),
    `Wait ${refusal.retryAfter} seconds before calling again.`,
    { retryAfter: refusal.retryAfter },
  );
}

/**
 * Give back the call-limit charge of a call refused before anything ran (a busy sandbox). A failure
 * to give it back is not the caller's problem: the charge then simply stands.
 */
export async function releaseToolCall(ctx: { rateLimiter: RateLimiter }, principal: Principal): Promise<void> {
  try {
    await ctx.rateLimiter.release?.(rateLimitKey(principal), 'tool_call');
  } catch {
    // The count stays taken; never more than the attempts actually made.
  }
}

/** What waiting for room needs of the gateway context. */
interface WaitingContext {
  rateLimiter: RateLimiter;
  sleep?: (ms: number) => Promise<void>;
  /** Longest wait ({@link CALL_WAIT_MS} by default); 0 refuses at once. */
  callWaitMs?: number;
}

/** Calls waiting in this runtime instance, by owner. */
const waiting = new Map<string, number>();

/**
 * Count one tool call of `owner`, waiting inside the request for the next window when the current one
 * is full, so an agent does not have to. Refused only when the wait would pass the longest one (a
 * used-up day), too many calls of the owner already wait here, or the caller left.
 */
export async function consumeOrWait(
  ctx: WaitingContext,
  owner: string,
  signal?: AbortSignal,
): Promise<RateLimitDecision> {
  const longest = ctx.callWaitMs ?? CALL_WAIT_MS;
  let left = longest;
  let decision = await ctx.rateLimiter.checkAndConsume(owner, 'tool_call', 1, left);
  if (decision.ok || decision.retryAfter * 1000 > left) return decision;
  // Counted with no await between the look and the step into line, so a burst cannot overfill it.
  const inLine = waiting.get(owner) ?? 0;
  if (inLine >= MAX_WAITING_CALLS) return ctx.rateLimiter.checkAndConsume(owner, 'tool_call');
  waiting.set(owner, inLine + 1);
  try {
    while (!decision.ok && decision.retryAfter * 1000 <= left && !signal?.aborted) {
      // Spread out, so calls that waited for the same window do not all return in the same moment.
      const step = decision.retryAfter * 1000 + Math.floor(Math.random() * WAKE_SPREAD_MS);
      await pause(step, ctx.sleep, signal);
      left = Math.max(0, left - step);
      if (signal?.aborted) break;
      decision = await ctx.rateLimiter.checkAndConsume(owner, 'tool_call', 1, left);
    }
    return decision;
  } finally {
    const others = (waiting.get(owner) ?? 1) - 1;
    if (others > 0) waiting.set(owner, others);
    else waiting.delete(owner);
  }
}

/** Calls that waited for one window return over this long. */
const WAKE_SPREAD_MS = 500;

/**
 * The hook for `mcp_call_tool` and the other tools that share its budget: consume one call, waiting
 * for room ({@link consumeOrWait}), or audit the refusal as `action` and return the tool error to
 * send. Returns null when the call may proceed.
 */
export async function consumeToolCall(
  ctx: WaitingContext & { audit: AuditSink },
  principal: Principal,
  options: { signal?: AbortSignal | undefined; action?: string; invocationId?: string } = {},
): Promise<CallToolResult | null> {
  const { signal, action = 'gateway.tool.invoke', invocationId } = options;
  const decision = await consumeOrWait(ctx, rateLimitKey(principal), signal);
  if (decision.ok) return null;
  if (signal?.aborted) return toolError('cancelled', 'The request was cancelled while waiting for the rate limit');
  await auditRateLimited(
    ctx.audit,
    principal,
    action,
    decision,
    undefined,
    invocationId === undefined ? {} : { invocationId },
  );
  return rateLimitedToolResult(decision);
}
