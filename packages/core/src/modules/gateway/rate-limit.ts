import type { CallToolResult } from '@modelcontextprotocol/server';
import type { AuditSink } from '../../audit/audit.js';
import type { Principal } from '../../auth/verifier.js';
import type { SqlDatabase } from '../../store/sql.js';
import {
  API_MUTATIONS_PER_DAY,
  API_MUTATIONS_PER_MINUTE,
  TOOL_CALLS_PER_DAY,
  TOOL_CALLS_PER_MINUTE,
} from './limits.js';

/** What a limit counts: `mcp_call_tool` calls, or management API changes. */
export type RateLimitBucket = 'tool_call' | 'api_mutation';

export const RATE_LIMIT_BUCKETS: readonly RateLimitBucket[] = ['tool_call', 'api_mutation'];

/** At most `limit` consumptions per owner in each fixed, epoch-aligned window of `windowMs`. */
export interface RateLimitRule {
  windowMs: number;
  limit: number;
}

export type RateLimitRules = Readonly<Record<RateLimitBucket, readonly RateLimitRule[]>>;

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/** Default rules: a per-minute rate limit plus a per-UTC-day budget for each bucket. */
export const DEFAULT_RATE_LIMITS: RateLimitRules = {
  tool_call: [
    { windowMs: MINUTE_MS, limit: TOOL_CALLS_PER_MINUTE },
    { windowMs: DAY_MS, limit: TOOL_CALLS_PER_DAY },
  ],
  api_mutation: [
    { windowMs: MINUTE_MS, limit: API_MUTATIONS_PER_MINUTE },
    { windowMs: DAY_MS, limit: API_MUTATIONS_PER_DAY },
  ],
};

const MIN_WINDOW_MS = 1_000;
const MAX_WINDOW_MS = 31 * DAY_MS;
const MAX_RULES_PER_BUCKET = 4;

/**
 * Merge per-bucket overrides over the defaults. An override replaces that bucket's rules; an empty
 * list turns the bucket's limits off (for example a single-user self-hosted instance). Rules are
 * validated here, at module creation, so a bad deployment option fails at startup, not mid-request.
 */
