import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { cpus, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { SqlDatabase, SqlStatement, SqlValue } from '../../src/store/sql.js';
import { createGatewayHarness } from '../gateway/gateway-harness.js';

/**
 * The usage routes over a busy owner's 31-day window on a local D1 database: Cloudflare's own D1
 * implementation (workerd through `wrangler`'s `getPlatformProxy`, in a temporary directory removed
 * afterwards, no remote database) behind the real gateway app, so every request runs
 * authentication, the rate limit charge, the schema check and the report exactly as a Worker does,
 * and the trace write it leaves to `waitUntil` counts toward it. It seeds 62 days of synthetic
 * operational records (the window and the `compare=previous` window before it) and reports, per
 * request, the D1 calls and statements, the rows D1 reports read (what D1 bills), the SQL time D1
 * reports and the wall time. It fails when a request exceeds the Workers Free budget of 50 D1
 * queries, or reads more rows than its owner-bound passes allow (any full-table scan would).
 *
 * Opt-in, since it needs the worker app's `wrangler` and timings depend on the machine:
 * `USAGE_D1_BENCH=1 vitest run <this file>` from `packages/core`. `USAGE_D1_BENCH_HOT_PER_DAY`
 * (default 2,850, the busiest owner's rate in the node:sqlite benchmark) and `USAGE_D1_BENCH_RUNS`
 * (default 10) scale it. ADR 0019 records the method and the numbers.
 */
const ENABLED = process.env.USAGE_D1_BENCH === '1';
const HOT_PER_DAY = Number(process.env.USAGE_D1_BENCH_HOT_PER_DAY ?? 2_850);
const RUNS = Number(process.env.USAGE_D1_BENCH_RUNS ?? 10);
const DAYS = 31;
const SEEDED_DAYS = 2 * DAYS;
/** Other owners together write this many times the busiest owner's rows (it holds a fifth). */
const OTHER_FACTOR = 4;
const OWNERS = 200;
const HOT = 'owner-hot';
const DAY_MS = 86_400_000;
/** The Workers Free limit of D1 queries per invocation. */
const QUERY_BUDGET = 50;
/** Most rows a request may read per audit row of the owner in the windows it reads. */
const ROWS_PER_AUDIT_ROW = 20;
/** Most rows a request may read per job, artifact or event delivery row of the owner in its window. */
const ROWS_PER_OTHER_ROW = 4;

const INVOKE = 'gateway.tool.invoke';
const AUDIT_COLUMNS = [
  'id',
  'at',
  'subject',
  'client_id',
  'principal_kind',
  'action',
  'target',
  'outcome',
  'detail',
  'invocation_id',
];

/** Deterministic pseudo-random sequence, so every run seeds the same records. */
function prng(seed: number) {
  let state = seed;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return state / 2 ** 32;
  };
}

function percentile(samples: number[], p: number): number {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] ?? 0;
}

interface D1Meta {
  rows_read?: number;
  rows_written?: number;
  timings?: { sql_duration_ms?: number };
}

interface Tally {
  calls: number;
  statements: number;
  rowsRead: number;
  rowsWritten: number;
  sqlMs: number;
  /** Each statement's first words and the rows D1 reports it read. */
  log: { sql: string; rowsRead: number }[];
}

const emptyTally = (): Tally => ({ calls: 0, statements: 0, rowsRead: 0, rowsWritten: 0, sqlMs: 0, log: [] });

/**
 * The D1 binding with every call tallied from the `meta` D1 returns. `first()` runs as `all()`, which
 * executes the same statement and is the only form that returns `meta`.
 */
