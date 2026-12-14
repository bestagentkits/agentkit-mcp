import { describe, expect, it } from 'vitest';
import { scrubAuditText } from '../../src/audit/audit.js';
import { sealedUsageCursorCodec } from '../../src/observability/cursor.js';
import { detailFieldSql, ERROR_CODE_SQL, neutralizeText } from '../../src/observability/envelope.js';
import { minSampleFor, USAGE_PERCENTILES } from '../../src/observability/usage-dictionary.js';
import { createUsageService } from '../../src/observability/usage-query.js';
import { USAGE_TOP_ERROR_CODES, USAGE_TOP_TOOLS, type UsageReport } from '../../src/observability/usage-views.js';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import { ensureSchema, type SqlDatabase } from '../../src/store/sql.js';
import { createCredentialVault, parseKeyring } from '../../src/upstream/credential-vault.js';
import { KEYRING } from '../gateway/gateway-harness.js';

/**
 * The usage report reads the summary, daily counts, top tools, top error codes and latency
 * percentiles of a window in one statement over pre-grouped audit records. This proves every one of
 * those answers equal to the straightforward reads it replaced, written out here as the reference:
 * one grouped read per answer, and a percentile over every executed call numbered in order. The
 * records are seeded at random from a deterministic generator, with malformed and oddly typed
 * details, records of other owners and records on both window bounds.
 */

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 6, 12, 0, 0);
const INVOKE = 'gateway.tool.invoke';

const flag = (path: string) =>
  `CASE WHEN json_valid(detail) THEN CASE WHEN json_type(detail, '${path}') = 'true' THEN 1 ELSE 0 END ELSE 0 END`;
const DIRECT = `CASE WHEN ${detailFieldSql('$.via')} = 'direct' THEN 1 ELSE 0 END`;
const WINDOW = 'subject = ? AND at >= ? AND at < ?';

interface Summary {
  attempted: number;
  direct: number;
  succeeded: number;
  toolError: number;
  failed: number;
  unknown: number;
  denied: number;
  approvalRequired: number;
  approved: number;
  approvalsDenied: number;
  approvalsExecuted: number;
  skillChanges: number;
  errors: number;
  denials: number;
  records: number;
}

/** The figure each summary count is reported as. */
const SUMMARY_MEASURES: [keyof Summary, string][] = [
  ['attempted', 'tools.invoke.attempted'],
  ['direct', 'tools.invoke.attempted.direct'],
  ['succeeded', 'tools.invoke.succeeded'],
  ['toolError', 'tools.invoke.tool_error'],
  ['failed', 'tools.invoke.failed'],
  ['unknown', 'tools.invoke.outcome_unknown'],
  ['denied', 'tools.invoke.denied'],
  ['approvalRequired', 'tools.invoke.approval_required'],
  ['approved', 'approvals.approved'],
  ['approvalsDenied', 'approvals.denied'],
  ['approvalsExecuted', 'approvals.executed'],
  ['skillChanges', 'skills.library_changes'],
  ['errors', 'audit.errors'],
  ['denials', 'audit.denials'],
  ['records', 'overhead.audit_records'],
];

