import type { RunRequest, RunSnapshot, RunState, SwarmError } from '@agentkit-mcp/swarm';
import { batchChanges, type ChangeCommit, type SqlDatabase, type SqlValue } from '../store/sql.js';
import type { JobOrigin, JobPrincipal } from '../tasks/job-store.js';
import { SWARM_LIMITS } from './limits.js';
import type { SwarmTerms } from './terms.js';

/**
 * How far the gateway got with a run: `starting` until the runtime confirmed it stored the run,
 * `running` until its outcome is recorded, `reconciling` while only money is still unclear, then
 * `ended`.
 */
export type RunPhase = 'starting' | 'running' | 'reconciling' | 'ended';
/** `starting` is the gateway's own: the runtime has not confirmed the run yet. */
export type GatewayRunState = RunState | 'starting';

export interface StoredRun {
  owner: string;
  id: string;
  clientId: string;
  grantId: string | null;
  requestDigest: string;
  /** Exactly what is submitted: repeating a submission must repeat this body. */
  request: RunRequest;
  origin: JobOrigin;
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
  capMicros: number;
  priceVersion: string;
  noticePercent: number;
  /** `fail` is the gateway's own: the run ended before it could be submitted. */
  ending: 'cancel' | 'revoke' | 'fail' | null;
  ownerPaused: boolean;
  checkedAt: number;
  createdAt: number;
  updatedAt: number;
  deadlineAt: number;
  expiresAt: number;
}

interface RunRow {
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
  cap_micros: number;
  price_version: string;
  notice_percent: number;
  ending: StoredRun['ending'];
  owner_paused: number;
  checked_at: number;
  created_at: number;
  updated_at: number;
  deadline_at: number;
  expires_at: number;
}

function toRun(row: RunRow): StoredRun {
  return {
    owner: row.owner,
    id: row.id,
    clientId: row.client_id,
    grantId: row.grant_id || null,
    requestDigest: row.request_digest,
    request: JSON.parse(row.request) as RunRequest,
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
    capMicros: row.cap_micros,
    priceVersion: row.price_version,
    noticePercent: row.notice_percent,
    ending: row.ending,
    ownerPaused: row.owner_paused === 1,
    checkedAt: row.checked_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deadlineAt: row.deadline_at,
    expiresAt: row.expires_at,
  };
}

export type ApprovalState = 'pending' | 'approved' | 'denied' | 'used';
export interface SpendApproval {
  owner: string;
  id: string;
  clientId: string;
  grantId: string | null;
  termsDigest: string;
  terms: SwarmTerms;
  state: ApprovalState;
  runId: string | null;
  decidedBy: string | null;
  createdAt: number;
  decidedAt: number | null;
  expiresAt: number;
}
interface ApprovalRow {
  owner: string;
  id: string;
  client_id: string;
  grant_id: string;
  terms_digest: string;
  terms: string;
  state: ApprovalState;
  run_id: string | null;
  decided_by: string | null;
  created_at: number;
  decided_at: number | null;
  expires_at: number;
}

