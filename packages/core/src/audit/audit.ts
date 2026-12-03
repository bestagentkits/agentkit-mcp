import type { Principal } from '../auth/verifier.js';
import type { SqlDatabase } from '../store/sql.js';

export interface AuditEvent {
  action: string;
  outcome: 'allowed' | 'denied' | 'error' | 'success' | 'approval_required';
  target?: string;
  /** Small, already-redacted metadata. Never arguments, results, tokens or credentials. */
  detail?: Record<string, string | number | boolean | null>;
}

export interface AuditSink {
  record(principal: Principal | undefined, event: AuditEvent): Promise<void>;
}

/** Keys whose values are dropped from audit detail even if a caller passes them. */
const SENSITIVE = /token|secret|password|authorization|cookie|credential|api[-_]?key|header/i;

export function redactDetail(detail: AuditEvent['detail']): AuditEvent['detail'] {
  if (!detail) return undefined;
  return Object.fromEntries(Object.entries(detail).map(([k, v]) => [k, SENSITIVE.test(k) ? '[redacted]' : v]));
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
      }),
    );
  },
};

/** Persists audit events; a write failure is logged and never fails the audited request. */
export function sqlAuditSink(db: SqlDatabase): AuditSink {
  return {
    async record(principal, event) {
      try {
        await db
          .prepare(
            'INSERT INTO audit_events (id, at, subject, client_id, action, target, outcome, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          )
          .bind(
            crypto.randomUUID(),
            Date.now(),
            principal?.subject ?? null,
            principal?.clientId ?? null,
            event.action,
            event.target ?? null,
            event.outcome,
            event.detail ? JSON.stringify(redactDetail(event.detail)) : null,
          )
          .run();
      } catch (error) {
        console.error('audit write failed', error instanceof Error ? error.name : 'unknown');
      }
    },
  };
}
