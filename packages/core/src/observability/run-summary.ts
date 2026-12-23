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

const WORK = `action IN ('gateway.workflow.run', 'gateway.code.run', 'gateway.function.call')`;

/**
 * What one record says. Calls of tools: `read`, `changed` or `maybe` when they succeeded; `failed`
 * when a read did, `broken` when a call that is no read did and may have got halfway, `unclear` when
 * nobody knows; `refused` when it was never sent; `waited` when it was held. Runs of code, functions
 * and workflows: a problem of their own, or only `activity`. A workflow run that ended has a row of
 * its own, so a failed one, or one that could not be resumed, is not told twice.
 */
const CLASS_SQL = `CASE
    WHEN ${WORK} THEN CASE
      WHEN outcome = 'denied' AND ${detailFieldSql('$.resumed')} IS NOT 1 THEN 'work_refused'
      WHEN outcome = 'error' AND action <> 'gateway.workflow.run' THEN 'work_failed'
      ELSE 'activity' END
    WHEN outcome = 'approval_required' THEN 'waited'
    WHEN outcome = 'denied' THEN 'refused'
    WHEN outcome = 'error' THEN CASE
      WHEN ${detailFieldSql('$.effect')} = 'read' THEN 'failed'
      WHEN ${detailFieldSql('$.outcomeUnknown')} = 1 THEN 'unclear'
      ELSE 'broken' END
    WHEN action = 'gateway.tool.cache_hit' OR ${detailFieldSql('$.effect')} = 'read' THEN 'read'
    WHEN ${detailFieldSql('$.effect')} IN ('write', 'destructive') THEN 'changed'
    ELSE 'maybe' END`;

const UNLISTED = `('read', 'activity', 'waited')`;

/**
 * The newest runs of the owner in the window, in one pass over its records: a row for each change and
 * problem to name, and at least one for every class of each run, which carries the total of the class.
 * A call held for one approval and tried again is one held call.
 */
const RUNS_SQL = `WITH calls AS (
    SELECT COALESCE(client_id, '') AS client, at, id, action, ${CLASS_SQL} AS class,
           CASE WHEN action <> 'gateway.code.run' THEN target END AS target,
           ${detailFieldSql('$.connectionId')} AS connection, ${detailFieldSql('$.tool')} AS tool,
           CASE WHEN outcome IN ('denied', 'error') THEN ${ERROR_CODE_SQL} END AS code,
           CASE WHEN outcome = 'approval_required' THEN COALESCE(${detailFieldSql('$.approvalId')}, id) END AS held
      FROM audit_events
     WHERE subject = ? AND at >= ? AND at < ?
       AND (${WORK} OR action IN ('gateway.tool.invoke', 'gateway.tool.cache_hit') OR action GLOB '*.tool.call')
     ORDER BY at DESC, id DESC LIMIT ${MAX_RUN_RECORDS}),
  marked AS (
    SELECT *, CASE WHEN at - LAG(at) OVER (PARTITION BY client ORDER BY at, id) <= ${GAP_MS} THEN 0 ELSE 1 END AS begins
      FROM calls),
  numbered AS (
    SELECT *, SUM(begins) OVER (PARTITION BY client ORDER BY at, id) AS run FROM marked),
  grouped AS (
    SELECT client, run, class, action, target, connection, tool, code, COUNT(*) AS n, MIN(at) AS first, MAX(at) AS last
      FROM numbered GROUP BY client, run, class, action, target, connection, tool, code, held),
  totals AS (
    SELECT *, SUM(CASE class WHEN 'waited' THEN 1 ELSE n END) OVER (PARTITION BY client, run, class) AS total,
           ROW_NUMBER() OVER (PARTITION BY client, run, class ORDER BY n DESC, target, code) AS class_place,
           ROW_NUMBER() OVER (
             PARTITION BY client, run, CASE WHEN class IN ${UNLISTED} THEN 0 WHEN class IN ('changed', 'maybe') THEN 1 ELSE 2 END
             ORDER BY n DESC, target, class, code) AS place,
           MIN(first) OVER (PARTITION BY client, run) AS started_at, MAX(last) OVER (PARTITION BY client, run) AS last_at,
           SUM(n) OVER () AS records
      FROM grouped),
  ranked AS (SELECT *, DENSE_RANK() OVER (ORDER BY last_at DESC, client, run) AS run_place FROM totals)
  SELECT r.client, r.run, r.class, r.action, r.target, r.tool, r.code, r.n, r.total, r.started_at, r.last_at, r.records,
         r.class NOT IN ${UNLISTED} AND r.place <= ${MAX_RUN_ITEMS} AS listed, c.name AS connection_name,
         COALESCE(w.name, f.name) AS work_name
    FROM ranked r
    LEFT JOIN upstream_connections c ON c.id = r.connection AND c.owner = ?
    LEFT JOIN gateway_workflows w ON r.action = 'gateway.workflow.run' AND w.owner = ? AND w.id = r.target
    LEFT JOIN gateway_functions f ON r.action = 'gateway.function.call' AND f.owner = ? AND f.id = r.target
   WHERE r.run_place <= ? AND (r.class_place = 1 OR (r.class NOT IN ${UNLISTED} AND r.place <= ${MAX_RUN_ITEMS}))
   ORDER BY r.run_place, r.n DESC, r.target, r.class, r.code`;