/** The reference summary: the audit records grouped by every column a count reads, then counted. */
async function referenceSummary(db: SqlDatabase, owner: string, since: number, until: number): Promise<Summary> {
  const { results } = await db
    .prepare(
      `SELECT action, outcome,
              CASE WHEN action = '${INVOKE}' THEN ${DIRECT} ELSE 0 END AS direct,
              CASE WHEN action = '${INVOKE}' THEN ${flag('$.upstreamError')} ELSE 0 END AS upstream_error,
              CASE WHEN action = '${INVOKE}' THEN ${flag('$.outcomeUnknown')} ELSE 0 END AS unknown,
              CASE WHEN action = 'gateway.approval.decide' THEN ${detailFieldSql('$.decision')} END AS decision,
              COUNT(*) AS n
         FROM audit_events WHERE ${WINDOW}
        GROUP BY action, outcome, direct, upstream_error, unknown, decision`,
    )
    .bind(owner, since, until)
    .all<{
      action: string;
      outcome: string;
      direct: number;
      upstream_error: number;
      unknown: number;
      decision: unknown;
      n: number;
    }>();
  const s: Summary = {
    attempted: 0,
    direct: 0,
    succeeded: 0,
    toolError: 0,
    failed: 0,
    unknown: 0,
    denied: 0,
    approvalRequired: 0,
    approved: 0,
    approvalsDenied: 0,
    approvalsExecuted: 0,
    skillChanges: 0,
    errors: 0,
    denials: 0,
    records: 0,
  };
  for (const row of results) {
    s.records += row.n;
    if (row.outcome === 'error') s.errors += row.n;
    if (row.outcome === 'denied') s.denials += row.n;
    if (row.action === INVOKE) {
      s.attempted += row.n;
      if (row.direct === 1) s.direct += row.n;
      if (row.outcome === 'success') s.succeeded += row.n;
      else if (row.outcome === 'error' && row.upstream_error === 1) s.toolError += row.n;
      else if (row.outcome === 'error') {
        s.failed += row.n;
        if (row.unknown === 1) s.unknown += row.n;
      } else if (row.outcome === 'denied') s.denied += row.n;
      else if (row.outcome === 'approval_required') s.approvalRequired += row.n;
    } else if (row.action === 'gateway.approval.decide' && row.outcome === 'success') {
      if (row.decision === 'approved') s.approved += row.n;
      else if (row.decision === 'denied') s.approvalsDenied += row.n;
    } else if (row.action === 'gateway.approval.consume' && row.outcome === 'success') {
      s.approvalsExecuted += row.n;
    } else if (row.action.startsWith('gateway.skill.') && row.outcome === 'success') {
      s.skillChanges += row.n;
    }
  }
  return s;
}

const safeName = (value: unknown) =>
  value === null || value === undefined
    ? null
    : neutralizeText(scrubAuditText(String(value).slice(0, 512)).slice(0, 128));

/** The reference ranking: the tool calls grouped by connection and tool, most attempted first. */
async function referenceTools(db: SqlDatabase, owner: string, since: number, until: number) {
  const { results } = await db
    .prepare(
      `SELECT conn, tool, COUNT(*) AS attempted, SUM(direct) AS direct, SUM(outcome = 'success') AS succeeded,
              SUM(outcome = 'error' AND upstream_error = 1) AS tool_error,
              SUM(outcome = 'error' AND upstream_error = 0) AS failed, SUM(outcome = 'denied') AS denied,
              SUM(outcome = 'approval_required') AS approval_required, COUNT(*) OVER () AS groups
         FROM (SELECT outcome, ${detailFieldSql('$.connectionId')} AS conn, ${detailFieldSql('$.tool')} AS tool,
                      ${DIRECT} AS direct, ${flag('$.upstreamError')} AS upstream_error
                 FROM audit_events WHERE ${WINDOW} AND action = '${INVOKE}')
        GROUP BY conn, tool ORDER BY attempted DESC, conn, tool LIMIT ?`,
    )
    .bind(owner, since, until, USAGE_TOP_TOOLS)
    .all<Record<string, number> & { conn: unknown; tool: unknown }>();
  return {
    groups: results[0]?.groups ?? 0,
    items: results.map((row) => ({
      connectionId: safeName(row.conn),
      tool: safeName(row.tool),
      attempted: row.attempted,
      direct: row.direct,
      succeeded: row.succeeded,
      toolError: row.tool_error,
      failed: row.failed,
      denied: row.denied,
      approvalRequired: row.approval_required,
    })),
  };
}

/** The reference daily counts: the tool calls grouped by UTC day. */
async function referenceDaily(db: SqlDatabase, owner: string, since: number, until: number) {
  const { results } = await db
    .prepare(
      `SELECT at / ${DAY} AS d, COUNT(*) AS attempted, SUM(outcome = 'success') AS succeeded,
              SUM(outcome = 'error' AND upstream_error = 1) AS tool_error,
              SUM(outcome = 'error' AND upstream_error = 0) AS failed, SUM(outcome = 'denied') AS denied
         FROM (SELECT at, outcome, ${flag('$.upstreamError')} AS upstream_error
                 FROM audit_events WHERE ${WINDOW} AND action = '${INVOKE}')
        GROUP BY d ORDER BY d`,
    )
    .bind(owner, since, until)
    .all<Record<string, number>>();
  return results.map((row) => ({
    day: new Date((row.d ?? 0) * DAY).toISOString().slice(0, 10),
    attempted: row.attempted,
    succeeded: row.succeeded,
    toolError: row.tool_error,
    failed: row.failed,
    denied: row.denied,
  }));
}

