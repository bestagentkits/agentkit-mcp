import { batchRows, type SqlDatabase, type SqlStatement, type SqlValue } from '../store/sql.js';
import type { RunFilter } from '../swarm/store.js';
import { DIAGNOSTICS_SCHEMA, detailFieldSql, ERROR_CODE_SQL, neutralizeText } from './envelope.js';
import { resolveWindow } from './query-service.js';
import {
  type AgentRun,
  DEFAULT_RUNS,
  MAX_NEEDS_NAMES,
  MAX_RUN_ITEMS,
  MAX_RUN_RECORDS,
  MAX_RUN_WORKFLOWS,
  RUN_GAP_MINUTES,
  type RunNeed,
  type RunSummary,
  type RunsQuery,
  type SwarmRunSummary,
} from './run-views.js';
import type { PartialReason } from './views.js';

/**
 * What the agents of one person did, run by run (ADR 0062). Nothing records where the work of an app
 * begins and ends, so a run is worked out on read from the audit log: the calls of one client with no
 * pause longer than {@link RUN_GAP_MINUTES} minutes. Every statement names the owner, and all of them
 * go to the database as one batch.
 */

const GAP_MS = RUN_GAP_MINUTES * 60_000;
const DAY_MS = 24 * 3_600_000;
/** More than the workflow runs any answer names, so that one busy run cannot hide those of another. */
const MAX_WORKFLOW_ROWS = 200;

export interface RunSummaryDeps {
  db: SqlDatabase;
  now(): number;
  /** Days the audit log is kept; a window that reaches further back is reported as partial. */
  retentionDays: number;
  /** Where the console is served (`https://host/console`), or null when it is not. */
  consoleUrl: string | null;
  /** The client id the console signs in with. */
  consoleClientId?: string | undefined;
}

export interface RunReader {
  owner: string;
  /** Whose stop covers the reader; null when nobody can stop it. */
  stopOwner: string | null;
  /** The Swarm runs the reader may list, or why it may list none. */
  swarm: RunFilter | 'hidden' | 'off';
}

/** Successful calls by what is known of their tool, then calls that did not simply succeed. */
const CLASS_SQL = `CASE
    WHEN action IN ('gateway.workflow.run', 'gateway.code.run', 'gateway.function.call') THEN 'activity'
    WHEN outcome = 'approval_required' THEN 'waited'
    WHEN outcome = 'denied' THEN 'refused'
    WHEN outcome = 'error' THEN CASE WHEN ${detailFieldSql('$.outcomeUnknown')} = 1 THEN 'unclear' ELSE 'failed' END
    WHEN action = 'gateway.tool.cache_hit' OR ${detailFieldSql('$.effect')} = 'read' THEN 'read'
    WHEN ${detailFieldSql('$.effect')} IN ('write', 'destructive') THEN 'changed'
    ELSE 'maybe' END`;

/** The newest activity of the owner in the window, each row with the number of its run. */
const NUMBERED_SQL = `calls AS (
    SELECT COALESCE(client_id, '') AS client, at, id, action, target, ${CLASS_SQL} AS class,
           ${detailFieldSql('$.connectionId')} AS connection, ${detailFieldSql('$.tool')} AS tool,
           CASE WHEN outcome IN ('denied', 'error') THEN ${ERROR_CODE_SQL} END AS code
      FROM audit_events
     WHERE subject = ? AND at >= ? AND at < ?
       AND (action IN ('gateway.tool.invoke', 'gateway.tool.cache_hit', 'gateway.workflow.run', 'gateway.code.run',
                       'gateway.function.call') OR action GLOB '*.tool.call')
     ORDER BY at DESC, id DESC LIMIT ${MAX_RUN_RECORDS}),
  marked AS (
    SELECT *, CASE WHEN at - LAG(at) OVER (PARTITION BY client ORDER BY at, id) <= ${GAP_MS} THEN 0 ELSE 1 END AS begins
      FROM calls),
  numbered AS (
    SELECT *, SUM(begins) OVER (PARTITION BY client ORDER BY at, id) AS run FROM marked),
  runs AS (
    SELECT client, run, MIN(at) AS started_at, MAX(at) AS last_at,
           SUM(class = 'read') AS reads, SUM(class = 'changed') AS changed, SUM(class = 'maybe') AS maybe,
           SUM(class = 'failed') AS failed, SUM(class = 'refused') AS refused, SUM(class = 'unclear') AS unclear,
           SUM(class = 'waited') AS waited, (SELECT COUNT(*) FROM calls) AS records
      FROM numbered GROUP BY client, run ORDER BY last_at DESC, client LIMIT ?)`;