function measured(inner: SqlDatabase) {
  const tally = { current: emptyTally() };
  const note = (sql: string, meta: D1Meta | undefined) => {
    tally.current.log.push({ sql: sql.replace(/\s+/g, ' ').trim().slice(0, 80), rowsRead: meta?.rows_read ?? 0 });
    tally.current.statements += 1;
    tally.current.rowsRead += meta?.rows_read ?? 0;
    tally.current.rowsWritten += meta?.rows_written ?? 0;
    tally.current.sqlMs += meta?.timings?.sql_duration_ms ?? 0;
  };
  type Wrapped = SqlStatement & { inner: SqlStatement; sql: string };
  const wrap = (sql: string, statement: SqlStatement): Wrapped => ({
    inner: statement,
    sql,
    bind: (...values: SqlValue[]) => wrap(sql, statement.bind(...values)),
    first: async <T>() => {
      tally.current.calls += 1;
      const result = (await statement.all<T>()) as { results: T[]; meta?: D1Meta };
      note(sql, result.meta);
      return result.results[0] ?? null;
    },
    all: async <T>() => {
      tally.current.calls += 1;
      const result = (await statement.all<T>()) as { results: T[]; meta?: D1Meta };
      note(sql, result.meta);
      return result;
    },
    run: async () => {
      tally.current.calls += 1;
      const result = await statement.run();
      note(sql, (result as { meta?: D1Meta }).meta);
      return result;
    },
  });
  const db: SqlDatabase = {
    prepare: (sql) => wrap(sql, inner.prepare(sql)),
    batch: async (statements) => {
      tally.current.calls += 1;
      const wrapped = statements as Wrapped[];
      const results = (await inner.batch(wrapped.map((statement) => statement.inner))) as { meta?: D1Meta }[];
      results.forEach((result, i) => {
        note(wrapped[i]?.sql ?? 'batch', result.meta);
      });
      return results;
    },
  };
  return { db, tally };
}

interface PlatformProxy {
  env: { DB: SqlDatabase };
  dispose(): Promise<void>;
}

/**
 * Local D1 from the worker app's `wrangler`, resolved at run time so CI never needs it here, kept in
 * a temporary directory (the seeded data is larger than an in-memory database holds well).
 */
async function localD1(path: string): Promise<PlatformProxy> {
  const workerPackage = fileURLToPath(new URL('../../../../apps/worker/package.json', import.meta.url));
  const wranglerEntry = createRequire(workerPackage).resolve('wrangler');
  const wrangler = (await import(pathToFileURL(wranglerEntry).href)) as {
    getPlatformProxy(options: { configPath: string; persist: { path: string } }): Promise<PlatformProxy>;
  };
  return wrangler.getPlatformProxy({
    configPath: fileURLToPath(new URL('../../../../apps/worker/wrangler.jsonc', import.meta.url)),
    persist: { path },
  });
}

/**
 * Inserts rows outside the measured tally, as many rows per statement as D1's 100 bound values
 * allow and 100 statements per batch.
 */
