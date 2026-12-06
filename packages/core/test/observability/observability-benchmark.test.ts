import { cpus } from 'node:os';
import { describe, expect, it } from 'vitest';
import { sealedAuditCursorCodecs, sealedCursorCodec } from '../../src/observability/cursor.js';
import { createObservabilityService } from '../../src/observability/query-service.js';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import { ensureSchema } from '../../src/store/sql.js';
import { createCredentialVault, parseKeyring } from '../../src/upstream/credential-vault.js';
import { KEYRING } from '../gateway/gateway-harness.js';

/**
 * Synthetic load: 100,000 audit rows over seven days across 200 owners, one of them holding a fifth
 * of all rows, in node:sqlite. Reports p50/p95 per query for the busy owner and fails when a p95
 * exceeds its budget (ADR 0019 "Budgets"), plus the invocation index's storage and the per-call cost
 * of issuing an invocation id. Opt-in, since timings depend on the machine:
 * `OBSERVABILITY_BENCH=1 vitest run <this file>`.
 */
const ENABLED = process.env.OBSERVABILITY_BENCH === '1';
const TOTAL_ROWS = 100_000;
const OWNERS = 200;
const HOT_SHARE = 0.2;
const RUNS = 50;
const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 6, 12, 0, 0);
const SPAN = 7 * 24 * HOUR;

/** p95 budgets in milliseconds on node:sqlite, as ADR 0019 states them. */
const BUDGET_MS = {
  /** Aggregates over the whole window: overview and error groups. */
  aggregate: 100,
  /** A log page, including a filter that matches nothing and so walks the owner's whole window. */
  page: 100,
  /** One record or one invocation by id. */
  point: 5,
} as const;
/** Most bytes the invocation index may add per invoke row it holds. */
const INDEX_BUDGET_BYTES_PER_ROW = 120;
/** Most microseconds issuing one invocation id may add to a tool call. */
const ID_BUDGET_US = 20;

const ACTIONS = ['gateway.tool.invoke', 'gateway.tool.list', 'gateway.connection.refresh', 'gateway.approval.consume'];

/** Deterministic pseudo-random sequence, so every run measures the same data. */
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

