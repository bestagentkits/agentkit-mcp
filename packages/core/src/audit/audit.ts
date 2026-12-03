import type { Principal } from '../auth/verifier.js';
import type { SqlDatabase } from '../store/sql.js';

export interface AuditEvent {
  action: string;
  outcome: 'allowed' | 'denied' | 'error' | 'success' | 'approval_required';
  target?: string;
  /** Small, already-redacted metadata. Never arguments, results, tokens or credentials. */
  detail?: Record<string, string | number | boolean | null>;
  /**
   * Call payload (for example tool arguments), recorded only when the deployment opts in; see
   * {@link withoutPayloads}. Sinks pass it through {@link redactPayload} before writing it.
   */
  payload?: unknown;
}

export interface AuditSink {
  record(principal: Principal | undefined, event: AuditEvent): Promise<void>;
}

/** Keys whose values are dropped from audit detail even if a caller passes them. */
const SENSITIVE = /token|secret|password|authorization|cookie|credential|api[-_]?key|header/i;

const REDACTED = '[redacted]';

export function redactDetail(detail: AuditEvent['detail']): AuditEvent['detail'] {
  if (!detail) return undefined;
  return Object.fromEntries(Object.entries(detail).map(([k, v]) => [k, SENSITIVE.test(k) ? REDACTED : v]));
}

/** Largest serialized payload kept; a larger one is stored as a truncated preview. */
export const MAX_AUDIT_PAYLOAD_BYTES = 8 * 1024;
/** Deepest nesting a recorded payload keeps; deeper values become `[truncated]`. */
const MAX_PAYLOAD_DEPTH = 8;

/**
 * The payload with the same key rule as {@link redactDetail} applied at every depth: a value under
 * a sensitive key is replaced whatever its type. Nesting is capped and non-JSON values (functions,
 * symbols, bigints) are dropped, so the result always serializes.
 */
export function redactPayload(value: unknown, depth = 0): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'object') return null;
  if (depth >= MAX_PAYLOAD_DEPTH) return '[truncated]';
  if (Array.isArray(value)) return value.map((item) => redactPayload(item, depth + 1));
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [k, SENSITIVE.test(k) ? REDACTED : redactPayload(v, depth + 1)]),
  );
}

/** The redacted payload as JSON, capped at {@link MAX_AUDIT_PAYLOAD_BYTES}. */
export function serializePayload(payload: unknown): string {
  const json = JSON.stringify(redactPayload(payload)) ?? 'null';
  const bytes = new TextEncoder().encode(json);
  if (bytes.byteLength <= MAX_AUDIT_PAYLOAD_BYTES) return json;
  // Redaction ran before serialization, so a cut preview can split text but never expose a value.
  // Escaping can grow the preview when it is re-encoded, so shrink it until the result fits.
  for (let keep = MAX_AUDIT_PAYLOAD_BYTES / 2; keep > 0; keep = Math.floor(keep / 2)) {
    const preview = new TextDecoder().decode(bytes.slice(0, keep)).replace(/\uFFFD+$/, '');
    const capped = JSON.stringify({ truncated: true, bytes: bytes.byteLength, preview });
    if (new TextEncoder().encode(capped).byteLength <= MAX_AUDIT_PAYLOAD_BYTES) return capped;
  }
  return JSON.stringify({ truncated: true, bytes: bytes.byteLength });
}

/**
 * Payload recording is off unless the deployment opts in: this sink drops `payload` from every
 * event before delegating, so a caller that attaches one cannot record it by accident.
 */
export function withoutPayloads(sink: AuditSink): AuditSink {
  return {
    record(principal, event) {
      if (event.payload === undefined) return sink.record(principal, event);
      const { payload: _dropped, ...metadata } = event;
      return sink.record(principal, metadata);
    },
  };
}

