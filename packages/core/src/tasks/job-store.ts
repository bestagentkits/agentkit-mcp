import { enterpriseBinding } from '../enterprise/ema-tokens.js';
import { canonicalJson } from '../policy/canonical-json.js';
import type { OwnerScope } from '../store/owner-scope.js';
import { batchChanges, type SqlDatabase, type SqlStatement, type SqlValue } from '../store/sql.js';

/**
 * Durable jobs: the storage and state machine behind MCP Tasks and the management API's long
 * operations. A job is created `working`, is executed by at most one runner at a time under a
 * fenced lease, and ends `completed`, `failed` or `cancelled`. The statuses are exactly the Tasks
 * extension's (`input_required` is stored and served, but no job kind asks for input yet).
 *
 * Every row is bound to the principal that created it: owner (the token subject), client and grant.
 * MCP reads match all three, so a handle never works for another tenant, another client of the same
 * user, or a token from a grant issued after a revocation. Every read and write filters on that
 * binding or on a fenced lease; nothing here trusts the job id alone.
 */

export const JOB_STATUSES = ['working', 'input_required', 'completed', 'failed', 'cancelled'] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];
const ACTIVE = "('working', 'input_required')";

/**
 * The kinds that carry a tool call past the request that made it (ADR 0064). They count toward a quota
 * of their own, so long calls never keep a person from refreshing a catalog, nor the reverse.
 */
export const TOOL_CALL_JOB = 'tool_call';
export const APPROVED_CALL_JOB = 'approved_call';
export const WORKFLOW_RUN_JOB = 'workflow_run';
/** A Code Mode run or function call (ADR 0067). */
export const CODE_RUN_JOB = 'code_run';
/** A call not started, or not resumed, by then is not sent any more: its caller has moved on. */
export const CALL_START_WINDOW_MS = 15 * 60_000;
/** How long maintenance leaves a call or run whose runtime stopped to the runner that settles it. */
const INTERRUPTED_CALL_GRACE_MS = 60 * 60_000;
const CALL_KINDS = `('${TOOL_CALL_JOB}', '${APPROVED_CALL_JOB}', '${WORKFLOW_RUN_JOB}', '${CODE_RUN_JOB}')`;

/** Whether the job is a tool call, or a run of them, in the background (ADR 0064, ADR 0066, ADR 0067). */
export const isCallJob = (kind: string): boolean => hasCallResult(kind) || kind === APPROVED_CALL_JOB;

/** Whether the job keeps, sealed, the answer its caller comes back for. */
export const hasCallResult = (kind: string): boolean =>
  kind === TOOL_CALL_JOB || kind === WORKFLOW_RUN_JOB || kind === CODE_RUN_JOB;

export function isTerminal(status: JobStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled';
}

/** Where a job was created. */
export type JobOrigin = 'mcp' | 'rest';

/** The principal a job is bound to. `grantId` is null for tokens that name no grant. */
export interface JobPrincipal {
  owner: string;
  clientId: string;
  grantId: string | null;
}

/** A JSON-RPC error object, as the Tasks extension's `failed` status carries it. */
export interface JobError {
  code: number;
  message: string;
  data?: Record<string, unknown>;
}

export interface Job {
  id: string;
  owner: string;
  clientId: string;
  grantId: string | null;
  /** Scope a caller must still hold to read or cancel the job over MCP. */
  requiredScope: string;
  kind: string;
  /** The resource the job acts on (for a catalog refresh, the connection id). */
  target: string | null;
  params: Record<string, unknown>;
  idempotencyKey: string | null;
  origin: JobOrigin;
  status: JobStatus;
  statusMessage: string | null;
  /** The final result of a `completed` job (for a tool call, its `CallToolResult`). */
  result: Record<string, unknown> | null;
  /** The JSON-RPC error of a `failed` job. */
  error: JobError | null;
  /** Times a runner claimed the job; above zero means an attempt may have started. */
  attempts: number;
  leaseId: string | null;
  leaseUntil: number | null;
  cancelRequestedAt: number | null;
  pollIntervalMs: number;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
}

