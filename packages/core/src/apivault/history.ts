import { redactPayload } from '../audit/audit.js';
import type { Principal } from '../auth/principal.js';
import type { SqlDatabase, SqlStatement, SqlValue } from '../store/sql.js';
import type { CredentialVault, EncryptedCredential } from '../upstream/credential-vault.js';
import { revealsSecret } from '../upstream/upstream-error.js';

/**
 * REST call history (ADR 0036): one metadata row per call of a REST operation, whatever its outcome,
 * kept for the history retention and purged by the scheduled maintenance. It records what happened,
 * never serves an answer: nothing here is read by the call path, so history can never act as a
 * cache. A collection's owner may opt in to bounded, redacted, sealed payloads (the request's
 * arguments and controls, and the answer the caller received).
 */

/** Whether a call came from a person or from an agent or machine acting on their behalf. */
export type HistoryCaller = 'user' | 'agent' | 'service';

/**
 * The caller class of a principal: a delegated principal (an actor chain in its token) is an
 * `agent`; a service principal is a `service`; a person's own token (direct or enterprise) is a
 * `user`, whichever OAuth client it was used through (`agentId` names that client).
 */
export function callerOf(principal: Pick<Principal, 'kind'>): HistoryCaller {
  if (principal.kind === 'delegated') return 'agent';
  if (principal.kind === 'service') return 'service';
  return 'user';
}

export const HISTORY_OUTCOMES = ['success', 'error', 'denied', 'approval_required'] as const;
export type HistoryOutcome = (typeof HISTORY_OUTCOMES)[number];
export const HISTORY_CALLERS: readonly HistoryCaller[] = ['user', 'agent', 'service'];

/** Largest serialized request or response part of a recorded payload, in bytes. */
export const MAX_HISTORY_PAYLOAD_PART_BYTES = 16 * 1024;
/** Rows one retention statement deletes; small enough for one D1 statement's time budget. */
export const HISTORY_PURGE_BATCH = 500;
/** Purpose label of a sealed history payload. */
const PAYLOAD_PURPOSE = 'api-history.payload';

/** One history row as written. Ids, codes, digests and counts only, except the sealed payload. */
export interface HistoryEntryInput {
  id?: string;
  owner: string;
  at: number;
  connectionId: string;
  operation: string;
  environmentId?: string | null;
  environment?: string | null;
  fingerprint?: string | null;
  argsDigest?: string | null;
  outcome: HistoryOutcome;
  reason?: string | null;
  errorCode?: string | null;
  status?: number | null;
  durationMs?: number | null;
  bytes?: number | null;
  pages?: number | null;
  outcomeUnknown?: boolean;
  invocationId?: string | null;
  traceId?: string | null;
  agentId?: string | null;
  sessionId?: string | null;
  principal: Pick<Principal, 'kind' | 'actors' | 'clientId'>;
  approvalId?: string | null;
  replayOf?: string | null;
  /** The sealed payload envelope (JSON), only for a collection whose owner opted in. */
  payload?: string | null;
  /** For a member's call of a shared collection (ADR 0039): the workspace and the caller's subject. */
  workspaceId?: string | null;
  callerSubject?: string | null;
  /**
   * Call-chain correlation (ADR 0046): the span the call ran as, its parent span, and the chain it was
   * made in (a batch, Code Mode run, function call, workflow run or replay). Ids and labels only.
   */
  spanId?: string | null;
  parentSpanId?: string | null;
  chainKind?: string | null;
  chainId?: string | null;
  /** The route the call took (`cloud` or `device`), once its operation was prepared. */
  route?: string | null;
}

/** A stored history row. */
export interface HistoryRow {
  id: string;
  owner: string;
  at: number;
  connection_id: string;
  operation: string;
  environment_id: string | null;
  environment: string | null;
  fingerprint: string | null;
  args_digest: string | null;
  outcome: string;
  reason: string | null;
  error_code: string | null;
  status: number | null;
  duration_ms: number | null;
  bytes: number | null;
  pages: number | null;
  outcome_unknown: number;
  invocation_id: string | null;
  trace_id: string | null;
  agent_id: string | null;
  session_id: string | null;
  principal_kind: string | null;
  actor_chain: string | null;
  caller: string;
  approval_id: string | null;
  replay_of: string | null;
  payload: string | null;
  workspace_id?: string | null;
  caller_subject?: string | null;
  span_id?: string | null;
  parent_span_id?: string | null;
  chain_kind?: string | null;
  chain_id?: string | null;
  route?: string | null;
}