async function insertAll(db: SqlDatabase, table: string, columns: string[], rows: SqlValue[][]) {
  const perStatement = Math.floor(100 / columns.length);
  const tuple = `(${columns.map(() => '?').join(', ')})`;
  const statements: SqlStatement[] = [];
  for (let start = 0; start < rows.length; start += perStatement) {
    const chunk = rows.slice(start, start + perStatement);
    statements.push(
      db
        .prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES ${chunk.map(() => tuple).join(', ')}`)
        .bind(...chunk.flat()),
    );
    if (statements.length === 100) await db.batch(statements.splice(0));
  }
  if (statements.length > 0) await db.batch(statements);
}

describe.skipIf(!ENABLED)('usage report benchmark on local D1', () => {
  it('measures the usage routes over a busy owner 31-day window', { timeout: 1_800_000 }, async () => {
    const directory = mkdtempSync(join(tmpdir(), 'usage-d1-bench-'));
    const proxy = await localD1(directory);
    try {
      const raw = proxy.env.DB;
      const { db, tally } = measured(raw);
      // Work a Worker would run under waitUntil (the trace write); it counts toward the request.
      const pending: Promise<unknown>[] = [];
      const h = await createGatewayHarness(
        { OBSERVABILITY_ENABLED: 'true', MCP_EVENTS_ENABLED: 'true' },
        {},
        // Every request is sampled, so each request pays for storing its own trace: the worst case.
        { wrapDb: () => db, traceStore: { random: () => 0 }, trackWork: (work) => pending.push(work) },
      );
      const bearer = await h.token('observability:read', HOT);
      // The first request migrates the schema, as the first request on a fresh D1 database does.
      expect((await h.api('GET', '/observability/usage/dictionary', bearer)).status).toBe(200);
      await Promise.all(pending.splice(0));

      const now = Date.now();
      const random = prng(66);
      const seedStarted = performance.now();
      const auditRows: SqlValue[][] = [];
      let hotWindowRows = 0;
      const hotTotal = HOT_PER_DAY * SEEDED_DAYS;
      const total = hotTotal * (1 + OTHER_FACTOR);
      for (let i = 0; i < total; i++) {
        const owner = i < hotTotal ? HOT : `owner-${i % (OWNERS - 1)}`;
        const at = now - 1 - Math.floor(random() * SEEDED_DAYS * DAY_MS);
        if (owner === HOT && at >= now - DAYS * DAY_MS) hotWindowRows += 1;
        const roll = random();
        const action =
          roll < 0.7
            ? INVOKE
            : roll < 0.73
              ? 'gateway.approval.decide'
              : roll < 0.75
                ? 'gateway.approval.consume'
                : roll < 0.9
                  ? 'gateway.tool.list'
                  : 'gateway.connection.refresh';
        const pick = random();
        let outcome = 'success';
        const detail: Record<string, unknown> = { connectionId: `conn-${Math.floor(random() * 5)}` };
        let invocationId: string | null = null;
        if (action === INVOKE) {
          outcome = pick < 0.82 ? 'success' : pick < 0.92 ? 'error' : pick < 0.97 ? 'denied' : 'approval_required';
          invocationId = `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
          // A skewed tool mix: a few tools take most calls, as on a real connection.
          detail.tool = `tool-${Math.floor(random() ** 2 * 40)}`;
          detail.via = random() < 0.3 ? 'direct' : 'meta';
          detail.invocationId = invocationId;
          if (outcome === 'success' || outcome === 'error') detail.durationMs = Math.floor(20 + random() ** 3 * 4_000);
          if (outcome === 'error') {
            detail.upstreamError = random() < 0.5;
            detail.code = ['timeout', 'upstream_unavailable', 'invalid_arguments', 'upstream_error'][i % 4];
            if (random() < 0.1) detail.outcomeUnknown = true;
          }
          if (outcome === 'denied') detail.code = ['policy_denied', 'rate_limited'][i % 2];
        } else if (action === 'gateway.approval.decide') {
          detail.decision = pick < 0.8 ? 'approved' : 'denied';
        } else if (pick < 0.05) {
          outcome = 'error';
          detail.code = 'upstream_unavailable';
        }
        auditRows.push([
          `bench-${i}`,
          at,
          owner,
          'client-1',
          'user',
          action,
          action === INVOKE ? `conn/${detail.tool as string}` : null,
          outcome,
          JSON.stringify(detail),
          invocationId,
        ]);
        if (auditRows.length === 10_000) await insertAll(raw, 'audit_events', AUDIT_COLUMNS, auditRows.splice(0));
      }
      await insertAll(raw, 'audit_events', AUDIT_COLUMNS, auditRows.splice(0));

      // Jobs (100 a day), artifacts (50 a day) and event deliveries (200 a day) of the busy owner,
      // and as many of other owners, so the owner-first indexes are exercised.
      const at = () => now - 1 - Math.floor(random() * SEEDED_DAYS * DAY_MS);
      const jobs: SqlValue[][] = [];
      const artifacts: SqlValue[][] = [];
      for (const owner of [HOT, 'owner-1']) {
        for (let i = 0; i < 100 * SEEDED_DAYS; i++) {
          const created = at();
          const status = ['completed', 'completed', 'completed', 'failed', 'cancelled'][i % 5] as string;
          jobs.push([
            `job-${owner}-${i}`,
            owner,
            'client-1',
            'mcp:invoke',
            'tool_call',
            '{}',
            'digest',
            'api',
            status,
            1000,
            created,
            created,
            created + 7 * DAY_MS,
          ]);
        }
        for (let i = 0; i < 50 * SEEDED_DAYS; i++) {
          const created = at();
          artifacts.push([
            `art-${owner}-${i}`,
            owner,
            'client-1',
            `key-${owner}-${i}`,
            'application/octet-stream',
            Math.floor(random() * 5_000_000),
            'upload',
            'ready',
            'sealed',
            DAY_MS,
            created,
            created,
            created + 30 * DAY_MS,
          ]);
        }
      }
      await insertAll(
        raw,
        'jobs',
        [
          'id',
          'owner',
          'client_id',
          'required_scope',
          'kind',
          'params',
          'request_digest',
          'origin',
          'status',
          'poll_interval_ms',
          'created_at',
          'updated_at',
          'expires_at',
        ],
        jobs,
      );
      await insertAll(
        raw,
        'artifacts',
        [
          'id',
          'owner',
          'client_id',
          'storage_key',
          'mime_type',
          'size',
          'origin',
          'status',
          'sealed_meta',
          'ttl_ms',
          'created_at',
          'updated_at',
          'expires_at',
        ],
        artifacts,
      );
      const subscriptions: SqlValue[][] = [];
      const deliveries: SqlValue[][] = [];
      for (const owner of [HOT, 'owner-1']) {
        for (const n of [1, 2]) {
          subscriptions.push([
            `sub-${owner}-${n}`,
            owner,
            'client-1',
            'https://hooks.example.com/x',
            '[]',
            'active',
            'k1',
            'iv',
            'ct',
            now,
            now,
          ]);
        }
        for (let i = 0; i < 200 * SEEDED_DAYS; i++) {
          const updated = at();
          const status = i % 20 === 0 ? 'dead' : 'delivered';
          deliveries.push([
            `del-${owner}-${i}`,
            `evt-${i}`,
            `sub-${owner}-${(i % 2) + 1}`,
            owner,
            status,
            1,
            updated,
            updated,
            updated,
            updated + 7 * DAY_MS,
          ]);
        }
      }
      await insertAll(
        raw,
        'event_subscriptions',
        [
          'id',
          'owner',
          'created_by_client_id',
          'url',
          'types',
          'status',
          'key_id',
          'iv',
          'ciphertext',
          'created_at',
          'updated_at',
        ],
        subscriptions,
      );
      await insertAll(
        raw,
        'event_deliveries',
        [
          'id',
          'event_id',
          'subscription_id',
          'owner',
          'status',
          'attempts',
          'next_attempt_at',
          'created_at',
          'updated_at',
          'expires_at',
        ],
        deliveries,
      );
      // Stored traces: the per-owner quota (250), inside their 7-day retention.
      const traces: SqlValue[][] = [];
      for (let i = 0; i < 250; i++) {
        const started = now - 1 - Math.floor(random() * 7 * DAY_MS);
        const tool = ['mcp_search_tools', 'mcp_get_tool', 'mcp_call_tool'][i % 3] as string;
        const spans = JSON.stringify([
          { n: 'tools/call', a: { 'mcp.method.name': 'tools/call', 'gen_ai.tool.name': tool } },
        ]);
        traces.push([
          HOT,
          `span-${i}`,
          `trace-${i}`,
          'tools/call',
          started,
          120,
          'ok',
          'success',
          0,
          'sampled',
          0,
          '[]',
          1,
          0,
          0,
          80,
          0,
          40,
          started,
          spans,
        ]);
      }
      await insertAll(
        raw,
        'trace_summaries',
        [
          'owner',
          'span_id',
          'trace_id',
          'name',
          'started_at',
          'duration_ms',
          'status',
          'outcome',
          'error',
          'kept',
          'priority',
          'connection_ids',
          'span_count',
          'dropped_spans',
          'partial',
          'upstream_ms',
          'wait_ms',
          'overhead_ms',
          'stored_at',
          'spans',
        ],
        traces,
      );
      const seedSeconds = (performance.now() - seedStarted) / 1000;
      const count = async (sql: string) => ((await raw.prepare(sql).first<{ n: number }>())?.n ?? 0) as number;
      const auditTotal = await count('SELECT COUNT(*) AS n FROM audit_events');
      // What a request may read: ROWS_PER_AUDIT_ROW per audit row of the owner in the windows it reads
      // (the report passes over the window, the comparison over the window before), and a few per
      // job, artifact and delivery row of the owner. A scan of every owner's rows breaks it.
      const ownerRows = async (days: number) => {
        const since = now - days * DAY_MS;
        const audit = await count(`SELECT COUNT(*) AS n FROM audit_events WHERE subject = '${HOT}' AND at >= ${since}`);
        let other = 0;
        for (const [table, column] of [
          ['jobs', 'created_at'],
          ['artifacts', 'created_at'],
          ['event_deliveries', 'updated_at'],
        ] as const) {
          other += await count(`SELECT COUNT(*) AS n FROM ${table} WHERE owner = '${HOT}' AND ${column} >= ${since}`);
        }
        return { audit, other };
      };
      const boundFor = async (days: number) => {
        const rows = await ownerRows(days);
        return ROWS_PER_AUDIT_ROW * rows.audit + ROWS_PER_OTHER_ROW * rows.other + 1_000;
      };

      const window = (days: number) => {
        const until = new Date(Date.now()).toISOString();
        const since = new Date(Date.now() - days * DAY_MS).toISOString();
        return `since=${encodeURIComponent(since)}&until=${encodeURIComponent(until)}`;
      };
      const requests: [string, number, () => string][] = [
        ['usage report, 7 days', 7, () => `/observability/usage?${window(7)}`],
        ['usage report, 31 days', DAYS, () => `/observability/usage?${window(DAYS)}`],
        [
          'usage report, 31 days, compare=previous',
          SEEDED_DAYS,
          () => `/observability/usage?${window(DAYS)}&compare=previous`,
        ],
        ['tool drilldown, 31 days, 100 tools', DAYS, () => `/observability/usage/tools?${window(DAYS)}&limit=100`],
        ['usage export, 31 days, CSV', DAYS, () => `/observability/usage/export?${window(DAYS)}&format=csv`],
      ];
      const lines: string[] = [];
      const failures: string[] = [];
      let breakdown: Tally['log'] = [];
      for (const [name, days, path] of requests) {
        const rowsBound = await boundFor(days);
        const wall: number[] = [];
        const tallies: Tally[] = [];
        for (let run = 0; run <= RUNS; run++) {
          // The benchmark measures the queries, not the owner's rate limit: reset its counters.
          await raw.prepare('DELETE FROM rate_limit_counters').run();
          tally.current = emptyTally();
          const started = performance.now();
          const res = await h.api('GET', path(), bearer);
          const elapsed = performance.now() - started;
          await Promise.all(pending.splice(0));
          expect(res.status, `${name}: ${JSON.stringify(res.json)}`).toBe(200);
          // The first run warms the statement cache and is not counted.
          if (run === 0) continue;
          wall.push(elapsed);
          tallies.push(tally.current);
        }
        if (name.includes('compare')) breakdown = tallies.at(-1)?.log ?? [];
        const worst = (key: Exclude<keyof Tally, 'log'>) => Math.max(...tallies.map((entry) => entry[key]));
        const sql = tallies.map((entry) => entry.sqlMs);
        if (worst('calls') > QUERY_BUDGET) failures.push(`${name}: ${worst('calls')} D1 calls > ${QUERY_BUDGET}`);
        if (worst('statements') > QUERY_BUDGET)
          failures.push(`${name}: ${worst('statements')} D1 statements > ${QUERY_BUDGET}`);
        if (worst('rowsRead') > rowsBound) failures.push(`${name}: ${worst('rowsRead')} rows read > ${rowsBound}`);
        lines.push(
          `| ${name} | ${worst('calls')} | ${worst('statements')} | ${worst('rowsRead')} | ${rowsBound} | ${worst('rowsWritten')} | ${percentile(sql, 50).toFixed(1)} | ${percentile(sql, 95).toFixed(1)} | ${percentile(wall, 50).toFixed(1)} | ${percentile(wall, 95).toFixed(1)} |`,
        );
      }

      console.log(
        [
          `usage D1 benchmark: ${auditTotal} audit rows over ${SEEDED_DAYS} days across ${OWNERS} owners; busiest owner ${HOT_PER_DAY} a day, ${hotWindowRows} in the 31-day window; seeded in ${seedSeconds.toFixed(0)} s`,
          `jobs ${jobs.length}, artifacts ${artifacts.length}, event deliveries ${deliveries.length}, stored traces ${traces.length}; ${RUNS} measured runs per request`,
          `node ${process.version}, ${cpus().length} x ${cpus()[0]?.model ?? 'unknown'}`,
          '| Request | D1 calls | Statements | Rows read | Rows-read budget | Rows written | D1 SQL p50 (ms) | D1 SQL p95 (ms) | Wall p50 (ms) | Wall p95 (ms) |',
          '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
          ...lines,
          'Statements of one 31-day report with compare=previous (rows read):',
          ...breakdown.map((entry) => `  ${String(entry.rowsRead).padStart(8)}  ${entry.sql}`),
        ].join('\n'),
      );
      const telemetry = await h.api('GET', '/observability/telemetry', bearer);
      await Promise.all(pending.splice(0));
      expect(telemetry.json.localTraces.recording.failed).toBe(0);
      expect(failures).toEqual([]);
    } finally {
      await proxy.dispose();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