function toApproval(row: ApprovalRow): SpendApproval {
  return {
    owner: row.owner,
    id: row.id,
    clientId: row.client_id,
    grantId: row.grant_id || null,
    termsDigest: row.terms_digest,
    terms: JSON.parse(row.terms) as SwarmTerms,
    state: row.state,
    runId: row.run_id,
    decidedBy: row.decided_by,
    createdAt: row.created_at,
    decidedAt: row.decided_at,
    expiresAt: row.expires_at,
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

const WORKING = `phase IN ('starting', 'running')`;
const NOT_STOPPED = 'NOT EXISTS (SELECT 1 FROM swarm_controls WHERE owner = ? AND stopped_at IS NOT NULL)';

/** SQL for runs, approvals and the emergency stop. Every statement names the owner it acts for. */
export function createSwarmStore(db: SqlDatabase) {
  return {
    async run(filter: RunFilter, id: string): Promise<StoredRun | null> {
      const where = filterSql(filter);
      const row = await db
        .prepare(`SELECT * FROM swarm_runs WHERE ${where.sql} AND id = ?`)
        .bind(...where.params, id)
        .first<RunRow>();
      return row ? toRun(row) : null;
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
     * Create the run and use up its approval in one transaction. Nothing is written unless the
     * approval is approved, unexpired and for the same terms, the owner has room for another running
     * run and has not stopped Swarm. Returns whether the run was created.
     */
    async insertRun(
      run: {
        request: RunRequest;
        digest: string;
        key: string;
        origin: JobOrigin;
        leaseId: string;
        approvalId: string;
      },
      now: number,
      commit: ChangeCommit,
    ): Promise<boolean> {
      const { request } = run;
      const { owner, clientId, grantId } = request.principal;
      const results = await commit(
        [
          db
            .prepare(
              `INSERT INTO swarm_runs (owner, id, client_id, grant_id, idempotency_key, request_digest, request, origin,
                 approval_id, lease_id, phase, state, cap_micros, price_version, checked_at, created_at, updated_at,
                 deadline_at, expires_at)
               SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'starting', 'starting', ?, ?, ?, ?, ?, ?, ?
               WHERE EXISTS (SELECT 1 FROM swarm_approvals WHERE owner = ? AND id = ? AND state = 'approved'
                   AND expires_at > ? AND terms_digest = ?)
                 AND (SELECT COUNT(*) FROM swarm_runs WHERE owner = ? AND ${WORKING}) < ?
                 AND ${NOT_STOPPED}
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
              run.approvalId,
              run.leaseId,
              request.budget.capMicros,
              request.budget.priceVersion,
              now,
              now,
              now,
              request.deadlineAt,
              request.expiresAt,
              owner,
              run.approvalId,
              now,
              run.digest,
              owner,
              SWARM_LIMITS.runningRunsPerOwner,
              owner,
            ),
          db
            .prepare(
              `UPDATE swarm_approvals SET state = 'used', run_id = ?1 WHERE owner = ?2 AND id = ?3 AND state = 'approved'
                 AND EXISTS (SELECT 1 FROM swarm_runs WHERE owner = ?2 AND id = ?1)`,
            )
            .bind(request.runId, owner, run.approvalId),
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

    /** Note a check that changed nothing, and why the run is not further along. */
    async touch(run: StoredRun, reason: SwarmError | null, now: number): Promise<void> {
      await db
        .prepare('UPDATE swarm_runs SET checked_at = ?, reason = ? WHERE owner = ? AND id = ?')
        .bind(now, reason && JSON.stringify(reason), run.owner, run.id)
        .run();
    },

    /** Keep the newest snapshot; an answer that arrives late never replaces a newer one. */
    async saveSnapshot(run: StoredRun, snapshot: RunSnapshot, now: number): Promise<void> {
      await db
        .prepare(
          `UPDATE swarm_runs SET phase = CASE phase WHEN 'starting' THEN 'running' ELSE phase END, snapshot = ?1,
             state = ?2, reason = ?3, last_seq = ?4, checked_at = ?5, updated_at = ?5,
             submitted_at = COALESCE(submitted_at, ?5)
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
        )
        .run();
    },

    async finish(
      run: StoredRun,
      end: { phase: 'reconciling' | 'ended'; state: GatewayRunState; reason: SwarmError | null },
      now: number,
    ): Promise<void> {
      await db
        .prepare(
          `UPDATE swarm_runs SET phase = ?, state = ?, reason = ?, checked_at = ?, updated_at = ?
           WHERE owner = ? AND id = ? AND phase <> 'ended'`,
        )
        .bind(end.phase, end.state, end.reason && JSON.stringify(end.reason), now, now, run.owner, run.id)
        .run();
    },

    /** True for the one caller that moves the run past `percent` of its cap. */
    async reachNotice(run: StoredRun, percent: number): Promise<boolean> {
      const result = await db
        .prepare('UPDATE swarm_runs SET notice_percent = ?1 WHERE owner = ?2 AND id = ?3 AND notice_percent < ?1')
        .bind(percent, run.owner, run.id)
        .run();
      return result.meta.changes > 0;
    },

    async setCap(run: StoredRun, capMicros: number): Promise<void> {
      await db
        .prepare(`UPDATE swarm_runs SET cap_micros = ?1 WHERE owner = ?2 AND id = ?3 AND cap_micros < ?1`)
        .bind(capMicros, run.owner, run.id)
        .run();
    },

    async setOwnerPaused(run: StoredRun, paused: boolean): Promise<void> {
      await db
        .prepare('UPDATE swarm_runs SET owner_paused = ? WHERE owner = ? AND id = ?')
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
     * stop) of all of them, in the transaction that records it.
     */
    async revoke(input: { owner: string; clientId?: string; by: string }, now: number, commit: ChangeCommit) {
      const { owner } = input;
      const client = input.clientId ?? null;
      const statements = [
        db
          .prepare(
            `UPDATE swarm_runs SET ending = 'revoke', updated_at = ?1
             WHERE owner = ?2 AND ${WORKING} AND (?3 IS NULL OR client_id = ?3)`,
          )
          .bind(now, owner, client),
        db
          .prepare(
            `UPDATE swarm_approvals SET state = 'denied', decided_by = ?1, decided_at = ?2
             WHERE owner = ?3 AND state IN ('pending', 'approved') AND (?4 IS NULL OR client_id = ?4)`,
          )
          .bind(input.by, now, owner, client),
      ];
      if (client === null) {
        statements.push(
          db
            .prepare(
              `INSERT INTO swarm_controls (owner, stopped_at, updated_at) VALUES (?1, ?2, ?2)
               ON CONFLICT (owner) DO UPDATE SET stopped_at = COALESCE(stopped_at, ?2), updated_at = ?2`,
            )
            .bind(owner, now),
        );
      }
      await commit(statements);
    },

    async liftStop(owner: string, now: number, commit: ChangeCommit): Promise<void> {
      await commit([
        db.prepare('UPDATE swarm_controls SET stopped_at = NULL, updated_at = ? WHERE owner = ?').bind(now, owner),
      ]);
    },

    async stoppedAt(owner: string): Promise<number | null> {
      const row = await db
        .prepare('SELECT stopped_at FROM swarm_controls WHERE owner = ?')
        .bind(owner)
        .first<{ stopped_at: number | null }>();
      return row?.stopped_at ?? null;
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

    /** Approvals that may still spend: the ones to decide first, then the ones no agent used yet. */
    async pendingApprovals(owner: string, page: { limit: number; offset: number }, now: number) {
      const { results } = await db
        .prepare(
          `SELECT * FROM swarm_approvals WHERE owner = ? AND state IN ('pending', 'approved') AND expires_at > ?
           ORDER BY state = 'approved', created_at, id LIMIT ? OFFSET ?`,
        )
        .bind(owner, now, page.limit, page.offset)
        .all<ApprovalRow>();
      return results.map(toApproval);
    },

    /** Ask for a decision. False when another request took the key, too many wait, or Swarm is stopped. */
    async insertApproval(
      input: { principal: JobPrincipal; id: string; key: string; digest: string; terms: SwarmTerms },
      now: number,
      commit: ChangeCommit,
    ): Promise<boolean> {
      const { owner, clientId, grantId } = input.principal;
      const open = `SELECT COUNT(*) FROM swarm_approvals WHERE owner = ? AND state = 'pending' AND expires_at > ?`;
      const results = await commit(
        [
          db
            .prepare(
              `INSERT INTO swarm_approvals (owner, id, client_id, grant_id, idempotency_key, terms_digest, terms, state,
                 created_at, expires_at)
               SELECT ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?
               WHERE (${open}) < ? AND (${open} AND client_id = ?) < ? AND ${NOT_STOPPED}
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
              now + SWARM_LIMITS.approvalTtlMs,
              owner,
              now,
              SWARM_LIMITS.openApprovalsPerOwner,
              owner,
              now,
              clientId,
              SWARM_LIMITS.openApprovalsPerClient,
              owner,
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

    /** Decide a waiting approval once. An approval then has its own time to be used. */
    async decideApproval(
      approval: SpendApproval,
      decision: { state: 'approved' | 'denied'; by: string },
      now: number,
      commit: ChangeCommit,
    ): Promise<boolean> {
      const open = `owner = ? AND id = ? AND state = 'pending' AND expires_at > ?`;
      const params = [approval.owner, approval.id, now];
      const results = await commit(
        [
          db
            .prepare(
              `UPDATE swarm_approvals SET state = ?, decided_by = ?, decided_at = ?, expires_at = ? WHERE ${open}`,
            )
            .bind(decision.state, decision.by, now, now + SWARM_LIMITS.approvalTtlMs, ...params),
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

    /** Delete finished runs past their expiry and approvals nobody can use. The ledger stays. */
    async purge(now: number, limit: number): Promise<number> {
      const results = await db.batch([
        db
          .prepare(
            `DELETE FROM swarm_runs WHERE rowid IN
               (SELECT rowid FROM swarm_runs WHERE phase = 'ended' AND expires_at <= ? LIMIT ?)`,
          )
          .bind(now, limit),
        db
          .prepare(
            'DELETE FROM swarm_approvals WHERE rowid IN (SELECT rowid FROM swarm_approvals WHERE expires_at <= ? LIMIT ?)',
          )
          .bind(now - SWARM_LIMITS.retentionMs, limit),
      ]);
      return results.reduce<number>((sum, result) => sum + batchChanges(result), 0);
    },
  };
}
export type SwarmStore = ReturnType<typeof createSwarmStore>;