describe.skipIf(!ENABLED)('observability query benchmark', () => {
  it('measures each query over 100k audit rows', { timeout: 300_000 }, async () => {
    const db = openNodeSqlite();
    await ensureSchema(db);
    const random = prng(42);
    const invocations: string[] = [];
    const insert =
      'INSERT INTO audit_events (id, at, subject, client_id, principal_kind, action, target, outcome, detail, invocation_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';
    const BATCH = 1_000;
    for (let start = 0; start < TOTAL_ROWS; start += BATCH) {
      const statements = [];
      for (let i = start; i < Math.min(TOTAL_ROWS, start + BATCH); i++) {
        const owner = random() < HOT_SHARE ? 'owner-hot' : `owner-${Math.floor(random() * (OWNERS - 1))}`;
        const roll = random();
        const outcome = roll < 0.8 ? 'success' : roll < 0.9 ? 'error' : roll < 0.95 ? 'denied' : 'allowed';
        const action = ACTIONS[Math.floor(random() * ACTIONS.length)] as string;
        // Shaped like the server-issued UUIDs, so the index size is realistic.
        const invocationId =
          action === 'gateway.tool.invoke' ? `00000000-0000-4000-8000-${String(i).padStart(12, '0')}` : null;
        if (invocationId && owner === 'owner-hot' && invocations.length < RUNS) invocations.push(invocationId);
        const detail: Record<string, unknown> = {
          connectionId: `conn-${Math.floor(random() * 5)}`,
          ...(invocationId ? { invocationId } : {}),
          ...(outcome === 'error' ? { code: ['timeout', 'upstream_unavailable', 'invalid_arguments'][i % 3] } : {}),
          ...(outcome === 'denied' ? { reason: 'policy_denied' } : {}),
        };
        statements.push(
          db
            .prepare(insert)
            .bind(
              `evt-${i}`,
              NOW - Math.floor(random() * SPAN),
              owner,
              'client-1',
              'user',
              action,
              `target-${i % 50}`,
              outcome,
              JSON.stringify(detail),
              invocationId,
            ),
        );
      }
      await db.batch(statements);
    }

    const vault = createCredentialVault(await parseKeyring(KEYRING));
    const service = createObservabilityService({
      db,
      now: () => NOW,
      cursors: sealedCursorCodec(vault),
      auditCursors: sealedAuditCursorCodecs(vault),
      retentionDays: 90,
      telemetry: undefined,
      eventsEnabled: false,
    });
    const owner = 'owner-hot';
    const week = { since: new Date(NOW - SPAN).toISOString() };
    const firstPage = await service.searchLogs(owner, { ...week, limit: 100 });
    expect(firstPage.items).toHaveLength(100);
    const cursor = firstPage.nextCursor as string;
    // A poll position a week back, so each poll reads a full batch of backlog.
    const oldPage = await service.searchAudit(owner, {
      ...week,
      until: new Date(NOW - SPAN + 60 * 60 * 1000).toISOString(),
      limit: 1,
    });
    const pollCursor = oldPage.pollCursor;
    expect(await service.searchAudit(owner, { after: pollCursor, limit: 100 })).toMatchObject({ more: true });

    type Budget = keyof typeof BUDGET_MS;
    const queries: Record<string, [Budget, (run: number) => Promise<unknown>]> = {
      'overview (24h)': ['aggregate', () => service.overview(owner, {})],
      'overview (7d)': ['aggregate', () => service.overview(owner, week)],
      'errors (7d)': ['aggregate', () => service.errors(owner, week)],
      'search logs (7d, 100 rows)': ['page', () => service.searchLogs(owner, { ...week, limit: 100 })],
      'search logs, next page': ['page', () => service.searchLogs(owner, { cursor, limit: 100 })],
      'search logs (7d, outcome=error)': [
        'page',
        () => service.searchLogs(owner, { ...week, outcome: 'error', limit: 100 }),
      ],
      'search logs (7d, action prefix)': [
        'page',
        () => service.searchLogs(owner, { ...week, action: 'gateway.connection.*', limit: 100 }),
      ],
      'search logs (7d, connectionId)': [
        'page',
        () => service.searchLogs(owner, { ...week, connectionId: 'conn-3', limit: 100 }),
      ],
      // The worst case for rows read: nothing matches, so the page walks the owner's whole window.
      'search logs (7d, target, no match)': [
        'page',
        () => service.searchLogs(owner, { ...week, target: 'no-such-target', limit: 100 }),
      ],
      'search logs (7d, connectionId, no match)': [
        'page',
        () => service.searchLogs(owner, { ...week, connectionId: 'no-such-connection', limit: 100 }),
      ],
      'audit page (7d, severity+errorCode)': [
        'page',
        () => service.searchAudit(owner, { ...week, severity: 'error', errorCode: 'timeout', limit: 100 }),
      ],
      'audit page (7d, connectionId)': [
        'page',
        () => service.searchAudit(owner, { ...week, connectionId: 'conn-3', limit: 100 }),
      ],
      'audit page (7d, tool, no match)': [
        'page',
        () => service.searchAudit(owner, { ...week, tool: 'no-such-tool', limit: 100 }),
      ],
      'audit poll (backlog, 100 rows)': ['page', () => service.searchAudit(owner, { after: pollCursor, limit: 100 })],
      'get log': ['point', (run) => service.getLog(owner, firstPage.items[run % 100]?.id as string)],
      'get invocation': [
        'point',
        (run) => service.getInvocation(owner, invocations[run % invocations.length] as string),
      ],
    };
    expect((await service.getInvocation(owner, invocations[0] as string))?.records.length).toBeGreaterThan(0);
    const lines: string[] = [];
    const overBudget: string[] = [];
    for (const [name, [budget, query]] of Object.entries(queries)) {
      await query(0);
      const samples: number[] = [];
      for (let run = 0; run < RUNS; run++) {
        const started = performance.now();
        await query(run);
        samples.push(performance.now() - started);
      }
      const p95 = percentile(samples, 95);
      if (p95 > BUDGET_MS[budget]) overBudget.push(`${name}: p95 ${p95.toFixed(2)} ms > ${BUDGET_MS[budget]} ms`);
      lines.push(
        `${name.padEnd(42)} p50 ${percentile(samples, 50).toFixed(2)} ms  p95 ${p95.toFixed(2)} ms  (budget ${BUDGET_MS[budget]} ms)`,
      );
    }

    // Storage: the database with and without the invocation index, per row the index holds.
    const pageBytes = async () => {
      const count = await db.prepare('PRAGMA page_count').first<{ page_count: number }>();
      const size = await db.prepare('PRAGMA page_size').first<{ page_size: number }>();
      return (count?.page_count ?? 0) * (size?.page_size ?? 0);
    };
    const indexed = await db
      .prepare('SELECT COUNT(*) AS n FROM audit_events WHERE invocation_id IS NOT NULL')
      .first<{ n: number }>();
    await db.prepare('VACUUM').run();
    const withIndex = await pageBytes();
    await db.prepare('DROP INDEX audit_events_invocation').run();
    await db.prepare('VACUUM').run();
    const withoutIndex = await pageBytes();
    const perRow = (withIndex - withoutIndex) / (indexed?.n ?? 1);

    // Instrumentation: issuing one invocation id per call.
    const ids = 100_000;
    const started = performance.now();
    for (let i = 0; i < ids; i++) crypto.randomUUID();
    const perIdUs = ((performance.now() - started) * 1000) / ids;

    const cpu = cpus()[0]?.model ?? 'unknown';
    console.log(
      [
        `observability benchmark: ${TOTAL_ROWS} rows, ${OWNERS} owners, busiest owner ~${HOT_SHARE * 100}%`,
        `node ${process.version}, ${cpus().length} x ${cpu}`,
        ...lines,
        `invocation index: ${withIndex - withoutIndex} bytes for ${indexed?.n} rows, ${perRow.toFixed(1)} bytes per row (budget ${INDEX_BUDGET_BYTES_PER_ROW})`,
        `invocation id: ${perIdUs.toFixed(2)} us per call (budget ${ID_BUDGET_US}); 36 bytes in its column plus 53 in detail per invoke row`,
      ].join('\n'),
    );
    expect(overBudget).toEqual([]);
    expect(perRow).toBeLessThanOrEqual(INDEX_BUDGET_BYTES_PER_ROW);
    expect(perIdUs).toBeLessThanOrEqual(ID_BUDGET_US);
  });
});
