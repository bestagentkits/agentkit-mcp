import { type AuditEvent, type AuditSink, recordWithChange } from '../audit/audit.js';
import { canDecideApprovals, type Principal } from '../auth/principal.js';
import { type BatchExtension, batchChanges, batchRows, type SqlDatabase, type SqlStatement } from '../store/sql.js';
import { canonicalJson } from './canonical-json.js';

export const DEFAULT_APPROVAL_TTL_MS = 10 * 60 * 1000;
/** How long a request for a person's own call waits for them (ADR 0053): as long as a blocked run. */
export const HELD_CALL_TTL_MS = 24 * 60 * 60 * 1000;
/** How long an approved call that was not sent yet can still use its approval. */
export const APPROVED_USE_MS = 60 * 60 * 1000;
/** How long the answer of a call the gateway sent after its approval is kept for the agent. */
export const KEPT_RESULT_MS = 24 * 60 * 60 * 1000;
/** After this long without an answer, the runtime that sent the call stopped: its outcome is unknown. */
export const CONTINUATION_LEASE_MS = 15 * 60 * 1000;
const MAX_PAGE = 100;

/** Stored status, plus `expired` for pending/approved rows past `expires_at` (never stored). */
export type ApprovalStatus = 'pending' | 'approved' | 'denied' | 'consumed' | 'expired';
export type ApprovalDecision = 'approved' | 'denied';

/** The exact call an approval is bound to. */
export interface ApprovalTuple {
  connectionId: string;
  toolName: string;
  fingerprint: string;
  argsDigest: string;
}

export interface ApprovalRequest extends ApprovalTuple {
  owner: string;
  requesterClientId: string;
  /** The call's arguments sealed for the approval page, or omitted when too large to keep. */
  argsSealed?: string;
  /** The exact call, sealed, for the gateway to send once approved; omitted when only the agent can. */
  callSealed?: string;
  /** How long the request waits, when not the service's default. */
  ttlMs?: number;
  /**
   * The workflow step the call belongs to. Such a call is that step's alone: its request is never shared
   * with an identical call of the client, so ending the run, or answering the other, leaves each alone.
   */
  callScope?: string;
}

/** How the call the gateway sent ended: `unknown` when it may have run without an answer. */
export type ContinuationOutcome = 'success' | 'error' | 'unknown';

/** The call the gateway sent itself after the approval (ADR 0053). */
export interface ApprovalContinuation {
  status: 'running' | ContinuationOutcome;
  startedAt: number;
}

/** What a consume must match: the approved call and the client that asked for it. */
export interface ConsumeTuple extends ApprovalTuple {
  requesterClientId: string;
}

export interface Approval extends ApprovalTuple {
  owner: string;
  requesterClientId: string;
  id: string;
  status: ApprovalStatus;
  decidedByClientId: string | null;
  createdAt: number;
  expiresAt: number;
  decidedAt: number | null;
  consumedAt: number | null;
  /** While undecided: whether the gateway sends the call itself once it is approved. */
  runsWhenApproved: boolean;
  /** Set once the gateway used the approval to send the call. */
  continuation: ApprovalContinuation | null;
  /** The workflow run and step that asked, so requests of two runs can be told apart; null for other calls. */
  workflowStep: { runId: string; step: string } | null;
}

export type ApprovalFailure =
  | 'not_found'
  | 'self_approval'
  | 'principal_not_allowed'
  | 'not_pending'
  | 'not_approved'
  | 'expired'
  | 'mismatch';
export type ApprovalResult = { ok: true; approval: Approval } | { ok: false; reason: ApprovalFailure };

export interface ApprovalPage {
  items: Approval[];
  /** Offset for the next page, or null on the last page. */
  nextOffset: number | null;
}

export interface ApprovalServiceOptions {
  /** Clock in Unix milliseconds. */
  now?: () => number;
  ttlMs?: number;
  newId?: () => string;
  /**
   * Statements committed in the same batch as a newly stored pending approval (the MCP Events
   * outbox), after its insert. They must take effect only when that row exists, because the insert
   * is skipped while a live pending approval for the same call already waits. `afterCommit` runs
   * only when this request stored the approval.
   */
  onPending?: (approval: {
    id: string;
    owner: string;
    connectionId: string;
    toolName: string;
    createdAt: number;
    expiresAt: number;
  }) => Promise<BatchExtension>;
}

