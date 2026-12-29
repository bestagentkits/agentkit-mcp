import {
  type AssignmentView,
  CONTRACT_LIMITS,
  type PurgeEvidence,
  type RunRequest,
  type RunSnapshot,
  type RunState,
  type SwarmError,
  TERMINAL_RUN_STATES,
} from '@agentkit-mcp/swarm';
import { type EventGuard, piecesStuckStatements, runEvent } from '../events/outbox.js';
import {
  batchChanges,
  batchRows,
  type ChangeCommit,
  type SqlDatabase,
  type SqlStatement,
  type SqlValue,
} from '../store/sql.js';
import type { JobOrigin, JobPrincipal } from '../tasks/job-store.js';
import { REVIEW_GRANT } from './github-access.js';
import { accessUnchanged } from './github-installation.js';
import { DEFAULT_RETENTION, runningRunsPerOwner, SWARM_LIMITS } from './limits.js';
import {
  type Allowance,
  allCostSql,
  dayOf,
  fitsSql,
  monthOf,
  type OperatorLimits,
  type OwnerLimits,
  operatorRoomSql,
  ownerCostSql,
  ownerSpentSql,
  periodSpentSql,
  repositoryBudgetSql,
  type SpendLimits,
} from './spend-limits.js';
import {
  artifactIdOf,
  firstGrantExpiry,
  retentionOf,
  type SwarmTerms,
  type TermsFile,
  type TermsRetention,
} from './terms.js';
import { TRIGGER_CLIENT_PREFIX } from './triggers/policy.js';
import { NEWLY_WAITS_SQL, toldSql, type WaitReason, waitingName } from './waits.js';

/**
 * How far the gateway got with a run: `starting` until the runtime confirmed it stored the run,
 * `running` until its outcome is recorded, `reconciling` while only money is still unclear, then
 * `ended`.
 */
export type RunPhase = 'starting' | 'running' | 'reconciling' | 'ended';
/** `starting` is the gateway's own: the runtime has not confirmed the run yet. */
export type GatewayRunState = RunState | 'starting';

/**
 * `open` until the files of the finished run are stored, `kept` while they can be read, `purging`
 * once the text is gone and the files are being deleted, then `purged`.
 */
export type ContentState = 'open' | 'kept' | 'purging' | 'purged';

export interface StoredRun {
  owner: string;
  id: string;
  clientId: string;
  grantId: string | null;
  requestDigest: string;
  /** Exactly what is submitted: repeating a submission must repeat this body. */
  request: RunRequest;
  origin: JobOrigin;
  /** The question a person was asked about this run, whether or not they had to answer it; empty without one. */
  approvalId: string;
  jobId: string | null;
  /** Chosen before the job is claimed, so a crash after the claim still knows its lease. */
  leaseId: string;
  phase: RunPhase;
  /** Set before the first submission. Null proves the runtime never heard of the run. */
  submittedAt: number | null;
  state: GatewayRunState;
  reason: SwarmError | null;
  snapshot: RunSnapshot | null;
  lastSeq: number;
  /** Null for a run without a cap. */
  capMicros: number | null;
  priceVersion: string;
  noticePercent: number;
  /** `fail` is the gateway's own: the run ended before it could be submitted. */
  ending: 'cancel' | 'revoke' | 'fail' | null;
  ownerPaused: boolean;
  /** Gateway fence while a client pause is in transit or awaiting reconciliation. */
  clientPauseId?: string;
  checkedAt: number;
  createdAt: number;
  updatedAt: number;
  deadlineAt: number;
  expiresAt: number;
  contentState: ContentState;
  /** When the content is deleted. Null until the run is over. */
  contentUntil: number | null;
  /** When the next step of storing or deleting content is due. Null when there is none. */
  contentNextAt: number | null;
  contentTries: number;
  /** Null for a run from before retention was part of the approval. */
  retention: TermsRetention | null;
  /** What the runtime last reported about deleting its own copies. */
  runtimePurge: PurgeEvidence | null;
  /** The client lost its access: files are the owner's alone. */
  withheld: boolean;
  /** The GitHub App installation that reaches the repository. Never part of an answer. */
  installationId: number | null;
  /** What the calls of connected tools are made from. Never part of an answer. */
  connectedTools: string | null;
  /** The worker selected at submission stays pinned for the lifetime of a run. */
  dedicatedCloud?: boolean;
}

export interface RunRow {
  owner: string;
  id: string;
  client_id: string;
  grant_id: string;
  request_digest: string;
  request: string;
  origin: JobOrigin;
  approval_id: string;
  job_id: string | null;
  lease_id: string;
  phase: RunPhase;
  submitted_at: number | null;
  state: GatewayRunState;
  reason: string | null;
  snapshot: string | null;
  last_seq: number;
  /** 0 for a run without a cap, but only the stored request says that a run has none. */
  cap_micros: number;
  price_version: string;
  notice_percent: number;
  ending: StoredRun['ending'];
  owner_paused: number;
  client_pause_id: string | null;
  checked_at: number;
  created_at: number;
  updated_at: number;
  deadline_at: number;
  expires_at: number;
  content_state: ContentState;
  content_until: number | null;
  content_next_at: number | null;
  content_tries: number;
  retention: string | null;
  runtime_purge: string | null;
  withheld: number;
  installation_id: number | null;
  connected_tools: string | null;
  cloud_id?: string | null;
}

export function toRun(row: RunRow): StoredRun {
  const request = JSON.parse(row.request) as RunRequest;
  return {
    owner: row.owner,
    id: row.id,
    clientId: row.client_id,
    grantId: row.grant_id || null,
    requestDigest: row.request_digest,
    request,
    origin: row.origin,
    approvalId: row.approval_id,
    jobId: row.job_id,
    leaseId: row.lease_id,
    phase: row.phase,
    submittedAt: row.submitted_at,
    state: row.state,
    reason: row.reason ? (JSON.parse(row.reason) as SwarmError) : null,
    snapshot: row.snapshot ? (JSON.parse(row.snapshot) as RunSnapshot) : null,
    lastSeq: row.last_seq,
    // Only an explicit null: a request without a budget, or without a cap in it, keeps the column's cap.
    capMicros: request.budget?.capMicros === null ? null : row.cap_micros,
    priceVersion: row.price_version,
    noticePercent: row.notice_percent,
    ending: row.ending,
    ownerPaused: row.owner_paused === 1,
    ...(row.client_pause_id && { clientPauseId: row.client_pause_id }),
    checkedAt: row.checked_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deadlineAt: row.deadline_at,
    expiresAt: row.expires_at,
    contentState: row.content_state,
    contentUntil: row.content_until,
    contentNextAt: row.content_next_at,
    contentTries: row.content_tries,
    retention: row.retention ? (JSON.parse(row.retention) as TermsRetention) : null,
    runtimePurge: row.runtime_purge ? (JSON.parse(row.runtime_purge) as PurgeEvidence) : null,
    withheld: row.withheld === 1,
    installationId: row.installation_id,
    connectedTools: row.connected_tools ?? null,
    dedicatedCloud: row.cloud_id != null,
  };
}

/** The cap the run works under, or null without one. A snapshot alone can never take a cap away. */
export const capOf = (run: StoredRun): number | null =>
  run.capMicros === null ? null : (run.snapshot?.spend.capMicros ?? run.capMicros);