/** The reference error codes: the failures and refusals grouped by code, most frequent first. */
async function referenceCodes(db: SqlDatabase, owner: string, since: number, until: number) {
  const { results } = await db
    .prepare(
      `SELECT ${ERROR_CODE_SQL} AS code, SUM(outcome = 'error') AS errors, SUM(outcome = 'denied') AS denials,
              COUNT(*) AS n
         FROM audit_events WHERE ${WINDOW} AND outcome IN ('error', 'denied')
        GROUP BY code ORDER BY n DESC, code LIMIT ?`,
    )
    .bind(owner, since, until, USAGE_TOP_ERROR_CODES)
    .all<{ code: string; errors: number; denials: number }>();
  return results.map((row) => ({
    errorCode: neutralizeText(scrubAuditText(row.code)),
    errors: row.errors,
    denials: row.denials,
  }));
}

/** The reference percentiles: every executed call with a numeric duration, numbered in order. */
async function referencePercentiles(db: SqlDatabase, owner: string, since: number, until: number) {
  const { results } = await db
    .prepare(
      `SELECT CAST(json_extract(detail, '$.durationMs') AS REAL) AS v FROM audit_events
        WHERE ${WINDOW} AND action = '${INVOKE}' AND outcome IN ('success', 'error')
          AND CASE WHEN json_valid(detail) THEN json_type(detail, '$.durationMs') IN ('integer', 'real') ELSE 0 END
        ORDER BY v`,
    )
    .bind(owner, since, until)
    .all<{ v: number }>();
  const values = results.map((row) => row.v);
  return {
    n: values.length,
    values: USAGE_PERCENTILES.map((q) => values[Math.ceil(q * values.length) - 1] ?? null),
  };
}

/** Deterministic pseudo-random numbers, so every run seeds the same records. */
function prng(seed: number) {
  let state = seed;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return state / 2 ** 32;
  };
}

/** One random audit record: mostly well formed, with every odd detail shape the reads must tolerate. */
function record(random: () => number, at: number, subject: string, i: number) {
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
  const action = pick([
    INVOKE,
    INVOKE,
    INVOKE,
    INVOKE,
    'gateway.approval.decide',
    'gateway.approval.consume',
    'gateway.skill.install',
    'gateway.skill.remove',
    'gateway.skills',
    'GATEWAY.SKILL.install',
    'gateway.tool.list',
  ]);
  const outcome = pick(['success', 'success', 'success', 'error', 'error', 'denied', 'approval_required', 'other']);
  const detail: Record<string, unknown> = {};
  if (random() < 0.9) detail.connectionId = pick(['conn-a', 'conn-b', 'conn-c', 7, null, '']);
  if (random() < 0.9) detail.tool = pick(['alpha', 'beta', 'gamma', 'delta', `t-${i % 30}`, 42, true, null]);
  if (random() < 0.5) detail.via = pick(['direct', 'meta', 'DIRECT', 1]);
  if (random() < 0.5) detail.upstreamError = pick([true, true, false, 'true', 1, null]);
  if (random() < 0.4) detail.outcomeUnknown = pick([true, true, false, 'yes']);
  if (random() < 0.5)
    detail.code = pick(['timeout', 'rate_limited', '', true, false, 3, 'c'.repeat(300), `code-${i % 25}`]);
  if (random() < 0.2) detail.reason = pick(['policy', 'quota', 9]);
  if (random() < 0.3) detail.decision = pick(['approved', 'denied', 'APPROVED', 1, null]);
  if (random() < 0.85)
    detail.durationMs = pick([
      Math.floor(random() * 5_000),
      Math.floor(random() * 50),
      random() * 3_000,
      -5,
      0,
      '120',
      null,
      2.5,
      1e3,
    ]);
  const raw = pick([
    JSON.stringify(detail),
    JSON.stringify(detail),
    JSON.stringify(detail),
    '{broken',
    '[1,2]',
    '"text"',
    null,
  ]);
  return { id: `r${i}`, at, subject, action, outcome, detail: raw };
}