export function resolveRateLimitRules(overrides: Partial<Record<RateLimitBucket, readonly RateLimitRule[]>> = {}) {
  const rules: Record<RateLimitBucket, readonly RateLimitRule[]> = { ...DEFAULT_RATE_LIMITS };
  for (const [bucket, list] of Object.entries(overrides) as [RateLimitBucket, readonly RateLimitRule[]][]) {
    if (!RATE_LIMIT_BUCKETS.includes(bucket)) throw new TypeError(`Unknown rate limit bucket "${bucket}"`);
    if (list.length > MAX_RULES_PER_BUCKET) {
      throw new RangeError(`At most ${MAX_RULES_PER_BUCKET} rate limit rules per bucket`);
    }
    for (const rule of list) {
      if (!Number.isSafeInteger(rule.windowMs) || rule.windowMs < MIN_WINDOW_MS || rule.windowMs > MAX_WINDOW_MS) {
        throw new RangeError(`Rate limit windowMs must be an integer from ${MIN_WINDOW_MS} to ${MAX_WINDOW_MS}`);
      }
      if (!Number.isSafeInteger(rule.limit) || rule.limit < 1) {
        throw new RangeError('Rate limit must be a positive integer');
      }
    }
    if (new Set(list.map((rule) => rule.windowMs)).size !== list.length) {
      throw new RangeError(`Rate limit rules of bucket "${bucket}" must use distinct windows`);
    }
    rules[bucket] = list.map((rule) => ({ windowMs: rule.windowMs, limit: rule.limit }));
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
    };

export interface RateLimiter {
  /**
   * Count one use of `bucket` by `owner` against every rule of the bucket, or refuse without
   * counting it when any rule's current window is full.
   */
  checkAndConsume(owner: string, bucket: RateLimitBucket): Promise<RateLimitDecision>;
}

/**
 * Atomic upsert of one window counter. The increment is conditional on the stored count, inside a
 * single statement, so concurrent isolates (D1 has no shared memory) can never push a window past
 * its limit: a full window updates no row, and RETURNING then yields nothing.
 */
const CONSUME_SQL = `INSERT INTO rate_limit_counters (owner, bucket, window_ms, window_start, count, expires_at)
  VALUES (?, ?, ?, ?, 1, ?)
  ON CONFLICT (owner, bucket, window_ms, window_start) DO UPDATE SET count = count + 1 WHERE count < ?
  RETURNING count`;

const RELEASE_SQL = `UPDATE rate_limit_counters SET count = count - 1
  WHERE owner = ? AND bucket = ? AND window_ms = ? AND window_start = ? AND count > 0`;

/**
 * Fixed-window limiter backed by the database. Windows are aligned to the Unix epoch, so a day
 * budget resets at 00:00 UTC. Rules are checked longest window first: an exhausted budget reports
 * when the budget resets rather than a short window that would only fail again. When a later rule
 * refuses, the counts already taken for this attempt are given back.
 */
export function createRateLimiter(
  db: SqlDatabase,
  options: { now: () => number; rules?: RateLimitRules },
): RateLimiter {
  const rules = options.rules ?? DEFAULT_RATE_LIMITS;
  const ordered = Object.fromEntries(
    RATE_LIMIT_BUCKETS.map((bucket) => [bucket, [...rules[bucket]].sort((a, b) => b.windowMs - a.windowMs)]),
  ) as Record<RateLimitBucket, RateLimitRule[]>;

  return {
    async checkAndConsume(owner, bucket) {
      const now = options.now();
      const taken: { windowMs: number; windowStart: number }[] = [];
      for (const rule of ordered[bucket]) {
        const windowStart = now - (now % rule.windowMs);
        const windowEnd = windowStart + rule.windowMs;
        const row = await db
          .prepare(CONSUME_SQL)
          .bind(owner, bucket, rule.windowMs, windowStart, windowEnd, rule.limit)
          .first<{ count: number }>();
        if (!row) {
          if (taken.length > 0) {
            await db.batch(taken.map((t) => db.prepare(RELEASE_SQL).bind(owner, bucket, t.windowMs, t.windowStart)));
          }
          return {
            ok: false,
            error: 'rate_limited',
            bucket,
            retryAfter: Math.max(1, Math.ceil((windowEnd - now) / 1000)),
            limit: rule.limit,
            windowMs: rule.windowMs,
          };
        }
        taken.push({ windowMs: rule.windowMs, windowStart });
      }
      return { ok: true };
    },
  };
}

/** Delete counters whose window has ended; returns how many were removed. */
export async function purgeExpiredRateLimits(db: SqlDatabase, now: number): Promise<number> {
  return (await db.prepare('DELETE FROM rate_limit_counters WHERE expires_at <= ?').bind(now).run()).meta.changes;
}

type Refusal = Extract<RateLimitDecision, { ok: false }>;

/** Human-readable reason, naming the limit and when to retry. Never carries owner data. */
export function rateLimitMessage(refusal: Refusal): string {
  const what = refusal.bucket === 'tool_call' ? 'tool calls' : 'management changes';
  return `Rate limit reached: at most ${refusal.limit} ${what} per ${describeWindow(refusal.windowMs)}; retry after ${refusal.retryAfter} s`;
}

function describeWindow(windowMs: number): string {
  if (windowMs % DAY_MS === 0) return windowMs === DAY_MS ? 'day' : `${windowMs / DAY_MS} days`;
  if (windowMs % MINUTE_MS === 0) return windowMs === MINUTE_MS ? 'minute' : `${windowMs / MINUTE_MS} minutes`;
  return `${windowMs / 1000} s`;
}

/** Audit a refusal with the bucket, limit and retry delay. */
export function auditRateLimited(
  audit: AuditSink,
  principal: Principal,
  action: string,
  refusal: Refusal,
  target?: string,
): Promise<void> {
  return audit.record(principal, {
    action,
    outcome: 'denied',
    ...(target !== undefined ? { target } : {}),
    detail: {
      reason: 'rate_limited',
      bucket: refusal.bucket,
      limit: refusal.limit,
      windowMs: refusal.windowMs,
      retryAfter: refusal.retryAfter,
    },
  });
}

/** The `rate_limited` tool error: the usual `{error: {code, message, remediation}}` plus `retryAfter`. */
export function rateLimitedToolResult(refusal: Refusal): CallToolResult {
  const body = {
    error: {
      code: refusal.error,
      message: rateLimitMessage(refusal),
      remediation: `Wait ${refusal.retryAfter} seconds before calling again.`,
      retryAfter: refusal.retryAfter,
    },
  };
  return { content: [{ type: 'text', text: JSON.stringify(body) }], isError: true };
}

/**
 * The hook for `mcp_call_tool`: consume one call from the owner's budget, or audit the refusal and
 * return the tool error to send. Returns null when the call may proceed.
 */
export async function consumeToolCall(
  ctx: { rateLimiter: RateLimiter; audit: AuditSink },
  principal: Principal,
): Promise<CallToolResult | null> {
  const decision = await ctx.rateLimiter.checkAndConsume(principal.subject, 'tool_call');
  if (decision.ok) return null;
  await auditRateLimited(ctx.audit, principal, 'gateway.tool.invoke', decision);
  return rateLimitedToolResult(decision);
}
