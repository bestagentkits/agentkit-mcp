import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseConfig } from '../../src/config.js';
import { sealedUsageCursorCodec } from '../../src/observability/cursor.js';
import { productAnalyticsPreview, productAnalyticsState } from '../../src/observability/product-analytics.js';
import { ObservabilityQueryError } from '../../src/observability/query-service.js';
import type { UsageRateCard } from '../../src/observability/usage-cost.js';
import { RATEABLE_MEASURES } from '../../src/observability/usage-cost.js';
import {
  minSampleFor,
  USAGE_EVENTS,
  USAGE_MEASURE_IDS,
  USAGE_MEASURES,
} from '../../src/observability/usage-dictionary.js';
import { csvCell } from '../../src/observability/usage-export.js';
import { createUsageService, type UsageServiceOptions, usageReportUnits } from '../../src/observability/usage-query.js';
import {
  MAX_USAGE_DRILLDOWN_TOOLS,
  TelemetryControls,
  USAGE_REPORT_UNITS_PER_WEEK,
  USAGE_TOP_ERROR_CODES,
  USAGE_TOP_TOOLS,
  UsageReport,
  UsageToolPage,
} from '../../src/observability/usage-views.js';
import type { TelemetryStatus } from '../../src/observability/views.js';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import { ensureSchema, type SqlDatabase } from '../../src/store/sql.js';
import { createCredentialVault, parseKeyring } from '../../src/upstream/credential-vault.js';
import { KEYRING } from '../gateway/gateway-harness.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 6, 12, 0, 0);
const SINCE = new Date(NOW - 2 * DAY).toISOString();
const UNTIL = new Date(NOW).toISOString();

const TELEMETRY: TelemetryStatus = {
  schema: 'diagnostics/v1',
  localDiagnostics: true,
  collector: null,
  traces: { exporting: false, protocol: null, endpointHost: null, unauthenticatedSampleRatio: null, health: null },
  metrics: { exporting: false, health: null },
  logs: { exporting: false, health: null },
  localTraces: {
    storing: true,
    recording: { scope: 'process', since: new Date(NOW).toISOString(), failed: 0, lastFailureAt: null },
    successSampleRatio: 0.1,
    slowThresholdMs: 2000,
    maxTracesPerOwner: 250,
    retentionDays: 7,
  },
};

const CONFIG = parseConfig(
  { MCP_RESOURCE_URL: 'https://mcp.example.com/mcp', OAUTH_ISSUER: 'https://auth.example.com', MODULES: 'gateway' },
  { version: '1.4.0' },
);

const RATE_CARD = {
  currency: 'USD',
  version: '2026-12',
  rates: [
    { measure: 'tools.invoke.executed', unitRate: 0.001 },
    { measure: 'artifacts.bytes', unitRate: 0.000001 },
    { measure: 'events.deliveries.delivered', unitRate: 0.5 },
  ],
} as const satisfies UsageRateCard;

interface Row {
  subject?: string;
  at?: number;
  action?: string;
  outcome: string;
  detail?: Record<string, unknown> | string | null;
}

let seq = 0;
async function insert(db: SqlDatabase, rows: readonly Row[]) {
  for (let i = 0; i < rows.length; i += 200) {
    await db.batch(
      rows.slice(i, i + 200).map((row) => {
        seq += 1;
        const detail =
          row.detail === undefined || row.detail === null
            ? null
            : typeof row.detail === 'string'
              ? row.detail
              : JSON.stringify(row.detail);
        return db
          .prepare(
            `INSERT INTO audit_events (id, at, subject, client_id, principal_kind, action, target, outcome, detail)
             VALUES (?, ?, ?, 'client-1', 'user', ?, NULL, ?, ?)`,
          )
          .bind(
            `a${seq}`,
            row.at ?? NOW - HOUR,
            row.subject ?? 'user-1',
            row.action ?? 'gateway.tool.invoke',
            row.outcome,
            detail,
          );
      }),
    );
  }
}

const call = (tool: string, outcome: string, detail: Record<string, unknown> = {}, extra: Partial<Row> = {}): Row => ({
  outcome,
  detail: { connectionId: 'conn-1', tool, ...detail },
  ...extra,
});