export type ApprovalState = 'pending' | 'approved' | 'denied' | 'used';
export interface SpendApproval {
  owner: string;
  id: string;
  clientId: string;
  grantId: string | null;
  termsDigest: string;
  terms: SwarmTerms;
  /** The GitHub App installation that reaches the repository. Never part of an answer. */
  installationId: number | null;
  state: ApprovalState;
  runId: string | null;
  decidedBy: string | null;
  createdAt: number;
  decidedAt: number | null;
  expiresAt: number;
  /** The version of the owner's limits it was asked under. */
  limitsVersion: number;
}
interface ApprovalRow {
  owner: string;
  id: string;
  client_id: string;
  grant_id: string;
  terms_digest: string;
  terms: string;
  installation_id: number | null;
  state: ApprovalState;
  run_id: string | null;
  decided_by: string | null;
  created_at: number;
  decided_at: number | null;
  expires_at: number;
  limits_version: number;
}

function toApproval(row: ApprovalRow): SpendApproval {
  // Requests from before files and retention were part of the terms have neither.
  const terms = JSON.parse(row.terms) as Omit<SwarmTerms, 'files' | 'retention'> & Partial<SwarmTerms>;
  return {
    owner: row.owner,
    id: row.id,
    clientId: row.client_id,
    grantId: row.grant_id || null,
    termsDigest: row.terms_digest,
    terms: {
      ...terms,
      files: terms.files ?? [],
      retention: terms.retention ?? retentionOf(terms.privacy, DEFAULT_RETENTION),
    },
    installationId: row.installation_id,
    state: row.state,
    runId: row.run_id,
    decidedBy: row.decided_by,
    createdAt: row.created_at,
    decidedAt: row.decided_at,
    expiresAt: row.expires_at,
    limitsVersion: row.limits_version,
  };
}

/** Rows a caller may see: one owner's, or only those of one of their clients and sessions. */
export interface RunFilter {
  owner: string;
  client?: { clientId: string; grantId: string | null };
}
function filterSql(filter: RunFilter): { sql: string; params: SqlValue[] } {
  return filter.client
    ? {
        sql: 'owner = ? AND client_id = ? AND grant_id = ?',
        params: [filter.owner, filter.client.clientId, filter.client.grantId ?? ''],
      }
    : { sql: 'owner = ?', params: [filter.owner] };
}

/** States of a run, or of one of its assignments, that goes on only once a person did something. */
const STUCK_STATES: Partial<Record<RunState | AssignmentView['state'], WaitReason>> = {
  waiting_approval: 'approval',
  waiting_budget: 'budget',
};
const WORKING = `phase IN ('starting', 'running')`;
const operatorStop = (owner: string) =>
  `(SELECT stopped_at FROM swarm_operator_stops WHERE owner = ${owner} ORDER BY version DESC LIMIT 1)`;
/** An operator stop is independent of both the owner's Swarm and gateway stops (ADR 0061). */
const notStopped = (owner: string) =>
  `NOT EXISTS (SELECT 1 FROM swarm_controls WHERE owner = ${owner} AND stopped_at IS NOT NULL)
     AND NOT EXISTS (SELECT 1 FROM owner_stops WHERE owner = ${owner})
     AND ${operatorStop(owner)} IS NULL`;
/** Whether an owner lets a client start or ask for anything, given as SQL expressions. */
const allowed = (owner: string, client: string) =>
  `${notStopped(owner)}
   AND NOT EXISTS (SELECT 1 FROM swarm_stopped_clients WHERE owner = ${owner} AND client_id = ${client})
   AND NOT EXISTS (SELECT 1 FROM swarm_triggers WHERE owner = ${owner} AND client_id = ${client}
     AND state <> 'active')`;

// The same live run must authorize both reservation and dispatch. Releasing a stop never clears
// ending on an already revoked run, even if the runtime has not been notified yet.
// A client pause changes state without setting owner_paused. Both must block live work.
const ELIGIBLE_RUN = `owner = ?1 AND ${WORKING} AND submitted_at IS NOT NULL
  AND state NOT IN (${TERMINAL_RUN_STATES.map((state) => `'${state}'`).join(', ')})
  AND ending IS NULL AND withheld = 0 AND deadline_at > ?3
    AND ${allowed('?1', 'swarm_runs.client_id')}`;
const UNPAUSED = "owner_paused = 0 AND client_pause_id IS NULL AND state <> 'paused'";
const LIVE_RUN = `${ELIGIBLE_RUN} AND ${UNPAUSED}`;
const ACTIVE_CALL = `id = ?2 AND ${LIVE_RUN}`;
/** Hosted standard runs without connected tools. */
export const LIVE_STANDARD_RUN = `${LIVE_RUN} AND cloud_id IS NULL AND content_state = 'open'
  AND connected_tools IS NULL AND COALESCE(json_array_length(request, '$.tools'),0)=0
  AND json_extract(request, '$.privacy') = 'standard'`;
const CALLABLE = `${ACTIVE_CALL} AND connected_tools IS NOT NULL`;
const MCP_READ = `${ACTIVE_CALL} AND cloud_id IS NULL AND json_extract(request, '$.agentkitMcp.expiresAt') > ?3`;

/** The version of the limits of an owner, given as an SQL expression. 0 before the first limit. */
const limitsVersion = (owner: string) =>
  `COALESCE((SELECT limits_version FROM swarm_controls WHERE owner = ${owner}), 0)`;

/** Whether an approval was asked for under the limits its owner has now. Nobody can use any other. */
const CURRENT_LIMITS = `limits_version = ${limitsVersion('swarm_approvals.owner')}`;

/** While this holds, a run's row may carry what the run was about. Afterwards nothing puts it back. */
const HOLDS_CONTENT = `content_state IN ('open', 'kept')`;
/** Why a run ended, without words that could quote its work. */
export const bareReason = (reason: SwarmError | null): SwarmError | null =>
  reason && { ...reason, message: 'The details were deleted with the content of the run' };
/** What a run cost and how it ended, without what it did. */
const bareSnapshot = (snapshot: RunSnapshot): RunSnapshot => ({
  ...snapshot,
  reason: bareReason(snapshot.reason),
  assignments: [],
});
const json = (value: object | null) => value && JSON.stringify(value);

/**
 * Ends every unfinished run and voids every open approval of an owner, or of one of their clients. The
 * reconciler then stops each run at the runtime.
 */
export function stopRunsStatements(
  db: SqlDatabase,
  input: { owner: string; clientId?: string; by: string },
  now: number,
): SqlStatement[] {
  const client = input.clientId ?? null;
  return [
    db
      .prepare(
        `UPDATE swarm_runs SET ending = 'revoke', updated_at = ?1
         WHERE owner = ?2 AND ${WORKING} AND (?3 IS NULL OR client_id = ?3)`,
      )
      .bind(now, input.owner, client),
    db
      .prepare(
        `UPDATE swarm_approvals SET state = 'denied', decided_by = ?1, decided_at = ?2
         WHERE owner = ?3 AND state IN ('pending', 'approved') AND (?4 IS NULL OR client_id = ?4)`,
      )
      .bind(input.by, now, input.owner, client),
  ];
}

