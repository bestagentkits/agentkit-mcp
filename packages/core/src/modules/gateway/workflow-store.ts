import {
  type BatchExtension,
  batchChanges,
  type ChangeCommit,
  type SqlDatabase,
  type SqlStatement,
} from '../../store/sql.js';
import {
  ABANDONED_BACKGROUND_RUN_AFTER_MS,
  ABANDONED_RUN_AFTER_MS,
  MAX_RUNS_PER_OWNER,
  MAX_WORKFLOW_REVISIONS,
  MAX_WORKFLOWS_PER_OWNER,
  WORKFLOW_PURGE_LIMIT,
  WORKFLOW_RUN_RETENTION_MS,
} from './workflow-limits.js';
import type { WorkflowDefinition } from './workflow-model.js';

/**
 * Storage of saved workflows, their runs and their redacted step history (migration
 * `0038_gateway_workflows`), and of their earlier definitions and the changes that wait for the owner
 * (migration `0099_gateway_workflow_review`). Every query filters on the owner, except the scheduled retention purge,
 * which removes expired rows of every owner and reads none of their values.
 */

export interface StoredWorkflow {
  id: string;
  name: string;
  description: string;
  definition: WorkflowDefinition;
  revision: number;
  createdAt: number;
  updatedAt: number;
  /** The client whose agent wrote this definition; null when a person owns it (ADR 0088). */
  agentClientId: string | null;
}

interface WorkflowRow {
  id: string;
  name: string;
  description: string;
  definition: string;
  revision: number;
  created_at: number;
  updated_at: number;
  agent_client: string | null;
}

function workflowOf(row: WorkflowRow): StoredWorkflow {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    definition: JSON.parse(row.definition) as WorkflowDefinition,
    revision: row.revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    agentClientId: row.agent_client ?? null,
  };
}

const WORKFLOW_COLUMNS = 'id, name, description, definition, revision, created_at, updated_at, agent_client';

export async function listWorkflows(
  db: SqlDatabase,
  owner: string,
  page: { limit: number; offset: number },
): Promise<{ items: StoredWorkflow[]; nextOffset: number | null }> {
  const { results } = await db
    .prepare(`SELECT ${WORKFLOW_COLUMNS} FROM gateway_workflows WHERE owner = ? ORDER BY name LIMIT ? OFFSET ?`)
    .bind(owner, page.limit + 1, page.offset)
    .all<WorkflowRow>();
  return {
    items: results.slice(0, page.limit).map(workflowOf),
    nextOffset: results.length > page.limit ? page.offset + page.limit : null,
  };
}

export async function getWorkflow(db: SqlDatabase, owner: string, id: string): Promise<StoredWorkflow | null> {
  const row = await db
    .prepare(`SELECT ${WORKFLOW_COLUMNS} FROM gateway_workflows WHERE owner = ? AND id = ?`)
    .bind(owner, id)
    .first<WorkflowRow>();
  return row ? workflowOf(row) : null;
}

export async function getWorkflowByName(db: SqlDatabase, owner: string, name: string): Promise<StoredWorkflow | null> {
  const row = await db
    .prepare(`SELECT ${WORKFLOW_COLUMNS} FROM gateway_workflows WHERE owner = ? AND name = ?`)
    .bind(owner, name)
    .first<WorkflowRow>();
  return row ? workflowOf(row) : null;
}

/** The fields a save writes. */
export interface WorkflowFields {
  name: string;
  description: string;
  definition: WorkflowDefinition;
}

export type WorkflowWriteResult =
  | { ok: true; workflow: StoredWorkflow }
  | { ok: false; reason: 'not_found' | 'name_taken' | 'limit_reached' | 'conflict' };

async function nameTaken(db: SqlDatabase, owner: string, name: string, except: string): Promise<boolean> {
  const row = await db
    .prepare('SELECT 1 AS hit FROM gateway_workflows WHERE owner = ? AND name = ? AND id <> ?')
    .bind(owner, name, except)
    .first<{ hit: number }>();
  return row !== null;
}

/**
 * Store a new workflow. The insert itself refuses a taken name and the per-owner cap, so two racing
 * saves cannot pass either; `commit` adds the audit evidence, written only when the row was stored.
 */
