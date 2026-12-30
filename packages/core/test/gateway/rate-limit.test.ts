import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createRateLimiter,
  DEFAULT_RATE_LIMITS,
  purgeExpiredRateLimits,
  RateLimitConfigError,
  type RateLimitRules,
  resolveRateLimitRules,
} from '../../src/modules/gateway/rate-limit.js';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import { ensureSchema, type SqlDatabase } from '../../src/store/sql.js';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** A window start: a whole UTC day, so minute and day windows both begin here. */
const T0 = Date.UTC(2026, 11, 3);

const rules = (tool_call: RateLimitRules['tool_call']): RateLimitRules => ({ ...DEFAULT_RATE_LIMITS, tool_call });

async function freshDb(path?: string) {
  const db = openNodeSqlite(path);
  await ensureSchema(db);
  return db;
}

async function counter(db: SqlDatabase, owner: string, windowMs: number): Promise<number | undefined> {
  const row = await db
    .prepare('SELECT count FROM rate_limit_counters WHERE owner = ? AND window_ms = ?')
    .bind(owner, windowMs)
    .first<{ count: number }>();
  return row?.count;
}

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'akmcp-rate-limit-'));
  dirs.push(dir);
  return join(dir, 'gateway.db');
}

describe('rate limiter: fixed windows', () => {
  it('allows exactly the limit per window, refuses the next call and resets with the next window', async () => {
    const db = await freshDb();
    let now = T0 + 5_000;
    const limiter = createRateLimiter(db, { now: () => now, rules: rules([{ windowMs: MINUTE, limit: 3 }]) });
    for (let i = 0; i < 3; i++) expect((await limiter.checkAndConsume('alice', 'tool_call')).ok).toBe(true);
    const refused = await limiter.checkAndConsume('alice', 'tool_call');
    expect(refused).toEqual({
      ok: false,
      error: 'rate_limited',
      bucket: 'tool_call',
      retryAfter: 55,
      limit: 3,
      windowMs: MINUTE,
      firstRefusal: true,
    });
    // A refusal is not counted, and only the first one in a window asks to be audited.
    expect(await limiter.checkAndConsume('alice', 'tool_call')).toMatchObject({ ok: false, firstRefusal: false });
    expect(await counter(db, 'alice', MINUTE)).toBe(3);
    // Other owners and other buckets have their own counters.
    expect((await limiter.checkAndConsume('bob', 'tool_call')).ok).toBe(true);
    expect((await limiter.checkAndConsume('alice', 'api_mutation')).ok).toBe(true);
    now = T0 + MINUTE;
    expect((await limiter.checkAndConsume('alice', 'tool_call')).ok).toBe(true);
    for (let i = 0; i < 2; i++) await limiter.checkAndConsume('alice', 'tool_call');
    // A new window audits its own first refusal again.
    expect(await limiter.checkAndConsume('alice', 'tool_call')).toMatchObject({ ok: false, firstRefusal: true });
  });

  it('charges several units at once, refuses a charge without room and caps one at the whole limit', async () => {
    const db = await freshDb();
    const now = T0 + 5_000;
    const limiter = createRateLimiter(db, {
      now: () => now,
      rules: rules([
        { windowMs: MINUTE, limit: 10 },
        { windowMs: DAY, limit: 12 },
      ]),
    });
    expect((await limiter.checkAndConsume('alice', 'tool_call', 4)).ok).toBe(true);
    expect(await counter(db, 'alice', MINUTE)).toBe(4);
    expect((await limiter.checkAndConsume('alice', 'tool_call', 6)).ok).toBe(true);
    // The minute is full: a refusal counts nothing.
    expect(await limiter.checkAndConsume('alice', 'tool_call', 1)).toMatchObject({ ok: false, windowMs: MINUTE });
    expect(await counter(db, 'alice', MINUTE)).toBe(10);
    // The minute has room for 3 but the day only for 2: the minute's units are given back.
    const later = createRateLimiter(db, {
      now: () => now + MINUTE,
      rules: rules([
        { windowMs: MINUTE, limit: 10 },
        { windowMs: DAY, limit: 12 },
      ]),
    });
    expect(await later.checkAndConsume('alice', 'tool_call', 3)).toMatchObject({ ok: false, windowMs: DAY });
    const minuteOf = async (start: number) =>
      (
        await db
          .prepare("SELECT count FROM rate_limit_counters WHERE owner = 'alice' AND window_ms = ? AND window_start = ?")
          .bind(MINUTE, start)
          .first<{ count: number }>()
      )?.count;
    expect(await minuteOf(T0 + MINUTE)).toBe(0);
    expect(await counter(db, 'alice', DAY)).toBe(10);
    expect((await later.checkAndConsume('alice', 'tool_call', 2)).ok).toBe(true);
    expect(await minuteOf(T0 + MINUTE)).toBe(2);
    expect(await counter(db, 'alice', DAY)).toBe(12);
    // A charge above a rule's limit costs that whole window instead of never succeeding.
    expect((await limiter.checkAndConsume('bob', 'tool_call', 50)).ok).toBe(true);
    expect(await counter(db, 'bob', MINUTE)).toBe(10);
    expect(await counter(db, 'bob', DAY)).toBe(12);
    await expect(limiter.checkAndConsume('bob', 'tool_call', 0)).rejects.toThrow(RangeError);
  });

  it('reports retryAfter as whole seconds until the window ends, at least 1', async () => {
    const db = await freshDb();
    let now = T0;
    const limiter = createRateLimiter(db, { now: () => now, rules: rules([{ windowMs: MINUTE, limit: 1 }]) });
    await limiter.checkAndConsume('alice', 'tool_call');
    const retryAt = async (at: number) => {
      now = at;
      const decision = await limiter.checkAndConsume('alice', 'tool_call');
      return decision.ok ? null : decision.retryAfter;
    };
    expect(await retryAt(T0)).toBe(60);
    expect(await retryAt(T0 + 15_000)).toBe(45);
    expect(await retryAt(T0 + 15_500)).toBe(45);
    expect(await retryAt(T0 + MINUTE - 1)).toBe(1);
    expect(await retryAt(T0 + MINUTE)).toBeNull();
  });

  it('reports an exhausted day budget with the time until 00:00 UTC', async () => {
    const db = await freshDb();
    let now = T0 + 10 * 60 * MINUTE;
    const limiter = createRateLimiter(db, {
      now: () => now,
      rules: rules([
        { windowMs: MINUTE, limit: 5 },
        { windowMs: DAY, limit: 2 },
      ]),
    });
    expect((await limiter.checkAndConsume('alice', 'tool_call')).ok).toBe(true);
    now += MINUTE;
    expect((await limiter.checkAndConsume('alice', 'tool_call')).ok).toBe(true);
    now += MINUTE;
    const refused = await limiter.checkAndConsume('alice', 'tool_call');
    expect(refused).toMatchObject({
      ok: false,
      windowMs: DAY,
      limit: 2,
      retryAfter: (DAY - (10 * 60 + 2) * MINUTE) / 1000,
    });
  });

  it('refuses a full short window without touching the longer windows', async () => {
    const db = await freshDb();
    const now = T0;
    const limiter = createRateLimiter(db, {
      now: () => now,
      rules: rules([
        { windowMs: MINUTE, limit: 1 },
        { windowMs: DAY, limit: 10 },
      ]),
    });
    expect((await limiter.checkAndConsume('alice', 'tool_call')).ok).toBe(true);
    expect(await limiter.checkAndConsume('alice', 'tool_call')).toMatchObject({ ok: false, windowMs: MINUTE });
    expect(await counter(db, 'alice', DAY)).toBe(1);
    expect(await counter(db, 'alice', MINUTE)).toBe(1);
  });

  it('gives back the shorter windows it took when a longer window refuses the call', async () => {
    const db = await freshDb();
    let now = T0;
    const limiter = createRateLimiter(db, {
      now: () => now,
      rules: rules([
        { windowMs: MINUTE, limit: 5 },
        { windowMs: DAY, limit: 2 },
      ]),
    });
    await limiter.checkAndConsume('alice', 'tool_call');
    await limiter.checkAndConsume('alice', 'tool_call');
    now = T0 + MINUTE;
    expect(await limiter.checkAndConsume('alice', 'tool_call')).toMatchObject({ ok: false, windowMs: DAY });
    const { results } = await db
      .prepare(
        'SELECT window_ms, window_start, count FROM rate_limit_counters WHERE window_start = ? ORDER BY window_ms',
      )
      .bind(T0 + MINUTE)
      .all();
    expect(results).toEqual([{ window_ms: MINUTE, window_start: T0 + MINUTE, count: 0 }]);
  });

  it('reports the longest full window when several are full', async () => {
    const db = await freshDb();
    const limiter = createRateLimiter(db, {
      now: () => T0 + 30_000,
      rules: rules([
        { windowMs: MINUTE, limit: 1 },
        { windowMs: DAY, limit: 1 },
      ]),
    });
    await limiter.checkAndConsume('alice', 'tool_call');
    expect(await limiter.checkAndConsume('alice', 'tool_call')).toMatchObject({
      ok: false,
      windowMs: DAY,
      retryAfter: (DAY - 30_000) / 1000,
    });
  });

  it('answers firstInWindow once per owner, key and window', async () => {
    const db = await freshDb();
    let now = T0;
    const limiter = createRateLimiter(db, { now: () => now });
    expect(await limiter.firstInWindow('alice', 'refusal:x', MINUTE)).toBe(true);
    expect(await limiter.firstInWindow('alice', 'refusal:x', MINUTE)).toBe(false);
    expect(await limiter.firstInWindow('alice', 'refusal:y', MINUTE)).toBe(true);
    expect(await limiter.firstInWindow('bob', 'refusal:x', MINUTE)).toBe(true);
    now = T0 + MINUTE;
    expect(await limiter.firstInWindow('alice', 'refusal:x', MINUTE)).toBe(true);
  });

  it('answers firstUntil once per owner and key until it expires, and lets the purge remove it', async () => {
    const db = await freshDb();
    const limiter = createRateLimiter(db, { now: () => T0 });
    expect(await limiter.firstUntil('alice', 'download:n1', T0 + MINUTE)).toBe(true);
    expect(await limiter.firstUntil('alice', 'download:n1', T0 + MINUTE)).toBe(false);
    expect(await limiter.firstUntil('alice', 'download:n2', T0 + MINUTE)).toBe(true);
    expect(await limiter.firstUntil('bob', 'download:n1', T0 + MINUTE)).toBe(true);
    expect((await purgeExpiredRateLimits(db, T0 + MINUTE)).deleted).toBe(3);
  });

  it('turns a bucket off with an empty rule list', async () => {
    const db = await freshDb();
    const limiter = createRateLimiter(db, { now: () => T0, rules: rules([]) });
    for (let i = 0; i < 5; i++) expect((await limiter.checkAndConsume('alice', 'tool_call')).ok).toBe(true);
  });

  it('purges only counters whose window has ended', async () => {
    const db = await freshDb();
    let now = T0;
    const limiter = createRateLimiter(db, {
      now: () => now,
      rules: rules([
        { windowMs: MINUTE, limit: 5 },
        { windowMs: DAY, limit: 50 },
      ]),
    });
    await limiter.checkAndConsume('alice', 'tool_call');
    now = T0 + MINUTE;
    await limiter.checkAndConsume('alice', 'tool_call');
    expect(await purgeExpiredRateLimits(db, now)).toEqual({ deleted: 1, complete: true });
    const { results } = await db
      .prepare('SELECT window_ms, window_start, count FROM rate_limit_counters ORDER BY window_ms, window_start')
      .all();
    expect(results).toEqual([
      { window_ms: MINUTE, window_start: T0 + MINUTE, count: 1 },
      { window_ms: DAY, window_start: T0, count: 2 },
    ]);
  });
});

