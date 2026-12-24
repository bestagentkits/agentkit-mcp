import type { SqlDatabase, SqlStatement, SqlValue } from '../store/sql.js';
import {
  type ApprovalRequiredData,
  type AttentionIncidentOpenedData,
  deriveEventId,
  EVENT_TYPES,
  type EventType,
  MAX_TOOLS_PER_SCHEMA_EVENT,
  type RunFinishedData,
  type RunStuckData,
  type ServerDisconnectedData,
  type ToolSchemaChangedData,
} from './event-types.js';

/** Default lifetime of an event that has no natural expiry: undelivered after a day, it is dead. */
export const DEFAULT_EVENT_TTL_MS = 24 * 60 * 60_000;
/**
 * Most deliveries one subscription may have waiting. A new event beyond it is recorded as a dead
 * letter (`quota_exceeded`), visible in the delivery diagnostics, instead of growing the queue.
 */
export const MAX_PENDING_DELIVERIES_PER_SUBSCRIPTION = 500;

export interface OutboxEvent {
  id: string;
  owner: string;
  type: EventType;
  /** The resource the event is about, for example `approvals/<id>`. */
  subject: string;
  data:
    | ApprovalRequiredData
    | ToolSchemaChangedData
    | ServerDisconnectedData
    | AttentionIncidentOpenedData
    | RunFinishedData
    | RunStuckData;
  occurredAt: number;
  expiresAt: number;
}

/** The statements recording one event, and its id, for a producer to add to its own batch. */
export interface EventWrite {
  eventId: string;
  statements: SqlStatement[];
}

/** A SQL boolean (with its values) that must hold for the event to be recorded. */
export interface EventGuard {
  sql: string;
  values: SqlValue[];
}

/**
 * The statements that record `event` and fan it out to the owner's active subscriptions for its
 * type, for the caller to run in the same batch as the transition it describes (after it, unless the
 * guard reads the starting state). Recording
 * is `INSERT OR IGNORE` on the event id and fan-out is unique per (event, subscription), so the same
 * fact committed twice delivers once. Only subscriptions verified before the event occurred receive
 * it (no replay of older events). A subscription already holding
 * {@link MAX_PENDING_DELIVERIES_PER_SUBSCRIPTION} pending deliveries gets a `quota_exceeded` dead letter.
 */
export function eventStatements(db: SqlDatabase, event: OutboxEvent, guard?: EventGuard): SqlStatement[] {
  const where = guard ? `WHERE ${guard.sql}` : '';
  return [
    db
      .prepare(
        `INSERT OR IGNORE INTO event_outbox (id, owner, type, version, subject, data, occurred_at, expires_at)
         SELECT ?, ?, ?, ?, ?, ?, ?, ? ${where}`,
      )
      .bind(
        event.id,
        event.owner,
        event.type,
        EVENT_TYPES[event.type].version,
        event.subject,
        JSON.stringify(event.data),
        event.occurredAt,
        event.expiresAt,
        ...(guard?.values ?? []),
      ),
    fanOut(db, event.owner, [event.id]),
  ];
}

/** Queues the recorded ones of these events for every subscription of the owner that takes them. */
function fanOut(db: SqlDatabase, owner: string, eventIds: readonly string[]): SqlStatement {
  const pending = `(SELECT COUNT(*) FROM event_deliveries p WHERE p.subscription_id = s.id AND p.status = 'pending')`;
  return db
    .prepare(
      `INSERT OR IGNORE INTO event_deliveries (id, event_id, subscription_id, owner, status, attempts, next_attempt_at,
         last_error_code, created_at, updated_at, expires_at)
       SELECT 'msg_' || lower(hex(randomblob(16))), o.id, s.id, s.owner,
         CASE WHEN ${pending} >= ? THEN 'dead' ELSE 'pending' END, 0, o.occurred_at,
         CASE WHEN ${pending} >= ? THEN 'quota_exceeded' END, o.occurred_at, o.occurred_at, o.expires_at
       FROM event_subscriptions s JOIN event_outbox o ON o.id IN (SELECT value FROM json_each(?)) AND o.owner = s.owner
       WHERE s.owner = ? AND s.status = 'active' AND s.verified_at <= o.occurred_at
         AND EXISTS (SELECT 1 FROM json_each(s.types) t WHERE t.value = o.type)`,
    )
    .bind(
      MAX_PENDING_DELIVERIES_PER_SUBSCRIPTION,
      MAX_PENDING_DELIVERIES_PER_SUBSCRIPTION,
      JSON.stringify(eventIds),
      owner,
    );
}