/** SQL for runs, approvals and the emergency stop. Every statement names the owner it acts for. */
export function createSwarmStore(db: SqlDatabase, options: { events?: boolean; ownerSlots?: number } = {}) {
  /**
   * The statements that tell the owner's webhooks about a run about to move, for the same batch and
   * before the update; none while MCP Events are off. The scheduled run delivers them.
   */
  async function notices(
    run: StoredRun,
    fact:
      | { type: 'run.finished'; status: string; errorCode: string | null }
      | { type: 'run.stuck'; reason: WaitReason },
    moves: EventGuard,
    now: number,
  ): Promise<SqlStatement[]> {
    if (!options.events) return [];
    const about = { owner: run.owner, at: now, kind: 'swarm' as const, runId: run.id, workflowId: null };
    const { statements } = await runEvent(
      db,
      { ...about, ...fact },
      {
        sql: `EXISTS (SELECT 1 FROM swarm_runs WHERE owner = ? AND id = ? AND ${moves.sql})`,
        values: [run.owner, run.id, ...moves.values],
      },
    );
    return statements;
  }

  /** `run.stuck` for a snapshot about to replace an older one, when somebody waits who did not before. */
  async function stuckNotices(run: StoredRun, snapshot: RunSnapshot, now: number): Promise<SqlStatement[]> {
    const replaces = `${WORKING} AND (snapshot IS NULL OR json_extract(snapshot, '$.revision') <= ?)`;
    if (!run.request.closing) {
      const reason = STUCK_STATES[snapshot.state];
      if (!reason) return [];
      const moves = { sql: `state <> ? AND ${replaces}`, values: [snapshot.state, snapshot.revision] };
      return notices(run, { type: 'run.stuck', reason }, moves, now);
    }
    if (!options.events) return [];
    const pieces = snapshot.assignments.flatMap(({ id, state }) => {
      const reason = STUCK_STATES[state];
      const task = waitingName(id);
      return reason && task ? [{ assignmentId: id, reason, task }] : [];
    });
    if (pieces.length === 0) return [];
    // Compared with what the run remembers when the batch runs, so looks that overlap tell it once.
    return piecesStuckStatements(db, { owner: run.owner, runId: run.id, at: now }, pieces, {
      sql: `EXISTS (SELECT 1 FROM swarm_runs WHERE owner = ? AND id = ? AND ${replaces} AND ${NEWLY_WAITS_SQL})`,
      values: [run.owner, run.id, snapshot.revision, JSON.stringify(snapshot)],
    });
  }

  return {
    async run(filter: RunFilter, id: string): Promise<StoredRun | null> {
      const where = filterSql(filter);
      const row = await db
        .prepare(`SELECT * FROM swarm_runs WHERE ${where.sql} AND id = ?`)
        .bind(...where.params, id)
        .first<RunRow>();
      return row ? toRun(row) : null;
    },

    /** A run by its id alone, for the calls the runtime makes for it: who it belongs to is read here. */
    async runForTools(id: string): Promise<StoredRun | null> {
      const row = await db.prepare('SELECT * FROM swarm_runs WHERE id = ?').bind(id).first<RunRow>();
      return row ? toRun(row) : null;
    },

    /** One read fences all referenced uploads and every stop against the same live run. */
    async documentAccess(owner: string, id: string, now: number) {
      const row = await db
        .prepare(`SELECT *, (${UNPAUSED}) AS unpaused FROM swarm_runs WHERE id = ?2 AND ${ELIGIBLE_RUN}
        AND content_state='open' AND cloud_id IS NULL AND json_extract(request,'$.privacy')='standard'
        AND NOT EXISTS (
          SELECT 1 FROM json_each(swarm_runs.request,'$.inputs') f
          WHERE json_extract(f.value,'$.source') IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM artifacts a WHERE a.id=json_extract(f.value,'$.source.artifactId')
            AND a.owner=swarm_runs.owner AND a.client_id=swarm_runs.client_id
            AND a.grant_id IS json_extract(swarm_runs.request,'$.principal.grantId')
            AND a.status='ready' AND a.origin='upload'
            AND a.sha256=json_extract(f.value,'$.source.sha256') AND a.size=json_extract(f.value,'$.source.bytes')
            AND a.mime_type=json_extract(f.value,'$.source.mediaType')
            AND a.expires_at>=json_extract(f.value,'$.source.expiresAt')
            AND json_extract(f.value,'$.source.expiresAt')>?3
          )
        )`)
        .bind(owner, id, now)
        .first<RunRow & { unpaused: number }>();
      return { run: row?.unpaused === 1 ? toRun(row) : null, paused: row?.unpaused === 0 };
    },

    async allowSkillMcp(owner: string, id: string, at: number, count: boolean) {
      const query = count
        ? `UPDATE swarm_runs SET tool_calls = tool_calls + 1 WHERE ${MCP_READ} AND tool_calls < ?4 RETURNING tool_calls`
        : `SELECT 1 FROM swarm_runs WHERE ${MCP_READ}`;
      return !!(await db
        .prepare(query)
        .bind(owner, id, at, ...(count ? [CONTRACT_LIMITS.toolCalls] : []))
        .first());
    },

    /** Reserve a call only if both the run and the owner's controls still allow it. */
    async countToolCall(owner: string, id: string, most: number, now: number): Promise<boolean> {
      const row = await db
        .prepare(
          `UPDATE swarm_runs SET tool_calls = tool_calls + 1 WHERE ${CALLABLE} AND tool_calls < ?4 RETURNING tool_calls`,
        )
        .bind(owner, id, now, most)
        .first();
      return row !== null;
    },

    /** A reserved call can be the last one. Do not require room for another. */
    async mayDispatchTool(owner: string, id: string, now: number): Promise<boolean> {
      const row = await db.prepare(`SELECT 1 FROM swarm_runs WHERE ${CALLABLE}`).bind(owner, id, now).first();
      return row !== null;
    },

    /** Whether the owner lets this client's work go on: no stop of the owner or of the client. */
    async mayWork(owner: string, clientId: string): Promise<boolean> {
      const row = await db
        .prepare(`SELECT 1 AS open WHERE ${allowed('?1', '?2')}`)
        .bind(owner, clientId)
        .first<{ open: number }>();
      return row !== null;
    },

    async runByKey(principal: JobPrincipal, key: string): Promise<StoredRun | null> {
      const row = await db
        .prepare('SELECT * FROM swarm_runs WHERE owner = ? AND client_id = ? AND grant_id = ? AND idempotency_key = ?')
        .bind(principal.owner, principal.clientId, principal.grantId ?? '', key)
        .first<RunRow>();
      return row ? toRun(row) : null;
    },

    async runs(filter: RunFilter, page: { limit: number; offset: number }): Promise<StoredRun[]> {
      const where = filterSql(filter);
      const { results } = await db
        .prepare(`SELECT * FROM swarm_runs WHERE ${where.sql} ORDER BY created_at DESC, id LIMIT ? OFFSET ?`)
        .bind(...where.params, page.limit, page.offset)
        .all<RunRow>();
      return results.map(toRun);
    },

    /** The pull requests runs of this owner opened, or may have, for these issues. Latest first. */
    async draftsFor(
      owner: string,
      repositoryId: number,
      issues: readonly number[],
    ): Promise<{ issue: number; url: string; state: string }[]> {
      const { results } = await db
        .prepare(
          `SELECT json_extract(asked.value, '$.target.issue') AS issue, json_extract(effect.value, '$.state') AS state,
             COALESCE(json_extract(effect.value, '$.receipt'), json_extract(effect.value, '$.target')) AS url
           FROM swarm_runs r, json_each(r.request, '$.assignments') asked, json_each(r.snapshot, '$.assignments') done,
             json_each(done.value, '$.effects') effect
           WHERE r.owner = ?1 AND r.installation_id IS NOT NULL AND r.snapshot IS NOT NULL
             AND json_extract(asked.value, '$.target.repositoryId') = ?2
             AND json_extract(asked.value, '$.target.issue') IN (SELECT value FROM json_each(?3))
             AND json_extract(done.value, '$.id') = json_extract(asked.value, '$.id')
             AND json_extract(effect.value, '$.kind') = 'pull_request'
           ORDER BY r.created_at DESC, r.id`,
        )
        .bind(owner, repositoryId, JSON.stringify(issues))
        .all<{ issue: number; url: string; state: string }>();
      return results;
    },

    /** Runs whose outcome is not recorded, for one owner or one of their clients. */
    async working(owner: string, clientId?: string): Promise<StoredRun[]> {
      const { results } = await db
        .prepare(`SELECT * FROM swarm_runs WHERE owner = ?1 AND ${WORKING} AND (?2 IS NULL OR client_id = ?2)`)
        .bind(owner, clientId ?? null)
        .all<RunRow>();
      return results.map(toRun);
    },

    /** Unfinished runs of every owner that nobody checked since `before`, longest waiting first. */
    async due(before: number, limit: number): Promise<StoredRun[]> {
      const { results } = await db
        .prepare(
          `SELECT * FROM swarm_runs WHERE phase IN ('starting', 'running', 'reconciling') AND checked_at <= ?
           ORDER BY checked_at LIMIT ?`,
        )
        .bind(before, limit)
        .all<RunRow>();
      return results.map(toRun);
    },

    /**
     * Create the run, hold its cap and use up the question about it in one transaction. The cap has to
     * fit every limit at that moment: the sums of the day are taken inside the statement, so runs that
     * start together cannot pass a limit together. The owner's limits are those of `allowance`, as long
     * as their version is still the current one. Only an `approval` that is approved, unexpired, for the
     * same terms and asked under these limits passes them, never those of the operator. Without one the
     * person must not have refused this request. In both cases the owner has room for another running
     * run, stopped neither Swarm nor this client, and, for work on GitHub, is still connected as the
     * same GitHub user. Returns whether the run was created.
     */
    async insertRun(
      run: {
        cloudId?: string | undefined;
        request: RunRequest;
        digest: string;
        key: string;
        origin: JobOrigin;
        leaseId: string;
        /** Null for a run the limits let start. */
        approval: Pick<SpendApproval, 'id' | 'termsDigest'> | null;
        /** The question that was asked about this run, answered or not. */
        askedId: string | null;
        retention: TermsRetention;
        /** The files of the request, as its terms describe them. */
        files: readonly TermsFile[];
        installationId: number | null;
        checkingAt: number;
        /** Only of a run with connected tools. */
        connectedTools?: string | undefined;
        allowance: Pick<Allowance, 'owner' | 'client' | 'operator'>;
      },
      now: number,
      commit: ChangeCommit,
    ): Promise<boolean> {
      const { request, approval } = run;
      const access = accessUnchanged(
        run.installationId,
        request.assignments[0]?.target?.repositoryId ?? null,
        run.checkingAt,
      );
      const { owner: own, client: app, operator } = run.allowance;
      const day = dayOf(now);
      const month = monthOf(now);
      const daySql = { owner: '?1', from: '?22', to: '?23', except: '?2' };
      const monthSql = { owner: '?1', from: '?29', to: '?30', except: '?2' };
      const { owner, clientId, grantId } = request.principal;
      // A retry can give back an intent while this start waits. Only the same rule's full reservation
      // may fund the insert, under the key built by intentRunKey. Interactive starts have no such rule.
      const reservation = clientId.startsWith(TRIGGER_CLIENT_PREFIX)
        ? `AND EXISTS (SELECT 1 FROM swarm_triggers t JOIN swarm_trigger_intents i
               ON i.owner = t.owner AND i.repository_id = t.repository_id AND i.rule_id = t.id
             WHERE t.owner = ?1 AND t.client_id = ?3 AND t.repository_id = ?34 AND t.installation_id = ?17
               AND t.state = 'active' AND t.expires_at > ?13 AND t.per_run_micros = ?11
               AND i.cap_micros = ?11 AND 'gh-' || i.repository_id || '-' || i.issue || '-' || i.generation = ?5)`
        : '';
      const results = await commit(
        [
          db
            .prepare(
              `INSERT INTO swarm_runs (owner, id, client_id, grant_id, idempotency_key, request_digest, request, origin,
                 approval_id, lease_id, phase, state, cap_micros, price_version, checked_at, created_at, updated_at,
                 deadline_at, expires_at, retention, installation_id, cloud_id)
               SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 'starting', 'starting', ?11, ?12, ?13, ?13, ?13,
                 ?14, ?15, ?16, ?17, ?35
               WHERE (SELECT id FROM swarm_cloudflare WHERE owner=?1 AND active=1) IS ?35
                 AND CASE WHEN ?18 IS NULL THEN
                   NOT EXISTS (SELECT 1 FROM swarm_approvals WHERE owner = ?1 AND client_id = ?3 AND grant_id = ?4
                     AND idempotency_key = ?5 AND state = 'denied')
                   AND (?21 IS NULL OR ?11 <= ?21)
                   AND ${fitsSql('?24', ownerSpentSql(daySql), '?11')}
                   AND ${fitsSql('?28', periodSpentSql(monthSql), '?11')}
                   AND (?31 IS NULL OR ?11 <= ?31)
                   AND ${fitsSql('?32', periodSpentSql({ ...daySql, client: '?3' }), '?11')}
                   AND ${fitsSql('?33', periodSpentSql({ ...monthSql, client: '?3' }), '?11')}
                 ELSE EXISTS (SELECT 1 FROM swarm_approvals WHERE owner = ?1 AND id = ?9 AND state = 'approved'
                   AND expires_at > ?13 AND terms_digest = ?18 AND limits_version = ?19) END
                 AND (SELECT COUNT(*) FROM swarm_runs WHERE owner = ?1 AND ${WORKING}) < ?20
                 AND ${allowed('?1', '?3')}
                 ${reservation}
                 AND ${limitsVersion('?1')} = ?19
                 AND (?27 IS NULL OR EXISTS
                   (SELECT 1 FROM swarm_github_accounts WHERE owner = ?1 AND github_user_id = ?27
                     ${request.github?.reviewFeedback ? `AND updates_draft = ${REVIEW_GRANT}` : ''}))
                 AND ${repositoryBudgetSql(daySql, monthSql, '?34', { cap: '?11', verified: '?17 IS NOT NULL' })}
                 AND ${operatorRoomSql({ ...daySql, cap: '?11', perOwner: '?25', perDay: '?26' })}
                 AND ${access.sql}
               ON CONFLICT DO NOTHING`,
            )
            .bind(
              owner,
              request.runId,
              clientId,
              grantId ?? '',
              run.key,
              run.digest,
              JSON.stringify(request),
              run.origin,
              run.askedId ?? '',
              run.leaseId,
              request.budget.capMicros ?? 0,
              request.budget.priceVersion,
              now,
              request.deadlineAt,
              request.expiresAt,
              JSON.stringify(run.retention),
              run.installationId,
              approval?.termsDigest ?? null,
              own.version,
              options.ownerSlots ?? runningRunsPerOwner(),
              own.perRunMicros,
              day.from,
              day.to,
              own.perDayMicros,
              operator.perOwnerDayMicros,
              operator.perDayMicros,
              request.github?.userId ?? null,
              own.perMonthMicros,
              month.from,
              month.to,
              app?.perRunMicros ?? null,
              app?.perDayMicros ?? null,
              app?.perMonthMicros ?? null,
              request.assignments[0]?.target?.repositoryId ?? null,
              run.cloudId ?? null,
              ...access.params,
            ),
          db
            .prepare(
              `INSERT INTO swarm_ledger (owner, run_id, seq, kind, amount_micros, price_version, created_at, client_id, repository_id)
               SELECT owner, id, 0, 'hold', cap_micros, price_version, created_at, client_id,
                 json_extract(request, '$.assignments[0].target.repositoryId') FROM swarm_runs
               WHERE owner = ? AND id = ?
               ON CONFLICT DO NOTHING`,
            )
            .bind(owner, request.runId),
          db
            .prepare(
              `UPDATE swarm_approvals SET state = 'used', run_id = ?1
               WHERE owner = ?2 AND id = ?3 AND state IN ('pending', 'approved')
                 AND EXISTS (SELECT 1 FROM swarm_runs WHERE owner = ?2 AND id = ?1)`,
            )
            .bind(request.runId, owner, run.askedId ?? ''),
          ...(run.connectedTools
            ? [
                db
                  .prepare('UPDATE swarm_runs SET connected_tools = ? WHERE owner = ? AND id = ?')
                  .bind(run.connectedTools, request.principal.owner, request.runId),
              ]
            : []),
          ...(request.inputs ?? []).map((input) =>
            db
              .prepare(
                `INSERT INTO swarm_files (owner, run_id, ref, direction, assignment_id, runtime_id, kind, name,
                   media_type, bytes, sha256, version, artifact_id, state, created_at, updated_at)
                 SELECT ?1, ?2, ?3, 'input', ?10, ?3, 'file', ?4, ?5, ?6, ?7, 1, ?8, 'ready', ?9, ?9
                 WHERE EXISTS (SELECT 1 FROM swarm_runs WHERE owner = ?1 AND id = ?2)
                 ON CONFLICT DO NOTHING`,
              )
              .bind(
                owner,
                request.runId,
                input.id,
                input.name,
                input.source?.mediaType ?? input.mediaType,
                input.source?.bytes ?? input.bytes,
                input.source?.sha256 ?? input.sha256,
                artifactIdOf(input),
                now,
                run.files.find(({ id }) => id === artifactIdOf(input))?.assignmentId ?? null,
              ),
          ),
        ],
        {
          guard: {
            sql: 'EXISTS (SELECT 1 FROM swarm_runs WHERE owner = ? AND id = ?)',
            params: [owner, request.runId],
          },
          applied: (rows) => batchChanges(rows[0]) > 0,
        },
      );
      return batchChanges(results[0]) > 0;
    },

    async setJob(run: StoredRun, jobId: string): Promise<void> {
      await db
        .prepare('UPDATE swarm_runs SET job_id = ? WHERE owner = ? AND id = ?')
        .bind(jobId, run.owner, run.id)
        .run();
    },

    /** Record that the runtime may know the run from now on. False when the run was ended first. */
    async markSubmitted(run: StoredRun, now: number): Promise<boolean> {
      const result = await db
        .prepare(
          `UPDATE swarm_runs SET submitted_at = ?
           WHERE owner = ? AND id = ? AND submitted_at IS NULL AND ending IS NULL AND phase = 'starting'`,
        )
        .bind(now, run.owner, run.id)
        .run();
      return result.meta.changes > 0;
    },

    /**
     * Claim the end of a run that was never submitted, so that it cannot be submitted any more. True
     * again when repeated after a crash; false once the runtime may know the run.
     */
    async claimUnsubmitted(run: StoredRun, now: number): Promise<boolean> {
      const result = await db
        .prepare(
          `UPDATE swarm_runs SET ending = COALESCE(ending, 'fail'), updated_at = ?
           WHERE owner = ? AND id = ? AND submitted_at IS NULL AND phase = 'starting'`,
        )
        .bind(now, run.owner, run.id)
        .run();
      return result.meta.changes > 0;
    },

    /** Move a run whose check failed to the back of the queue, so it does not hold up the others. */
    async defer(run: StoredRun, now: number): Promise<void> {
      await db
        .prepare('UPDATE swarm_runs SET checked_at = ? WHERE owner = ? AND id = ?')
        .bind(now, run.owner, run.id)
        .run();
    },

    /**
     * Note a check that changed nothing, and why the run is not further along. A run that is over keeps
     * the reason it ended with: what it cost is read from that, and a failed check says nothing about it.
     */
    async touch(run: StoredRun, reason: SwarmError | null, now: number): Promise<void> {
      await db
        .prepare(
          `UPDATE swarm_runs SET checked_at = ?, reason = CASE
             WHEN phase IN ('reconciling', 'ended') THEN reason WHEN ${HOLDS_CONTENT} THEN ? ELSE ? END
           WHERE owner = ? AND id = ?`,
        )
        .bind(now, json(reason), json(bareReason(reason)), run.owner, run.id)
        .run();
    },

    /** Keep the newest snapshot; an answer that arrives late never replaces a newer one. */
    async saveSnapshot(run: StoredRun, snapshot: RunSnapshot, now: number): Promise<void> {
      const stuck = await stuckNotices(run, snapshot, now);
      const update = db
        .prepare(
          `UPDATE swarm_runs SET phase = CASE phase WHEN 'starting' THEN 'running' ELSE phase END,
             snapshot = CASE WHEN ${HOLDS_CONTENT} THEN ?1 ELSE ?9 END,
             state = ?2, reason = CASE WHEN ${HOLDS_CONTENT} THEN ?3 ELSE ?10 END, last_seq = ?4, checked_at = ?5, updated_at = ?5,
             submitted_at = COALESCE(submitted_at, ?5), stuck_told = ${toldSql('?1')}
           WHERE owner = ?6 AND id = ?7
             AND (snapshot IS NULL OR json_extract(snapshot, '$.revision') <= ?8)`,
        )
        .bind(
          JSON.stringify(snapshot),
          snapshot.state,
          snapshot.reason && JSON.stringify(snapshot.reason),
          snapshot.lastSeq,
          now,
          run.owner,
          run.id,
          snapshot.revision,
          JSON.stringify(bareSnapshot(snapshot)),
          json(bareReason(snapshot.reason)),
        );
      await db.batch([...stuck, update]);
    },

    async finish(
      run: StoredRun,
      end: { phase: 'reconciling' | 'ended'; state: GatewayRunState; reason: SwarmError | null },
      now: number,
    ): Promise<void> {
      const finished = await notices(
        run,
        { type: 'run.finished', status: end.state, errorCode: end.reason?.code ?? null },
        // Only the money of a run in `reconciling` is still open: it was reported when it ended.
        { sql: WORKING, values: [] },
        now,
      );
      const update = db
        .prepare(
          `UPDATE swarm_runs SET phase = ?1, state = ?2, client_pause_id = NULL, reason = CASE WHEN ${HOLDS_CONTENT} THEN ?3 ELSE ?4 END,
             checked_at = ?5, updated_at = ?5, content_next_at = COALESCE(content_next_at, ?5)
           WHERE owner = ?6 AND id = ?7 AND phase <> 'ended'`,
        )
        .bind(end.phase, end.state, json(end.reason), json(bareReason(end.reason)), now, run.owner, run.id);
      await db.batch([...finished, update]);
    },

    /** True for the one caller that moves the run past `percent` of its cap. */
    async reachNotice(run: StoredRun, percent: number): Promise<boolean> {
      const result = await db
        .prepare('UPDATE swarm_runs SET notice_percent = ?1 WHERE owner = ?2 AND id = ?3 AND notice_percent < ?1')
        .bind(percent, run.owner, run.id)
        .run();
      return result.meta.changes > 0;
    },

    /** Last check before sending a new command, including a replay after the hold was extended. */
    async mayCommand(run: StoredRun): Promise<boolean> {
      const row = await db
        .prepare(
          "SELECT 1 AS commandable FROM swarm_runs WHERE owner = ? AND id = ? AND phase = 'running' AND ending IS NULL",
        )
        .bind(run.owner, run.id)
        .first();
      return row !== null;
    },

    async setCap(run: StoredRun, capMicros: number): Promise<void> {
      await db
        .prepare(`UPDATE swarm_runs SET cap_micros = ?1 WHERE owner = ?2 AND id = ?3 AND cap_micros < ?1`)
        .bind(capMicros, run.owner, run.id)
        .run();
    },

    /** Fence gateway effects before dispatch. An older reply cannot clear a more recent pause. */
    async clientPause(run: StoredRun, from: string | undefined, to: string | undefined): Promise<boolean> {
      const result = await db
        .prepare(
          "UPDATE swarm_runs SET client_pause_id = ? WHERE owner = ? AND id = ? AND client_pause_id IS ? AND phase = 'running' AND ending IS NULL",
        )
        .bind(to ?? null, run.owner, run.id, from ?? null)
        .run();
      return result.meta.changes > 0;
    },

    async setOwnerPaused(run: StoredRun, paused: boolean): Promise<void> {
      await db
        .prepare('UPDATE swarm_runs SET owner_paused = ? WHERE owner = ? AND id = ? AND ending IS NULL')
        .bind(paused ? 1 : 0, run.owner, run.id)
        .run();
    },

    async requestCancel(run: StoredRun, now: number): Promise<void> {
      await db
        .prepare(
          `UPDATE swarm_runs SET ending = 'cancel', updated_at = ? WHERE owner = ? AND id = ? AND ending IS NULL AND ${WORKING}`,
        )
        .bind(now, run.owner, run.id)
        .run();
    },

    /**
     * End every unfinished run and void every open approval, of one client or (with the emergency
     * stop) of all of them, in the transaction that records it. A client that lost its access starts
     * nothing more, whatever token it holds, and loses the files of its runs too: they move to
     * `filesTo`, which also ends every link it was given.
     */
    async revoke(
      input: { owner: string; clientId?: string; by: string; filesTo: string },
      now: number,
      commit: ChangeCommit,
    ) {
      const { owner } = input;
      const client = input.clientId ?? null;
      const statements = stopRunsStatements(db, input, now);
      if (client === null) {
        statements.push(
          db
            .prepare(
              `INSERT INTO swarm_controls (owner, stopped_at, updated_at) VALUES (?1, ?2, ?2)
               ON CONFLICT (owner) DO UPDATE SET stopped_at = COALESCE(stopped_at, ?2), updated_at = ?2`,
            )
            .bind(owner, now),
        );
      } else {
        statements.push(
          db
            .prepare(
              `INSERT INTO swarm_stopped_clients (owner, client_id, stopped_at) VALUES (?, ?, ?)
               ON CONFLICT DO NOTHING`,
            )
            .bind(owner, client, now),
          db.prepare('UPDATE swarm_runs SET withheld = 1 WHERE owner = ? AND client_id = ?').bind(owner, client),
          db
            .prepare(
              `UPDATE artifacts SET client_id = ?, grant_id = NULL, updated_at = ?
               WHERE owner = ? AND client_id = ? AND origin = 'swarm'`,
            )
            .bind(input.filesTo, now, owner, client),
        );
      }
      await commit(statements);
    },

    async liftStop(owner: string, now: number, commit: ChangeCommit): Promise<boolean> {
      // An owner cannot release an operator stop. Nor should a refused attempt release an owner
      // stop that must still hold when the operator later gives permission.
      const permitted = `${operatorStop('?1')} IS NULL`;
      const applied = (rows: readonly unknown[]) => batchRows<{ allowed: number }>(rows[0])[0]?.allowed === 1;
      const results = await commit(
        [
          db.prepare(`SELECT ${permitted} AS allowed`).bind(owner),
          db
            .prepare(`UPDATE swarm_controls SET stopped_at = NULL, updated_at = ?2 WHERE owner = ?1 AND ${permitted}`)
            .bind(owner, now),
        ],
        { guard: { sql: `${operatorStop('?')} IS NULL`, params: [owner] }, applied },
      );
      return applied(results);
    },

    /** Whether an owner or operator stop blocks new runs. */
    async mayNotStart(owner: string): Promise<boolean> {
      const row = await db
        .prepare(`SELECT 1 AS open WHERE ${notStopped('?1')}`)
        .bind(owner)
        .first<{ open: number }>();
      return row === null;
    },

    /** Let a stopped client start runs again. What it lost with the stop stays the owner's. */
    async allowClient(owner: string, clientId: string, commit: ChangeCommit): Promise<void> {
      await commit([
        db.prepare('DELETE FROM swarm_stopped_clients WHERE owner = ? AND client_id = ?').bind(owner, clientId),
      ]);
    },

    /** The clients an owner stopped, latest first. */
    async stoppedClients(owner: string): Promise<{ clientId: string; stoppedAt: number }[]> {
      const { results } = await db
        .prepare(
          `SELECT client_id, stopped_at FROM swarm_stopped_clients WHERE owner = ?
           ORDER BY stopped_at DESC, client_id LIMIT ?`,
        )
        .bind(owner, SWARM_LIMITS.stoppedAppsListed)
        .all<{ client_id: string; stopped_at: number }>();
      return results.map((row) => ({ clientId: row.client_id, stoppedAt: row.stopped_at }));
    },

    async isClientStopped(owner: string, clientId: string): Promise<boolean> {
      const row = await db
        .prepare('SELECT 1 AS stopped FROM swarm_stopped_clients WHERE owner = ? AND client_id = ?')
        .bind(owner, clientId)
        .first();
      return row !== null;
    },

    async stoppedAt(owner: string): Promise<number | null> {
      const row = await db
        .prepare(
          `SELECT COALESCE((SELECT stopped_at FROM swarm_controls WHERE owner = ?1), ${operatorStop('?1')}) AS stopped_at`,
        )
        .bind(owner)
        .first<{ stopped_at: number | null }>();
      return row?.stopped_at ?? null;
    },

    /**
     * The limits that apply to an owner and the app `clientId`, and what is used of them on the day
     * and in the month of `at`, without the run `except`.
     */
    async allowance(
      owner: string,
      at: number,
      operator: OperatorLimits,
      except = '',
      clientId = '',
    ): Promise<Allowance> {
      const day = dayOf(at);
      const month = monthOf(at);
      const sql = { owner: '?1', from: '?2', to: '?3', except: '?5' };
      const monthSql = { owner: '?1', from: '?7', to: '?8', except: '?5' };
      const ofApp = (sum: string) => `CASE WHEN a.owner IS NOT NULL THEN ${sum} END`;
      const row = await db
        .prepare(
          `SELECT c.run_limit, c.day_limit, c.month_limit, ${limitsVersion('?1')} AS version,
             a.client_id AS app, a.run_limit AS app_run_limit, a.day_limit AS app_day_limit,
             a.month_limit AS app_month_limit, ${ownerSpentSql(sql)} AS owner_used,
             ${periodSpentSql(monthSql)} AS month_used,
             ${ofApp(periodSpentSql({ ...sql, client: '?6' }))} AS app_day_used,
             ${ofApp(periodSpentSql({ ...monthSql, client: '?6' }))} AS app_month_used,
             ${ownerCostSql(sql)} AS owner_cost, CASE WHEN ?4 = 1 THEN ${allCostSql(sql)} END AS all_cost
           FROM (SELECT 1) LEFT JOIN swarm_controls c ON c.owner = ?1
             LEFT JOIN swarm_client_limits a ON a.owner = ?1 AND a.client_id = ?6`,
        )
        .bind(owner, day.from, day.to, operator.perDayMicros === null ? 0 : 1, except, clientId, month.from, month.to)
        .first<{
          run_limit: number | null;
          day_limit: number | null;
          month_limit: number | null;
          version: number;
          app: string | null;
          app_run_limit: number | null;
          app_day_limit: number | null;
          app_month_limit: number | null;
          owner_used: number | null;
          month_used: number | null;
          app_day_used: number | null;
          app_month_used: number | null;
          owner_cost: number | null;
          all_cost: number | null;
        }>();
      if (!row) throw new Error('The limits could not be read');
      return {
        owner: {
          perRunMicros: row.run_limit,
          perDayMicros: row.day_limit,
          perMonthMicros: row.month_limit,
          version: row.version,
        },
        client:
          row.app === null
            ? null
            : {
                perRunMicros: row.app_run_limit,
                perDayMicros: row.app_day_limit,
                perMonthMicros: row.app_month_limit,
              },
        operator,
        ownerUsedMicros: row.owner_used,
        monthUsedMicros: row.month_used,
        clientDayUsedMicros: row.app_day_used,
        clientMonthUsedMicros: row.app_month_used,
        ownerCostMicros: row.owner_cost,
        allCostMicros: row.all_cost,
      };
    },

    /** Remaining room under the hard limits for one repository. A raise excludes the run itself. */
    async repositoryBudget(
      owner: string,
      repositoryId: number | null,
      at: number,
      except = '',
    ): Promise<number | null> {
      if (repositoryId === null) {
        // The gateway has no verified identity for this target. No owner limit may be bypassed.
        return (await db
          .prepare(`SELECT 1 FROM swarm_repository_limits WHERE owner = ?1
          UNION ALL SELECT 1 FROM swarm_project_limits WHERE owner = ?1 LIMIT 1`)
          .bind(owner)
          .first())
          ? 0
          : null;
      }
      const day = dayOf(at);
      const month = monthOf(at);
      const budget = repositoryBudgetSql(
        { owner: '?1', from: '?2', to: '?3', except: '?4' },
        { from: '?5', to: '?6' },
        '?7',
      );
      const row = await db
        .prepare(`SELECT ${budget} AS amount`)
        .bind(owner, day.from, day.to, except, month.from, month.to, repositoryId)
        .first<{ amount: number | null }>();
      if (!row) throw new Error('The repository limits could not be read');
      return row.amount;
    },

    /** The owner's repository limits. Apps never see this list. */
    async repositoryLimits(owner: string, repositoryId?: number): Promise<({ repositoryId: number } & SpendLimits)[]> {
      const { results } = await db
        .prepare(
          `SELECT repository_id, run_limit, day_limit, month_limit FROM swarm_repository_limits
           WHERE owner = ?1 AND (?2 IS NULL OR repository_id = ?2) ORDER BY repository_id LIMIT ?3`,
        )
        .bind(owner, repositoryId ?? null, SWARM_LIMITS.limitedRepositoriesMax)
        .all<{
          repository_id: number;
          run_limit: number | null;
          day_limit: number | null;
          month_limit: number | null;
        }>();
      return results.map((row) => ({
        repositoryId: row.repository_id,
        perRunMicros: row.run_limit,
        perDayMicros: row.day_limit,
        perMonthMicros: row.month_limit,
      }));
    },

    async projectLimits(
      owner: string,
      members?: number[],
    ): Promise<({ projectRepositoryIds: number[] } & SpendLimits)[]> {
      const { results } = await db
        .prepare(
          `SELECT repository_ids, run_limit, day_limit, month_limit FROM swarm_project_limits
          WHERE owner = ?1 AND (?2 IS NULL OR repository_ids = ?2) ORDER BY repository_ids LIMIT ?3`,
        )
        .bind(owner, members ? JSON.stringify(members) : null, SWARM_LIMITS.limitedProjectsMax)
        .all<{
          repository_ids: string;
          run_limit: number | null;
          day_limit: number | null;
          month_limit: number | null;
        }>();
      return results.map((row) => ({
        projectRepositoryIds: JSON.parse(row.repository_ids) as number[],
        perRunMicros: row.run_limit,
        perDayMicros: row.day_limit,
        perMonthMicros: row.month_limit,
      }));
    },

    /** The apps an owner set limits for, or that of one app. */
    async clientLimits(owner: string, clientId?: string): Promise<({ clientId: string } & SpendLimits)[]> {
      const { results } = await db
        .prepare(
          `SELECT client_id, run_limit, day_limit, month_limit FROM swarm_client_limits
           WHERE owner = ?1 AND (?2 IS NULL OR client_id = ?2) ORDER BY client_id LIMIT ?3`,
        )
        .bind(owner, clientId ?? null, SWARM_LIMITS.limitedAppsMax)
        .all<{ client_id: string; run_limit: number | null; day_limit: number | null; month_limit: number | null }>();
      return results.map((row) => ({
        clientId: row.client_id,
        perRunMicros: row.run_limit,
        perDayMicros: row.day_limit,
        perMonthMicros: row.month_limit,
      }));
    },

    /**
     * Replace the limits of an owner, one app or one repository, unless any limit changed
     * since `version`. Returns whether it did. Open approvals stay good when the change allows more
     * and nothing less (`keepsApprovals`). A smaller scoped limit affects only matching approvals.
     */
    async setLimits(
      owner: string,
      limits: OwnerLimits & {
        keepsApprovals: boolean;
        clientId?: string | undefined;
        repositoryId?: number | undefined;
        projectRepositoryIds?: number[] | undefined;
      },
      now: number,
      commit: ChangeCommit,
    ): Promise<boolean> {
      const { perRunMicros, perDayMicros, perMonthMicros, version, clientId, repositoryId } = limits;
      const removes = perRunMicros === null && perDayMicros === null && perMonthMicros === null;
      /** Every change bumps the one version of the owner; that for an app touches nothing else there. */
      const members = limits.projectRepositoryIds ? JSON.stringify(limits.projectRepositoryIds) : null;
      const scope = clientId ?? repositoryId ?? members ?? undefined;
      const [table, column] = members
        ? ['swarm_project_limits', 'repository_ids']
        : repositoryId === undefined
          ? ['swarm_client_limits', 'client_id']
          : ['swarm_repository_limits', 'repository_id'];
      const bump =
        scope !== undefined
          ? db
              .prepare(
                `INSERT INTO swarm_controls (owner, updated_at, limits_version)
               SELECT ?1, ?2, ?3 + 1 WHERE ${limitsVersion('?1')} = ?3
               ON CONFLICT (owner) DO UPDATE SET updated_at = ?2, limits_version = ?3 + 1`,
              )
              .bind(owner, now, version)
          : db
              .prepare(
                `INSERT INTO swarm_controls (owner, updated_at, run_limit, day_limit, month_limit, limits_version)
               SELECT ?1, ?2, ?3, ?4, ?6, ?5 + 1 WHERE ${limitsVersion('?1')} = ?5
               ON CONFLICT (owner) DO UPDATE SET updated_at = ?2, run_limit = ?3, day_limit = ?4, month_limit = ?6,
                 limits_version = ?5 + 1`,
              )
              .bind(owner, now, perRunMicros, perDayMicros, version, perMonthMicros);
      // While the version is still the one the change was made from, so before the bump.
      const scoped =
        scope === undefined
          ? []
          : removes
            ? [
                db
                  .prepare(`DELETE FROM ${table} WHERE owner = ?1 AND ${column} = ?2 AND ${limitsVersion('?1')} = ?3`)
                  .bind(owner, scope, version),
              ]
            : [
                db
                  .prepare(
                    `INSERT INTO ${table} (owner, ${column}, run_limit, day_limit, month_limit, updated_at)
                   SELECT ?1, ?7, ?3, ?4, ?6, ?2 WHERE ${limitsVersion('?1')} = ?5
                   ON CONFLICT (owner, ${column}) DO UPDATE SET run_limit = ?3, day_limit = ?4, month_limit = ?6,
                     updated_at = ?2`,
                  )
                  .bind(owner, now, perRunMicros, perDayMicros, version, perMonthMicros, scope),
              ];
      const statements = [
        db
          .prepare(
            `UPDATE swarm_approvals SET limits_version = ?1 + 1 WHERE owner = ?2 AND limits_version = ?1
               AND state IN ('pending', 'approved') AND ${limitsVersion('?2')} = ?1
               AND (?3 = 1 OR client_id <> ?4
                 OR (?5 IS NOT NULL AND json_extract(terms, '$.repository.repositoryId') IS NOT ?5)
                 OR (?6 IS NOT NULL AND NOT EXISTS (SELECT 1 FROM json_each(?6)
                   WHERE value = json_extract(terms, '$.repository.repositoryId'))))`,
          )
          .bind(version, owner, limits.keepsApprovals ? 1 : 0, clientId ?? null, repositoryId ?? null, members),
        ...scoped,
        bump,
      ];
      const bumped = statements.length - 1;
      const results = await commit(statements, {
        before: true,
        guard: { sql: `${limitsVersion('?')} = ?`, params: [owner, version] },
        applied: (rows) => batchChanges(rows[bumped]) > 0,
      });
      return batchChanges(results[bumped]) > 0;
    },

    async approval(owner: string, id: string): Promise<SpendApproval | null> {
      const row = await db
        .prepare('SELECT * FROM swarm_approvals WHERE owner = ? AND id = ?')
        .bind(owner, id)
        .first<ApprovalRow>();
      return row ? toApproval(row) : null;
    },

    async approvalByKey(principal: JobPrincipal, key: string): Promise<SpendApproval | null> {
      const row = await db
        .prepare(
          'SELECT * FROM swarm_approvals WHERE owner = ? AND client_id = ? AND grant_id = ? AND idempotency_key = ?',
        )
        .bind(principal.owner, principal.clientId, principal.grantId ?? '', key)
        .first<ApprovalRow>();
      return row ? toApproval(row) : null;
    },

    /**
     * Approvals that may still spend: the ones to decide first, then the ones no agent used yet. One
     * from before the owner's limits changed no longer may.
     */
    async pendingApprovals(owner: string, page: { limit: number; offset: number }, now: number) {
      const { results } = await db
        .prepare(
          `SELECT * FROM swarm_approvals WHERE owner = ? AND state IN ('pending', 'approved') AND expires_at > ?
             AND ${CURRENT_LIMITS}
           ORDER BY state = 'approved', created_at, id LIMIT ? OFFSET ?`,
        )
        .bind(owner, now, page.limit, page.offset)
        .all<ApprovalRow>();
      return results.map(toApproval);
    },

    /** Ask for a decision. False when another request took the key, too many wait, or Swarm or the client is stopped. */
    async insertApproval(
      input: {
        principal: JobPrincipal;
        id: string;
        key: string;
        digest: string;
        terms: SwarmTerms;
        installationId: number | null;
        checkingAt: number;
        limitsVersion: number;
      },
      now: number,
      commit: ChangeCommit,
    ): Promise<boolean> {
      const { owner, clientId, grantId } = input.principal;
      const access = accessUnchanged(
        input.installationId,
        input.terms.repository?.repositoryId ?? null,
        input.checkingAt,
      );
      // Those from before the limits changed give room for new ones, up to a ceiling on all of them.
      const stored = `SELECT COUNT(*) FROM swarm_approvals WHERE owner = ? AND state = 'pending' AND expires_at > ?`;
      const open = `${stored} AND ${CURRENT_LIMITS}`;
      const results = await commit(
        [
          db
            .prepare(
              `INSERT INTO swarm_approvals (owner, id, client_id, grant_id, idempotency_key, terms_digest, terms, state,
                 created_at, expires_at, installation_id, limits_version)
               SELECT ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?
               WHERE (${open}) < ? AND (${open} AND client_id = ?) < ?
                 AND (${stored}) < ? AND (${stored} AND client_id = ?) < ? AND ${allowed('?', '?')}
                 AND ${access.sql}
                 AND NOT EXISTS (SELECT 1 FROM swarm_runs WHERE owner = ? AND client_id = ? AND grant_id = ? AND idempotency_key = ?)
               ON CONFLICT DO NOTHING`,
            )
            .bind(
              owner,
              input.id,
              clientId,
              grantId ?? '',
              input.key,
              input.digest,
              JSON.stringify(input.terms),
              now,
              Math.min(now + SWARM_LIMITS.approvalTtlMs, firstGrantExpiry(input.terms)),
              input.installationId,
              input.limitsVersion,
              owner,
              now,
              SWARM_LIMITS.openApprovalsPerOwner,
              owner,
              now,
              clientId,
              SWARM_LIMITS.openApprovalsPerClient,
              owner,
              now,
              SWARM_LIMITS.openApprovalsPerOwner * SWARM_LIMITS.supersededApprovalsFactor,
              owner,
              now,
              clientId,
              SWARM_LIMITS.openApprovalsPerClient * SWARM_LIMITS.supersededApprovalsFactor,
              // notStopped, then the stopped client and the trigger rule of this owner and client.
              owner,
              owner,
              owner,
              owner,
              clientId,
              owner,
              clientId,
              ...access.params,
              owner,
              clientId,
              grantId ?? '',
              input.key,
            ),
        ],
        {
          guard: {
            sql: 'EXISTS (SELECT 1 FROM swarm_approvals WHERE owner = ? AND id = ?)',
            params: [owner, input.id],
          },
          applied: (rows) => batchChanges(rows[0]) > 0,
        },
      );
      return batchChanges(results[0]) > 0;
    },

    /** Decide a waiting approval once, under the limits it was asked under. It then has its own time to be used. */
    async decideApproval(
      approval: SpendApproval,
      decision: { state: 'approved' | 'denied'; by: string },
      now: number,
      commit: ChangeCommit,
    ): Promise<boolean> {
      const open = `owner = ? AND id = ? AND state = 'pending' AND expires_at > ?${
        decision.state === 'approved' ? ` AND ${CURRENT_LIMITS}` : ''
      }`;
      const params = [approval.owner, approval.id, now];
      const results = await commit(
        [
          db
            .prepare(
              `UPDATE swarm_approvals SET state = ?, decided_by = ?, decided_at = ?, expires_at = ? WHERE ${open}`,
            )
            .bind(
              decision.state,
              decision.by,
              now,
              Math.min(now + SWARM_LIMITS.approvalTtlMs, firstGrantExpiry(approval.terms)),
              ...params,
            ),
        ],
        {
          // The evidence goes first: its condition is the state the change is about to leave.
          before: true,
          guard: { sql: `EXISTS (SELECT 1 FROM swarm_approvals WHERE ${open})`, params },
          applied: (rows) => batchChanges(rows[0]) > 0,
        },
      );
      return batchChanges(results[0]) > 0;
    },

    /**
     * Delete the records of runs whose content is gone, and approvals nobody can use: those of
     * private work as soon as they expired. The ledger stays.
     */
    async purge(now: number, recordsMs: number, limit: number): Promise<number> {
      const old = `SELECT %s FROM swarm_runs
        WHERE phase = 'ended' AND content_state = 'purged' AND content_next_at IS NULL
          AND expires_at <= ?1 AND expires_at + COALESCE(json_extract(retention, '$.recordsMs'), ?2) <= ?1
        ORDER BY expires_at, id LIMIT ?3`;
      const results = await db.batch([
        db.prepare(`DELETE FROM swarm_files WHERE run_id IN (${old.replace('%s', 'id')})`).bind(now, recordsMs, limit),
        db.prepare(`DELETE FROM swarm_runs WHERE rowid IN (${old.replace('%s', 'rowid')})`).bind(now, recordsMs, limit),
        db
          .prepare(
            `DELETE FROM swarm_approvals WHERE rowid IN (SELECT rowid FROM swarm_approvals WHERE expires_at <= ?1
               AND (expires_at <= ?2 OR (state <> 'used' AND json_extract(terms, '$.privacy') = 'private')) LIMIT ?3)`,
          )
          .bind(now, now - SWARM_LIMITS.retentionMs, limit),
      ]);
      return results.reduce<number>((sum, result) => sum + batchChanges(result), 0);
    },
  };
}
export type SwarmStore = ReturnType<typeof createSwarmStore>;