export async function createWorkflow(
  db: SqlDatabase,
  owner: string,
  fields: WorkflowFields,
  now: number,
  commit: ChangeCommit,
  agentClientId: string | null = null,
): Promise<WorkflowWriteResult> {
  const id = crypto.randomUUID();
  await commit(
    [
      db
        .prepare(
          `INSERT INTO gateway_workflows
             (owner, id, name, description, definition, revision, created_at, updated_at, agent_client)
           SELECT ?, ?, ?, ?, ?, 1, ?, ?, ?
           WHERE NOT EXISTS (SELECT 1 FROM gateway_workflows WHERE owner = ? AND name = ?)
             AND (SELECT COUNT(*) FROM gateway_workflows WHERE owner = ?) < ?`,
        )
        .bind(
          owner,
          id,
          fields.name,
          fields.description,
          JSON.stringify(fields.definition),
          now,
          now,
          agentClientId,
          owner,
          fields.name,
          owner,
          MAX_WORKFLOWS_PER_OWNER,
        ),
    ],
    {
      guard: { sql: 'EXISTS (SELECT 1 FROM gateway_workflows WHERE owner = ? AND id = ?)', params: [owner, id] },
      applied: (results) => batchChanges(results[0]) > 0,
      detail: { workflowId: id, name: fields.name, steps: stepCount(fields.definition) },
    },
  );
  const stored = await getWorkflow(db, owner, id);
  if (stored) return { ok: true, workflow: stored };
  return { ok: false, reason: (await nameTaken(db, owner, fields.name, id)) ? 'name_taken' : 'limit_reached' };
}

/**
 * Replace a workflow's name, description and definition, raising its revision. With `revision`, the
 * update applies only to that revision (409 `conflict` otherwise). The replaced definition is kept
 * with the client `by` whose change replaced it. A run blocked on the earlier revision can no longer
 * be resumed.
 */
export async function replaceWorkflow(
  db: SqlDatabase,
  owner: string,
  id: string,
  fields: WorkflowFields,
  revision: number | undefined,
  now: number,
  by: string,
  commit: ChangeCommit,
  agentClientId: string | null = null,
): Promise<WorkflowWriteResult> {
  const current = await getWorkflow(db, owner, id);
  if (!current) return { ok: false, reason: 'not_found' };
  if (revision !== undefined && revision !== current.revision) return { ok: false, reason: 'conflict' };
  if (await nameTaken(db, owner, fields.name, id)) return { ok: false, reason: 'name_taken' };
  const next = current.revision + 1;
  await commit(
    [
      // Kept before the update, under the same conditions, so it is stored exactly when that applies.
      db
        .prepare(
          `INSERT OR REPLACE INTO gateway_workflow_revisions
             (owner, workflow_id, revision, name, description, definition, saved_at, replaced_at, replaced_by_client)
           SELECT owner, id, revision, name, description, definition, updated_at, ?, ? FROM gateway_workflows
           WHERE owner = ? AND id = ? AND revision = ?
             AND NOT EXISTS (SELECT 1 FROM gateway_workflows WHERE owner = ? AND name = ? AND id <> ?)`,
        )
        .bind(now, by, owner, id, current.revision, owner, fields.name, id),
      db
        .prepare(
          `UPDATE gateway_workflows
           SET name = ?, description = ?, definition = ?, revision = ?, updated_at = ?, agent_client = ?
           WHERE owner = ? AND id = ? AND revision = ?
             AND NOT EXISTS (SELECT 1 FROM gateway_workflows WHERE owner = ? AND name = ? AND id <> ?)`,
        )
        .bind(
          fields.name,
          fields.description,
          JSON.stringify(fields.definition),
          next,
          now,
          agentClientId,
          owner,
          id,
          current.revision,
          owner,
          fields.name,
          id,
        ),
      db
        .prepare('DELETE FROM gateway_workflow_revisions WHERE owner = ? AND workflow_id = ? AND revision < ?')
        .bind(owner, id, next - MAX_WORKFLOW_REVISIONS),
    ],
    {
      guard: {
        sql: 'EXISTS (SELECT 1 FROM gateway_workflows WHERE owner = ? AND id = ? AND revision = ?)',
        params: [owner, id, next],
      },
      applied: (results) => batchChanges(results[1]) > 0,
      detail: { workflowId: id, name: fields.name, revision: next, steps: stepCount(fields.definition) },
    },
  );
  const stored = await getWorkflow(db, owner, id);
  if (!stored) return { ok: false, reason: 'not_found' };
  if (stored.revision !== next) {
    return { ok: false, reason: (await nameTaken(db, owner, fields.name, id)) ? 'name_taken' : 'conflict' };
  }
  return { ok: true, workflow: stored };
}