describe('rate limiter: counter purge bounds', () => {
  it('deletes at most 500 counters per round and reports a remaining backlog', async () => {
    const db = await freshDb();
    await db.batch(
      Array.from({ length: 1_200 }, (_, i) =>
        db
          .prepare(
            "INSERT INTO rate_limit_counters (owner, bucket, window_ms, window_start, count, expires_at) VALUES (?, 'tool_call', 60000, 0, 1, 60000)",
          )
          .bind(`owner-${i}`),
      ),
    );
    expect(await purgeExpiredRateLimits(db, T0, 2)).toEqual({ deleted: 1_000, complete: false });
    expect(await purgeExpiredRateLimits(db, T0, 2)).toEqual({ deleted: 200, complete: true });
  });
});

/**
 * A database whose every statement first yields to the event loop for a random number of turns, so
 * concurrent limiter calls interleave statement by statement, the way separate D1 round trips from
 * separate isolates do. Each statement itself stays atomic, as it is on D1.
 */
function interleaving(db: SqlDatabase, random: () => number): SqlDatabase {
  const pause = async () => {
    for (let turns = Math.floor(random() * 4); turns > 0; turns--) await new Promise((r) => setTimeout(r, 0));
  };
  type Statement = ReturnType<SqlDatabase['prepare']>;
  const inner = new WeakMap<Statement, Statement>();
  const wrap = (statement: Statement): Statement => {
    const wrapped: Statement = {
      bind: (...values) => wrap(statement.bind(...values)),
      first: async () => {
        await pause();
        return statement.first();
      },
      all: async () => {
        await pause();
        return statement.all();
      },
      run: async () => {
        await pause();
        return statement.run();
      },
    };
    inner.set(wrapped, statement);
    return wrapped;
  };
  return {
    prepare: (sql) => wrap(db.prepare(sql)),
    batch: async (statements) => {
      await pause();
      return db.batch(statements.map((statement) => inner.get(statement) ?? statement));
    },
  };
}