/** `sha256:<hex>` of the canonical JSON (sorted keys, no whitespace) of tool arguments. */
export async function argsDigest(args: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalJson(args));
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return `sha256:${Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

interface ApprovalRow {
  id: string;
  owner: string;
  requester_client_id: string;
  connection_id: string;
  tool_name: string;
  fingerprint: string;
  args_digest: string;
  status: string;
  decided_by_client_id: string | null;
  created_at: number;
  expires_at: number;
  decided_at: number | null;
  consumed_at: number | null;
  args_sealed?: string | null;
  call_sealed?: string | null;
  continued_at?: number | null;
  result_outcome?: string | null;
  call_scope?: string | null;
}

/** What the gateway kept of a call it sent after its approval. */
export type KeptCall =
  /** Sent, and no answer yet. */
  | { state: 'running' }
  /** Sent, and the runtime stopped before an answer was stored. */
  | { state: 'lost' }
  | { state: 'done'; sealed: string; sentAt: number };

/**
 * Single-use human approvals over the `approvals` table. Every state change is one conditional
 * `UPDATE ... RETURNING`, so concurrent deciders or consumers cannot both win.
 *
 * Callers authorize first: deciding and listing need `mcp:manage`; requesting and consuming happen
 * inside an `mcp:invoke` call. The decider must be the same owner on a different OAuth client than
 * the requester, and a person acting directly ({@link canDecideApprovals}): a service principal or a
 * delegated actor never decides, whatever approval it names. Residual risk: a client id identifies an OAuth client, not a human, so a user who
 * gives an agent tokens for two clients lets that agent approve itself. Approval surfaces should use
 * a client that only a human operates.
 */
export function createApprovalService(db: SqlDatabase, options: ApprovalServiceOptions = {}) {
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? DEFAULT_APPROVAL_TTL_MS;
  const newId = options.newId ?? (() => crypto.randomUUID());
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) throw new RangeError('Approval ttlMs must be a positive number');

  async function get(owner: string, id: string): Promise<Approval | null> {
    const row = await db
      .prepare('SELECT * FROM approvals WHERE id = ? AND owner = ?')
      .bind(id, owner)
      .first<ApprovalRow>();
    return row ? toApproval(row, now()) : null;
  }

  /** Why a conditional update did not apply. Diagnostic only; the update itself is authoritative. */
  async function failure(owner: string, id: string, expected: 'pending' | 'approved'): Promise<ApprovalFailure> {
    const approval = await get(owner, id);
    if (!approval) return 'not_found';
    if (approval.status === 'expired') return 'expired';
    if (approval.status !== expected) return expected === 'pending' ? 'not_pending' : 'not_approved';
    return expected === 'pending' ? 'self_approval' : 'mismatch';
  }

  return {
    get,

    /** The sealed arguments of the owner's approval while it waits for a decision, or null. */
    async sealedArguments(owner: string, id: string): Promise<string | null> {
      const row = await db
        .prepare(
          "SELECT args_sealed FROM approvals WHERE id = ? AND owner = ? AND status = 'pending' AND expires_at > ?",
        )
        .bind(id, owner, now())
        .first<{ args_sealed: string | null }>();
      return row?.args_sealed ?? null;
    },

    /**
     * Creates a pending approval, or finds the live pending one for the same tuple. `runsWhenApproved`
     * is the stored request's: one an upstream's view asked for first is left to the agent.
     */
    async request(request: ApprovalRequest): Promise<{ id: string; runsWhenApproved: boolean }> {
      const at = now();
      const key = [request.owner, request.requesterClientId, request.connectionId, request.toolName];
      const tuple = [...key, request.fingerprint, request.argsDigest];
      const scope = request.callScope ?? null;
      const id = newId();
      const expiresAt = at + (request.ttlMs ?? ttlMs);
      // One statement, so two concurrent requests for the same tuple cannot both insert.
      const insert = db
        .prepare(
          `INSERT INTO approvals (id, owner, requester_client_id, connection_id, tool_name, fingerprint, args_digest,
             status, created_at, expires_at, args_sealed, call_sealed, call_scope)
           SELECT ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?
           WHERE NOT EXISTS (SELECT 1 FROM approvals WHERE ${TUPLE_MATCH} AND status = 'pending' AND expires_at > ?)`,
        )
        .bind(
          id,
          ...tuple,
          at,
          expiresAt,
          request.argsSealed ?? null,
          request.callSealed ?? null,
          scope,
          ...tuple,
          scope,
          at,
        );
      const also = options.onPending
        ? await options.onPending({
            id,
            owner: request.owner,
            connectionId: request.connectionId,
            toolName: request.toolName,
            createdAt: at,
            expiresAt,
          })
        : undefined;
      // Every new request also clears the sealed arguments of approvals (any owner's) that expired
      // undecided, in the same batch, so no held call's arguments outlive its approval by more than
      // the time to the deployment's next approval request. It costs the scheduled run nothing.
      const clearExpired = db
        .prepare(
          `UPDATE approvals SET args_sealed = NULL, call_sealed = NULL WHERE rowid IN
             (SELECT rowid FROM approvals WHERE args_sealed IS NOT NULL AND expires_at <= ? LIMIT ?)`,
        )
        .bind(at, EXPIRED_ARGUMENTS_CLEAR_BATCH);
      // An approved call that was never sent has only its sealed call left.
      const clearCalls = db
        .prepare(
          `UPDATE approvals SET call_sealed = NULL WHERE rowid IN
             (SELECT rowid FROM approvals WHERE call_sealed IS NOT NULL AND expires_at <= ? LIMIT ?)`,
        )
        .bind(at, EXPIRED_ARGUMENTS_CLEAR_BATCH);
      // The same for kept answers past their time, which nothing reads any more.
      const clearResults = db
        .prepare(
          `UPDATE approvals SET result_sealed = NULL WHERE rowid IN
             (SELECT rowid FROM approvals WHERE result_sealed IS NOT NULL AND continued_at <= ? LIMIT ?)`,
        )
        .bind(at - KEPT_RESULT_MS, EXPIRED_ARGUMENTS_CLEAR_BATCH);
      const extension = also?.statements ?? [];
      // The extension's statements follow the insert in the batch.
      const results = await db.batch([insert, ...extension, clearExpired, clearCalls, clearResults]);
      const extensionResults = results.slice(1, 1 + extension.length);
      const row = await db
        .prepare(
          `SELECT id, call_sealed IS NOT NULL AS runs FROM approvals WHERE ${TUPLE_MATCH} AND status = 'pending' AND expires_at > ?
           ORDER BY created_at, id LIMIT 1`,
        )
        .bind(...tuple, scope, at)
        .first<{ id: string; runs: number }>();
      if (!row) throw new Error('Approval request was not stored');
      if (row.id === id) also?.afterCommit?.(extensionResults);
      return { id: row.id, runsWhenApproved: row.runs === 1 };
    },

    /** {@link request}, for a caller that needs only the id. */
    async requestApproval(request: ApprovalRequest): Promise<string> {
      return (await this.request(request)).id;
    },

    /**
     * Records a human decision on a pending, unexpired approval of the decider's own owner. With
     * `evidence`, the decision and its audit event commit together ({@link recordWithChange}): the
     * event is written only when the decision applies, and a decision whose evidence cannot be
     * stored is not applied (it throws `AuditWriteError`). An approval keeps the sealed call, for
     * the gateway to send, for {@link APPROVED_USE_MS} from now even when its request was about to end;
     * one only the agent can send never outlives its request. A denial drops the sealed call.
     */
    async decideApproval(
      id: string,
      decider: Principal,
      decision: ApprovalDecision,
      evidence?: { sink: AuditSink; event: AuditEvent },
    ): Promise<ApprovalResult> {
      if (decision !== 'approved' && decision !== 'denied') throw new TypeError('Invalid approval decision');
      // Checked before any read, so a machine principal learns nothing about the approval either.
      if (!canDecideApprovals(decider)) return { ok: false, reason: 'principal_not_allowed' };
      const at = now();
      const decidable = "id = ? AND owner = ? AND status = 'pending' AND expires_at > ? AND requester_client_id <> ?";
      const params = [id, decider.subject, at, decider.clientId];
      const set =
        'UPDATE approvals SET status = ?, decided_by_client_id = ?, decided_at = ?, args_sealed = NULL, ' +
        (decision === 'approved'
          ? 'expires_at = CASE WHEN call_sealed IS NULL THEN MIN(expires_at, ?) ELSE ? END'
          : 'call_sealed = NULL');
      const usable = at + APPROVED_USE_MS;
      const changes = [decision, decider.clientId, at, ...(decision === 'approved' ? [usable, usable] : [])];
      if (!evidence) {
        const row = await db
          .prepare(`${set} WHERE ${decidable} RETURNING *`)
          .bind(...changes, ...params)
          .first<ApprovalRow>();
        if (row) return { ok: true, approval: toApproval(row, at) };
        return { ok: false, reason: await failure(decider.subject, id, 'pending') };
      }
      // The evidence goes first, guarded by the same condition as the update, so both see one state
      // inside the batch's transaction: the row is written exactly when the decision applies.
      const [updated] = await recordWithChange(db, evidence.sink, decider, {
        statements: [db.prepare(`${set} WHERE ${decidable} RETURNING *`).bind(...changes, ...params)],
        event: evidence.event,
        guard: { sql: `EXISTS (SELECT 1 FROM approvals WHERE ${decidable})`, params },
        before: true,
        applied: (results) => batchChanges(results[0]) > 0,
      });
      // The row as this decision left it, from the batch itself: a later read could already see it
      // consumed by the requester.
      const [row] = batchRows<ApprovalRow>(updated);
      if (row) return { ok: true, approval: toApproval(row, at) };
      return { ok: false, reason: await failure(decider.subject, id, 'pending') };
    },

    /**
     * Consumes an approved, unexpired approval exactly once, only for the exact bound call.
     * `continued` marks it as used by the gateway sending the approved call itself, so the answer is
     * kept ({@link keepResult}).
     */
    async consumeApproval(id: string, owner: string, tuple: ConsumeTuple, continued = false): Promise<ApprovalResult> {
      const at = now();
      const row = await db
        .prepare(
          `UPDATE approvals SET status = 'consumed', consumed_at = ?, continued_at = ?, args_sealed = NULL,
             call_sealed = NULL
           WHERE id = ? AND owner = ? AND status = 'approved' AND expires_at > ?
             AND connection_id = ? AND tool_name = ? AND fingerprint = ? AND args_digest = ?
             AND requester_client_id = ?
           RETURNING *`,
        )
        .bind(
          at,
          continued ? at : null,
          id,
          owner,
          at,
          tuple.connectionId,
          tuple.toolName,
          tuple.fingerprint,
          tuple.argsDigest,
          tuple.requesterClientId,
        )
        .first<ApprovalRow>();
      if (row) return { ok: true, approval: toApproval(row, at) };
      return { ok: false, reason: await failure(owner, id, 'approved') };
    },

    /**
     * Withdraws the client's undecided requests among `ids`: their calls are no longer wanted, so
     * approving one later must not send it. With `runId`, every request of that workflow run's steps goes
     * too, one the run never got to record included. Returns the ids withdrawn; one already decided is not.
     */
    async withdraw(
      owner: string,
      requesterClientId: string,
      ids: readonly string[],
      runId?: string,
    ): Promise<string[]> {
      const unique = [...new Set(ids)].slice(0, MAX_PAGE - 10);
      if (unique.length === 0 && runId === undefined) return [];
      const at = now();
      const scope = runId === undefined ? null : `${runId}/`;
      const { results } = await db
        .prepare(
          `UPDATE approvals SET expires_at = ?, args_sealed = NULL, call_sealed = NULL
           WHERE owner = ? AND requester_client_id = ? AND status = 'pending' AND expires_at > ?
             AND (id IN (${unique.map(() => '?').join(', ')}) OR substr(call_scope, 1, length(?)) = ?)
           RETURNING id`,
        )
        .bind(at, owner, requesterClientId, at, ...unique, scope, scope)
        .all<{ id: string }>();
      return results.map((row) => row.id);
    },

    /** The sealed call of the owner's approved, unused approval, or null when only the agent can send it. */
    async sealedCall(owner: string, id: string): Promise<string | null> {
      const row = await db
        .prepare(
          "SELECT call_sealed FROM approvals WHERE id = ? AND owner = ? AND status = 'approved' AND expires_at > ?",
        )
        .bind(id, owner, now())
        .first<{ call_sealed: string | null }>();
      return row?.call_sealed ?? null;
    },

    /**
     * Keeps the answer of the call the gateway sent, once. Returns the approval as it now is, or null
     * when the gateway did not use this approval (the agent did, or the call was refused before that).
     */
    async keepResult(
      owner: string,
      id: string,
      sealed: string,
      outcome: ContinuationOutcome,
    ): Promise<Approval | null> {
      const row = await db
        .prepare(
          `UPDATE approvals SET result_sealed = ?, result_outcome = ?
           WHERE id = ? AND owner = ? AND continued_at IS NOT NULL AND result_outcome IS NULL RETURNING *`,
        )
        .bind(sealed, outcome, id, owner)
        .first<ApprovalRow>();
      return row ? toApproval(row, now()) : null;
    },

    /**
     * What the gateway kept of the call it sent for this approval, only for the exact call and client
     * it was asked by; null when it sent none or no longer keeps it. A finished one is marked read.
     * The tool's definition may have changed since: the call ran all the same. With `unreadOnly`, one
     * already read gives null, so of several repeats that name no approval only one gets the answer.
     */
    async keptCall(
      id: string,
      owner: string,
      tuple: Omit<ConsumeTuple, 'fingerprint'>,
      unreadOnly = false,
    ): Promise<KeptCall | null> {
      const at = now();
      const row = await db
        .prepare(
          `UPDATE approvals SET result_read_at = CASE WHEN result_sealed IS NULL AND continued_at > ? THEN NULL
             ELSE COALESCE(result_read_at, ?) END
           WHERE id = ? AND owner = ? AND continued_at > ? AND connection_id = ? AND tool_name = ?
             AND args_digest = ? AND requester_client_id = ?${unreadOnly ? ' AND result_read_at IS NULL' : ''}
           RETURNING result_sealed, continued_at`,
        )
        .bind(
          at - CONTINUATION_LEASE_MS,
          at,
          id,
          owner,
          at - KEPT_RESULT_MS,
          tuple.connectionId,
          tuple.toolName,
          tuple.argsDigest,
          tuple.requesterClientId,
        )
        .first<{ result_sealed: string | null; continued_at: number }>();
      if (!row) return null;
      if (row.result_sealed !== null) return { state: 'done', sealed: row.result_sealed, sentAt: row.continued_at };
      return { state: row.continued_at > at - CONTINUATION_LEASE_MS ? 'running' : 'lost' };
    },

    /** Lists the owner's approvals, newest first. */
    async listApprovals(
      owner: string,
      status?: ApprovalStatus,
      page: { limit?: number; offset?: number } = {},
    ): Promise<ApprovalPage> {
      const at = now();
      const limit = Math.min(Math.max(Math.trunc(page.limit ?? 50), 1), MAX_PAGE);
      const offset = Math.max(Math.trunc(page.offset ?? 0), 0);
      const [where, values] = statusFilter(status, at);
      const { results } = await db
        .prepare(`SELECT * FROM approvals WHERE owner = ?${where} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`)
        .bind(owner, ...values, limit + 1, offset)
        .all<ApprovalRow>();
      const more = results.length > limit;
      return {
        items: results.slice(0, limit).map((row) => toApproval(row, at)),
        nextOffset: more ? offset + limit : null,
      };
    },

    /**
     * The owner's approvals among `ids`, each with the name its connection has now (null when the
     * connection is gone), in one query. Used to resolve the approval ids a caller offers once, up
     * front, instead of reading them one by one per call.
     */
    async getMany(owner: string, ids: readonly string[]): Promise<(Approval & { connectionName: string | null })[]> {
      const unique = [...new Set(ids)].slice(0, MAX_PAGE);
      if (unique.length === 0) return [];
      const at = now();
      const { results } = await db
        .prepare(
          `SELECT a.*, c.name AS connection_name FROM approvals a
             LEFT JOIN upstream_connections c ON c.id = a.connection_id AND c.owner = a.owner
           WHERE a.owner = ? AND a.id IN (${unique.map(() => '?').join(', ')})`,
        )
        .bind(owner, ...unique)
        .all<ApprovalRow & { connection_name: string | null }>();
      return results.map((row) => ({ ...toApproval(row, at), connectionName: row.connection_name ?? null }));
    },
  };
}

export type ApprovalService = ReturnType<typeof createApprovalService>;

/**
 * Most expired approvals whose sealed arguments one new approval request clears. Any decision and
 * any consume clear them at once; this clears the ones that expired undecided.
 */
export const EXPIRED_ARGUMENTS_CLEAR_BATCH = 100;

const TUPLE_MATCH =
  'owner = ? AND requester_client_id = ? AND connection_id = ? AND tool_name = ? AND fingerprint = ? AND args_digest = ? AND call_scope IS ?';

function statusFilter(status: ApprovalStatus | undefined, at: number): [string, (string | number)[]] {
  switch (status) {
    case undefined:
      return ['', []];
    case 'pending':
    case 'approved':
      return [' AND status = ? AND expires_at > ?', [status, at]];
    case 'expired':
      return [" AND status IN ('pending', 'approved') AND expires_at <= ?", [at]];
    case 'denied':
    case 'consumed':
      return [' AND status = ?', [status]];
    default:
      throw new TypeError('Invalid approval status filter');
  }
}

function toApproval(row: ApprovalRow, at: number): Approval {
  const live = row.status === 'pending' || row.status === 'approved';
  const continuedAt = row.continued_at ?? null;
  return {
    id: row.id,
    owner: row.owner,
    requesterClientId: row.requester_client_id,
    connectionId: row.connection_id,
    toolName: row.tool_name,
    fingerprint: row.fingerprint,
    argsDigest: row.args_digest,
    // Only this module writes `status`, always one of the stored ApprovalStatus values.
    status: live && row.expires_at <= at ? 'expired' : (row.status as ApprovalStatus),
    decidedByClientId: row.decided_by_client_id,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    decidedAt: row.decided_at,
    consumedAt: row.consumed_at,
    runsWhenApproved: row.status === 'pending' && row.expires_at > at && (row.call_sealed ?? null) !== null,
    continuation:
      continuedAt === null
        ? null
        : { status: continuationStatus(row.result_outcome ?? null, continuedAt, at), startedAt: continuedAt },
    workflowStep: workflowStepOf(row.call_scope ?? null),
  };
}

/** A call scope is `<run id>/<step id>`. */
function workflowStepOf(scope: string | null): Approval['workflowStep'] {
  const slash = scope?.indexOf('/') ?? -1;
  return scope === null || slash < 1 ? null : { runId: scope.slice(0, slash), step: scope.slice(slash + 1) };
}

function continuationStatus(outcome: string | null, startedAt: number, at: number): ApprovalContinuation['status'] {
  if (outcome === 'success' || outcome === 'error' || outcome === 'unknown') return outcome;
  return startedAt > at - CONTINUATION_LEASE_MS ? 'running' : 'unknown';
}

/** Most approvals of one tool a call is matched against; the newest ones. */
const OPEN_CALL_LIMIT = 200;

/** One row of {@link openCallsStatement}. */
export interface OpenCallRow {
  id: string;
  /** `pending`, `approved`, or `consumed` once the gateway sent it. */
  status: string;
  fingerprint: string;
  args_digest: string;
}

/**
 * The approvals of one client for one tool whose call the agent has not got its answer for: waiting
 * for a decision, approved and not used yet, or sent by the gateway with an answer nobody read. A
 * repeat of exactly such a call is the agent coming back for it, not a new call, even when it forgot
 * the approval id, and one the policy now allows replaces the request that still waits. A workflow
 * step's call is not among them: only its run comes back for it. For a caller
 * that batches it with the policy read, so it costs no query of its own.
 */
export function openCallsStatement(
  db: SqlDatabase,
  owner: string,
  clientId: string,
  connectionId: string,
  toolName: string,
  at: number,
): SqlStatement {
  return db
    .prepare(
      `SELECT id, status, fingerprint, args_digest FROM approvals
       WHERE owner = ? AND connection_id = ? AND tool_name = ? AND requester_client_id = ? AND created_at > ?
         AND call_scope IS NULL
         AND ((status IN ('pending', 'approved') AND expires_at > ?)
           OR (status = 'consumed' AND continued_at > ? AND result_read_at IS NULL))
       ORDER BY created_at DESC, id LIMIT ${OPEN_CALL_LIMIT}`,
    )
    .bind(
      owner,
      connectionId,
      toolName,
      clientId,
      at - HELD_CALL_TTL_MS - APPROVED_USE_MS - KEPT_RESULT_MS,
      at,
      at - KEPT_RESULT_MS,
    );
}