interface RunRow {
  client: string;
  run: number;
  started_at: number;
  last_at: number;
  reads: number;
  changed: number;
  maybe: number;
  failed: number;
  refused: number;
  unclear: number;
  waited: number;
  /** Audit records the whole answer was made from. */
  records: number;
}

interface ItemRow {
  client: string;
  run: number;
  class: 'changed' | 'maybe' | 'failed' | 'refused' | 'unclear';
  action: string;
  target: string | null;
  connection_name: string | null;
  tool: string | null;
  code: string | null;
  n: number;
}

interface WorkflowRow {
  client_id: string;
  name: string;
  status: 'running' | 'blocked' | 'completed' | 'failed';
  failed_step: string | null;
  error_code: string | null;
  started_at: number;
}

interface SwarmRow {
  id: string;
  state: string;
  created_at: number;
  updated_at: number;
  spent_micros: number | null;
  cap_micros: number;
}

interface NeedRow {
  kind: RunNeed['kind'];
  name: string | null;
  n: number;
}

const iso = (ms: number) => new Date(ms).toISOString();
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The servers behind the gateway's own tools, which have no connection. */
const BUILT_IN: Readonly<Record<string, string>> = {
  account: 'AgentKit account',
  build_with_ak: 'Build with AK',
  contributor: 'AgentKit contributor',
};

/** The app behind a client id, when the id itself names one: its site, or a plain word. */
function appOf(clientId: string, consoleClientId: string | undefined): string | null {
  if (clientId === consoleClientId && clientId !== '') return 'AgentKit console';
  if (/^https:\/\//.test(clientId)) {
    try {
      return new URL(clientId).hostname;
    } catch {
      return null;
    }
  }
  // Anything with a digit is more likely a generated id than a name.
  return /^[A-Za-z][A-Za-z ._-]{1,39}$/.test(clientId) ? clientId : null;
}

function agentHeadline(app: string | null, calls: AgentRun['calls'], row: RunRow): string {
  const who = app ?? 'An app';
  if (calls.total === 0) {
    return calls.waited > 0
      ? `${who} waited for your approval and did nothing else.`
      : `${who} ran code or a workflow that called no tool.`;
  }
  const parts = [
    row.changed > 0 ? `${row.changed} changed something` : null,
    row.maybe > 0 ? `${row.maybe} may have changed something` : null,
    row.changed + row.maybe === 0 ? 'nothing was changed' : null,
    calls.failed > 0 ? `${calls.failed} failed` : null,
    calls.refused > 0 ? `${calls.refused} ${calls.refused === 1 ? 'was' : 'were'} refused` : null,
    calls.unclear > 0 ? `nobody knows whether ${calls.unclear} went through` : null,
  ];
  return `${who} made ${plural(calls.total, 'call')}: ${parts.filter((part) => part !== null).join(', ')}.`;
}

const SWARM_HEADLINES: Readonly<Record<string, string>> = {
  completed: 'A Swarm run finished its work.',
  partial: 'A Swarm run finished only part of its work.',
  failed: 'A Swarm run failed.',
  cancelled: 'A Swarm run was cancelled.',
  expired: 'A Swarm run ran out of time.',
  waiting_approval: 'A Swarm run waits for your approval.',
  waiting_budget: 'A Swarm run reached its spending limit and waits for you.',
  paused: 'A Swarm run is paused.',
};
const SWARM_ENDED: readonly string[] = ['completed', 'partial', 'failed', 'cancelled', 'expired'];