/** A database wrapper that counts every statement, a batch's statements one by one. */
function counting(db: SqlDatabase) {
  const counter = { n: 0 };
  const wrapped: SqlDatabase = {
    ...db,
    prepare(sql: string) {
      const statement = db.prepare(sql);
      const wrap = (s: ReturnType<SqlDatabase['prepare']>): ReturnType<SqlDatabase['prepare']> =>
        new Proxy(s, {
          get(target, key, receiver) {
            if (key === 'bind')
              return (...args: unknown[]) => wrap((target.bind as (...a: unknown[]) => typeof s)(...args));
            if (key === 'all' || key === 'first' || key === 'run' || key === 'raw') {
              counter.n += 1;
            }
            const value = Reflect.get(target, key, receiver);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      return wrap(statement);
    },
    batch(statements) {
      counter.n += statements.length;
      return db.batch(statements);
    },
  };
  return { db: wrapped, counter };
}

async function setup(overrides: Partial<UsageServiceOptions> = {}) {
  const db = openNodeSqlite();
  await ensureSchema(db);
  const vault = createCredentialVault(await parseKeyring(KEYRING));
  const options = (database: SqlDatabase): UsageServiceOptions => ({
    db: database,
    now: () => NOW,
    cursors: sealedUsageCursorCodec(vault),
    retentionDays: 90,
    diagnosticRetentionDays: 7,
    eventsEnabled: false,
    localTraces: false,
    telemetryStatus: () => TELEMETRY,
    productAnalytics: () => ({
      ...productAnalyticsState(CONFIG),
      preview: productAnalyticsPreview(CONFIG, NOW),
    }),
    diagnosticSettings: [{ name: 'AUDIT_RETENTION_DAYS', value: 90, default: 90, min: 1, max: 3650 }],
    ...overrides,
  });
  return {
    db,
    vault,
    service: createUsageService(options(db)),
    serviceOn: (database: SqlDatabase) => createUsageService(options(database)),
  };
}

const fig = (report: UsageReport, measure: string) => {
  const found = report.figures.find((figure) => figure.measure === measure);
  if (!found) throw new Error(`no figure ${measure}`);
  return found;
};
const value = (report: UsageReport, measure: string) => fig(report, measure).value;

const errorOf = async (work: Promise<unknown>) => {
  try {
    await work;
  } catch (error) {
    if (error instanceof ObservabilityQueryError) return error.code;
    throw error;
  }
  return null;
};

/** Base64url of text, built at runtime so no secret-shaped literal sits in the source. */
const b64url = (text: string) => btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const alnum = (text: string) => btoa(text).replace(/[^A-Za-z0-9]/g, '');

const SECRETS = {
  jwt: `${b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))}.${b64url(JSON.stringify({ sub: 'seeded-subject-0001', scope: 'all' }))}.${b64url('signature-bytes-for-a-test-token')}`,
  github: `ghp_${alnum('a seeded github token value for usage tests')}`,
  bearer: `Bearer ${alnum('a seeded bearer credential value')}`,
  email: `someone${String.fromCharCode(64)}example.com`,
};

describe('usage data dictionary', () => {
  it('has unique measure ids, a catalog that names only known measures, and sample thresholds', () => {
    expect(USAGE_MEASURE_IDS.size).toBe(USAGE_MEASURES.length);
    for (const event of USAGE_EVENTS)
      for (const measure of event.measures) expect(USAGE_MEASURE_IDS.has(measure)).toBe(true);
    expect([minSampleFor(0.5), minSampleFor(0.95), minSampleFor(0.99)]).toEqual([10, 100, 500]);
    // Rates name a denominator that is itself a measure; nothing else does.
    for (const measure of USAGE_MEASURES) {
      if (measure.unit === 'ratio') expect(USAGE_MEASURE_IDS.has(measure.denominator ?? '')).toBe(true);
      else expect(measure.denominator).toBeNull();
      if (measure.availability === 'unavailable') expect(measure.provenance).toBe('none');
    }
  });

  it('states the provenance, freshness and coverage of every measure consistently', () => {
    for (const measure of USAGE_MEASURES) {
      const expected = {
        unavailable: { coverage: ['none'], freshness: ['not_applicable'] },
        sampled: { coverage: ['sample'], freshness: ['after_response'] },
        estimated: { coverage: ['estimate'], freshness: ['live'] },
        measured: { coverage: ['complete', 'lower_bound'], freshness: ['live', 'after_response'] },
      }[measure.availability];
      expect(expected.coverage, measure.id).toContain(measure.coverage);
      expect(expected.freshness, measure.id).toContain(measure.freshness);
      // A figure that can miss activity says why.
      if (measure.coverage === 'lower_bound') expect(measure.caveats.length, measure.id).toBeGreaterThan(0);
      if (measure.availability === 'estimated') expect(measure.provenance).toBe('rate_card');
    }
    // Decision Layer routing and provider tokens are listed, and unavailable rather than zero.
    for (const id of [
      'routing.decisions',
      'routing.fallbacks',
      'tokens.input',
      'tokens.output',
      'tokens.cache',
      'tokens.reasoning',
    ]) {
      expect(USAGE_MEASURES.find((measure) => measure.id === id)).toMatchObject({
        availability: 'unavailable',
        coverage: 'none',
      });
    }
    // Every rateable measure is a measured count or byte figure.
    for (const id of RATEABLE_MEASURES) {
      const measure = USAGE_MEASURES.find((entry) => entry.id === id);
      expect(measure?.availability, id).toBe('measured');
      expect(['count', 'bytes'], id).toContain(measure?.unit);
    }
  });

  it('is documented measure by measure in docs/usage-data-dictionary.md', () => {
    const doc = readFileSync(
      fileURLToPath(new URL('../../../../docs/usage-data-dictionary.md', import.meta.url)),
      'utf8',
    );
    for (const measure of USAGE_MEASURES) {
      const row = doc.split('\n').find((line) => line.startsWith(`| \`${measure.id}\``));
      expect(row, measure.id).toBeDefined();
      const cells = (row ?? '').split('|').map((cell) => cell.trim());
      expect(cells[2], measure.id).toBe(measure.unit);
      expect(cells[4], measure.id).toBe(measure.denominator === null ? '' : `\`${measure.denominator}\``);
      expect(cells[5], measure.id).toBe(measure.provenance);
      expect(cells[6], measure.id).toBe(measure.availability);
      expect(cells[7], measure.id).toBe(measure.freshness);
      expect(cells[8], measure.id).toBe(measure.coverage);
    }
  });

  it('is served as a view with the same measures', async () => {
    const { service } = await setup();
    const view = service.dictionary();
    expect(view.measures.map((m) => m.id)).toEqual(USAGE_MEASURES.map((m) => m.id));
    expect(view.percentiles).toEqual([
      { percentile: 0.5, minSampleSize: 10 },
      { percentile: 0.95, minSampleSize: 100 },
      { percentile: 0.99, minSampleSize: 500 },
    ]);
  });
});

describe('usage rollups', () => {
  it('counts attempts, executions and outcomes, approvals and skill changes from the audit records', async () => {
    const { db, service } = await setup();
    await insert(db, [
      call('echo', 'success', { durationMs: 10 }),
      call('echo', 'success', { durationMs: 20 }),
      call('echo', 'success', { durationMs: 30, via: 'direct', alias: 'upstream__echo' }),
      call('fails', 'error', { upstreamError: true, durationMs: 5 }),
      call('fails', 'error', { upstreamError: true, durationMs: 6, via: 'direct' }),
      call('slow', 'error', { code: 'timeout', outcomeUnknown: true, durationMs: 9000 }),
      call('slow', 'error', { code: 'upstream_error', durationMs: 40 }),
      call('write', 'denied', { reason: 'policy_denied' }),
      { outcome: 'denied', detail: { reason: 'server_not_found' } },
      call('write', 'approval_required', { reason: 'risky' }),
      { action: 'gateway.approval.decide', outcome: 'success', detail: { decision: 'approved' } },
      { action: 'gateway.approval.decide', outcome: 'success', detail: { decision: 'denied' } },
      { action: 'gateway.approval.decide', outcome: 'denied', detail: { decision: 'approved', reason: 'not_found' } },
      { action: 'gateway.approval.consume', outcome: 'success' },
      { action: 'gateway.skill.install', outcome: 'success' },
      { action: 'gateway.connection.test', outcome: 'error', detail: { code: 'unreachable' } },
      // Outside the window, and a malformed detail inside it: neither breaks the read.
      call('echo', 'success', { durationMs: 1 }, { at: NOW - 5 * DAY }),
      { outcome: 'success', detail: '{not json' },
    ]);
    const report = UsageReport.parse(await service.report('user-1', { since: SINCE, until: UNTIL }));
    expect(value(report, 'tools.invoke.attempted')).toBe(11);
    expect(value(report, 'tools.invoke.attempted.direct')).toBe(2);
    expect(value(report, 'tools.invoke.attempted.meta')).toBe(9);
    expect(value(report, 'tools.invoke.succeeded')).toBe(4);
    expect(value(report, 'tools.invoke.tool_error')).toBe(2);
    expect(value(report, 'tools.invoke.failed')).toBe(2);
    expect(value(report, 'tools.invoke.outcome_unknown')).toBe(1);
    expect(value(report, 'tools.invoke.executed')).toBe(8);
    expect(value(report, 'tools.invoke.denied')).toBe(2);
    expect(value(report, 'tools.invoke.approval_required')).toBe(1);
    expect(value(report, 'tools.invoke.success_rate')).toBe(0.5);
    expect(fig(report, 'tools.invoke.success_rate').denominator).toBe('tools.invoke.executed');
    expect(value(report, 'approvals.approved')).toBe(1);
    expect(value(report, 'approvals.denied')).toBe(1);
    expect(value(report, 'approvals.executed')).toBe(1);
    expect(value(report, 'skills.library_changes')).toBe(1);
    expect(value(report, 'audit.errors')).toBe(5);
    expect(value(report, 'audit.denials')).toBe(3);
    expect(fig(report, 'tools.invoke.attempted')).toMatchObject({
      unit: 'count',
      availability: 'measured',
      provenance: 'audit_events',
      freshness: 'live',
      coverage: { complete: true, reasons: [] },
    });
    expect(report.daily).toEqual([
      { day: '2026-12-06', attempted: 11, succeeded: 4, toolError: 2, failed: 2, denied: 2 },
    ]);
    const echo = report.tools.items.find((row) => row.tool === 'echo');
    expect(echo).toEqual({
      connectionId: 'conn-1',
      tool: 'echo',
      attempted: 3,
      direct: 1,
      succeeded: 3,
      toolError: 0,
      failed: 0,
      denied: 0,
      approvalRequired: 0,
    });
    expect(report.errorCodes.items).toContainEqual({ errorCode: 'tool_error', errors: 2, denials: 0 });
    expect(report.errorCodes.items).toContainEqual({ errorCode: 'timeout', errors: 1, denials: 0 });
    expect(report.errorCodes.other).toBeNull();
  });

  it('keeps unavailable apart from zero and never reports a cost', async () => {
    const { service } = await setup();
    const report = await service.report('user-1', { since: SINCE, until: UNTIL });
    for (const measure of [
      'requests.total',
      'tasks.accepted',
      'cache.hits',
      'cost.attributed',
      'cost.per_accepted_task',
      'overhead.instrumentation_ms',
      'overhead.otlp_export',
      'tokens.input',
      'tokens.reasoning',
      'routing.decisions',
      'routing.fallbacks',
    ]) {
      expect(fig(report, measure)).toMatchObject({
        value: null,
        availability: 'unavailable',
        provenance: 'none',
        freshness: 'not_applicable',
        coverage: { complete: false, reasons: ['not_recorded'] },
      });
    }
    // Local traces and MCP Events off: unavailable, not zero.
    expect(fig(report, 'requests.stored_traces')).toMatchObject({
      value: null,
      coverage: { reasons: ['feature_off'] },
    });
    expect(fig(report, 'events.deliveries.delivered')).toMatchObject({
      value: null,
      coverage: { reasons: ['feature_off'] },
    });
    // Nothing executed: a rate has no denominator, so it is null; counts are a measured 0.
    expect(value(report, 'tools.invoke.success_rate')).toBeNull();
    expect(fig(report, 'tools.invoke.attempted')).toMatchObject({ value: 0, availability: 'measured' });
    expect(report.cost).toEqual(
      expect.objectContaining({ status: 'unknown', amount: null, currency: null, basis: null, lines: [] }),
    );
    expect(report.cost.providerUsage.status).toBe('unknown');
    // No rate card: no estimate, and it says so.
    expect(fig(report, 'cost.infrastructure_estimate')).toMatchObject({
      value: null,
      availability: 'unavailable',
      coverage: { complete: false, reasons: ['not_configured'] },
    });
    expect(fig(report, 'overhead.stored_trace_bytes')).toMatchObject({
      value: null,
      coverage: { reasons: ['feature_off'] },
    });
    expect(report.partialReasons).toContain('feature_off');

    const { service: on } = await setup({ eventsEnabled: true, localTraces: true });
    const enabled = await on.report('user-1', { since: SINCE, until: UNTIL });
    expect(fig(enabled, 'events.deliveries.delivered')).toMatchObject({ value: 0, availability: 'measured' });
    expect(fig(enabled, 'requests.stored_traces')).toMatchObject({
      value: 0,
      availability: 'sampled',
      freshness: 'after_response',
      coverage: { complete: false, reasons: ['sampled'] },
    });
  });

  it('gives a percentile only when the sample supports it', async () => {
    const { db, service } = await setup();
    await insert(
      db,
      Array.from({ length: 9 }, (_, i) => call('echo', 'success', { durationMs: i + 1 })),
    );
    let report = await service.report('user-1', { since: SINCE, until: UNTIL });
    expect(fig(report, 'tools.invoke.upstream_ms.p50')).toMatchObject({
      value: null,
      sampleSize: 9,
      coverage: { reasons: ['insufficient_sample'] },
    });
    await insert(
      db,
      Array.from({ length: 111 }, (_, i) => call('echo', 'success', { durationMs: i + 10 })),
    );
    report = await service.report('user-1', { since: SINCE, until: UNTIL });
    // 120 durations: 1..9 and 10..120. Nearest rank: p50 is the 60th, p95 the 114th.
    expect(fig(report, 'tools.invoke.upstream_ms.p50')).toMatchObject({ value: 60, sampleSize: 120, unit: 'ms' });
    expect(fig(report, 'tools.invoke.upstream_ms.p95')).toMatchObject({ value: 114, sampleSize: 120 });
    expect(fig(report, 'tools.invoke.upstream_ms.p99')).toMatchObject({
      value: null,
      coverage: { reasons: ['insufficient_sample'] },
    });
  });

  it('counts jobs, artifacts, deliveries and sampled traces of the owner only', async () => {
    const { db, service } = await setup({ eventsEnabled: true, localTraces: true });
    const at = NOW - HOUR;
    for (const [id, owner, status] of [
      ['j1', 'user-1', 'completed'],
      ['j2', 'user-1', 'failed'],
      ['j3', 'user-2', 'failed'],
    ] as const) {
      await db
        .prepare(
          `INSERT INTO jobs (id, owner, client_id, required_scope, kind, params, request_digest, origin, status, poll_interval_ms, created_at, updated_at, expires_at)
           VALUES (?, ?, 'c', 'mcp:invoke', 'tool_call', '{}', 'd', 'task', ?, 1000, ?, ?, ?)`,
        )
        .bind(id, owner, status, at, at, NOW + DAY)
        .run();
    }
    for (const [id, owner, size] of [
      ['f1', 'user-1', 1000],
      ['f2', 'user-1', 24],
      ['f3', 'user-2', 99999],
    ] as const) {
      await db
        .prepare(
          `INSERT INTO artifacts (id, owner, client_id, mime_type, size, origin, status, sealed_meta, ttl_ms, created_at, updated_at, expires_at)
           VALUES (?, ?, 'c', 'text/plain', ?, 'upload', 'ready', 'x', 1000, ?, ?, ?)`,
        )
        .bind(id, owner, size, at, at, NOW + DAY)
        .run();
    }
    const span = (method: string, tool?: string) =>
      JSON.stringify([
        { i: 'r', n: 'POST /mcp', a: { 'mcp.method.name': method, ...(tool ? { 'gen_ai.tool.name': tool } : {}) } },
      ]);
    const traces: [string, string, string][] = [
      ['s1', 'user-1', span('tools/call', 'mcp_search_tools')],
      ['s2', 'user-1', span('tools/call', 'mcp_get_tool')],
      ['s3', 'user-1', span('tools/list')],
      ['s4', 'user-1', 'not json'],
      ['s5', 'user-2', span('tools/call', 'mcp_search_tools')],
    ];
    for (const [id, owner, spans] of traces) {
      await db
        .prepare(
          `INSERT INTO trace_summaries (owner, span_id, trace_id, name, started_at, duration_ms, status, outcome, error, kept,
             priority, invocation_id, connection_ids, span_count, dropped_spans, partial, upstream_ms, wait_ms, overhead_ms,
             stored_at, spans)
           VALUES (?, ?, 't', 'POST /mcp', ?, 5, 'ok', 'success', 0, 'sample', 0, NULL, '[]', 1, 0, 0, 0, 0, 5, ?, ?)`,
        )
        .bind(owner, id, at, at, spans)
        .run();
    }
    const report = await service.report('user-1', { since: SINCE, until: UNTIL });
    expect(value(report, 'jobs.created')).toBe(2);
    expect(value(report, 'jobs.completed')).toBe(1);
    expect(value(report, 'jobs.failed')).toBe(1);
    expect(value(report, 'jobs.cancelled')).toBe(0);
    expect(fig(report, 'jobs.created').coverage.reasons).toEqual(['expires']);
    expect(value(report, 'artifacts.created')).toBe(2);
    expect(fig(report, 'artifacts.bytes')).toMatchObject({ value: 1024, unit: 'bytes' });
    expect(value(report, 'requests.stored_traces')).toBe(4);
    expect(value(report, 'tools.search.stored_traces')).toBe(1);
    expect(value(report, 'tools.inspect.stored_traces')).toBe(1);
    // Storage overhead: the byte length of the owner's stored span lists, never another owner's.
    const ownBytes = traces
      .filter(([, owner]) => owner === 'user-1')
      .reduce((sum, [, , spans]) => sum + new TextEncoder().encode(spans).length, 0);
    expect(fig(report, 'overhead.stored_trace_bytes')).toMatchObject({
      value: ownBytes,
      unit: 'bytes',
      availability: 'measured',
      freshness: 'after_response',
      coverage: { complete: false, reasons: ['expires'] },
    });
  });

  it('counts only traces inside the trace retention, even before the next write deletes the rest', async () => {
    const { db, service } = await setup({ localTraces: true, traceRetentionDays: 1 });
    for (const [id, at] of [
      ['kept', NOW - HOUR],
      ['expired', NOW - DAY - HOUR],
    ] as const) {
      await db
        .prepare(
          `INSERT INTO trace_summaries (owner, span_id, trace_id, name, started_at, duration_ms, status, outcome, error, kept,
             priority, invocation_id, connection_ids, span_count, dropped_spans, partial, upstream_ms, wait_ms, overhead_ms,
             stored_at, spans)
           VALUES ('user-1', ?, 't', 'POST /mcp', ?, 5, 'ok', 'success', 0, 'sample', 0, NULL, '[]', 1, 0, 0, 0, 0, 5, ?, '[]')`,
        )
        .bind(id, at, at)
        .run();
    }
    const report = await service.report('user-1', { since: SINCE, until: UNTIL });
    expect(value(report, 'requests.stored_traces')).toBe(1);
    expect(fig(report, 'overhead.stored_trace_bytes')).toMatchObject({ value: 2 });
  });

  it('counts every audit record of the owner as audit overhead', async () => {
    const { db, service } = await setup();
    await insert(db, [
      call('echo', 'success'),
      { action: 'gateway.connection.test', outcome: 'error', detail: { code: 'unreachable' } },
      { action: 'gateway.policy.create', outcome: 'success' },
      { subject: 'user-2', outcome: 'success' },
      call('echo', 'success', {}, { at: NOW - 5 * DAY }),
    ]);
    const report = await service.report('user-1', { since: SINCE, until: UNTIL });
    expect(fig(report, 'overhead.audit_records')).toMatchObject({ value: 3, availability: 'measured' });
  });
});

describe('usage cost attribution', () => {
  it('estimates infrastructure cost from the rate card and the measured figures, labelled with its version', async () => {
    const { db, service } = await setup({ rateCard: RATE_CARD, eventsEnabled: true });
    await insert(db, [
      call('echo', 'success', { durationMs: 10 }),
      call('echo', 'error', { upstreamError: true, durationMs: 10 }),
      call('echo', 'denied', { reason: 'policy_denied' }),
    ]);
    await db
      .prepare(
        `INSERT INTO artifacts (id, owner, client_id, mime_type, size, origin, status, sealed_meta, ttl_ms, created_at, updated_at, expires_at)
         VALUES ('f1', 'user-1', 'c', 'text/plain', 2000, 'upload', 'ready', 'x', 1000, ?, ?, ?)`,
      )
      .bind(NOW - HOUR, NOW - HOUR, NOW + DAY)
      .run();
    const report = UsageReport.parse(await service.report('user-1', { since: SINCE, until: UNTIL }));
    expect(report.cost).toMatchObject({
      status: 'estimate',
      currency: 'USD',
      basis: 'estimate',
      rateVersion: '2026-12',
      // Artifacts expire, so the estimate is a lower bound.
      complete: false,
      providerUsage: { status: 'unknown' },
    });
    // Two executed calls (the denied one never ran), 2000 bytes, no delivery.
    expect(report.cost.lines).toEqual([
      { measure: 'tools.invoke.executed', quantity: 2, unitRate: 0.001, amount: 0.002 },
      { measure: 'artifacts.bytes', quantity: 2000, unitRate: 0.000001, amount: 0.002 },
      { measure: 'events.deliveries.delivered', quantity: 0, unitRate: 0.5, amount: 0 },
    ]);
    expect(report.cost.amount).toBe(0.004);
    expect(fig(report, 'cost.infrastructure_estimate')).toMatchObject({
      value: 0.004,
      unit: 'currency',
      availability: 'estimated',
      provenance: 'rate_card',
      coverage: { complete: false, reasons: ['expires'] },
    });
    // Provider cost is never part of it, and the attributed (billed) cost stays unknown.
    expect(value(report, 'cost.attributed')).toBeNull();
  });

  it('keeps cost unknown, not zero, when nothing the rate card prices is measured', async () => {
    const card: UsageRateCard = {
      currency: 'EUR',
      version: 'v1',
      rates: [{ measure: 'events.deliveries.delivered', unitRate: 1 }],
    };
    const { service } = await setup({ rateCard: card, eventsEnabled: false });
    const report = await service.report('user-1', { since: SINCE, until: UNTIL });
    expect(report.cost).toMatchObject({
      status: 'unknown',
      amount: null,
      currency: null,
      basis: null,
      rateVersion: null,
    });
    expect(report.cost.lines).toEqual([
      { measure: 'events.deliveries.delivered', quantity: null, unitRate: 1, amount: null },
    ]);
    expect(fig(report, 'cost.infrastructure_estimate')).toMatchObject({
      value: null,
      availability: 'unavailable',
      coverage: { reasons: ['feature_off'] },
    });
  });
});

describe('usage isolation and caps', () => {
  it("names the owner's connection on every tool row, in the report and in the drilldown", async () => {
    const { db, service } = await setup();
    const connection = (id: string, owner: string, name: string) =>
      db
        .prepare(
          `INSERT INTO upstream_connections (id, owner, name, url, auth_type, status, enabled, created_at, updated_at)
           VALUES (?, ?, ?, 'https://up.test/mcp', 'none', 'connected', 1, 1, 1)`,
        )
        .bind(id, owner, name)
        .run();
    await connection('conn-1', 'user-1', 'github');
    // Another owner's connection never lends its name.
    await connection('conn-2', 'user-2', 'theirs');
    await insert(db, [call('echo', 'success'), call('other', 'success', { connectionId: 'conn-2' })]);
    const window = { since: SINCE, until: UNTIL };
    for (const items of [
      (await service.report('user-1', window)).tools.items,
      (await service.tools('user-1', window)).items,
    ]) {
      expect(items.find((row) => row.tool === 'echo')?.connectionName).toBe('github');
      expect(items.find((row) => row.tool === 'other')).not.toHaveProperty('connectionName');
    }
  });

  it('names a shared connection by its share, only while the caller is in the workspace', async () => {
    const { db, service } = await setup();
    await db
      .prepare(
        `INSERT INTO api_workspace_shares (id, workspace_id, owner, connection_id, name, limits, created_at, updated_at)
         VALUES ('s1', 'w1', 'user-2', 'conn-1', 'billing', '{}', 1, 1)`,
      )
      .run();
    await insert(db, [call('echo', 'success')]);
    const window = { since: SINCE, until: UNTIL };
    const name = async () => [
      (await service.report('user-1', window)).tools.items[0]?.connectionName,
      (await service.tools('user-1', window)).items[0]?.connectionName,
    ];
    expect(await name()).toEqual([undefined, undefined]);
    await db
      .prepare(
        `INSERT INTO api_workspace_members (workspace_id, subject, roles, added_by, created_at, updated_at)
         VALUES ('w1', 'user-1', '["caller"]', 'user-2', 1, 1)`,
      )
      .run();
    expect(await name()).toEqual(['billing', 'billing']);
  });

  it('never mixes another owner into figures, breakdowns or comparisons', async () => {
    const { db, service } = await setup();
    await insert(db, [
      call('mine', 'success', { durationMs: 3 }),
      ...Array.from({ length: 30 }, (_, i) =>
        call(`theirs-${i}`, 'error', { code: `their_code_${i}` }, { subject: 'user-2' }),
      ),
      call('theirs-old', 'success', {}, { subject: 'user-2', at: NOW - 3 * DAY }),
    ]);
    const report = await service.report('user-1', { since: SINCE, until: UNTIL, compare: 'previous' });
    expect(value(report, 'tools.invoke.attempted')).toBe(1);
    expect(report.tools.items.map((row) => row.tool)).toEqual(['mine']);
    expect(report.tools.distinctTools).toBe(1);
    expect(report.errorCodes.items).toEqual([]);
    expect(report.comparison?.changes.find((c) => c.measure === 'tools.invoke.attempted')).toEqual({
      measure: 'tools.invoke.attempted',
      current: 1,
      previous: 0,
      delta: 1,
    });
    expect(JSON.stringify(report)).not.toContain('their');
    const page = await service.tools('user-1', { since: SINCE, until: UNTIL });
    expect(page.items.map((row) => row.tool)).toEqual(['mine']);
    const empty = await service.report('user-3', { since: SINCE, until: UNTIL });
    expect(value(empty, 'audit.errors')).toBe(0);
  });

  it('caps tools and error codes and folds the rest into other', async () => {
    const { db, service } = await setup();
    const rows: Row[] = [];
    for (let t = 0; t < 25; t++) {
      // Tool t has 30 - t attempts, so the ranking is deterministic.
      for (let k = 0; k < 30 - t; k++)
        rows.push(call(`tool-${String(t).padStart(2, '0')}`, 'success', { durationMs: 1 }));
    }
    for (let c = 0; c < 23; c++) rows.push(call('broken', 'error', { code: `code_${c}` }));
    await insert(db, rows);
    const report = await service.report('user-1', { since: SINCE, until: UNTIL });
    expect(report.tools.items).toHaveLength(USAGE_TOP_TOOLS);
    expect(report.tools.distinctTools).toBe(26);
    const listed = report.tools.items.reduce((sum, row) => sum + row.attempted, 0);
    expect(report.tools.other?.attempted).toBe((value(report, 'tools.invoke.attempted') ?? 0) - listed);
    expect(report.errorCodes.items).toHaveLength(USAGE_TOP_ERROR_CODES);
    expect(report.errorCodes.other).toEqual({ errors: 3, denials: 0 });
    expect(report.partialReasons).toContain('capped');
  });

  it('pages the tool drilldown with sealed, owner-bound cursors and stops at the cap', async () => {
    const { db, service } = await setup();
    const rows: Row[] = [];
    for (let t = 0; t < MAX_USAGE_DRILLDOWN_TOOLS + 10; t++) {
      rows.push(call(`t${String(t).padStart(3, '0')}`, 'success', t % 2 === 0 ? { via: 'direct' } : {}));
    }
    await insert(db, rows);
    const first = UsageToolPage.parse(await service.tools('user-1', { since: SINCE, until: UNTIL, limit: 100 }));
    expect(first.items).toHaveLength(100);
    expect(first.partialReasons).toEqual(['capped']);
    const cursor = first.nextCursor ?? '';
    expect(cursor).not.toBe('');
    const second = await service.tools('user-1', { cursor, limit: 100 });
    expect(second.items).toHaveLength(100);
    expect(second.items[0]?.tool).not.toBe(first.items[0]?.tool);
    expect(second.nextCursor).toBeNull();
    expect(new Set([...first.items, ...second.items].map((row) => row.tool)).size).toBe(MAX_USAGE_DRILLDOWN_TOOLS);

    expect(await errorOf(service.tools('user-2', { cursor }))).toBe('invalid_cursor');
    expect(await errorOf(service.tools('user-1', { cursor, via: 'direct' }))).toBe('invalid_cursor');
    expect(await errorOf(service.tools('user-1', { cursor, until: new Date(NOW - HOUR).toISOString() }))).toBe(
      'invalid_cursor',
    );
    expect(await errorOf(service.tools('user-1', { cursor: `${cursor.slice(0, -2)}AA` }))).toBe('invalid_cursor');
    // Repeating the filters exactly is fine.
    expect((await service.tools('user-1', { cursor, since: SINCE, until: UNTIL, limit: 100 })).items).toHaveLength(100);

    const direct = await service.tools('user-1', { since: SINCE, until: UNTIL, via: 'direct', limit: 100 });
    expect(direct.items.every((row) => row.direct === row.attempted)).toBe(true);
  });

  it('bounds windows and flags retention', async () => {
    const { service } = await setup({ retentionDays: 30, diagnosticRetentionDays: 7 });
    expect(
      await errorOf(service.report('user-1', { since: new Date(NOW - 32 * DAY).toISOString(), until: UNTIL })),
    ).toBe('invalid_request');
    expect(await errorOf(service.report('user-1', { since: UNTIL, until: SINCE }))).toBe('invalid_request');
    const future = await service.report('user-1', { until: new Date(NOW + DAY).toISOString() });
    expect(future.window).toEqual({ since: new Date(NOW - 7 * DAY).toISOString(), until: UNTIL });
    const old = await service.report('user-1', {
      since: new Date(NOW - 31 * DAY).toISOString(),
      until: UNTIL,
      compare: 'previous',
    });
    expect(old.partialReasons).toContain('retention');
    expect(fig(old, 'tools.invoke.attempted').coverage).toEqual({ complete: false, reasons: ['retention'] });
    expect(old.comparison?.partial).toBe(true);
    // Errors include diagnostic rows, which are kept 7 days.
    const week = await service.report('user-1', { since: new Date(NOW - 8 * DAY).toISOString(), until: UNTIL });
    expect(fig(week, 'audit.errors').coverage.reasons).toEqual(['retention']);
    expect(fig(week, 'tools.invoke.attempted').coverage.reasons).toEqual([]);
  });

  it('answers the figures, top tools and daily counts of one pass exactly as their own reads would', async () => {
    const { db, service } = await setup();
    const rows: Row[] = [];
    for (let d = 0; d < 4; d++) {
      const at = NOW - d * DAY - HOUR;
      for (let t = 0; t < 14 + d; t++) {
        rows.push(call(`tool-${t}`, 'success', { durationMs: t, ...(t % 3 === 0 ? { via: 'direct' } : {}) }, { at }));
        if (t % 4 === 0) rows.push(call(`tool-${t}`, 'error', { upstreamError: true }, { at }));
        if (t % 5 === 0) rows.push(call(`tool-${t}`, 'error', { code: 'timeout', outcomeUnknown: true }, { at }));
      }
      rows.push(call('write', 'denied', {}, { at }), call('write', 'approval_required', {}, { at }));
      rows.push({ action: 'gateway.approval.decide', outcome: 'success', detail: { decision: 'approved' }, at });
      rows.push({ action: 'gateway.approval.consume', outcome: 'success', at });
      rows.push({ action: 'gateway.skill.install', outcome: 'success', at });
      rows.push({ outcome: 'success', detail: '{not json', at });
    }
    await insert(db, rows);
    const recent = { since: new Date(NOW - 2 * DAY).toISOString(), until: UNTIL };
    const earlier = { since: new Date(NOW - 4 * DAY).toISOString(), until: recent.since };
    const report = await service.report('user-1', { ...recent, compare: 'previous' });
    const before = await service.report('user-1', earlier);
    // The comparison reads the earlier window with the separate summary statement.
    for (const change of report.comparison?.changes ?? []) {
      expect(value(before, change.measure), change.measure).toBe(change.previous);
      expect(value(report, change.measure), change.measure).toBe(change.current);
    }
    // The drilldown reads the ranking with its own statement.
    const page = await service.tools('user-1', { ...recent, limit: USAGE_TOP_TOOLS });
    expect(report.tools.items).toEqual(page.items);
    expect(report.tools.distinctTools).toBe(17);
    expect(report.daily.map((row) => row.day)).toEqual(['2026-12-05', '2026-12-06']);
    expect(report.daily.reduce((sum, row) => sum + row.attempted, 0)).toBe(value(report, 'tools.invoke.attempted'));
  });

  it('reads at most eight statements for a report and one for a drilldown page', async () => {
    const { db, serviceOn } = await setup({ eventsEnabled: true, localTraces: true });
    await insert(db, [call('echo', 'success', { durationMs: 1 })]);
    const { db: counted, counter } = counting(db);
    const service = serviceOn(counted);
    await service.report('user-1', { since: SINCE, until: UNTIL, compare: 'previous' });
    expect(counter.n).toBeLessThanOrEqual(8);
    counter.n = 0;
    await service.tools('user-1', { since: SINCE, until: UNTIL });
    expect(counter.n).toBe(1);
    counter.n = 0;
    service.dictionary();
    service.controls();
    expect(counter.n).toBe(0);
  });
});

describe('usage report indexes', () => {
  it('range-scans the owner jobs and deliveries of a window through owner-first indexes', async () => {
    const { db } = await setup();
    const plan = async (sql: string, ...values: (string | number)[]) =>
      (
        await db
          .prepare(`EXPLAIN QUERY PLAN ${sql}`)
          .bind(...values)
          .all<{ detail: string }>()
      ).results
        .map((row) => row.detail)
        .join('\n');
    expect(
      await plan(
        'SELECT status, COUNT(*) AS n FROM jobs WHERE owner = ? AND created_at >= ? AND created_at < ? GROUP BY status',
        'user-1',
        0,
        NOW,
      ),
    ).toContain('jobs_owner_created_at (owner=? AND created_at>? AND created_at<?)');
    expect(
      await plan(
        `SELECT d.status, COUNT(*) AS n
           FROM event_subscriptions s JOIN event_deliveries d ON d.subscription_id = s.id
          WHERE s.owner = ? AND d.owner = ? AND d.updated_at >= ? AND d.updated_at < ?
          GROUP BY d.status`,
        'user-1',
        'user-1',
        0,
        NOW,
      ),
    ).toContain('event_deliveries_owner_updated_at (owner=? AND updated_at>? AND updated_at<?)');
  });
});

describe('usage report charge', () => {
  it('costs units per started week of the window and of the comparison', () => {
    const window = (days: number, compare?: 'previous') => ({
      since: new Date(NOW - days * DAY).toISOString(),
      until: UNTIL,
      ...(compare ? { compare } : {}),
    });
    expect(usageReportUnits({}, NOW)).toBe(USAGE_REPORT_UNITS_PER_WEEK);
    expect(usageReportUnits(window(1), NOW)).toBe(USAGE_REPORT_UNITS_PER_WEEK);
    expect(usageReportUnits(window(8), NOW)).toBe(2 * USAGE_REPORT_UNITS_PER_WEEK);
    expect(usageReportUnits(window(31), NOW)).toBe(5 * USAGE_REPORT_UNITS_PER_WEEK);
    expect(usageReportUnits(window(31, 'previous'), NOW)).toBe(5 * USAGE_REPORT_UNITS_PER_WEEK + 5);
    // A window the report refuses costs one unit, like any refused query.
    expect(usageReportUnits(window(40), NOW)).toBe(1);
    expect(usageReportUnits({ since: 'not a date' }, NOW)).toBe(1);
  });
});

describe('usage export', () => {
  it('scrubs seeded secrets from names and codes in the report and both exports', async () => {
    const { db, service } = await setup();
    await insert(db, [
      call(`lookup ${SECRETS.jwt}`, 'success'),
      call(`gh ${SECRETS.github}`, 'success'),
      call(`auth ${SECRETS.bearer}`, 'success'),
      call(`mail ${SECRETS.email}`, 'error', { code: `failed for ${SECRETS.email}` }),
      call('=HYPERLINK("http://x")', 'success'),
      call('sum', 'success', { connectionId: '=SUM(A1:A9)' }),
    ]);
    const report = await service.report('user-1', { since: SINCE, until: UNTIL });
    const csv = await service.exportReport('user-1', { since: SINCE, until: UNTIL, format: 'csv' });
    const json = await service.exportReport('user-1', { since: SINCE, until: UNTIL, format: 'json' });
    for (const text of [JSON.stringify(report), csv.content, json.content]) {
      for (const secret of Object.values(SECRETS)) expect(text).not.toContain(secret);
      expect(text).toContain('[redacted]');
    }
    expect(csv).toMatchObject({ format: 'csv', mediaType: 'text/csv', filename: 'usage-2026-12-04-2026-12-06.csv' });
    expect(json).toMatchObject({ format: 'json', mediaType: 'application/json' });
    expect(UsageReport.parse(JSON.parse(json.content)).figures.length).toBe(report.figures.length);
    const lines = csv.content.trimEnd().split('\r\n');
    expect(lines[0]).toBe('section,measure,key,value,unit,availability,provenance,freshness,coverage');
    // A key that would start a formula is guarded with an apostrophe; one inside a key is inert.
    expect(lines).toContain("tool,tools.attempted,'=SUM(A1:A9)/sum,1,count,measured,audit_events,live,");
    expect(lines.some((line) => line.includes('conn-1/=HYPERLINK(＂http://x＂)'))).toBe(true);
    expect(lines.some((line) => /^[^,]*,[^,]*,[=+@-]/.test(line))).toBe(false);
    expect(lines).toContain('figure,cost.attributed,,,currency,unavailable,none,not_applicable,not_recorded');
    // The first export's cost row stays, beside the provider row that replaced it.
    expect(lines).toContain('cost,cost.attributed,unknown,,currency,unavailable,none,not_applicable,not_recorded');
    expect(lines).toContain('cost,cost.provider,unknown,,currency,unavailable,none,not_applicable,not_recorded');
  });

  it('guards and quotes CSV cells', () => {
    expect(csvCell('=1+1')).toBe("'=1+1");
    expect(csvCell('-2')).toBe("'-2");
    expect(csvCell('@x')).toBe("'@x");
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell(-2)).toBe('-2');
    expect(csvCell(null)).toBe('');
    expect(csvCell(Number.NaN)).toBe('');
  });
});

describe('telemetry controls', () => {
  it('reports local diagnostics, OTLP per signal and product analytics off and absent, with no volume', async () => {
    const { service } = await setup({ retentionDays: 90, diagnosticRetentionDays: 7 });
    const controls = TelemetryControls.parse(service.controls());
    expect(controls.localDiagnostics).toMatchObject({
      enabled: true,
      auditRetentionDays: 90,
      diagnosticRetentionDays: 7,
    });
    expect(controls.productAnalytics).toMatchObject({
      enabled: false,
      optedIn: false,
      receiver: null,
      outboundCalls: false,
      configurable: true,
      setting: 'PRODUCT_ANALYTICS_OPT_IN',
      reason: 'not_opted_in',
    });
    expect(controls.localDiagnostics.settings).toEqual([
      { name: 'AUDIT_RETENTION_DAYS', value: 90, default: 90, min: 1, max: 3650 },
    ]);
    expect(controls.costAttribution).toEqual({ setting: 'USAGE_RATE_CARD', rateCard: null, providerUsage: 'unknown' });
    expect(controls.otlpExport).toMatchObject({ enabled: false });
    expect(controls.otlpExport.traces.exporting).toBe(false);
    expect(controls.changes.api).toBeNull();
    const text = JSON.stringify(controls);
    for (const key of ['stored', 'sampledOut', 'skipped', 'sent', 'queued']) expect(text).not.toContain(`"${key}"`);
  });

  it('reports an opted-in deployment as sending nothing, with an aggregate-only preview and the rate card', async () => {
    const config = parseConfig(
      {
        MCP_RESOURCE_URL: 'https://mcp.example.com/mcp',
        OAUTH_ISSUER: 'https://auth.example.com',
        MODULES: 'gateway',
        PRODUCT_ANALYTICS_OPT_IN: 'true',
        OBSERVABILITY_ENABLED: 'true',
      },
      { version: '1.4.0' },
    );
    const { service } = await setup({
      rateCard: RATE_CARD,
      productAnalytics: () => ({ ...productAnalyticsState(config), preview: productAnalyticsPreview(config, NOW) }),
    });
    const controls = TelemetryControls.parse(service.controls());
    expect(controls.productAnalytics).toMatchObject({
      enabled: false,
      optedIn: true,
      receiver: null,
      outboundCalls: false,
      reason: 'no_receiver',
    });
    expect(controls.productAnalytics.preview).toEqual({
      schema: 'product-analytics/v1',
      week: '2026-11-30',
      gatewayVersion: '1.4.0',
      features: {
        observability: true,
        console: false,
        mcpApps: false,
        mcpEvents: false,
        mcpTasks: false,
        artifacts: false,
        skillLibrary: false,
        otlpExport: false,
      },
      volume: { toolCalls: null, connections: null, activeOwners: null },
    });
    expect(controls.costAttribution.rateCard).toEqual({
      currency: 'USD',
      version: '2026-12',
      rates: RATE_CARD.rates.map((rate) => ({ ...rate })),
    });
  });
});