/** The statement that writes one history row. */
export function historyInsert(db: SqlDatabase, entry: HistoryEntryInput): SqlStatement {
  const actors = entry.principal.actors?.length ? JSON.stringify(entry.principal.actors) : null;
  return db
    .prepare(
      `INSERT INTO api_call_history (id, owner, at, connection_id, operation, environment_id, environment, fingerprint,
         args_digest, outcome, reason, error_code, status, duration_ms, bytes, pages, outcome_unknown, invocation_id,
         trace_id, agent_id, session_id, principal_kind, actor_chain, caller, approval_id, replay_of, payload,
         workspace_id, caller_subject, span_id, parent_span_id, chain_kind, chain_id, route)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      entry.id ?? crypto.randomUUID(),
      entry.owner,
      entry.at,
      entry.connectionId,
      entry.operation,
      entry.environmentId ?? null,
      entry.environment ?? null,
      entry.fingerprint ?? null,
      entry.argsDigest ?? null,
      entry.outcome,
      entry.reason ?? null,
      entry.errorCode ?? null,
      entry.status ?? null,
      entry.durationMs ?? null,
      entry.bytes ?? null,
      entry.pages ?? null,
      entry.outcomeUnknown ? 1 : 0,
      entry.invocationId ?? null,
      entry.traceId ?? null,
      entry.agentId ?? entry.principal.clientId,
      entry.sessionId ?? null,
      entry.principal.kind,
      actors,
      callerOf(entry.principal),
      entry.approvalId ?? null,
      entry.replayOf ?? null,
      entry.payload ?? null,
      entry.workspaceId ?? null,
      entry.callerSubject ?? null,
      entry.spanId ?? null,
      entry.parentSpanId ?? null,
      entry.chainKind ?? null,
      entry.chainId ?? null,
      entry.route ?? null,
    );
}

/** Whether the owner opted in to payload history for the collection: one query. */
export async function payloadsEnabled(db: SqlDatabase, owner: string, connectionId: string): Promise<boolean> {
  const row = await db
    .prepare('SELECT payloads FROM api_history_settings WHERE owner = ? AND connection_id = ?')
    .bind(owner, connectionId)
    .first<{ payloads: number }>();
  return row?.payloads === 1;
}

/** The statement that sets the collection's payload opt-in, while the owner's REST connection exists. */
export function payloadSettingStatement(
  db: SqlDatabase,
  owner: string,
  connectionId: string,
  payloads: boolean,
  now: number,
): SqlStatement {
  return db
    .prepare(
      `INSERT INTO api_history_settings (owner, connection_id, payloads, updated_at)
       SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM upstream_connections WHERE owner = ? AND id = ? AND kind = 'rest')
       ON CONFLICT (owner, connection_id) DO UPDATE SET payloads = excluded.payloads, updated_at = excluded.updated_at`,
    )
    .bind(owner, connectionId, payloads ? 1 : 0, now, owner, connectionId);
}

/**
 * One part of a payload made safe to keep: the audit redaction (credential-named keys, the
 * connection's own credential values and their encoded and partial forms, bearer and basic
 * credentials, JWTs, prefixed keys, URL userinfo and sensitive query values; nested values and
 * entries bounded), serialized and capped at {@link MAX_HISTORY_PAYLOAD_PART_BYTES}. Withheld
 * (`{withheld: "redacted"}`) when any form of a credential still shows after decoding.
 */
export function historyPart(value: unknown, secrets: readonly string[]): unknown {
  const redacted = redactPayload(value, secrets);
  const json = JSON.stringify(redacted) ?? 'null';
  if (revealsSecret(json, secrets)) return { withheld: 'redacted' };
  const bytes = new TextEncoder().encode(json);
  if (bytes.byteLength <= MAX_HISTORY_PAYLOAD_PART_BYTES) return redacted;
  // Redaction ran before the cut, so a preview can split text but never expose a value.
  const preview = new TextDecoder().decode(bytes.slice(0, MAX_HISTORY_PAYLOAD_PART_BYTES / 2)).replace(/\uFFFD+$/, '');
  return { truncated: true, bytes: bytes.byteLength, preview };
}

/** A recorded payload: the call's request (arguments and controls) and the answer the caller got. */
export interface HistoryPayload {
  request: unknown;
  response: unknown;
}

const payloadBinding = (owner: string, connectionId: string, id: string) => ({
  owner,
  connectionId: `${connectionId}/history/${id}`,
});

/** Seal a redacted payload under the owner, the collection and the history row. */
export async function sealHistoryPayload(
  vault: CredentialVault,
  owner: string,
  connectionId: string,
  id: string,
  payload: HistoryPayload,
  secrets: readonly string[],
): Promise<string> {
  const safe = { request: historyPart(payload.request, secrets), response: historyPart(payload.response, secrets) };
  const sealed = await vault.sealData(safe, payloadBinding(owner, connectionId, id), PAYLOAD_PURPOSE);
  return JSON.stringify(sealed);
}

/** Open a sealed payload of one row; null when it cannot be opened (another binding, a lost key). */
export async function openHistoryPayload(
  vault: CredentialVault,
  row: Pick<HistoryRow, 'owner' | 'connection_id' | 'id' | 'payload'>,
): Promise<HistoryPayload | null> {
  if (!row.payload) return null;
  try {
    const envelope = JSON.parse(row.payload) as EncryptedCredential;
    const opened = await vault.openData(
      envelope,
      payloadBinding(row.owner, row.connection_id, row.id),
      PAYLOAD_PURPOSE,
    );
    if (!opened || typeof opened !== 'object') return null;
    const { request, response } = opened as Record<string, unknown>;
    return { request, response };
  } catch {
    return null;
  }
}

/** Search filters; every one is optional and they combine with AND. */
export interface HistoryFilters {
  connectionId?: string;
  operation?: string;
  environment?: string;
  outcome?: HistoryOutcome;
  status?: number;
  agentId?: string;
  caller?: HistoryCaller;
  traceId?: string;
  replayOf?: string;
  /** Unix milliseconds, inclusive. */
  from?: number;
  /** Unix milliseconds, exclusive. */
  to?: number;
}

const HISTORY_COLUMNS = `id, owner, at, connection_id, operation, environment_id, environment, fingerprint, args_digest,
  outcome, reason, error_code, status, duration_ms, bytes, pages, outcome_unknown, invocation_id, trace_id, agent_id,
  session_id, principal_kind, actor_chain, caller, approval_id, replay_of, payload, workspace_id, caller_subject,
  span_id, parent_span_id, chain_kind, chain_id, route`;

/** The owner's history rows matching `filters`, newest first, one page: one query. */
export async function searchHistory(
  db: SqlDatabase,
  owner: string,
  filters: HistoryFilters,
  page: { limit: number; offset: number },
): Promise<{ items: HistoryRow[]; nextOffset: number | null }> {
  const clauses = ['owner = ?'];
  const params: SqlValue[] = [owner];
  const equal: [keyof HistoryFilters, string][] = [
    ['connectionId', 'connection_id'],
    ['operation', 'operation'],
    ['environment', 'environment'],
    ['outcome', 'outcome'],
    ['status', 'status'],
    ['agentId', 'agent_id'],
    ['caller', 'caller'],
    ['traceId', 'trace_id'],
    ['replayOf', 'replay_of'],
  ];
  for (const [key, column] of equal) {
    const value = filters[key];
    if (value === undefined) continue;
    clauses.push(`${column} = ?`);
    params.push(value);
  }
  if (filters.from !== undefined) {
    clauses.push('at >= ?');
    params.push(filters.from);
  }
  if (filters.to !== undefined) {
    clauses.push('at < ?');
    params.push(filters.to);
  }
  const { results } = await db
    .prepare(
      `SELECT ${HISTORY_COLUMNS} FROM api_call_history WHERE ${clauses.join(' AND ')}
       ORDER BY at DESC, id DESC LIMIT ? OFFSET ?`,
    )
    .bind(...params, page.limit + 1, page.offset)
    .all<HistoryRow>();
  return {
    items: results.slice(0, page.limit),
    nextOffset: results.length > page.limit ? page.offset + page.limit : null,
  };
}

/** One of the owner's history rows, or null. */
export async function getHistory(db: SqlDatabase, owner: string, id: string): Promise<HistoryRow | null> {
  return db
    .prepare(`SELECT ${HISTORY_COLUMNS} FROM api_call_history WHERE owner = ? AND id = ?`)
    .bind(owner, id)
    .first<HistoryRow>();
}

/**
 * Delete history rows older than `cutoff` (Unix ms, exclusive), at most {@link HISTORY_PURGE_BATCH}
 * per call: one statement through the `at` index, so it fits the scheduled run's query budget. A
 * backlog continues on the next run.
 */
export async function purgeHistoryBefore(db: SqlDatabase, cutoff: number): Promise<number> {
  const result = await db
    .prepare('DELETE FROM api_call_history WHERE id IN (SELECT id FROM api_call_history WHERE at < ? LIMIT ?)')
    .bind(cutoff, HISTORY_PURGE_BATCH)
    .run();
  return result.meta.changes;
}

/** A history row as the API and the MCP tools show it: metadata only, never the payload itself. */
export function historyView(row: HistoryRow) {
  let actors: string[] | null = null;
  if (row.actor_chain) {
    try {
      const parsed: unknown = JSON.parse(row.actor_chain);
      actors = Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : null;
    } catch {
      actors = null;
    }
  }
  return {
    id: row.id,
    at: row.at,
    connectionId: row.connection_id,
    operation: row.operation,
    environmentId: row.environment_id,
    environment: row.environment,
    fingerprint: row.fingerprint,
    argsDigest: row.args_digest,
    outcome: row.outcome,
    reason: row.reason,
    errorCode: row.error_code,
    status: row.status,
    durationMs: row.duration_ms,
    bytes: row.bytes,
    pages: row.pages,
    outcomeUnknown: row.outcome_unknown === 1,
    invocationId: row.invocation_id,
    traceId: row.trace_id,
    agentId: row.agent_id,
    sessionId: row.session_id,
    caller: row.caller,
    principalKind: row.principal_kind,
    actors,
    approvalId: row.approval_id,
    replayOf: row.replay_of,
    hasPayload: row.payload !== null,
    workspaceId: row.workspace_id ?? null,
    callerSubject: row.caller_subject ?? null,
    spanId: row.span_id ?? null,
    parentSpanId: row.parent_span_id ?? null,
    chain: chainOfRow(row),
    route: row.route === 'cloud' || row.route === 'device' ? row.route : null,
  };
}

/** The chain kinds a history row may name (ADR 0046). */
export const CHAIN_KINDS = ['batch', 'code_run', 'function_call', 'workflow_run', 'replay'] as const;
export type ChainKind = (typeof CHAIN_KINDS)[number];

function chainOfRow(row: Pick<HistoryRow, 'chain_kind' | 'chain_id'>): { kind: ChainKind; id: string } | null {
  const kind = CHAIN_KINDS.find((entry) => entry === row.chain_kind);
  return kind && row.chain_id ? { kind, id: row.chain_id } : null;
}

export type HistoryView = ReturnType<typeof historyView>;

/** Metadata fields two entries are compared on. */
const COMPARED: readonly (keyof HistoryView)[] = [
  'connectionId',
  'operation',
  'environmentId',
  'environment',
  'fingerprint',
  'argsDigest',
  'outcome',
  'reason',
  'errorCode',
  'status',
  'durationMs',
  'bytes',
  'pages',
  'outcomeUnknown',
  'agentId',
  'sessionId',
  'caller',
  'principalKind',
  'replayOf',
];

/** One difference between two values at a JSON path. */
export interface PayloadDifference {
  path: string;
  kind: 'added' | 'removed' | 'changed';
  a?: unknown;
  b?: unknown;
}

/** Most differences a payload comparison lists; the rest are counted. */
export const MAX_PAYLOAD_DIFFERENCES = 200;
const MAX_DIFF_DEPTH = 16;

/**
 * Structural differences between two (already redacted) payload values, by JSON path, at most
 * {@link MAX_PAYLOAD_DIFFERENCES} listed. Bounded in depth: a subtree deeper than 16 levels is
 * compared as a whole.
 */
export function diffValues(a: unknown, b: unknown): { differences: PayloadDifference[]; total: number } {
  const differences: PayloadDifference[] = [];
  let total = 0;
  const note = (difference: PayloadDifference) => {
    total += 1;
    if (differences.length < MAX_PAYLOAD_DIFFERENCES) differences.push(difference);
  };
  const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);
  const walk = (x: unknown, y: unknown, path: string, depth: number) => {
    if (depth < MAX_DIFF_DEPTH && isObject(x) && isObject(y)) {
      for (const key of new Set([...Object.keys(x), ...Object.keys(y)])) {
        const at = `${path}.${key}`;
        if (!(key in y)) note({ path: at, kind: 'removed', a: x[key] });
        else if (!(key in x)) note({ path: at, kind: 'added', b: y[key] });
        else walk(x[key], y[key], at, depth + 1);
      }
      return;
    }
    if (depth < MAX_DIFF_DEPTH && Array.isArray(x) && Array.isArray(y)) {
      for (let index = 0; index < Math.max(x.length, y.length); index += 1) {
        const at = `${path}[${index}]`;
        if (index >= y.length) note({ path: at, kind: 'removed', a: x[index] });
        else if (index >= x.length) note({ path: at, kind: 'added', b: y[index] });
        else walk(x[index], y[index], at, depth + 1);
      }
      return;
    }
    if (JSON.stringify(x) !== JSON.stringify(y)) note({ path, kind: 'changed', a: x, b: y });
  };
  walk(a, b, '$', 0);
  return { differences, total };
}

/** The metadata fields where two entries differ, with both values. */
export function diffMetadata(a: HistoryView, b: HistoryView): { field: string; a: unknown; b: unknown }[] {
  return COMPARED.filter((field) => a[field] !== b[field]).map((field) => ({ field, a: a[field], b: b[field] }));
}