/** The run filter as SQL over `swarm_runs` or `swarm_approvals`. */
function swarmWhere(filter: RunFilter): { sql: string; params: SqlValue[] } {
  return filter.client
    ? {
        sql: 'owner = ? AND client_id = ? AND grant_id = ?',
        params: [filter.owner, filter.client.clientId, filter.client.grantId ?? ''],
      }
    : { sql: 'owner = ?', params: [filter.owner] };
}

/** What waits for the person now: one row per kind and name. */
function needsStatement(db: SqlDatabase, reader: RunReader, now: number): SqlStatement {
  const parts = [
    `SELECT 'approval' AS kind, a.tool_name AS name, COUNT(*) AS n FROM approvals a
      WHERE a.owner = ? AND a.status = 'pending' AND a.expires_at > ? GROUP BY a.tool_name`,
    `SELECT 'sign_in' AS kind, c.name AS name, 1 AS n FROM upstream_connections c
      WHERE c.owner = ? AND c.enabled = 1 AND c.status = 'auth_required'`,
  ];
  const params: SqlValue[] = [reader.owner, now, reader.owner];
  if (typeof reader.swarm === 'object') {
    const where = swarmWhere(reader.swarm);
    parts.push(
      `SELECT CASE state WHEN 'waiting_budget' THEN 'swarm_budget' ELSE 'swarm_approval' END AS kind, NULL AS name,
              COUNT(*) AS n FROM swarm_runs
        WHERE ${where.sql} AND phase = 'running' AND state IN ('waiting_budget', 'waiting_approval') GROUP BY state`,
      `SELECT 'swarm_approval' AS kind, NULL AS name, COUNT(*) AS n FROM swarm_approvals
        WHERE ${where.sql} AND state = 'pending' AND expires_at > ? HAVING COUNT(*) > 0`,
    );
    params.push(...where.params, ...where.params, now);
  }
  return db.prepare(`${parts.join(' UNION ALL ')} ORDER BY kind, n DESC, name`).bind(...params);
}

const NEEDS: Readonly<Record<RunNeed['kind'], { path: string; message: (count: number) => string }>> = {
  approval: { path: '/approvals', message: (n) => `Approve or refuse ${plural(n, 'waiting call')}.` },
  sign_in: { path: '/connections', message: (n) => `Sign in again to ${plural(n, 'server')}.` },
  swarm_approval: { path: '/swarm', message: (n) => `Answer ${plural(n, 'Swarm request')}.` },
  swarm_budget: {
    path: '/swarm',
    message: (n) => `Raise the limit of ${plural(n, 'Swarm run')}, or stop ${n === 1 ? 'it' : 'them'}.`,
  },
};

function needsOf(rows: readonly NeedRow[], consoleUrl: string | null): RunNeed[] {
  return (Object.keys(NEEDS) as RunNeed['kind'][]).flatMap((kind) => {
    const mine = rows.filter((row) => row.kind === kind);
    const count = mine.reduce((sum, row) => sum + row.n, 0);
    if (count === 0) return [];
    const { path, message } = NEEDS[kind];
    const names = mine.flatMap((row) => (row.name === null ? [] : [neutralizeText(row.name)]));
    return [
      {
        kind,
        count,
        names: names.slice(0, MAX_NEEDS_NAMES),
        message: message(count),
        url: consoleUrl === null ? null : `${consoleUrl}${path}`,
      },
    ];
  });
}