/** Delete a workflow with its runs and their step history; false when the owner has no such workflow. */
export async function deleteWorkflow(
  db: SqlDatabase,
  owner: string,
  id: string,
  commit: ChangeCommit,
): Promise<boolean> {
  const results = await commit(
    [
      db
        .prepare(
          `DELETE FROM gateway_workflow_run_steps WHERE owner = ? AND run_id IN
             (SELECT id FROM gateway_workflow_runs WHERE owner = ? AND workflow_id = ?)`,
        )
        .bind(owner, owner, id),
      db.prepare('DELETE FROM gateway_workflow_runs WHERE owner = ? AND workflow_id = ?').bind(owner, id),
      db.prepare('DELETE FROM gateway_workflow_revisions WHERE owner = ? AND workflow_id = ?').bind(owner, id),
      db.prepare('DELETE FROM gateway_workflows WHERE owner = ? AND id = ?').bind(owner, id),
    ],
    {
      guard: { sql: 'EXISTS (SELECT 1 FROM gateway_workflows WHERE owner = ? AND id = ?)', params: [owner, id] },
      before: true,
      applied: (rows) => batchChanges(rows[3]) > 0,
      detail: { workflowId: id },
    },
  );
  return batchChanges(results[3]) > 0;
}

/** An earlier definition of a workflow, as it was until a change replaced it. */
export interface WorkflowRevision {
  revision: number;
  name: string;
  description: string;
  definition: WorkflowDefinition;
  savedAt: number;
  replacedAt: number;
  replacedByClientId: string;
}

/** The earlier definitions of one workflow that are still kept, newest first. */
export async function listRevisions(
  db: SqlDatabase,
  owner: string,
  workflowId: string,
  page: { limit: number; offset: number },
): Promise<{ items: WorkflowRevision[]; nextOffset: number | null }> {
  const { results } = await db
    .prepare(
      `SELECT revision, name, description, definition, saved_at, replaced_at, replaced_by_client
       FROM gateway_workflow_revisions WHERE owner = ? AND workflow_id = ? ORDER BY revision DESC LIMIT ? OFFSET ?`,
    )
    .bind(owner, workflowId, page.limit + 1, page.offset)
    .all<
      Pick<WorkflowRow, 'revision' | 'name' | 'description' | 'definition'> & {
        saved_at: number;
        replaced_at: number;
        replaced_by_client: string;
      }
    >();
  return {
    items: results.slice(0, page.limit).map((row) => ({
      revision: row.revision,
      name: row.name,
      description: row.description,
      definition: JSON.parse(row.definition) as WorkflowDefinition,
      savedAt: row.saved_at,
      replacedAt: row.replaced_at,
      replacedByClientId: row.replaced_by_client,
    })),
    nextOffset: results.length > page.limit ? page.offset + page.limit : null,
  };
}

/** A change an agent saved that waits for the owner: what it stores once its approval is granted. */
export interface WorkflowProposal extends WorkflowFields {
  /** The workflow it replaces and the revision it was written against; null and 0 for a new one. */
  baseId: string | null;
  baseRevision: number;
  clientId: string;
  approvalId: string;
}

interface ProposalRow {
  name: string;
  description: string;
  definition: string;
  base_id: string | null;
  base_revision: number;
  client_id: string;
  approval_id: string;
}

/** The change waiting under this workflow name, or null. */
export async function getProposal(db: SqlDatabase, owner: string, name: string): Promise<WorkflowProposal | null> {
  const row = await db
    .prepare(
      `SELECT name, description, definition, base_id, base_revision, client_id, approval_id
       FROM gateway_workflow_proposals WHERE owner = ? AND name = ?`,
    )
    .bind(owner, name)
    .first<ProposalRow>();
  return row
    ? {
        name: row.name,
        description: row.description,
        definition: JSON.parse(row.definition) as WorkflowDefinition,
        baseId: row.base_id,
        baseRevision: row.base_revision,
        clientId: row.client_id,
        approvalId: row.approval_id,
      }
    : null;
}

/**
 * Keep one waiting change per workflow name, replacing an earlier one, and drop the owner's changes
 * whose approval can no longer be granted or used.
 */