/** The pending approval a newly stored `approvals` row describes. */
export interface PendingApprovalFact {
  id: string;
  owner: string;
  connectionId: string;
  toolName: string;
  createdAt: number;
  expiresAt: number;
}

/**
 * `approval.required` for a pending approval inserted earlier in the same batch. The guard makes
 * it a no-op when the insert did not happen (a live pending approval for the same call already
 * existed). The event expires with the approval: a notice after that is useless.
 */
export async function approvalRequiredEvent(db: SqlDatabase, fact: PendingApprovalFact): Promise<EventWrite> {
  const event: OutboxEvent = {
    id: await deriveEventId('approval.required', fact.owner, fact.id),
    owner: fact.owner,
    type: 'approval.required',
    subject: `approvals/${fact.id}`,
    data: {
      approvalId: fact.id,
      connectionId: fact.connectionId,
      toolName: fact.toolName,
      expiresAt: new Date(fact.expiresAt).toISOString(),
    },
    occurredAt: fact.createdAt,
    expiresAt: fact.expiresAt,
  };
  return {
    eventId: event.id,
    statements: eventStatements(db, event, {
      sql: "EXISTS (SELECT 1 FROM approvals WHERE id = ? AND owner = ? AND status = 'pending')",
      values: [fact.id, fact.owner],
    }),
  };
}

export interface ToolSchemaChange {
  name: string;
  previousFingerprint: string;
  fingerprint: string;
  /** The tool's catalog `revision` before the change. */
  previousRevision: number;
}

/**
 * One `mcp.tool.schema_changed` for the tools a catalog refresh redefined, for the end of that
 * refresh's batch. The guard checks the committed state: the connection still exists and its first
 * named tool now holds the new fingerprint. The id covers every (name, revision before, old, new)
 * tuple: a racing refresh that observed the same change (from the same revision) records the same
 * event, while a definition that changes back and forth (A, B, A, B) is a new change each time,
 * because every change raises the tool's revision.
 */
export async function toolSchemaChangedEvent(
  db: SqlDatabase,
  owner: string,
  connectionId: string,
  changes: readonly ToolSchemaChange[],
  at: number,
): Promise<EventWrite | null> {
  if (changes.length === 0) return null;
  const sorted = [...changes].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const first = sorted[0] as ToolSchemaChange;
  const event: OutboxEvent = {
    id: await deriveEventId(
      'mcp.tool.schema_changed',
      owner,
      connectionId,
      ...sorted.map(
        (change) => `${change.name}:${change.previousRevision}:${change.previousFingerprint}:${change.fingerprint}`,
      ),
    ),
    owner,
    type: 'mcp.tool.schema_changed',
    subject: `connections/${connectionId}`,
    data: {
      connectionId,
      tools: sorted
        .slice(0, MAX_TOOLS_PER_SCHEMA_EVENT)
        .map((change) => ({ name: change.name, fingerprint: change.fingerprint })),
      changedCount: sorted.length,
    },
    occurredAt: at,
    expiresAt: at + DEFAULT_EVENT_TTL_MS,
  };
  return {
    eventId: event.id,
    statements: eventStatements(db, event, {
      sql: `EXISTS (SELECT 1 FROM upstream_connections WHERE owner = ? AND id = ?)
        AND EXISTS (SELECT 1 FROM catalog_tools WHERE owner = ? AND connection_id = ? AND name = ? AND fingerprint = ?)`,
      values: [owner, connectionId, owner, connectionId, first.name, first.fingerprint],
    }),
  };
}

/** A failure about to be recorded on a connection, for `mcp.server.disconnected`. */
export interface ConnectionFailureFact {
  owner: string;
  connectionId: string;
  status: 'auth_required' | 'error';
  errorCode: string;
  at: number;
}