/** The server and tool of an audited call, as the person knows them. */
function toolOf(row: ItemRow): { server: string | null; tool: string } {
  const builtIn = row.action.endsWith('.tool.call') ? BUILT_IN[row.action.slice(0, -'.tool.call'.length)] : undefined;
  // A call refused before its tool was found names only what the caller asked for.
  const tool = row.tool ?? row.target?.split('/').slice(1).join('/') ?? '';
  return {
    server: builtIn ?? (row.connection_name === null ? null : neutralizeText(row.connection_name)),
    tool: neutralizeText(builtIn ? (row.target ?? '') : tool === '' ? (row.target ?? 'unknown') : tool),
  };
}

export async function summarizeRuns(deps: RunSummaryDeps, reader: RunReader, input: RunsQuery): Promise<RunSummary> {
  const { db, consoleUrl } = deps;
  const now = deps.now();
  const window = resolveWindow(input, now);
  const limit = input.limit ?? DEFAULT_RUNS;
  const calls = [reader.owner, window.since, window.until];
  const swarm = typeof reader.swarm === 'object' ? swarmWhere(reader.swarm) : null;
  const [runRows, itemRows, workflowRows, needRows, stopRows, swarmRows] = await db.batch([
    db.prepare(`WITH ${NUMBERED_SQL} SELECT * FROM runs ORDER BY last_at DESC, client`).bind(...calls, limit + 1),
    db
      .prepare(
        `WITH ${NUMBERED_SQL},
           grouped AS (
             SELECT n.client, n.run, n.class, n.action, n.target, n.connection, n.tool, n.code, COUNT(*) AS n
               FROM numbered n JOIN runs r ON r.client = n.client AND r.run = n.run
              WHERE n.class IN ('changed', 'maybe', 'failed', 'refused', 'unclear')
              GROUP BY n.client, n.run, n.class, n.action, n.target, n.connection, n.tool, n.code),
           ranked AS (
             SELECT *, ROW_NUMBER() OVER (
                 PARTITION BY client, run, class IN ('changed', 'maybe') ORDER BY n DESC, target, class, code) AS place
               FROM grouped)
         SELECT g.client, g.run, g.class, g.action, g.target, g.tool, g.code, g.n, c.name AS connection_name
           FROM ranked g LEFT JOIN upstream_connections c ON c.id = g.connection AND c.owner = ?
          WHERE g.place <= ${MAX_RUN_ITEMS} ORDER BY g.n DESC, g.target, g.class, g.code`,
      )
      .bind(...calls, limit + 1, reader.owner),
    db
      .prepare(
        `SELECT r.client_id, w.name, r.status, r.failed_step, r.error_code, r.started_at
           FROM gateway_workflows w JOIN gateway_workflow_runs r ON r.owner = w.owner AND r.workflow_id = w.id
          WHERE w.owner = ? AND r.started_at >= ? AND r.started_at < ?
          ORDER BY r.started_at DESC, r.id LIMIT ${MAX_WORKFLOW_ROWS}`,
      )
      .bind(...calls),
    needsStatement(db, reader, now),
    db.prepare('SELECT stopped_at FROM owner_stops WHERE owner = ?').bind(reader.stopOwner),
    ...(swarm
      ? [
          db
            .prepare(
              `SELECT id, state, created_at, updated_at, cap_micros,
                      json_extract(snapshot, '$.spend.actualMicros') AS spent_micros
                 FROM swarm_runs WHERE ${swarm.sql} AND updated_at >= ? AND created_at < ?
                ORDER BY updated_at DESC, id LIMIT ?`,
            )
            .bind(...swarm.params, window.since, window.until, limit + 1),
        ]
      : []),
  ]);
  const agentRuns = batchRows<RunRow>(runRows);
  const items = batchRows<ItemRow>(itemRows);
  const workflows = batchRows<WorkflowRow>(workflowRows);
  const swarmRuns = batchRows<SwarmRow>(swarmRows);
  const all = [
    ...agentRuns.map((row) => ({
      at: row.last_at,
      run: agentRun(
        row,
        items.filter((item) => item.client === row.client && item.run === row.run),
        workflows.filter(
          (item) =>
            item.client_id === row.client &&
            item.started_at <= row.last_at &&
            item.started_at >= row.started_at - GAP_MS &&
            // The pause before a run can hold the last workflow of the run before it.
            !agentRuns.some(
              (other) =>
                other.client === row.client && other.last_at < row.started_at && item.started_at <= other.last_at,
            ),
        ),
        now,
        deps.consoleClientId,
      ),
    })),
    ...swarmRuns.map((row) => ({ at: row.updated_at, run: swarmRun(row, consoleUrl) })),
  ].sort((a, b) => b.at - a.at);
  const reasons: PartialReason[] = [
    ...(window.since < now - deps.retentionDays * DAY_MS ? (['retention'] as const) : []),
    ...(all.length > limit ? (['group_limit'] as const) : []),
    ...((agentRuns[0]?.records ?? 0) >= MAX_RUN_RECORDS ? (['record_limit'] as const) : []),
  ];
  const stoppedAt = batchRows<{ stopped_at: number }>(stopRows)[0]?.stopped_at ?? null;
  return {
    schema: DIAGNOSTICS_SCHEMA,
    window: { since: iso(window.since), until: iso(window.until) },
    retentionDays: deps.retentionDays,
    partial: reasons.length > 0,
    partialReasons: reasons,
    stoppedAt: stoppedAt === null ? null : iso(stoppedAt),
    needsYou: needsOf(batchRows<NeedRow>(needRows), consoleUrl),
    swarm: typeof reader.swarm === 'string' ? reader.swarm : reader.swarm.client ? 'own' : 'included',
    runs: all.slice(0, limit).map(({ run }) => run),
  };
}