/** Writes structured audit lines to the runtime log (Workers Observability, container stdout). */
export const logAuditSink: AuditSink = {
  async record(principal, event) {
    console.log(
      JSON.stringify({
        type: 'audit',
        at: new Date().toISOString(),
        subject: principal?.subject ?? null,
        clientId: principal?.clientId ?? null,
        action: event.action,
        target: event.target ?? null,
        outcome: event.outcome,
        detail: redactDetail(event.detail) ?? null,
        ...(event.payload !== undefined ? { payload: JSON.parse(serializePayload(event.payload)) } : {}),
      }),
    );
  },
};

/** Persists audit events; a write failure is logged and never fails the audited request. */
export function sqlAuditSink(db: SqlDatabase): AuditSink {
  return {
    async record(principal, event) {
      try {
        const id = crypto.randomUUID();
        const at = Date.now();
        const statements = [
          db
            .prepare(
              'INSERT INTO audit_events (id, at, subject, client_id, action, target, outcome, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
            )
            .bind(
              id,
              at,
              principal?.subject ?? null,
              principal?.clientId ?? null,
              event.action,
              event.target ?? null,
              event.outcome,
              event.detail ? JSON.stringify(redactDetail(event.detail)) : null,
            ),
        ];
        if (event.payload !== undefined) {
          statements.push(
            db
              .prepare('INSERT INTO audit_payloads (event_id, at, payload) VALUES (?, ?, ?)')
              .bind(id, at, serializePayload(event.payload)),
          );
        }
        await db.batch(statements);
      } catch (error) {
        console.error('audit write failed', error instanceof Error ? error.name : 'unknown');
      }
    },
  };
}

/** Rows one purge statement deletes; small enough for a single D1 statement's time budget. */
const PURGE_BATCH = 500;
/** Purge rounds per call, bounding one cron run; the next run continues where this one stopped. */
export const MAX_PURGE_ROUNDS = 100;

export interface AuditPurgeResult {
  /** Audit events deleted. */
  deleted: number;
  /** Recorded payloads deleted. */
  payloadsDeleted: number;
  /** False when the round cap stopped the purge with older rows left; call again to continue. */
  complete: boolean;
}

/**
 * Delete audit events and recorded payloads older than `cutoff` (Unix ms, exclusive), in bounded
 * batches so a large backlog never becomes one long statement. Rows at or after the cutoff stay.
 * Each round is two statements; `maxRounds` caps them for a caller with a per-invocation query
 * budget (a Workers Free cron run).
 */
export async function purgeAuditBefore(
  db: SqlDatabase,
  cutoff: number,
  maxRounds: number = MAX_PURGE_ROUNDS,
): Promise<AuditPurgeResult> {
  if (!Number.isSafeInteger(cutoff) || cutoff < 0) throw new RangeError('cutoff must be a Unix time in milliseconds');
  if (!Number.isSafeInteger(maxRounds) || maxRounds < 1 || maxRounds > MAX_PURGE_ROUNDS) {
    throw new RangeError(`maxRounds must be an integer from 1 to ${MAX_PURGE_ROUNDS}`);
  }
  let deleted = 0;
  let payloadsDeleted = 0;
  for (let round = 0; round < maxRounds; round++) {
    const eventChanges = (
      await db
        .prepare('DELETE FROM audit_events WHERE id IN (SELECT id FROM audit_events WHERE at < ? LIMIT ?)')
        .bind(cutoff, PURGE_BATCH)
        .run()
    ).meta.changes;
    const payloadChanges = (
      await db
        .prepare(
          'DELETE FROM audit_payloads WHERE event_id IN (SELECT event_id FROM audit_payloads WHERE at < ? LIMIT ?)',
        )
        .bind(cutoff, PURGE_BATCH)
        .run()
    ).meta.changes;
    deleted += eventChanges;
    payloadsDeleted += payloadChanges;
    if (eventChanges < PURGE_BATCH && payloadChanges < PURGE_BATCH) return { deleted, payloadsDeleted, complete: true };
  }
  return { deleted, payloadsDeleted, complete: false };
}
