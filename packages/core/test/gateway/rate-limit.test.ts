import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createRateLimiter,
  DEFAULT_RATE_LIMITS,
  purgeExpiredRateLimits,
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
    });
    // A refusal is not counted.
    expect(await counter(db, 'alice', MINUTE)).toBe(3);
    // Other owners and other buckets have their own counters.
    expect((await limiter.checkAndConsume('bob', 'tool_call')).ok).toBe(true);
    expect((await limiter.checkAndConsume('alice', 'api_mutation')).ok).toBe(true);
    now = T0 + MINUTE;
    expect((await limiter.checkAndConsume('alice', 'tool_call')).ok).toBe(true);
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

  it('gives back the budget it took when a shorter window refuses the call', async () => {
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
    expect(await purgeExpiredRateLimits(db, now)).toBe(1);
    const { results } = await db
      .prepare('SELECT window_ms, window_start, count FROM rate_limit_counters ORDER BY window_ms, window_start')
      .all();
    expect(results).toEqual([
      { window_ms: MINUTE, window_start: T0 + MINUTE, count: 1 },
      { window_ms: DAY, window_start: T0, count: 2 },
    ]);
  });
});

describe('rate limiter: concurrency', () => {
  it('never exceeds the limit across separate database handles (no shared memory)', async () => {
    const path = tempPath();
    const handles = await Promise.all([freshDb(path), freshDb(path), freshDb(path)]);
    const limiters = handles.map((db) =>
      createRateLimiter(db, { now: () => T0, rules: rules([{ windowMs: MINUTE, limit: 7 }]) }),
    );
    const decisions = await Promise.all(
      Array.from({ length: 30 }, (_, i) => limiters[i % limiters.length]?.checkAndConsume('alice', 'tool_call')),
    );
    expect(decisions.filter((d) => d?.ok)).toHaveLength(7);
    expect(await counter(handles[0] as SqlDatabase, 'alice', MINUTE)).toBe(7);
    for (const db of handles) db.close();
  });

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
      api_mutation: DEFAULT_RATE_LIMITS.api_mutation,
    });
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
  ])('refuses invalid rules %j', (overrides) => {
    expect(() => resolveRateLimitRules(overrides as Parameters<typeof resolveRateLimitRules>[0])).toThrow();
  });
});