export async function saveProposal(
  db: SqlDatabase,
  owner: string,
  proposal: WorkflowProposal,
  now: number,
): Promise<void> {
  await db.batch([
    db
      .prepare(
        `DELETE FROM gateway_workflow_proposals WHERE owner = ? AND approval_id NOT IN
           (SELECT id FROM approvals WHERE owner = ? AND status IN ('pending', 'approved') AND expires_at > ?)`,
      )
      .bind(owner, owner, now),
    db
      .prepare(
        `INSERT OR REPLACE INTO gateway_workflow_proposals
           (owner, name, description, definition, base_id, base_revision, client_id, approval_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        owner,
        proposal.name,
        proposal.description,
        JSON.stringify(proposal.definition),
        proposal.baseId,
        proposal.baseRevision,
        proposal.clientId,
        proposal.approvalId,
        now,
      ),
  ]);
}

export async function dropProposal(db: SqlDatabase, owner: string, name: string, approvalId: string): Promise<void> {
  await db
    .prepare('DELETE FROM gateway_workflow_proposals WHERE owner = ? AND name = ? AND approval_id = ?')
    .bind(owner, name, approvalId)
    .run();
}

/** The names of the changes a person can still decide, with the approval each one waits on. */
export async function waitingProposals(
  db: SqlDatabase,
  owner: string,
  now: number,
): Promise<{ name: string; approvalId: string }[]> {
  const { results } = await db
    .prepare(
      `SELECT p.name, p.approval_id FROM gateway_workflow_proposals p
       JOIN approvals a ON a.owner = p.owner AND a.id = p.approval_id
       WHERE p.owner = ? AND a.status = 'pending' AND a.expires_at > ? ORDER BY p.name`,
    )
    .bind(owner, now)
    .all<{ name: string; approval_id: string }>();
  return results.map((row) => ({ name: row.name, approvalId: row.approval_id }));
}

function stepCount(definition: WorkflowDefinition): number {
  return definition.steps.reduce((n, entry) => n + ('parallel' in entry ? entry.parallel.length : 1), 0);
}

/** Run statuses: a run is `running`, then `completed`, `blocked` (waiting on an approval) or `failed`. */
export type RunStatus = 'running' | 'completed' | 'blocked' | 'failed';
/** Step statuses in the redacted history. */
export type StepStatus = 'completed' | 'skipped' | 'denied' | 'failed' | 'blocked' | 'timeout';

export interface WorkflowRun {
  id: string;
  workflowId: string;
  workflowRevision: number;
  clientId: string;
  status: RunStatus;
  errorCode: string | null;
  failedStep: string | null;
  outcomeUnknown: boolean;
  blockedEntry: number | null;
  resumeExpiresAt: number | null;
  startedAt: number;
  finishedAt: number | null;
}

export interface RunStep {
  stepId: string;
  position: number;
  server: string;
  tool: string;
  status: StepStatus;
  errorCode: string | null;
  outcomeUnknown: boolean;
  attempts: number;
  durationMs: number;
  fingerprint: string | null;
  argsDigest: string | null;
  invocationId: string | null;
  approvalId: string | null;
  finishedAt: number;
}

interface RunRow {
  id: string;
  workflow_id: string;
  workflow_revision: number;
  client_id: string;
  status: string;
  error_code: string | null;
  failed_step: string | null;
  outcome_unknown: number;
  blocked_entry: number | null;
  resume_expires_at: number | null;
  started_at: number;
  finished_at: number | null;
}

interface StepRow {
  step_id: string;
  position: number;
  server: string;
  tool: string;
  status: string;
  error_code: string | null;
  outcome_unknown: number;
  attempts: number;
  duration_ms: number;
  fingerprint: string | null;
  args_digest: string | null;
  invocation_id: string | null;
  approval_id: string | null;
  finished_at: number;
}

const RUN_COLUMNS =
  'id, workflow_id, workflow_revision, client_id, status, error_code, failed_step, outcome_unknown, blocked_entry, resume_expires_at, started_at, finished_at';

function runOf(row: RunRow): WorkflowRun {
  return {
    id: row.id,
    workflowId: row.workflow_id,
    workflowRevision: row.workflow_revision,
    clientId: row.client_id,
    status: row.status as RunStatus,
    errorCode: row.error_code,
    failedStep: row.failed_step,
    outcomeUnknown: row.outcome_unknown === 1,
    blockedEntry: row.blocked_entry,
    resumeExpiresAt: row.resume_expires_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

function stepOf(row: StepRow): RunStep {
  return {
    stepId: row.step_id,
    position: row.position,
    server: row.server,
    tool: row.tool,
    status: row.status as StepStatus,
    errorCode: row.error_code,
    outcomeUnknown: row.outcome_unknown === 1,
    attempts: row.attempts,
    durationMs: row.duration_ms,
    fingerprint: row.fingerprint,
    argsDigest: row.args_digest,
    invocationId: row.invocation_id,
    approvalId: row.approval_id,
    finishedAt: row.finished_at,
  };
}

/**
 * Start a run in one batch: drop the owner's finished runs (and their steps) past their retention
 * and beyond the newest {@link MAX_RUNS_PER_OWNER} - 1, then insert the new `running` row, claimed
 * now. A `running` or `blocked` run is never dropped here, so a run waiting on an approval stays
 * resumable however many runs follow it: blocked runs are bounded by the pending-approval cap and
 * their resume window, running ones by the call rate limit and the run deadline. False when the job that
 * was to carry the run was stopped before that, and nothing was stored.
 */
export async function startRun(
  db: SqlDatabase,
  owner: string,
  run: {
    id: string;
    workflowId: string;
    workflowRevision: number;
    clientId: string;
    /** Only for a run in the background: its sealed first checkpoint, and when it ends at the latest. */
    background?: { jobId: string; state: string; deadlineAt: number };
  },
  now: number,
): Promise<boolean> {
  const finished = `status NOT IN ('running', 'blocked')`;
  const kept = `SELECT id FROM gateway_workflow_runs WHERE owner = ? AND ${finished} AND started_at >= ?
    ORDER BY started_at DESC, id DESC LIMIT ?`;
  const doomed = `SELECT id FROM gateway_workflow_runs WHERE owner = ? AND ${finished} AND id NOT IN (${kept})`;
  const cutoff = now - WORKFLOW_RUN_RETENTION_MS;
  const doomedParams = [owner, owner, cutoff, MAX_RUNS_PER_OWNER - 1] as const;
  const results = await db.batch([
    db
      .prepare(`DELETE FROM gateway_workflow_run_steps WHERE owner = ? AND run_id IN (${doomed})`)
      .bind(owner, ...doomedParams),
    db.prepare(`DELETE FROM gateway_workflow_runs WHERE owner = ? AND id IN (${doomed})`).bind(owner, ...doomedParams),
    db
      .prepare(
        `INSERT INTO gateway_workflow_runs (owner, id, workflow_id, workflow_revision, client_id, status, started_at,
           claimed_at, job_id, resume_state, next_entry, deadline_at)
         SELECT ?1, ?2, ?3, ?4, ?5, 'running', ?6, ?6, ?7, ?8, ?9, ?10 WHERE ?7 IS NULL OR ${jobGoesOn('?7')}`,
      )
      .bind(
        owner,
        run.id,
        run.workflowId,
        run.workflowRevision,
        run.clientId,
        now,
        run.background?.jobId ?? null,
        run.background?.state ?? null,
        run.background ? 0 : null,
        run.background?.deadlineAt ?? null,
      ),
  ]);
  return batchChanges(results.at(-1)) > 0;
}

/** Whether a job may still run: an owner's stop or a cancellation may come before its run is stored. */
const jobGoesOn = (id: string) =>
  `EXISTS (SELECT 1 FROM jobs WHERE id = ${id} AND status = 'working' AND cancel_requested_at IS NULL)`;

/** Forget a run that nothing was done for: its job was taken back, or its request does not carry it out. */
export async function dropUnstartedRun(
  db: SqlDatabase,
  owner: string,
  runId: string,
  jobId: string | null,
): Promise<void> {
  await db
    .prepare(
      `DELETE FROM gateway_workflow_runs
       WHERE owner = ? AND id = ? AND job_id IS ? AND status = 'running' AND attempt IS NULL`,
    )
    .bind(owner, runId, jobId)
    .run();
}

/**
 * Who carries a run: an attempt of its job, or (nulls) the request it came in. A job counts its attempts up
 * and a run resumed after an approval gets a new job, so no two holders of a run are ever the same.
 */
export interface RunHolder {
  jobId: string | null;
  attempt: number | null;
}

/** The run still goes on, and the holder has it; bind `jobId` and `attempt`. */
const HELD = `status = 'running' AND job_id IS ? AND attempt IS ?`;

/**
 * Record (or, for a resumed step, replace) one step's redacted outcome; nothing when somebody else holds the
 * run by now, or it is gone (its workflow was deleted while it ran), so no step row outlives its run.
 */
export function recordStepStatement(
  db: SqlDatabase,
  owner: string,
  runId: string,
  holder: RunHolder,
  step: RunStep,
): SqlStatement {
  return db
    .prepare(
      `INSERT INTO gateway_workflow_run_steps (owner, run_id, step_id, position, server, tool, status, error_code,
         outcome_unknown, attempts, duration_ms, fingerprint, args_digest, invocation_id, approval_id, finished_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
       WHERE EXISTS (SELECT 1 FROM gateway_workflow_runs WHERE owner = ? AND id = ? AND ${HELD})
       ON CONFLICT (owner, run_id, step_id) DO UPDATE SET status = excluded.status, error_code = excluded.error_code,
         outcome_unknown = excluded.outcome_unknown, attempts = excluded.attempts, duration_ms = excluded.duration_ms,
         fingerprint = excluded.fingerprint, args_digest = excluded.args_digest, invocation_id = excluded.invocation_id,
         approval_id = excluded.approval_id, finished_at = excluded.finished_at`,
    )
    .bind(
      owner,
      runId,
      step.stepId,
      step.position,
      step.server,
      step.tool,
      step.status,
      step.errorCode,
      step.outcomeUnknown ? 1 : 0,
      step.attempts,
      step.durationMs,
      step.fingerprint,
      step.argsDigest,
      step.invocationId,
      step.approvalId,
      step.finishedAt,
      owner,
      runId,
      holder.jobId,
      holder.attempt,
    );
}

/** How a run ends: finished, or blocked with its sealed resume state. */
export interface RunEnding {
  status: Exclude<RunStatus, 'running'>;
  errorCode: string | null;
  failedStep: string | null;
  outcomeUnknown: boolean;
  blockedEntry: number | null;
  resumeState: string | null;
  resumeExpiresAt: number | null;
}

/**
 * Record how a running run ended, with the event that reports it. Only a `running` row changes, and only
 * for the holder; false when it did not. The run keeps its job, which has the answer.
 */
export async function finishRun(
  db: SqlDatabase,
  owner: string,
  runId: string,
  ending: RunEnding,
  holder: RunHolder,
  now: number,
  event?: BatchExtension,
): Promise<boolean> {
  const update = db
    .prepare(
      `UPDATE gateway_workflow_runs SET status = ?, error_code = ?, failed_step = ?, outcome_unknown = ?,
         blocked_entry = ?, resume_state = ?, resume_expires_at = ?, finished_at = ?, next_entry = NULL,
         attempt_live = 0, deadline_at = NULL
       WHERE owner = ? AND id = ? AND ${HELD}`,
    )
    .bind(
      ending.status,
      ending.errorCode,
      ending.failedStep,
      ending.outcomeUnknown ? 1 : 0,
      ending.blockedEntry,
      ending.resumeState,
      ending.resumeExpiresAt,
      ending.status === 'blocked' ? null : now,
      owner,
      runId,
      holder.jobId,
      holder.attempt,
    );
  // The event reads the state the update starts from, so it goes first.
  const results = await db.batch([...(event?.statements ?? []), update]);
  event?.afterCommit?.(results);
  return batchChanges(results.at(-1)) > 0;
}

/** A run with its sealed state, as whoever carries it on reads it. */
export interface RunToCarryOn extends WorkflowRun, RunHolder {
  resumeState: string | null;
  /** The entry a background run goes on from. */
  nextEntry: number | null;
  /** Whether its last attempt holds it still, or died with it; false between two attempts. */
  live: boolean;
  deadlineAt: number | null;
}

export async function getRunToCarryOn(db: SqlDatabase, owner: string, runId: string): Promise<RunToCarryOn | null> {
  const row = await db
    .prepare(
      `SELECT ${RUN_COLUMNS}, resume_state, next_entry, job_id, attempt, attempt_live, deadline_at FROM gateway_workflow_runs WHERE owner = ? AND id = ?`,
    )
    .bind(owner, runId)
    .first<
      RunRow & {
        resume_state: string | null;
        next_entry: number | null;
        job_id: string | null;
        attempt: number | null;
        attempt_live: number | null;
        deadline_at: number | null;
      }
    >();
  if (!row) return null;
  return {
    ...runOf(row),
    resumeState: row.resume_state,
    nextEntry: row.next_entry,
    jobId: row.job_id,
    attempt: row.attempt,
    live: row.attempt_live === 1,
    deadlineAt: row.deadline_at,
  };
}

/**
 * Take a background run for an attempt of its job, from exactly where `run`, as it was just read, says it is;
 * false when it is not there any more.
 */
export async function claimRun(
  db: SqlDatabase,
  owner: string,
  run: Pick<RunToCarryOn, 'id' | 'attempt' | 'live' | 'nextEntry'>,
  holder: { jobId: string; attempt: number },
  now: number,
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE gateway_workflow_runs SET attempt = ?, attempt_live = 1, claimed_at = ?
       WHERE owner = ? AND id = ? AND ${HELD} AND next_entry IS ? AND COALESCE(attempt_live, 0) = ?`,
    )
    .bind(holder.attempt, now, owner, run.id, holder.jobId, run.attempt, run.nextEntry, run.live ? 1 : 0)
    .run();
  return batchChanges(result) > 0;
}

/**
 * Store that a background run goes on from `nextEntry`; it changes nothing when somebody else holds the
 * run. Without a `state` (it is too large) the run cannot go on in another attempt. With `leave` it is left
 * to the next one at once.
 */
export function checkpointStatement(
  db: SqlDatabase,
  owner: string,
  runId: string,
  holder: RunHolder,
  checkpoint: { nextEntry: number; state: string | null; leave: boolean },
  now: number,
): SqlStatement {
  return db
    .prepare(
      `UPDATE gateway_workflow_runs SET next_entry = ?, resume_state = ?, attempt_live = ?, claimed_at = ?
       WHERE owner = ? AND id = ? AND ${HELD}`,
    )
    .bind(
      checkpoint.nextEntry,
      checkpoint.state,
      checkpoint.leave ? 0 : 1,
      now,
      owner,
      runId,
      holder.jobId,
      holder.attempt,
    );
}

/** Leave a background run to its next attempt, before this one began anything. */
export async function releaseRun(db: SqlDatabase, owner: string, runId: string, holder: RunHolder): Promise<void> {
  await db
    .prepare(`UPDATE gateway_workflow_runs SET attempt_live = 0 WHERE owner = ? AND id = ? AND ${HELD}`)
    .bind(owner, runId, holder.jobId, holder.attempt)
    .run();
}

/**
 * End cancelled background runs at once, with what they still asked for: for more of them than can be
 * ended one by one.
 */
export function endRunsStatements(db: SqlDatabase, runs: { owner: string; id: string }[], now: number): SqlStatement[] {
  // Two parameters for each, of the 100 a statement has.
  const [some, rest] = [runs.slice(0, 40), runs.slice(40)];
  if (some.length === 0) return [];
  const either = (sql: string) => some.map(() => sql).join(' OR ');
  return [
    db
      .prepare(
        `UPDATE gateway_workflow_runs SET status = 'failed', error_code = 'cancelled', resume_state = NULL,
           next_entry = NULL, outcome_unknown = COALESCE(attempt_live, 0), attempt_live = 0, finished_at = ?
         WHERE status = 'running' AND (${either('(owner = ? AND id = ?)')})`,
      )
      .bind(now, ...some.flatMap(({ owner, id }) => [owner, id])),
    db
      .prepare(
        `UPDATE approvals SET expires_at = ?, args_sealed = NULL, call_sealed = NULL
         WHERE status = 'pending' AND (${either('(owner = ? AND substr(call_scope, 1, 37) = ?)')})`,
      )
      .bind(now, ...some.flatMap(({ owner, id }) => [owner, `${id}/`])),
    ...endRunsStatements(db, rest, now),
  ];
}

/**
 * Claim a blocked run for a resume: it becomes `running`, claimed now, and its resume state is
 * cleared in the same statement, so two concurrent resumes cannot both continue it. The new claim
 * time keeps the scheduled purge from taking the resumed run for an abandoned one, however long the
 * approval took. For the `background` the state stays, as the run's first checkpoint. False
 * when the run was not blocked (or its resume window ended) any more, or its new job was stopped already.
 */
export async function claimBlockedRun(
  db: SqlDatabase,
  owner: string,
  runId: string,
  now: number,
  background: { jobId: string; deadlineAt: number } | null = null,
): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE gateway_workflow_runs SET status = 'running', resume_expires_at = NULL, claimed_at = ?1,
         resume_state = CASE WHEN ?2 IS NULL THEN NULL ELSE resume_state END,
         next_entry = CASE WHEN ?2 IS NULL THEN NULL ELSE blocked_entry END, deadline_at = ?2, job_id = ?5,
         attempt = NULL, attempt_live = 0
       WHERE owner = ?3 AND id = ?4 AND status = 'blocked' AND resume_expires_at > ?1
         AND (?5 IS NULL OR ${jobGoesOn('?5')})`,
    )
    .bind(now, background?.deadlineAt ?? null, owner, runId, background?.jobId ?? null)
    .run();
  return batchChanges(result) > 0;
}

/** Let a run wait for its approval again, as `was`: the job that was to resume it was taken back unstarted. */
export async function reopenBlockedRun(
  db: SqlDatabase,
  owner: string,
  was: Pick<RunToCarryOn, 'id' | 'jobId' | 'attempt' | 'resumeExpiresAt'>,
  jobId: string,
): Promise<void> {
  await db
    .prepare(
      `UPDATE gateway_workflow_runs SET status = 'blocked', resume_expires_at = ?, next_entry = NULL,
         deadline_at = NULL, job_id = ?, attempt = ?
       WHERE owner = ? AND id = ? AND job_id = ? AND status = 'running' AND attempt IS NULL`,
    )
    .bind(was.resumeExpiresAt, was.jobId, was.attempt, owner, was.id, jobId)
    .run();
}

/** End a blocked run that can no longer be resumed (expired, changed workflow); its state is dropped. */
export async function abandonBlockedRun(
  db: SqlDatabase,
  owner: string,
  runId: string,
  errorCode: string,
  now: number,
  event?: BatchExtension,
): Promise<void> {
  const update = db
    .prepare(
      `UPDATE gateway_workflow_runs SET status = 'failed', error_code = ?, resume_state = NULL,
         resume_expires_at = NULL, job_id = NULL, finished_at = ?
       WHERE owner = ? AND id = ? AND status = 'blocked'`,
    )
    .bind(errorCode, now, owner, runId);
  const results = await db.batch([...(event?.statements ?? []), update]);
  event?.afterCommit?.(results);
}

export async function listRuns(
  db: SqlDatabase,
  owner: string,
  workflowId: string,
  page: { limit: number; offset: number },
): Promise<{ items: WorkflowRun[]; nextOffset: number | null }> {
  const { results } = await db
    .prepare(
      `SELECT ${RUN_COLUMNS} FROM gateway_workflow_runs WHERE owner = ? AND workflow_id = ?
       ORDER BY started_at DESC, id DESC LIMIT ? OFFSET ?`,
    )
    .bind(owner, workflowId, page.limit + 1, page.offset)
    .all<RunRow>();
  return {
    items: results.slice(0, page.limit).map(runOf),
    nextOffset: results.length > page.limit ? page.offset + page.limit : null,
  };
}

export async function getRun(
  db: SqlDatabase,
  owner: string,
  runId: string,
): Promise<{ run: WorkflowRun; steps: RunStep[] } | null> {
  const row = await db
    .prepare(`SELECT ${RUN_COLUMNS} FROM gateway_workflow_runs WHERE owner = ? AND id = ?`)
    .bind(owner, runId)
    .first<RunRow>();
  if (!row) return null;
  const { results } = await db
    .prepare(
      `SELECT step_id, position, server, tool, status, error_code, outcome_unknown, attempts, duration_ms, fingerprint,
         args_digest, invocation_id, approval_id, finished_at
       FROM gateway_workflow_run_steps WHERE owner = ? AND run_id = ? ORDER BY position`,
    )
    .bind(owner, runId)
    .all<StepRow>();
  return { run: runOf(row), steps: results.map(stepOf) };
}

/** Statements one scheduled retention run issues (one batch). */
export const WORKFLOW_PURGE_STATEMENTS = 4;

export interface WorkflowPurgeResult {
  /** Blocked runs whose resume window ended, now failed with `resume_expired`. */
  expired: number;
  /** Runs a stopped runtime abandoned, now failed with `interrupted`. */
  interrupted: number;
  /** Runs past their retention deleted with their steps. */
  deleted: number;
}

/**
 * Scheduled retention over every owner, at most {@link WORKFLOW_PURGE_LIMIT} rows per statement in
 * one batch: blocked runs whose resume window ended lose their sealed state and fail
 * (`resume_expired`), runs still `running` long after any deadline since a runtime last started or
 * resumed them (their claim, not their first start) fail (`interrupted`), and runs started before
 * the retention are deleted with their steps (the oldest first, the same rows for both deletes).
 * Reads no values; idempotent, and a backlog continues on the next run.
 */
export async function purgeWorkflowRuns(db: SqlDatabase, now: number): Promise<WorkflowPurgeResult> {
  const cutoff = now - WORKFLOW_RUN_RETENTION_MS;
  const oldest = `SELECT owner, id FROM gateway_workflow_runs WHERE started_at < ?
    ORDER BY started_at, owner, id LIMIT ${WORKFLOW_PURGE_LIMIT}`;
  const results = await db.batch([
    db
      .prepare(
        `UPDATE gateway_workflow_runs SET status = 'failed', error_code = 'resume_expired', resume_state = NULL,
           resume_expires_at = NULL, finished_at = ?
         WHERE rowid IN (SELECT rowid FROM gateway_workflow_runs WHERE status = 'blocked' AND resume_expires_at <= ?
           LIMIT ${WORKFLOW_PURGE_LIMIT})`,
      )
      .bind(now, now),
    db
      .prepare(
        `UPDATE gateway_workflow_runs SET status = 'failed', error_code = 'interrupted', resume_state = NULL, finished_at = ?1
         WHERE rowid IN (SELECT rowid FROM gateway_workflow_runs WHERE status = 'running'
           AND claimed_at < ?2 AND (deadline_at IS NULL OR deadline_at < ?3)
           LIMIT ${WORKFLOW_PURGE_LIMIT})`,
      )
      .bind(now, now - ABANDONED_RUN_AFTER_MS, now - ABANDONED_BACKGROUND_RUN_AFTER_MS),
    db.prepare(`DELETE FROM gateway_workflow_run_steps WHERE (owner, run_id) IN (${oldest})`).bind(cutoff),
    db.prepare(`DELETE FROM gateway_workflow_runs WHERE (owner, id) IN (${oldest})`).bind(cutoff),
  ]);
  return {
    expired: batchChanges(results[0]),
    interrupted: batchChanges(results[1]),
    deleted: batchChanges(results[3]),
  };
}