interface JobRow {
  id: string;
  owner: string;
  client_id: string;
  grant_id: string | null;
  required_scope: string;
  kind: string;
  target: string | null;
  params: string;
  idempotency_key: string | null;
  origin: string;
  status: string;
  status_message: string | null;
  result: string | null;
  error: string | null;
  attempts: number;
  lease_id: string | null;
  lease_until: number | null;
  cancel_requested_at: number | null;
  poll_interval_ms: number;
  created_at: number;
  updated_at: number;
  expires_at: number;
}

function parseObject(text: string | null): Record<string, unknown> | null {
  if (text === null) return null;
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function toJob(row: JobRow): Job {
  const error = parseObject(row.error);
  return {
    id: row.id,
    owner: row.owner,
    clientId: row.client_id,
    grantId: row.grant_id,
    requiredScope: row.required_scope,
    kind: row.kind,
    target: row.target,
    params: parseObject(row.params) ?? {},
    idempotencyKey: row.idempotency_key,
    origin: row.origin === 'rest' ? 'rest' : 'mcp',
    status: (JOB_STATUSES as readonly string[]).includes(row.status) ? (row.status as JobStatus) : 'failed',
    statusMessage: row.status_message,
    result: parseObject(row.result),
    error:
      error && typeof error.code === 'number' && typeof error.message === 'string'
        ? (error as unknown as JobError)
        : null,
    attempts: row.attempts,
    leaseId: row.lease_id,
    leaseUntil: row.lease_until,
    cancelRequestedAt: row.cancel_requested_at,
    pollIntervalMs: row.poll_interval_ms,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    expiresAt: row.expires_at,
  };
}

/** An unguessable job handle: 256 random bits, base64url. */
export function newJobId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

/**
 * `sha256:<hex>` of what a creation asks for, so a reused idempotency key can be told apart. The
 * scope the job is bound to is part of it: a replay through a surface that needs another scope would
 * otherwise return a job that surface cannot read.
 */
async function requestDigest(input: NewJob): Promise<string> {
  const { kind, target, params, requiredScope } = input;
  const bytes = new TextEncoder().encode(canonicalJson({ kind, target, params, requiredScope }));
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return `sha256:${Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

export interface NewJob {
  principal: JobPrincipal;
  requiredScope: string;
  kind: string;
  target: string | null;
  params: Record<string, unknown>;
  /** The id of the new job, for a caller that must be able to name it even when the creation fails. */
  id?: string;
  /** Makes creation idempotent per principal: the same key returns the first job. */
  idempotencyKey?: string | undefined;
  origin: JobOrigin;
  ttlMs: number;
  pollIntervalMs: number;
  statusMessage?: string;
  /**
   * Most unexpired `working` or `input_required` jobs the owner may hold, background tool calls and
   * every other kind counted apart; creation past it is refused. A call whose runtime died does not
   * count: nothing of it runs any more.
   */
  maxActivePerOwner: number;
  /**
   * Return the principal's active job for the same request (same kind, target, parameters and
   * scope) instead of creating another (`created: false`). Only for kinds whose repeat adds nothing
   * while one is pending or running.
   */
  reuseActive?: boolean;
}

export type CreateJobResult =
  | { ok: true; job: Job; created: boolean }
  | { ok: false; reason: 'quota_exceeded' | 'idempotency_conflict' };

const SELECT_BY_KEY = 'SELECT * FROM jobs WHERE owner = ? AND client_id = ? AND grant_id IS ? AND idempotency_key = ?';

/** Runs whose key holds for the client after a new sign-in, which must not start the same run twice. */
const KEYED_RUNS = `('${WORKFLOW_RUN_JOB}', '${CODE_RUN_JOB}')`;
const isKeyedRun = (kind: string): boolean => kind === WORKFLOW_RUN_JOB || kind === CODE_RUN_JOB;
/**
 * The grants a run is found under, given one twice: each sign-in of a person has its own, and they stand for
 * the same. An organization's stays apart, since it reaches only what that organization approved.
 */
const LINKED = enterpriseBinding('');
const SAME_GRANT = `(grant_id IS ? OR NOT (COALESCE(grant_id, '') LIKE '${LINKED}%' OR COALESCE(?, '') LIKE '${LINKED}%'))`;

/** The unexpired job a run's idempotency key stands for: a run of the client, or another job of this sign-in. */
export async function findRunByKey(
  db: SqlDatabase,
  principal: JobPrincipal,
  key: string,
  now: number,
): Promise<Job | undefined> {
  const row = await db
    .prepare(
      `SELECT * FROM jobs WHERE owner = ? AND client_id = ? AND idempotency_key = ? AND expires_at > ?
         AND (grant_id IS ? OR (kind IN ${KEYED_RUNS} AND ${SAME_GRANT}))
       ORDER BY kind IN ${KEYED_RUNS} DESC LIMIT 1`,
    )
    .bind(principal.owner, principal.clientId, key, now, principal.grantId, principal.grantId, principal.grantId)
    .first<JobRow>();
  return row ? toJob(row) : undefined;
}

/** Free the idempotency key of an ended job that did nothing, so that a repeat starts it anew. */
export async function freeKey(db: SqlDatabase, id: string): Promise<void> {
  await db.prepare(`UPDATE jobs SET idempotency_key = NULL WHERE id = ? AND status NOT IN ${ACTIVE}`).bind(id).run();
}

/**
 * Create a job, durably, before anything runs it. With an idempotency key, a job the same principal
 * already created with that key is returned instead (`created: false`) when it asked for the same
 * thing, and refused as `idempotency_conflict` otherwise; an expired job frees its key. The owner's
 * active-job quota is checked in the same statement as the insert, so concurrent creations cannot
 * overshoot it.
 */
export async function createJob(db: SqlDatabase, input: NewJob, now: number): Promise<CreateJobResult> {
  const { principal } = input;
  const digest = await requestDigest(input);
  const key = input.idempotencyKey ?? null;
  const existing = async (): Promise<CreateJobResult | undefined> => {
    if (key === null) return undefined;
    const row = await db
      .prepare(SELECT_BY_KEY)
      .bind(principal.owner, principal.clientId, principal.grantId, key)
      .first<JobRow>();
    if (!row) return undefined;
    if (row.expires_at <= now) {
      await db.prepare('DELETE FROM jobs WHERE id = ? AND expires_at <= ?').bind(row.id, now).run();
      return undefined;
    }
    return (row as JobRow & { request_digest: string }).request_digest === digest
      ? { ok: true, job: toJob(row), created: false }
      : { ok: false, reason: 'idempotency_conflict' };
  };
  const found = await existing();
  if (found) return found;
  if (input.reuseActive) {
    const active = await db
      .prepare(
        `SELECT * FROM jobs WHERE owner = ? AND client_id = ? AND grant_id IS ? AND request_digest = ?
           AND status IN ${ACTIVE} AND cancel_requested_at IS NULL AND expires_at > ? ORDER BY created_at DESC LIMIT 1`,
      )
      .bind(principal.owner, principal.clientId, principal.grantId, digest, now)
      .first<JobRow>();
    if (active) return { ok: true, job: toJob(active), created: false };
  }
  const calls = isCallJob(input.kind);
  const values: SqlValue[] = [
    input.id ?? newJobId(),
    principal.owner,
    principal.clientId,
    principal.grantId,
    input.requiredScope,
    input.kind,
    input.target,
    JSON.stringify(input.params),
    digest,
    key,
    input.origin,
    input.statusMessage ?? null,
    input.pollIntervalMs,
    now,
    now,
    now + input.ttlMs,
    principal.owner,
    now,
    calls ? 1 : 0,
    calls ? 0 : 1,
    now,
    now - CALL_START_WINDOW_MS,
    input.maxActivePerOwner,
    key !== null && isKeyedRun(input.kind) ? 0 : 1,
    principal.owner,
    principal.clientId,
    key,
    now,
    principal.grantId,
    principal.grantId,
  ];
  const row = await db
    .prepare(
      `INSERT INTO jobs (id, owner, client_id, grant_id, required_scope, kind, target, params, request_digest,
         idempotency_key, origin, status, status_message, poll_interval_ms, created_at, updated_at, expires_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'working', ?, ?, ?, ?, ?
       WHERE (SELECT COUNT(*) FROM jobs WHERE owner = ? AND status IN ${ACTIVE} AND expires_at > ?
         AND (kind IN ${CALL_KINDS}) = ?
         AND (? OR lease_until > ? OR (attempts = 0 AND created_at > ?))) < ?
         AND (? OR NOT EXISTS (SELECT 1 FROM jobs WHERE owner = ? AND client_id = ? AND idempotency_key = ?
           AND kind IN ${KEYED_RUNS} AND expires_at > ? AND ${SAME_GRANT}))
       ON CONFLICT DO NOTHING
       RETURNING *`,
    )
    .bind(...values)
    .first<JobRow>();
  if (!row) {
    const taken = await existing();
    if (taken) return taken;
    const elsewhere = key !== null && isKeyedRun(input.kind) && (await findRunByKey(db, principal, key, now));
    return { ok: false, reason: elsewhere ? 'idempotency_conflict' : 'quota_exceeded' };
  }
  return { ok: true, job: toJob(row), created: true };
}

/** A job read for a principal: found, expired (still stored), or neither. */
export type JobLookup = { found: true; job: Job } | { found: false; expired: boolean };

/** The principal's own job, matched on owner, client and grant. Other principals' jobs read as absent. */
export async function findJobForPrincipal(
  db: SqlDatabase,
  principal: JobPrincipal,
  id: string,
  now: number,
  /** For a run its client named by the idempotency key, which holds after a new sign-in. */
  byKey = false,
): Promise<JobLookup> {
  const row = await db
    .prepare(
      `SELECT * FROM jobs WHERE id = ? AND owner = ? AND client_id = ? AND ${byKey ? SAME_GRANT : 'grant_id IS ?'}`,
    )
    .bind(id, principal.owner, principal.clientId, principal.grantId, ...(byKey ? [principal.grantId] : []))
    .first<JobRow>();
  if (!row) return { found: false, expired: false };
  if (row.expires_at <= now) return { found: false, expired: true };
  return { found: true, job: toJob(row) };
}

/**
 * The principal's background call still running under this key digest, so a repeat gets its handle back.
 * A read being cancelled is not one: making it again is safe, and what the repeat asks for.
 */
export async function findRunningCall(
  db: SqlDatabase,
  principal: JobPrincipal,
  key: string,
  now: number,
): Promise<Job | undefined> {
  const row = await db
    .prepare(
      `SELECT * FROM jobs WHERE owner = ? AND client_id = ? AND grant_id IS ? AND kind = '${TOOL_CALL_JOB}'
         AND status IN ${ACTIVE} AND expires_at > ? AND json_extract(params, '$.key') = ?
         AND (cancel_requested_at IS NULL OR json_extract(params, '$.read') = 0) LIMIT 1`,
    )
    .bind(principal.owner, principal.clientId, principal.grantId, now, key)
    .first<JobRow>();
  return row ? toJob(row) : undefined;
}

/** The owner's job, whichever of the owner's clients created it (the management API's view). */
export async function findOwnedJob(db: SqlDatabase, owner: string, id: string, now: number): Promise<JobLookup> {
  const row = await db.prepare('SELECT * FROM jobs WHERE id = ? AND owner = ?').bind(id, owner).first<JobRow>();
  if (!row) return { found: false, expired: false };
  if (row.expires_at <= now) return { found: false, expired: true };
  return { found: true, job: toJob(row) };
}

/** One page of the owner's unexpired jobs, newest first. */
export async function listOwnedJobs(
  db: SqlDatabase,
  owner: string,
  page: { limit: number; offset: number },
  now: number,
): Promise<{ jobs: Job[]; nextOffset: number | null }> {
  const { results } = await db
    .prepare('SELECT * FROM jobs WHERE owner = ? AND expires_at > ? ORDER BY created_at DESC, id LIMIT ? OFFSET ?')
    .bind(owner, now, page.limit + 1, page.offset)
    .all<JobRow>();
  const more = results.length > page.limit;
  return {
    jobs: results.slice(0, page.limit).map(toJob),
    nextOffset: more ? page.offset + page.limit : null,
  };
}

/**
 * Take back a job no runner ever claimed, and free its idempotency key; false when one did, or the job
 * already ended. Unlike {@link requestCancel} it leaves an attempt that did start alone.
 */
export async function withdrawJob(db: SqlDatabase, id: string, now: number): Promise<boolean> {
  const { meta } = await db
    .prepare(
      `UPDATE jobs SET status = 'cancelled', status_message = 'Cancelled before it started',
         cancel_requested_at = ?, updated_at = ?, idempotency_key = NULL
       WHERE id = ? AND attempts = 0 AND status = 'working'`,
    )
    .bind(now, now, id)
    .run();
  return meta.changes > 0;
}

/** Background calls whose runtime stopped while they ran, for a runtime that has to look for them. */
export async function abandonedCalls(
  db: SqlDatabase,
  now: number,
  limit: number,
): Promise<{ id: string; cancelled: boolean }[]> {
  const { results } = await db
    .prepare(
      `SELECT id, cancel_requested_at IS NOT NULL AS cancelled FROM jobs WHERE status = 'working' AND kind IN ${CALL_KINDS} AND attempts > 0
         AND lease_until <= ? AND expires_at > ? ORDER BY lease_until LIMIT ?`,
    )
    .bind(now, now, limit)
    .all<{ id: string; cancelled: number }>();
  return results.map((row) => ({ id: row.id, cancelled: row.cancelled !== 0 }));
}

/** The `SET` of a cancellation request made at `?1`: see {@link requestCancel}. */
const CANCEL_SET = `
         status = CASE WHEN lease_until IS NULL OR lease_until <= ?1 THEN 'cancelled' ELSE status END,
         status_message = CASE WHEN lease_until IS NULL OR lease_until <= ?1
           THEN CASE WHEN attempts > 0 THEN 'Cancelled; an interrupted attempt may have applied part of its work'
                ELSE 'Cancelled before it started' END
           ELSE 'Cancellation requested' END,
         lease_id = CASE WHEN lease_until IS NULL OR lease_until <= ?1 THEN NULL ELSE lease_id END,
         lease_until = CASE WHEN lease_until IS NULL OR lease_until <= ?1 THEN NULL ELSE lease_until END,
         cancel_requested_at = COALESCE(cancel_requested_at, ?1),
         updated_at = ?1`;

/**
 * Record a cancellation request on an active job and return the job as it now stands. A job no
 * runner holds (never claimed, or its runner's lease ran out) is cancelled at once; one a live
 * runner holds stays active until that runner stops, and may still finish `completed` if its work
 * was already done. Cancellation never undoes side effects an attempt already made.
 */
export async function requestCancel(db: SqlDatabase, id: string, now: number): Promise<Job | undefined> {
  const row = await db
    .prepare(
      `UPDATE jobs SET ${CANCEL_SET}
       WHERE id = ?2 AND status IN ${ACTIVE} AND expires_at > ?1
       RETURNING *`,
    )
    .bind(now, id)
    .first<JobRow>();
  return row ? toJob(row) : undefined;
}

/**
 * End a job whose cancellation was asked for and whose runner stopped before it could: nobody may claim it
 * any more. `takeover` as in {@link claimJob}.
 */
export async function endCancelledJob(
  db: SqlDatabase,
  id: string,
  now: number,
  takeover = false,
): Promise<Job | undefined> {
  const row = await db
    .prepare(
      `UPDATE jobs SET status = 'cancelled', lease_id = NULL, lease_until = NULL, updated_at = ?,
         status_message = 'Cancelled; an interrupted attempt may have applied part of its work'
       WHERE id = ? AND status = 'working' AND cancel_requested_at IS NOT NULL AND attempts > 0
         AND (lease_until IS NULL OR lease_until <= ? OR ?)
       RETURNING *`,
    )
    .bind(now, id, now, takeover ? 1 : 0)
    .first<JobRow>();
  return row ? toJob(row) : undefined;
}

/**
 * {@link requestCancel} for every active job of the owners in `scope`. The job of a Swarm run is left
 * to the Swarm reconciler, which settles it with its run.
 */
export function cancelOwnerJobsStatement(db: SqlDatabase, scope: OwnerScope, now: number): SqlStatement {
  // SQLite numbers each plain `?` one past the highest so far, so these follow `?1`.
  return db
    .prepare(
      `UPDATE jobs SET ${CANCEL_SET}
       WHERE status IN ${ACTIVE} AND expires_at > ?1 AND cancel_requested_at IS NULL
         AND kind <> 'swarm_run' AND ${scope.sql}
       RETURNING id, owner, kind, status, attempts, json_extract(params, '$.read') AS read,
         json_extract(params, '$.runId') AS run`,
    )
    .bind(now, ...scope.params);
}

/**
 * Claim a `working` job for one attempt: free (never claimed, or its lease ran out), not
 * cancelled and not expired. Counts the attempt up front, so a runner killed mid-attempt still
 * leaves a record that an attempt may have started. `takeover` is for a runtime that knows the attempt
 * holding the lease died with an earlier instance of itself, so it need not wait the lease out.
 */
export async function claimJob(
  db: SqlDatabase,
  id: string,
  lease: { id: string; until: number },
  now: number,
  takeover = false,
): Promise<Job | undefined> {
  const row = await db
    .prepare(
      `UPDATE jobs SET lease_id = ?, lease_until = ?, attempts = attempts + 1, updated_at = ?
       WHERE id = ? AND status = 'working' AND cancel_requested_at IS NULL AND expires_at > ?
         AND (lease_until IS NULL OR lease_until <= ? OR ?)
       RETURNING *`,
    )
    .bind(lease.id, lease.until, now, id, now, now, takeover ? 1 : 0)
    .first<JobRow>();
  return row ? toJob(row) : undefined;
}

/**
 * Keep a running attempt's lease, with how far it got. Answers whether the attempt still holds the job
 * and whether someone asked to cancel it, so a long attempt hears of a cancellation made elsewhere.
 */
export async function renewLease(
  db: SqlDatabase,
  id: string,
  leaseId: string,
  until: number,
  message: string | null,
  now: number,
): Promise<{ held: boolean; cancelled: boolean }> {
  const row = await db
    .prepare(
      `UPDATE jobs SET lease_until = ?, updated_at = ?,
         status_message = CASE WHEN cancel_requested_at IS NULL THEN COALESCE(?, status_message) ELSE status_message END
       WHERE id = ? AND lease_id = ? AND status IN ${ACTIVE}
       RETURNING cancel_requested_at`,
    )
    .bind(until, now, message, id, leaseId)
    .first<{ cancel_requested_at: number | null }>();
  return { held: row !== null, cancelled: row !== null && row.cancel_requested_at !== null };
}

/** How an attempt ended. */
export type JobSettlement =
  | { status: 'completed'; result: Record<string, unknown>; message?: string }
  | { status: 'failed'; error: JobError; message: string }
  | { status: 'cancelled'; message: string };

/**
 * Record the end of an attempt, fenced by its lease: a runner whose lease was taken over (it ran
 * past the lease and another runner claimed the job) changes nothing.
 */
export async function settleJob(
  db: SqlDatabase,
  id: string,
  leaseId: string,
  settlement: JobSettlement,
  now: number,
): Promise<Job | undefined> {
  const row = await db
    .prepare(
      `UPDATE jobs SET status = ?, status_message = ?, result = ?, error = ?, lease_id = NULL, lease_until = NULL,
         updated_at = ?
       WHERE id = ? AND lease_id = ? AND status IN ${ACTIVE}
       RETURNING *`,
    )
    .bind(
      settlement.status,
      settlement.message ?? null,
      settlement.status === 'completed' ? JSON.stringify(settlement.result) : null,
      settlement.status === 'failed' ? JSON.stringify(settlement.error) : null,
      now,
      id,
      leaseId,
    )
    .first<JobRow>();
  return row ? toJob(row) : undefined;
}

/**
 * Give a claimed job back unfinished, fenced by its lease: the lease ends now, so a poll or the next
 * recovery pass may claim it again, and the attempt stays counted, so a job that keeps being given
 * back still ends at its kind's attempt limit. A runner whose lease was taken over changes nothing.
 */
export async function releaseJob(
  db: SqlDatabase,
  id: string,
  leaseId: string,
  message: string,
  now: number,
): Promise<Job | undefined> {
  const row = await db
    .prepare(
      `UPDATE jobs SET status_message = ?, lease_id = NULL, lease_until = ?, updated_at = ?
       WHERE id = ? AND lease_id = ? AND status IN ${ACTIVE}
       RETURNING *`,
    )
    .bind(message, now, now, id, leaseId)
    .first<JobRow>();
  return row ? toJob(row) : undefined;
}

/**
 * Jobs a runner should pick up: `working`, not cancelled, unexpired, and either abandoned (the
 * lease ran out) or never started within `startGraceMs` of creation (the runtime that created it
 * stopped before running it). Oldest first.
 *
 * With `beforeLastAttempt` (each kind's attempt limit), only jobs whose next attempt would not be
 * their last are returned, and only of those kinds; the filter is in the query, so such jobs never
 * crowd others out of `limit`.
 */
export async function recoverableJobs(
  db: SqlDatabase,
  now: number,
  startGraceMs: number,
  limit: number,
  options: { beforeLastAttempt?: ReadonlyMap<string, number> } = {},
): Promise<Job[]> {
  const kinds = [...(options.beforeLastAttempt ?? [])];
  // Numbered parameters from ?4 on: two per kind, the kind and its attempt limit.
  const attempts = options.beforeLastAttempt
    ? `AND (${kinds.map((_, i) => `(kind = ?${4 + 2 * i} AND attempts < ?${5 + 2 * i} - 1)`).join(' OR ') || '0'})`
    : '';
  const { results } = await db
    .prepare(
      `SELECT * FROM jobs WHERE status = 'working' AND cancel_requested_at IS NULL AND expires_at > ?1
         AND (lease_until <= ?1 OR (lease_until IS NULL AND created_at <= ?2)) ${attempts}
       ORDER BY created_at LIMIT ?3`,
    )
    .bind(now, now - startGraceMs, limit, ...kinds.flat())
    .all<JobRow>();
  return results.map(toJob);
}

/** Error data reasons the gateway itself records on a `failed` job. */
export type JobFailureReason = 'expired' | 'timeout' | 'outcome_unknown' | 'attempts_exhausted' | 'internal';

/** Failure codes: JSON-RPC internal error, with the reason in `data`. */
export function jobError(reason: JobFailureReason, message: string): JobError {
  return { code: -32603, message, data: { reason } };
}

/** What one maintenance pass changed. */
export interface JobMaintenanceResult {
  /** Active jobs past their TTL, now `failed` with reason `expired`. */
  expired: number;
  /** Jobs whose cancellation was requested while a runner held them, and whose runner is gone. */
  cancelled: number;
  /** Rows deleted because they expired more than the retention grace ago. */
  purged: number;
}

/**
 * Housekeeping in one batch: fail active jobs past their TTL, settle cancellations whose runner is
 * gone, and delete jobs that expired more than `purgeGraceMs` ago (expired jobs already answer as
 * expired; the grace only keeps the row for diagnostics). Each update touches at most `limit` rows
 * and the delete at most `purgeLimit` (default `limit`); the batch is three statements either way.
 */
export async function maintainJobs(
  db: SqlDatabase,
  now: number,
  options: { purgeGraceMs: number; limit: number; purgeLimit?: number },
): Promise<JobMaintenanceResult> {
  const expiredError = JSON.stringify(jobError('expired', 'The task expired before it finished'));
  const [expired, cancelled, purged] = (await db.batch([
    db
      .prepare(
        `UPDATE jobs SET status = 'failed', status_message = 'Expired before it finished', error = ?1,
           lease_id = NULL, lease_until = NULL, updated_at = ?2
         WHERE id IN (SELECT id FROM jobs WHERE status IN ${ACTIVE} AND expires_at <= ?2 LIMIT ?3)`,
      )
      .bind(expiredError, now, options.limit),
    db
      .prepare(
        `UPDATE jobs SET status = 'cancelled',
           status_message = 'Cancelled; the interrupted attempt may have applied part of its work',
           lease_id = NULL, lease_until = NULL, updated_at = ?1
         WHERE id IN (SELECT id FROM jobs WHERE status IN ${ACTIVE} AND cancel_requested_at IS NOT NULL
           AND (lease_until IS NULL OR lease_until <= ?1 - CASE WHEN kind IN ('${TOOL_CALL_JOB}', '${WORKFLOW_RUN_JOB}', '${CODE_RUN_JOB}') THEN ?3 ELSE 0 END)
           LIMIT ?2)`,
      )
      // An interrupted tool call is left a while to those who also record what became of it.
      .bind(now, options.limit, INTERRUPTED_CALL_GRACE_MS),
    db
      .prepare('DELETE FROM jobs WHERE id IN (SELECT id FROM jobs WHERE expires_at <= ? LIMIT ?)')
      .bind(now - options.purgeGraceMs, options.purgeLimit ?? options.limit),
  ])) as unknown[];
  return { expired: batchChanges(expired), cancelled: batchChanges(cancelled), purged: batchChanges(purged) };
}