async function seed(db: SqlDatabase, seedValue: number, count: number) {
  const random = prng(seedValue);
  const rows: ReturnType<typeof record>[] = [];
  for (let i = 0; i < count; i++) {
    const subject = random() < 0.85 ? 'user-1' : 'user-2';
    rows.push(record(random, NOW - 1 - Math.floor(random() * 9 * DAY), subject, i));
  }
  // Records on the window bounds of the 3-day window below: the start is in, the end is out.
  const since = NOW - 3 * DAY - 37_000;
  for (const [j, at] of [since, since, NOW - 1, NOW].entries()) rows.push(record(random, at, 'user-1', count + j));
  for (let i = 0; i < rows.length; i += 200) {
    await db.batch(
      rows.slice(i, i + 200).map((row) =>
        db
          .prepare(
            `INSERT INTO audit_events (id, at, subject, client_id, principal_kind, action, target, outcome, detail)
             VALUES (?, ?, ?, 'client-1', 'user', ?, NULL, ?, ?)`,
          )
          .bind(row.id, row.at, row.subject, row.action, row.outcome, row.detail),
      ),
    );
  }
}

const value = (report: UsageReport, measure: string) =>
  report.figures.find((figure) => figure.measure === measure)?.value ?? null;

async function service(db: SqlDatabase) {
  return createUsageService({
    db,
    now: () => NOW,
    cursors: sealedUsageCursorCodec(createCredentialVault(await parseKeyring(KEYRING))),
    retentionDays: 90,
    diagnosticRetentionDays: 90,
    eventsEnabled: false,
    localTraces: false,
    telemetryStatus: () => {
      throw new Error('not read by a report');
    },
    productAnalytics: () => {
      throw new Error('not read by a report');
    },
    diagnosticSettings: [],
  });
}

describe('usage figures from one read', () => {
  it.each([
    [1, 1_500],
    [2, 2_500],
    [3, 4_000],
  ])('equal the separate reads they replace (seed %i, %i records)', async (seedValue, count) => {
    const db = openNodeSqlite();
    await ensureSchema(db);
    await seed(db, seedValue, count);
    const usage = await service(db);
    const windows = [
      [NOW - 3 * DAY - 37_000, NOW],
      [NOW - 9 * DAY, NOW - 2 * DAY + 5_000],
      [NOW - 2 * DAY, NOW - 2 * DAY + 1],
      [NOW - 30 * DAY, NOW - 20 * DAY],
    ] as const;
    let checkedPercentiles = 0;
    for (const [since, until] of windows) {
      for (const owner of ['user-1', 'user-2', 'user-3']) {
        const report = await usage.report(owner, {
          since: new Date(since).toISOString(),
          until: new Date(until).toISOString(),
          compare: 'previous',
        });
        const expected = await referenceSummary(db, owner, since, until);
        const previous = await referenceSummary(db, owner, since - (until - since), since);
        for (const [key, measure] of SUMMARY_MEASURES) expect(value(report, measure), measure).toBe(expected[key]);
        for (const change of report.comparison?.changes ?? []) {
          const key = SUMMARY_MEASURES.find(([, measure]) => measure === change.measure)?.[0];
          expect(key, change.measure).toBeDefined();
          expect(change.previous, change.measure).toBe(previous[key as keyof Summary]);
        }
        const tools = await referenceTools(db, owner, since, until);
        expect(report.tools.items).toEqual(tools.items);
        expect(report.tools.distinctTools).toBe(tools.groups);
        expect(report.daily).toEqual(await referenceDaily(db, owner, since, until));
        expect(report.errorCodes.items).toEqual(await referenceCodes(db, owner, since, until));
        const latency = await referencePercentiles(db, owner, since, until);
        USAGE_PERCENTILES.forEach((q, i) => {
          const measure = `tools.invoke.upstream_ms.p${Math.round(q * 100)}`;
          const figure = report.figures.find((entry) => entry.measure === measure);
          expect(figure?.sampleSize, measure).toBe(latency.n);
          if (latency.n >= minSampleFor(q)) {
            expect(figure?.value, measure).toBe(latency.values[i]);
            checkedPercentiles += 1;
          }
        });
      }
    }
    // The seeded volume is large enough that every percentile was compared at least once.
    expect(checkedPercentiles).toBeGreaterThanOrEqual(USAGE_PERCENTILES.length);
  });
});