/** Deterministic pseudo-random numbers (mulberry32), so a failing interleaving can be replayed. */
function seeded(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

describe('rate limiter: concurrency', () => {
  it.each([1, 2, 3, 4, 5])(
    'keeps every window within its limit and leaks no count when a longer window refuses (seed %i)',
    async (seed) => {
      const path = tempPath();
      const handles = await Promise.all([freshDb(path), freshDb(path), freshDb(path)]);
      const random = seeded(seed);
      // The day budget is the binding limit, so most refusals come from it and exercise the give-back.
      const limiters = handles.map((db) =>
        createRateLimiter(interleaving(db, random), {
          now: () => T0,
          rules: rules([
            // Never full on its own, even with every attempt in flight at once.
            { windowMs: MINUTE, limit: 40 },
            { windowMs: DAY, limit: 9 },
          ]),
        }),
      );
      const decisions = await Promise.all(
        Array.from({ length: 40 }, (_, i) => limiters[i % limiters.length]?.checkAndConsume('alice', 'tool_call')),
      );
      const granted = decisions.filter((d) => d?.ok).length;
      expect(granted).toBe(9);
      const db = handles[0] as SqlDatabase;
      // The minute window holds exactly the granted calls: every refused attempt gave its count back.
      expect(await counter(db, 'alice', MINUTE)).toBe(granted);
      expect(await counter(db, 'alice', DAY)).toBe(granted);
      for (const handle of handles) handle.close();
    },
  );

  it('never exceeds the limit when threads race on the same database', async () => {
    const path = tempPath();
    const db = await freshDb(path);
    // Capture the limiter's consume statement and parameters so the threads run exactly that SQL.
    const captured: { sql: string; params: unknown[] }[] = [];
    const recording: SqlDatabase = {
      prepare(sql) {
        const inner = db.prepare(sql);
        return {
          bind(...values) {
            captured.push({ sql, params: values });
            return inner.bind(...values);
          },
          first: () => inner.first(),
          all: () => inner.all(),
          run: () => inner.run(),
        };
      },
      batch: (statements) => db.batch(statements),
    };
    const limit = 37;
    await createRateLimiter(recording, {
      now: () => T0,
      rules: rules([{ windowMs: MINUTE, limit }]),
    }).checkAndConsume('racer', 'tool_call');
    const consume = captured[0];
    if (!consume) throw new Error('limiter issued no statement');

    const start = new Int32Array(new SharedArrayBuffer(4));
    const source = `
      const { workerData, parentPort } = require('node:worker_threads');
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(workerData.path);
      db.exec('PRAGMA busy_timeout = 20000');
      const statement = db.prepare(workerData.sql);
      Atomics.wait(workerData.start, 0, 0);
      let ok = 0;
      for (let i = 0; i < workerData.attempts; i++) if (statement.get(...workerData.params)) ok++;
      db.close();
      parentPort.postMessage(ok);
    `;
    const workers = Array.from(
      { length: 4 },
      () =>
        new Worker(source, {
          eval: true,
          workerData: { path, sql: consume.sql, params: consume.params, attempts: 25, start },
        }),
    );
    const results = workers.map(
      (worker) =>
        new Promise<number>((resolve, reject) => {
          worker.once('message', resolve);
          worker.once('error', reject);
        }),
    );
    Atomics.store(start, 0, 1);
    Atomics.notify(start, 0);
    const granted = (await Promise.all(results)).reduce((sum, n) => sum + n, 0);
    // One call was consumed while capturing the statement.
    expect(granted).toBe(limit - 1);
    expect(await counter(db, 'racer', MINUTE)).toBe(limit);
    db.close();
  });
});

describe('rate limiter: rule validation', () => {
  it('keeps defaults for buckets without overrides', () => {
    expect(resolveRateLimitRules({ tool_call: [{ windowMs: MINUTE, limit: 5 }] })).toEqual({
      tool_call: [{ windowMs: MINUTE, limit: 5 }],
      completion: DEFAULT_RATE_LIMITS.completion,
      api_mutation: DEFAULT_RATE_LIMITS.api_mutation,
      catalog_refresh: DEFAULT_RATE_LIMITS.catalog_refresh,
      oauth_start: DEFAULT_RATE_LIMITS.oauth_start,
      oauth_callback: DEFAULT_RATE_LIMITS.oauth_callback,
      ema_token: DEFAULT_RATE_LIMITS.ema_token,
      signin: DEFAULT_RATE_LIMITS.signin,
      signin_register: DEFAULT_RATE_LIMITS.signin_register,
      signin_token: DEFAULT_RATE_LIMITS.signin_token,
      listen: DEFAULT_RATE_LIMITS.listen,
      artifact_transfer: DEFAULT_RATE_LIMITS.artifact_transfer,
      observability_query: DEFAULT_RATE_LIMITS.observability_query,
      decision_query: DEFAULT_RATE_LIMITS.decision_query,
      swarm_repository_lookup: DEFAULT_RATE_LIMITS.swarm_repository_lookup,
      api_webhook: DEFAULT_RATE_LIMITS.api_webhook,
    });
    // Each inbound webhook receiver has its own per-minute budget.
    expect(DEFAULT_RATE_LIMITS.api_webhook).toEqual([{ windowMs: MINUTE, limit: 120 }]);
    expect(DEFAULT_RATE_LIMITS.swarm_repository_lookup).toEqual([
      { windowMs: MINUTE, limit: 60 },
      { windowMs: 24 * 60 * MINUTE, limit: 1_000 },
    ]);
    expect(DEFAULT_RATE_LIMITS.observability_query).toEqual([
      { windowMs: MINUTE, limit: 60 },
      { windowMs: 24 * 60 * MINUTE, limit: 5_000 },
    ]);
    expect(DEFAULT_RATE_LIMITS.decision_query).toEqual([
      { windowMs: MINUTE, limit: 60 },
      { windowMs: 24 * 60 * MINUTE, limit: 5_000 },
    ]);
    expect(DEFAULT_RATE_LIMITS.listen).toEqual([{ windowMs: 60 * MINUTE, limit: 30 }]);
    expect(DEFAULT_RATE_LIMITS.artifact_transfer).toEqual([
      { windowMs: MINUTE, limit: 60 },
      { windowMs: 24 * 60 * MINUTE, limit: 5_000 },
    ]);
    expect(DEFAULT_RATE_LIMITS.oauth_start).toEqual([{ windowMs: 60 * MINUTE, limit: 30 }]);
    expect(DEFAULT_RATE_LIMITS.oauth_callback).toEqual([{ windowMs: MINUTE, limit: 20 }]);
    // Refreshes have their own budget, no larger than the management budget at either window.
    expect(DEFAULT_RATE_LIMITS.catalog_refresh).toEqual([
      { windowMs: MINUTE, limit: 10 },
      { windowMs: 24 * 60 * MINUTE, limit: 300 },
    ]);
    // Completions arrive per keystroke: a separate, more generous minute limit than tool calls.
    expect(DEFAULT_RATE_LIMITS.completion[0]).toEqual({ windowMs: MINUTE, limit: 300 });
    expect(DEFAULT_RATE_LIMITS.completion[0]?.limit).toBeGreaterThan(DEFAULT_RATE_LIMITS.tool_call[0]?.limit ?? 0);
  });

  it.each([
    [{ tool_call: [{ windowMs: 10, limit: 1 }] }],
    [{ tool_call: [{ windowMs: MINUTE, limit: 0 }] }],
    [{ tool_call: [{ windowMs: MINUTE, limit: 1.5 }] }],
    [
      {
        tool_call: [
          { windowMs: MINUTE, limit: 1 },
          { windowMs: MINUTE, limit: 2 },
        ],
      },
    ],
    [{ unknown: [] }],
    [{ tool_call: undefined }],
    [{ tool_call: { windowMs: MINUTE, limit: 1 } }],
    [{ tool_call: [null] }],
  ])('refuses invalid rules %j with a typed error', (overrides) => {
    expect(() => resolveRateLimitRules(overrides as Parameters<typeof resolveRateLimitRules>[0])).toThrow(
      RateLimitConfigError,
    );
  });
});
