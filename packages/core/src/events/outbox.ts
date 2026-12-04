import type { SqlDatabase, SqlStatement, SqlValue } from '../store/sql.js';
import {
  type ApprovalRequiredData,
  deriveEventId,
  EVENT_TYPES,
  type EventType,
  MAX_TOOLS_PER_SCHEMA_EVENT,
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
  data: ApprovalRequiredData | ToolSchemaChangedData;
  occurredAt: number;
  expiresAt: number;
}

/** A SQL boolean (with its values) that must hold for the event to be recorded. */
export interface EventGuard {
  sql: string;
  values: SqlValue[];
}

/**
 * The statements that record `event` and fan it out to the owner's active subscriptions for its
 * type, for the caller to run in the same batch as the transition it describes, after it. Recording
 * is `INSERT OR IGNORE` on the event id and fan-out is unique per (event, subscription), so the same
 * fact committed twice delivers once. Only subscriptions verified before the event occurred receive
 * it (no replay of older events). A subscription already holding
 * {@link MAX_PENDING_DELIVERIES_PER_SUBSCRIPTION} pending deliveries gets a `quota_exceeded` dead letter.
 */
export function eventStatements(db: SqlDatabase, event: OutboxEvent, guard?: EventGuard): SqlStatement[] {
  const where = guard ? `WHERE ${guard.sql}` : '';
  const pending = `(SELECT COUNT(*) FROM event_deliveries p WHERE p.subscription_id = s.id AND p.status = 'pending')`;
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
    db
      .prepare(
        `INSERT OR IGNORE INTO event_deliveries (id, event_id, subscription_id, owner, status, attempts, next_attempt_at,
           last_error_code, created_at, updated_at, expires_at)
         SELECT 'msg_' || lower(hex(randomblob(16))), o.id, s.id, s.owner,
           CASE WHEN ${pending} >= ? THEN 'dead' ELSE 'pending' END, 0, o.occurred_at,
           CASE WHEN ${pending} >= ? THEN 'quota_exceeded' END, o.occurred_at, o.occurred_at, o.expires_at
         FROM event_subscriptions s JOIN event_outbox o ON o.id = ? AND o.owner = s.owner
         WHERE s.owner = ? AND s.status = 'active' AND s.verified_at <= o.occurred_at
           AND EXISTS (SELECT 1 FROM json_each(s.types) t WHERE t.value = o.type)`,
      )
      .bind(MAX_PENDING_DELIVERIES_PER_SUBSCRIPTION, MAX_PENDING_DELIVERIES_PER_SUBSCRIPTION, event.id, event.owner),
  ];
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
export async function approvalRequiredStatements(db: SqlDatabase, fact: PendingApprovalFact): Promise<SqlStatement[]> {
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
  return eventStatements(db, event, {
    sql: "EXISTS (SELECT 1 FROM approvals WHERE id = ? AND owner = ? AND status = 'pending')",
    values: [fact.id, fact.owner],
  });
}

export interface ToolSchemaChange {
  name: string;
  previousFingerprint: string;
  fingerprint: string;
}

/**
 * One `mcp.tool.schema_changed` for the tools a catalog refresh redefined, for the end of that
 * refresh's batch. The guard checks the committed state: the connection still exists and its first
 * named tool now holds the new fingerprint. The id covers every (name, old, new) triple, so a
 * racing refresh that observed the same change records the same event.
 */
export async function toolSchemaChangedStatements(
  db: SqlDatabase,
  owner: string,
  connectionId: string,
  changes: readonly ToolSchemaChange[],
  at: number,
): Promise<SqlStatement[]> {
  if (changes.length === 0) return [];
  const sorted = [...changes].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const first = sorted[0] as ToolSchemaChange;
  const event: OutboxEvent = {
    id: await deriveEventId(
      'mcp.tool.schema_changed',
      owner,
      connectionId,
      ...sorted.map((change) => `${change.name}:${change.previousFingerprint}:${change.fingerprint}`),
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
  return eventStatements(db, event, {
    sql: `EXISTS (SELECT 1 FROM upstream_connections WHERE owner = ? AND id = ?)
      AND EXISTS (SELECT 1 FROM catalog_tools WHERE owner = ? AND connection_id = ? AND name = ? AND fingerprint = ?)`,
    values: [owner, connectionId, owner, connectionId, first.name, first.fingerprint],
  });
}
