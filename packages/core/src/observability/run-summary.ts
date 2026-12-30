import { batchRows, type SqlDatabase, type SqlStatement, type SqlValue } from '../store/sql.js';
import type { RunFilter } from '../swarm/store.js';
import { WAIT_REASON_SQL, WAITS_SQL, type WaitReason, waitingName } from '../swarm/waits.js';
import { DIAGNOSTICS_SCHEMA, detailFieldSql, ERROR_CODE_SQL, neutralizeText } from './envelope.js';
import { resolveWindow } from './query-service.js';
import {
  type AgentRun,
  DEFAULT_RUNS,
  MAX_NEEDS_NAMES,
  MAX_RUN_ITEMS,
  MAX_RUN_RECORDS,
  MAX_RUN_WORKFLOWS,
  MAX_SERVICE_CLIENTS,
  MAX_SERVICE_RUN_RECORDS,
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
 * go to the database as one batch. For the person on the console, the same is read for each service
 * client whose own tokens name them as its owner (ADR 0068).
 */

const GAP_MS = RUN_GAP_MINUTES * 60_000;
const DAY_MS = 24 * 3_600_000;
/** Workflow runs without a record of their end that one answer reads. */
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

/** A service client, and since when its tokens name its present owner. */
export interface OwnedClient {
  subject: string;
  name: string | null;
  ownedSince: number;
}

/** Whose records one answer reads: the person's own, or those of one service client. */
interface Tenant {
  id: string;
  /** Where the window begins for it. */
  since: number;
  /** Nothing from before this is shown, also where it ended later. */
  ownedSince: number;
  /** The newest records read of it. */
  records: number;
  service?: OwnedClient;
}

export interface RunReader {
  owner: string;
  /** Whose stop covers the reader; null when nobody can stop it. */
  stopOwner: string | null;
  /**
   * The reader's own service clients that called in a window, the latest first and one more than
   * {@link MAX_SERVICE_CLIENTS} when there are more; null for a reader who may not see their runs.
   */
  serviceClients: ((since: number, until: number) => Promise<readonly OwnedClient[]>) | null;
  /** The Swarm runs the reader may list, or why it may list none. */
  swarm: RunFilter | 'hidden' | 'off';
}

const WORK = `action IN ('gateway.workflow.run', 'gateway.code.run', 'gateway.function.call')`;

/**
 * What one record says. Calls of tools: `read`, `changed` or `maybe` when they succeeded; `failed`
 * when a read did, `broken` when a call that is no read did and may have got halfway, `unclear` when
 * nobody knows; `refused` when it was never sent; `waited` when it was held. Runs of code and functions:
 * a problem of their own, or only `activity`. Runs of workflows: how they ended, or a refused start. One
 * that waits is told by its row instead ({@link OPEN_WORKFLOWS_SQL}).
 */
const CLASS_SQL = `CASE
    WHEN action = 'gateway.workflow.run' THEN CASE
      WHEN outcome = 'success' THEN 'workflow_completed'
      WHEN outcome = 'denied' AND ${detailFieldSql('$.resumed')} IS NOT 1 THEN 'work_refused'
      WHEN outcome = 'approval_required' THEN 'activity'
      ELSE 'workflow_failed' END
    WHEN ${WORK} THEN CASE
      WHEN outcome = 'error' OR (outcome = 'denied' AND ${detailFieldSql('$.calls')} > 0) THEN 'work_failed'
      WHEN outcome = 'denied' THEN 'work_refused'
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
           ${detailFieldSql('$.connectionId')} AS connection,
           CASE action WHEN 'gateway.workflow.run' THEN ${detailFieldSql('$.failedStep')}
             ELSE ${detailFieldSql('$.tool')} END AS tool,
           CASE WHEN outcome IN ('denied', 'error') THEN ${ERROR_CODE_SQL} END AS code,
           CASE WHEN outcome = 'approval_required' THEN COALESCE(${detailFieldSql('$.approvalId')}, id) END AS held
      FROM audit_events
     WHERE subject = ? AND at >= ? AND at < ?
       AND (${WORK} OR action IN ('gateway.tool.invoke', 'gateway.tool.cache_hit') OR action GLOB '*.tool.call')
     ORDER BY at DESC, id DESC LIMIT ?),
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
             PARTITION BY client, run, CASE WHEN class IN ${UNLISTED} THEN 0 WHEN class IN ('changed', 'maybe') THEN 1
               WHEN class IN ('workflow_completed', 'workflow_failed') THEN 2 ELSE 3 END
             ORDER BY n DESC, target, class, code) AS place,
           MIN(first) OVER (PARTITION BY client, run) AS started_at, MAX(last) OVER (PARTITION BY client, run) AS last_at,
           SUM(n) OVER () AS records
      FROM grouped),
  ranked AS (SELECT *, DENSE_RANK() OVER (ORDER BY last_at DESC, client, run) AS run_place FROM totals)
  SELECT r.client, r.run, r.class, r.action, r.target, r.tool, r.code, r.n, r.last, r.total, r.started_at, r.last_at, r.records,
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
  | 'workflow_completed'
  | 'workflow_failed'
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
  /** The tool, or the step a workflow failed at. */
  tool: string | null;
  code: string | null;
  n: number;
  last: number;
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
  /** The service client whose run it is; undefined for an app of the person. */
  service?: OwnedClient | undefined;
  startedAt: number;
  lastAt: number;
  rows: RunRow[];
  /** Its workflow runs that no record tells the end of. */
  open: WorkflowRow[];
}

/**
 * Workflow runs whose state no record tells: at work, waiting, or ended by the scheduled pass because
 * their process died or their approval came too late.
 */
const OPEN_WORKFLOWS_SQL = `SELECT w.owner, r.client_id, w.name, r.status, r.error_code, r.claimed_at, r.finished_at
    FROM (SELECT key AS place, json_extract(value, '$.id') AS id, json_extract(value, '$.since') AS since,
                 json_extract(value, '$.ownedSince') AS owned_since FROM json_each(?1)) t
      CROSS JOIN gateway_workflows w ON w.owner = t.id
      JOIN gateway_workflow_runs r ON r.owner = w.owner AND r.workflow_id = w.id
   WHERE r.claimed_at >= t.owned_since AND (r.status IN ('running', 'blocked') OR r.error_code = 'interrupted'
       OR (r.error_code = 'resume_expired' AND NOT EXISTS (
         SELECT 1 FROM audit_events WHERE subject = t.id AND at BETWEEN r.finished_at - 60000 AND r.finished_at + 60000
           AND action = 'gateway.workflow.run' AND ${detailFieldSql('$.runId')} = r.id)))
     AND ((r.claimed_at >= t.since AND r.claimed_at < ?2) OR (r.finished_at >= t.since AND r.finished_at < ?2))
   ORDER BY t.place, r.claimed_at DESC, r.id LIMIT ${MAX_WORKFLOW_ROWS + 1}`;

interface WorkflowRow {
  owner: string;
  client_id: string;
  name: string;
  status: 'running' | 'blocked' | 'failed';
  error_code: string | null;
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
  /** JSON list of the assignments that wait for the person, each with why. */
  waits: string;
}

interface NeedRow {
  kind: RunNeed['kind'];
  name: string | null;
  /** JSON list of the assignments of a Swarm run it is about. */
  assignments: string | null;
  n: number;
}

const iso = (ms: number) => new Date(ms).toISOString();
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The servers behind the gateway's own tools, which have no connection. */
const BUILT_IN: Readonly<Record<string, string>> = {
  account: 'AgentKit account',
  agentkit_api: 'AgentKit website',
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

function agentHeadline(who: string, calls: AgentRun['calls'], of: Totals, open: Run['open']): string {
  const were = (count: number) => (count === 1 ? 'was' : 'were');
  const work = (count: number) => plural(count, 'workflow or code run');
  const failedWork =
    of('work_failed') + of('workflow_failed') + open.filter((workflow) => workflow.status === 'failed').length;
  const problems = [
    of('work_refused') > 0 ? `${work(of('work_refused'))} ${were(of('work_refused'))} refused` : null,
    failedWork > 0 ? `${work(failedWork)} failed` : null,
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
  // A call that failed or got no answer may still have done part of its work, and a workflow that is at work
  // or lost its process may have sent a call that has no record yet, or never will.
  const unknown =
    of('broken') + calls.unclear > 0 ||
    open.some((workflow) => workflow.status === 'running' || workflow.error_code === 'interrupted');
  return `${who} made ${plural(calls.total, 'call')}: ${told([
    changed > 0 ? `${changed} changed something` : null,
    maybe > 0 ? `${maybe} may have changed something` : null,
    changed + maybe > 0 ? null : unknown ? 'no change was confirmed' : 'nothing was changed',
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
    `SELECT 'approval' AS kind, a.tool_name AS name, NULL AS assignments, COUNT(*) AS n FROM approvals a
      WHERE a.owner = ? AND a.status = 'pending' AND a.expires_at > ? GROUP BY a.tool_name`,
    `SELECT 'sign_in' AS kind, c.name AS name, NULL AS assignments, 1 AS n FROM upstream_connections c
      WHERE c.owner = ? AND c.enabled = 1 AND c.status = 'auth_required'`,
  ];
  const params: SqlValue[] = [reader.owner, now, reader.owner];
  if (typeof reader.swarm === 'object') {
    const where = swarmWhere(reader.swarm);
    parts.push(
      // Each question is answered on its own, but one higher limit lets all work of a run go on.
      `SELECT 'swarm_' || ${WAIT_REASON_SQL} AS kind, NULL AS name,
              json_group_array(json_extract(a.value, '$.id')) AS assignments,
              CASE ${WAIT_REASON_SQL} WHEN 'budget' THEN 1 ELSE COUNT(*) END AS n
         FROM (SELECT id, snapshot FROM swarm_runs WHERE ${where.sql} AND phase = 'running' AND state <> 'paused' AND ending IS NULL) r,
              json_each(r.snapshot, '$.assignments') a
        WHERE ${WAITS_SQL} GROUP BY r.id, 1`,
      `SELECT 'swarm_approval' AS kind, NULL AS name, NULL AS assignments, COUNT(*) AS n FROM swarm_approvals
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
    const names = mine.flatMap(({ name, assignments }) =>
      assignments !== null
        ? (JSON.parse(assignments) as string[]).flatMap((id) => waitingName(id) ?? [])
        : name === null
          ? []
          : [neutralizeText(name)],
    );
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

const DELETED_WORKFLOW = 'a deleted workflow';
type WorkflowStatus = AgentRun['workflows'][number]['status'];
type Named = Pick<AgentRun['problems'][number], 'kind' | 'server' | 'tool'>;

/** What an audited call was about, as the person knows it. */
function nameOf(row: RunRow): Named {
  const work = (kind: Named['kind'], fallback: string): Named => ({
    kind,
    server: null,
    tool: row.work_name === null ? fallback : neutralizeText(row.work_name),
  });
  if (row.action === 'gateway.workflow.run') return work('workflow', DELETED_WORKFLOW);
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
      open: [],
    };
    run.rows.push(row);
    runs.set(key, run);
  }
  return [...runs.values()];
}

/**
 * Lists each open workflow run with the work it was last claimed in. One the app has no work around, for
 * example a resume that came too late a day after, is an entry of its own.
 */
function placeWorkflows(runs: Run[], workflows: readonly WorkflowRow[], since: number, from: number): void {
  for (const workflow of workflows) {
    const claimed = workflow.claimed_at >= since;
    const at = claimed ? workflow.claimed_at : (workflow.finished_at ?? workflow.claimed_at);
    if (at < from) continue;
    const near = (run: Run) =>
      run.client === workflow.client_id &&
      at >= run.startedAt - GAP_MS &&
      at <= run.lastAt + GAP_MS &&
      // An end by the scheduled pass is no work of the app, whatever it did at that time.
      (claimed || run.rows.length === 0);
    const run = runs.filter(near).sort((a, b) => a.startedAt - b.startedAt)[0];
    if (!run) {
      runs.push({ client: workflow.client_id, startedAt: at, lastAt: at, rows: [], open: [workflow] });
      continue;
    }
    run.open.push(workflow);
    run.startedAt = Math.min(run.startedAt, at);
    run.lastAt = Math.max(run.lastAt, at);
  }
}

export async function summarizeRuns(deps: RunSummaryDeps, reader: RunReader, input: RunsQuery): Promise<RunSummary> {
  const { db, consoleUrl } = deps;
  const now = deps.now();
  const window = resolveWindow(input, now);
  const limit = input.limit ?? DEFAULT_RUNS;
  const { owner } = reader;
  const swarm = typeof reader.swarm === 'object' ? swarmWhere(reader.swarm) : null;
  const found = (await reader.serviceClients?.(window.since, window.until)) ?? [];
  const clients = found.slice(0, MAX_SERVICE_CLIENTS);
  /** The person first, so that the work of clients never crowds out theirs. */
  const tenants: Tenant[] = [
    { id: owner, since: window.since, ownedSince: 0, records: MAX_RUN_RECORDS },
    ...clients.map((service) => ({
      id: service.subject,
      since: Math.max(window.since, service.ownedSince),
      ownedSince: service.ownedSince,
      records: MAX_SERVICE_RUN_RECORDS,
      service,
    })),
  ];
  const results = await db.batch([
    ...tenants.map(({ id, since, records }) =>
      db.prepare(RUNS_SQL).bind(id, since, window.until, records, id, id, id, limit + 1),
    ),
    db
      .prepare(OPEN_WORKFLOWS_SQL)
      .bind(JSON.stringify(tenants.map(({ id, since, ownedSince }) => ({ id, since, ownedSince }))), window.until),
    needsStatement(db, reader, now),
    db.prepare('SELECT stopped_at FROM owner_stops WHERE owner = ?').bind(reader.stopOwner),
    ...(swarm
      ? [
          db
            .prepare(
              // The row changes whenever the gateway looks at the run; its snapshot says when the run did something.
              // A run that is being ended needs nobody, though its last snapshot may still say so.
              `SELECT * FROM (
                 SELECT id, CASE WHEN ending IS NOT NULL AND state LIKE 'waiting_%' THEN 'active' ELSE state END AS state,
                        created_at, cap_micros, json_extract(snapshot, '$.spend.actualMicros') AS spent_micros,
                        COALESCE(json_extract(snapshot, '$.updatedAt'), created_at) AS active_at,
                        (SELECT json_group_array(json_object('id', json_extract(a.value, '$.id'), 'reason', ${WAIT_REASON_SQL}))
                           FROM json_each(r.snapshot, '$.assignments') a WHERE r.ending IS NULL AND ${WAITS_SQL}) AS waits
                   FROM swarm_runs r WHERE ${swarm.sql} AND updated_at >= ? AND created_at < ?)
                WHERE active_at >= ? ORDER BY active_at DESC, id LIMIT ?`,
            )
            .bind(...swarm.params, window.since, window.until, window.since, limit + 1),
        ]
      : []),
  ]);
  const [workflowRows, needRows, stopRows, swarmRows] = results.slice(tenants.length);
  const workflows = batchRows<WorkflowRow>(workflowRows);
  let recordLimit = workflows.length > MAX_WORKFLOW_ROWS;
  const agentRuns = tenants.flatMap(({ id, since, records, service }, n) => {
    const rows = batchRows<RunRow>(results[n]);
    const isLimited = (rows[0]?.records ?? 0) >= records;
    recordLimit ||= isLimited;
    const runs = runsOf(rows);
    // Where runs are left out, what a workflow belongs to may be among them.
    const from = runs.length > limit || isLimited ? Math.min(...runs.map((run) => run.startedAt)) : 0;
    const open = workflows.slice(0, MAX_WORKFLOW_ROWS).filter((workflow) => workflow.owner === id);
    placeWorkflows(runs, open, since, from);
    return runs.map((run) => ({ ...run, service }));
  });
  const all = [
    ...agentRuns.map((run) => ({ at: run.lastAt, run: agentRun(run, now, deps.consoleClientId) })),
    ...batchRows<SwarmRow>(swarmRows).map((row) => ({ at: row.active_at, run: swarmRun(row, consoleUrl) })),
  ].sort((a, b) => b.at - a.at);
  const reasons: PartialReason[] = [
    ...(window.since < now - deps.retentionDays * DAY_MS ? (['retention'] as const) : []),
    ...(all.length > limit || found.length > clients.length ? (['group_limit'] as const) : []),
    ...(recordLimit ? (['record_limit'] as const) : []),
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
    serviceClients: reader.serviceClients === null ? 'hidden' : 'included',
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
  const { service } = run;
  const name = service?.name ?? null;
  const app = service ? (name === null ? null : neutralizeText(name)) : appOf(run.client, consoleClientId);
  const who = service ? (app === null ? 'A service client of yours' : `Your service client ${app}`) : (app ?? 'An app');
  const changes: AgentRun['changes'] = [];
  const problems: AgentRun['problems'] = [];
  for (const row of run.rows) {
    if (!row.listed) continue;
    const { kind, server, tool } = nameOf(row);
    const outcome = OUTCOMES[row.class];
    if (row.class === 'workflow_completed' || row.class === 'workflow_failed') continue;
    if (outcome === undefined) changes.push({ server, tool, count: row.n, certain: row.class === 'changed' });
    else problems.push({ kind, server, tool, count: row.n, outcome, code: neutralizeText(row.code ?? 'unknown') });
  }
  return {
    kind: 'agent',
    headline: agentHeadline(who, calls, of, run.open),
    startedAt: iso(run.startedAt),
    lastActivityAt: iso(run.lastAt),
    ongoing: now - run.lastAt <= GAP_MS,
    app,
    serviceClient: service !== undefined,
    calls,
    changed,
    changes,
    problems,
    workflows: workflowsOf(run),
  };
}

/** Its workflow runs, the latest first; those of one workflow that went the same way are one entry. */
function workflowsOf(run: Run): AgentRun['workflows'] {
  const entries = new Map<string, { at: number; entry: AgentRun['workflows'][number] }>();
  const add = (
    name: string | null,
    status: WorkflowStatus,
    code: string | null,
    step: string | null,
    n: number,
    at: number,
  ) => {
    const key = JSON.stringify([name, status, code, step]);
    const known = entries.get(key);
    const last = Math.max(at, known?.at ?? 0);
    entries.set(key, {
      at: last,
      entry: {
        name: name === null ? DELETED_WORKFLOW : neutralizeText(name),
        status,
        count: n + (known?.entry.count ?? 0),
        failedStep: step === null ? null : neutralizeText(step),
        errorCode: code === null ? null : neutralizeText(code),
        lastAt: iso(last),
      },
    });
  };
  for (const row of run.rows) {
    if (!row.listed) continue;
    if (row.class === 'workflow_completed') add(row.work_name, 'completed', null, null, row.n, row.last);
    if (row.class === 'workflow_failed') add(row.work_name, 'failed', row.code, row.tool, row.n, row.last);
  }
  for (const row of run.open) add(row.name, row.status, row.error_code, null, 1, row.claimed_at);
  return [...entries.values()]
    .sort((a, b) => b.at - a.at)
    .slice(0, MAX_RUN_WORKFLOWS)
    .map(({ entry }) => entry);
}

/** Names as a sentence lists them. */
const listed = (names: readonly string[]) =>
  names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;

/** What a run with several pieces of work needs from the person, or null when its state says it all. */
function waitingHeadline(row: SwarmRow): string | null {
  const waits = JSON.parse(row.waits) as { id: string; reason: WaitReason }[];
  // Its state names work without enough money before work that sleeps and may still leave some.
  if (row.state === 'waiting_budget' && waits.length === 0) return 'A Swarm run is working.';
  const named = (reason: WaitReason) =>
    waits.flatMap((wait) => (wait.reason === reason ? (waitingName(wait.id) ?? []) : []));
  const [asked, broke] = [named('approval'), named('budget')];
  const first = asked.length > 0 ? asked : broke;
  if (first.length === 0) return null;
  const verb = first.length === 1 ? 'waits' : 'wait';
  const limit = 'a higher spending limit';
  const needs = asked.length > 0 ? 'your approval' : limit;
  const more = asked.length > 0 && broke.length > 0 ? `, and ${listed(broke)} for ${limit}` : '';
  const rest = row.state.startsWith('waiting_') ? '' : ' while other work goes on';
  const text = `${listed(first)} of a Swarm run ${verb} for ${needs}${more}${rest}.`;
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
}

/** The state as the person should read it: any piece that waits for them counts, and nothing else does. */
function shownState(row: SwarmRow): string {
  if (SWARM_ENDED.includes(row.state) || row.state === 'paused') return row.state;
  const waits = JSON.parse(row.waits) as { reason: WaitReason }[];
  if (waits.some(({ reason }) => reason === 'approval')) return 'waiting_approval';
  if (waits.length > 0) return 'waiting_budget';
  return row.state === 'waiting_budget' ? 'active' : row.state;
}

function swarmRun(row: SwarmRow, consoleUrl: string | null): SwarmRunSummary {
  const ended = SWARM_ENDED.includes(row.state);
  return {
    kind: 'swarm',
    headline:
      (ended || row.state === 'paused' ? null : waitingHeadline(row)) ??
      SWARM_HEADLINES[row.state] ??
      'A Swarm run is working.',
    startedAt: iso(row.created_at),
    lastActivityAt: iso(row.active_at),
    ongoing: !ended,
    state: shownState(row),
    // Never more than the limit of the run, as its own page shows it. 0 is a run without one.
    spentMicros:
      row.spent_micros === null || row.cap_micros === 0 ? row.spent_micros : Math.min(row.spent_micros, row.cap_micros),
    url: consoleUrl === null ? null : `${consoleUrl}/swarm/${encodeURIComponent(row.id)}`,
  };
}