function agentRun(
  row: RunRow,
  items: readonly ItemRow[],
  workflows: readonly WorkflowRow[],
  now: number,
  consoleClientId: string | undefined,
): AgentRun {
  const succeeded = row.reads + row.changed + row.maybe;
  const { failed, refused, unclear, waited } = row;
  const calls = { total: succeeded + failed + refused + unclear, succeeded, failed, refused, unclear, waited };
  const app = appOf(row.client, consoleClientId);
  const changes: AgentRun['changes'] = [];
  const problems: AgentRun['problems'] = [];
  for (const item of items) {
    const named = { ...toolOf(item), count: item.n };
    if (item.class === 'changed' || item.class === 'maybe') {
      changes.push({ ...named, certain: item.class === 'changed' });
    } else {
      problems.push({ ...named, outcome: item.class, code: neutralizeText(item.code ?? 'unknown') });
    }
  }
  return {
    kind: 'agent',
    headline: agentHeadline(app, calls, row),
    startedAt: iso(row.started_at),
    lastActivityAt: iso(row.last_at),
    ongoing: now - row.last_at <= GAP_MS,
    app,
    calls,
    changed: row.changed + row.maybe,
    changes,
    problems,
    workflows: workflows.slice(0, MAX_RUN_WORKFLOWS).map((item) => ({
      name: neutralizeText(item.name),
      status: item.status,
      failedStep: item.failed_step === null ? null : neutralizeText(item.failed_step),
      errorCode: item.error_code,
      startedAt: iso(item.started_at),
    })),
  };
}

function swarmRun(row: SwarmRow, consoleUrl: string | null): SwarmRunSummary {
  const ended = SWARM_ENDED.includes(row.state);
  return {
    kind: 'swarm',
    headline: SWARM_HEADLINES[row.state] ?? 'A Swarm run is working.',
    startedAt: iso(row.created_at),
    lastActivityAt: iso(row.updated_at),
    ongoing: !ended,
    state: row.state,
    // Never more than the limit of the run, as its own page shows it. 0 is a run without one.
    spentMicros:
      row.spent_micros === null || row.cap_micros === 0 ? row.spent_micros : Math.min(row.spent_micros, row.cap_micros),
    url: consoleUrl === null ? null : `${consoleUrl}/swarm/${encodeURIComponent(row.id)}`,
  };
}