/**
 * `mcp.server.disconnected` for a failure about to be written to a connection. Unlike the other
 * producers these statements run **before** the status update in the same batch: the guard reads
 * the state the transaction starts from, so only a move away from `connected` records an event, and
 * a second failure (already `error` or `auth_required`) records none. The batch then commits the
 * new status with the event, or neither. The id covers the moment of the transition.
 */
export async function serverDisconnectedEvent(db: SqlDatabase, fact: ConnectionFailureFact): Promise<EventWrite> {
  const event: OutboxEvent = {
    id: await deriveEventId('mcp.server.disconnected', fact.owner, fact.connectionId, String(fact.at)),
    owner: fact.owner,
    type: 'mcp.server.disconnected',
    subject: `connections/${fact.connectionId}`,
    data: { connectionId: fact.connectionId, status: fact.status, errorCode: fact.errorCode },
    occurredAt: fact.at,
    expiresAt: fact.at + DEFAULT_EVENT_TTL_MS,
  };
  return {
    eventId: event.id,
    statements: eventStatements(db, event, {
      sql: "EXISTS (SELECT 1 FROM upstream_connections WHERE owner = ? AND id = ? AND status = 'connected')",
      values: [fact.owner, fact.connectionId],
    }),
  };
}

/** A run about to end or to stop for a person, for {@link runEvent}. */
export type RunFact = { owner: string; at: number } & (
  | ({ type: 'run.finished' } & RunFinishedData)
  | ({ type: 'run.stuck' } & RunStuckData)
);

/**
 * `run.finished` or `run.stuck`. Its statements run **before** the update that moves the run, in the
 * same batch, and `guard` repeats the condition of that update over the state it starts from: a run
 * moved by somebody else, or already there, is not reported again. A run finishes once and can get
 * stuck many times, so only the id of the latter covers the moment.
 */
export async function runEvent(db: SqlDatabase, fact: RunFact, guard: EventGuard): Promise<EventWrite> {
  const { type, owner, at, ...data } = fact;
  const moment = type === 'run.stuck' ? [String(at)] : [];
  const event: OutboxEvent = {
    id: await deriveEventId(type, owner, data.kind, data.runId, ...moment),
    owner,
    type,
    subject: `runs/${data.runId}`,
    data,
    occurredAt: at,
    expiresAt: at + DEFAULT_EVENT_TTL_MS,
  };
  return { eventId: event.id, statements: eventStatements(db, event, guard) };
}

/** One of several pieces of a Swarm run that may wait for a person. */
export interface WaitingPiece {
  assignmentId: string;
  reason: RunStuckData['reason'];
  /** How the notice names it. */
  task: string;
}

/**
 * `run.stuck` for each of these pieces, before the update that stores their state and in its batch. The
 * guard decides for each one, as `c.assignment` and `c.reason`. Always two statements, however many wait:
 * the run is looked at within a fixed number of queries.
 */
export async function piecesStuckStatements(
  db: SqlDatabase,
  run: { owner: string; runId: string; at: number },
  pieces: readonly WaitingPiece[],
  guard: EventGuard,
): Promise<SqlStatement[]> {
  const { owner, runId, at } = run;
  const events = await Promise.all(
    pieces.map(async ({ assignmentId, reason, task }) => {
      const data: RunStuckData = { kind: 'swarm', runId, workflowId: null, reason, task };
      const id = await deriveEventId('run.stuck', owner, 'swarm', runId, String(at), assignmentId);
      return { id, assignment: assignmentId, reason, data: JSON.stringify(data) };
    }),
  );
  const field = (name: string) => `json_extract(value, '$.${name}') AS ${name}`;
  return [
    db
      .prepare(
        `INSERT OR IGNORE INTO event_outbox (id, owner, type, version, subject, data, occurred_at, expires_at)
         SELECT c.id, ?, 'run.stuck', ?, ?, c.data, ?, ?
         FROM (SELECT ${['id', 'assignment', 'reason', 'data'].map(field).join(', ')} FROM json_each(?)) c
         WHERE ${guard.sql}`,
      )
      .bind(
        owner,
        EVENT_TYPES['run.stuck'].version,
        `runs/${runId}`,
        at,
        at + DEFAULT_EVENT_TTL_MS,
        JSON.stringify(events),
        ...guard.values,
      ),
    fanOut(
      db,
      owner,
      events.map(({ id }) => id),
    ),
  ];
}