type RunClass =
  | 'read'
  | 'changed'
  | 'maybe'
  | 'failed'
  | 'broken'
  | 'unclear'
  | 'refused'
  | 'waited'
  | 'work_refused'
  | 'work_failed'
  | 'activity';

interface RunRow {
  client: string;
  run: number;
  class: RunClass;
  action: string;
  target: string | null;
  connection_name: string | null;
  /** The saved workflow or function a problem is about. */
  work_name: string | null;
  tool: string | null;
  code: string | null;
  n: number;
  /** Every call of this class in the run, named or not. */
  total: number;
  started_at: number;
  last_at: number;
  /** Audit records the whole answer was made from. */
  records: number;
  listed: 0 | 1;
}

/** The rows of one run, the newest run first. */
interface Run {
  client: string;
  startedAt: number;
  lastAt: number;
  rows: RunRow[];
  workflows: WorkflowRow[];
}

interface WorkflowRow {
  client_id: string;
  name: string;
  status: 'running' | 'blocked' | 'completed' | 'failed';
  failed_step: string | null;
  error_code: string | null;
  started_at: number;
  claimed_at: number;
  finished_at: number | null;
}

interface SwarmRow {
  id: string;
  state: string;
  created_at: number;
  active_at: number;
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

type Totals = (kind: RunClass) => number;

function agentHeadline(app: string | null, calls: AgentRun['calls'], of: Totals): string {
  const who = app ?? 'An app';
  const were = (count: number) => (count === 1 ? 'was' : 'were');
  const work = (count: number) => plural(count, 'workflow or code run');
  const problems = [
    of('work_refused') > 0 ? `${work(of('work_refused'))} ${were(of('work_refused'))} refused` : null,
    of('work_failed') > 0 ? `${work(of('work_failed'))} failed` : null,
  ];
  const told = (parts: readonly (string | null)[]) => parts.filter((part) => part !== null).join(', ');
  if (calls.total === 0) {
    if (told(problems) !== '') return `${who} made no tool call: ${told(problems)}.`;
    return calls.waited > 0
      ? `${who} waited for your approval and did nothing else.`
      : `${who} ran code or a workflow that called no tool.`;
  }
  const changed = of('changed');
  const maybe = of('maybe');
  // A call that failed or got no answer may still have done part of its work.
  const nothing = of('broken') + calls.unclear === 0 ? 'nothing was changed' : 'no change was confirmed';
  return `${who} made ${plural(calls.total, 'call')}: ${told([
    changed > 0 ? `${changed} changed something` : null,
    maybe > 0 ? `${maybe} may have changed something` : null,
    changed + maybe === 0 ? nothing : null,
    calls.failed > 0 ? `${calls.failed} failed` : null,
    calls.refused > 0 ? `${calls.refused} ${were(calls.refused)} refused` : null,
    calls.unclear > 0 ? `nobody knows whether ${calls.unclear} went through` : null,
    ...problems,
  ])}.`;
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

type Named = Pick<AgentRun['problems'][number], 'kind' | 'server' | 'tool'>;

/** What an audited call was about, as the person knows it. */
function nameOf(row: RunRow): Named {
  const work = (kind: Named['kind'], fallback: string): Named => ({
    kind,
    server: null,
    tool: row.work_name === null ? fallback : neutralizeText(row.work_name),
  });
  if (row.action === 'gateway.workflow.run') return work('workflow', 'a deleted workflow');
  if (row.action === 'gateway.function.call') return work('function', 'an unknown function');
  if (row.action === 'gateway.code.run') return work('code', 'code');
  const builtIn = row.action.endsWith('.tool.call') ? BUILT_IN[row.action.slice(0, -'.tool.call'.length)] : undefined;
  // A call refused before its tool was found names only what the caller asked for.
  const tool = row.tool ?? row.target?.split('/').slice(1).join('/') ?? '';
  return {
    kind: 'tool',
    server: builtIn ?? (row.connection_name === null ? null : neutralizeText(row.connection_name)),
    tool: neutralizeText(builtIn ? (row.target ?? '') : tool === '' ? (row.target ?? 'unknown') : tool),
  };
}

function runsOf(rows: readonly RunRow[]): Run[] {
  const runs = new Map<string, Run>();
  for (const row of rows) {
    const key = `${row.run} ${row.client}`;
    const run = runs.get(key) ?? {
      client: row.client,
      startedAt: row.started_at,
      lastAt: row.last_at,
      rows: [],
      workflows: [],
    };
    run.rows.push(row);
    runs.set(key, run);
  }
  return [...runs.values()];
}

/**
 * Lists each workflow run where it was last at work: where it ended, else where it was started or
 * resumed. One that lost its process is ended later by the scheduled pass, when no app was at work.
 */
function placeWorkflows(runs: readonly Run[], workflows: readonly WorkflowRow[]): void {
  for (const workflow of workflows) {
    for (const at of [workflow.finished_at, workflow.claimed_at, workflow.started_at]) {
      const run = runs.find(
        (item) =>
          at !== null &&
          item.client === workflow.client_id &&
          at >= item.startedAt - GAP_MS &&
          // The end is stored just before or after the record of it.
          at <= item.lastAt + 60_000,
      );
      if (run) {
        run.workflows.push(workflow);
        break;
      }
    }
  }
}

export async function summarizeRuns(deps: RunSummaryDeps, reader: RunReader, input: RunsQuery): Promise<RunSummary> {
  const { db, consoleUrl } = deps;
  const now = deps.now();
  const window = resolveWindow(input, now);
  const limit = input.limit ?? DEFAULT_RUNS;
  const { owner } = reader;
  const swarm = typeof reader.swarm === 'object' ? swarmWhere(reader.swarm) : null;
  const [callRows, workflowRows, needRows, stopRows, swarmRows] = await db.batch([
    db.prepare(RUNS_SQL).bind(owner, window.since, window.until, owner, owner, owner, limit + 1),
    db
      .prepare(
        `SELECT r.client_id, w.name, r.status, r.failed_step, r.error_code, r.started_at, r.claimed_at, r.finished_at
           FROM gateway_workflows w JOIN gateway_workflow_runs r ON r.owner = w.owner AND r.workflow_id = w.id
          WHERE w.owner = ? AND r.started_at < ? AND MAX(r.started_at, r.claimed_at, COALESCE(r.finished_at, 0)) >= ?
          ORDER BY r.started_at DESC, r.id LIMIT ${MAX_WORKFLOW_ROWS}`,
      )
      .bind(owner, window.until, window.since),
    needsStatement(db, reader, now),
    db.prepare('SELECT stopped_at FROM owner_stops WHERE owner = ?').bind(reader.stopOwner),
    ...(swarm
      ? [
          db
            .prepare(
              // The row changes whenever the gateway looks at the run; its snapshot says when the run did something.
              `SELECT * FROM (
                 SELECT id, state, created_at, cap_micros, json_extract(snapshot, '$.spend.actualMicros') AS spent_micros,
                        COALESCE(json_extract(snapshot, '$.updatedAt'), created_at) AS active_at
                   FROM swarm_runs WHERE ${swarm.sql} AND updated_at >= ? AND created_at < ?)
                WHERE active_at >= ? ORDER BY active_at DESC, id LIMIT ?`,
            )
            .bind(...swarm.params, window.since, window.until, window.since, limit + 1),
        ]
      : []),
  ]);
  const rows = batchRows<RunRow>(callRows);
  const agentRuns = runsOf(rows);
  placeWorkflows(agentRuns, batchRows<WorkflowRow>(workflowRows));
  const all = [
    ...agentRuns.map((run) => ({ at: run.lastAt, run: agentRun(run, now, deps.consoleClientId) })),
    ...batchRows<SwarmRow>(swarmRows).map((row) => ({ at: row.active_at, run: swarmRun(row, consoleUrl) })),
  ].sort((a, b) => b.at - a.at);
  const reasons: PartialReason[] = [
    ...(window.since < now - deps.retentionDays * DAY_MS ? (['retention'] as const) : []),
    ...(all.length > limit ? (['group_limit'] as const) : []),
    ...((rows[0]?.records ?? 0) >= MAX_RUN_RECORDS ? (['record_limit'] as const) : []),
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

const OUTCOMES: Partial<Record<RunClass, AgentRun['problems'][number]['outcome']>> = {
  failed: 'failed',
  broken: 'failed',
  work_failed: 'failed',
  refused: 'refused',
  work_refused: 'refused',
  unclear: 'unclear',
};

function agentRun(run: Run, now: number, consoleClientId: string | undefined): AgentRun {
  const of: Totals = (kind) => run.rows.find((row) => row.class === kind)?.total ?? 0;
  const changed = of('changed') + of('maybe');
  const succeeded = of('read') + changed;
  const failed = of('failed') + of('broken');
  const [refused, unclear, waited] = [of('refused'), of('unclear'), of('waited')];
  const calls = { total: succeeded + failed + refused + unclear, succeeded, failed, refused, unclear, waited };
  const app = appOf(run.client, consoleClientId);
  const changes: AgentRun['changes'] = [];
  const problems: AgentRun['problems'] = [];
  for (const row of run.rows) {
    if (!row.listed) continue;
    const { kind, server, tool } = nameOf(row);
    const outcome = OUTCOMES[row.class];
    if (outcome === undefined) changes.push({ server, tool, count: row.n, certain: row.class === 'changed' });
    else problems.push({ kind, server, tool, count: row.n, outcome, code: neutralizeText(row.code ?? 'unknown') });
  }
  return {
    kind: 'agent',
    headline: agentHeadline(app, calls, of),
    startedAt: iso(run.startedAt),
    lastActivityAt: iso(run.lastAt),
    ongoing: now - run.lastAt <= GAP_MS,
    app,
    calls,
    changed,
    changes,
    problems,
    workflows: workflowsOf(run.workflows),
  };
}

/** Runs of one workflow that went the same way are one entry. */
function workflowsOf(rows: readonly WorkflowRow[]): AgentRun['workflows'] {
  const entries = new Map<string, AgentRun['workflows'][number]>();
  for (const row of rows) {
    const key = JSON.stringify([row.name, row.status, row.failed_step, row.error_code]);
    const entry = entries.get(key);
    if (entry) entry.count += 1;
    else {
      entries.set(key, {
        name: neutralizeText(row.name),
        status: row.status,
        count: 1,
        failedStep: row.failed_step === null ? null : neutralizeText(row.failed_step),
        errorCode: row.error_code,
        startedAt: iso(row.started_at),
      });
    }
  }
  return [...entries.values()].slice(0, MAX_RUN_WORKFLOWS);
}

function swarmRun(row: SwarmRow, consoleUrl: string | null): SwarmRunSummary {
  const ended = SWARM_ENDED.includes(row.state);
  return {
    kind: 'swarm',
    headline: SWARM_HEADLINES[row.state] ?? 'A Swarm run is working.',
    startedAt: iso(row.created_at),
    lastActivityAt: iso(row.active_at),
    ongoing: !ended,
    state: row.state,
    // Never more than the limit of the run, as its own page shows it. 0 is a run without one.
    spentMicros:
      row.spent_micros === null || row.cap_micros === 0 ? row.spent_micros : Math.min(row.spent_micros, row.cap_micros),
    url: consoleUrl === null ? null : `${consoleUrl}/swarm/${encodeURIComponent(row.id)}`,
  };
}
