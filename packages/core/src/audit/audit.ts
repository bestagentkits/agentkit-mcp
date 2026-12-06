import { enterpriseLabel, type Principal, serviceOwnerLabel } from '../auth/principal.js';
import { redactUrl } from '../net/redact-url.js';
import type { SqlDatabase } from '../store/sql.js';
import { stripSecrets } from '../upstream/upstream-error.js';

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

/**
 * Keys whose values are dropped from recorded payloads, whatever the value. Broader than the detail
 * rule: payload keys come from agents and upstream schemas, while detail keys are written by the
 * gateway itself (for example `authType`, which this rule would hide). Over-redaction is the safe
 * failure.
 */
const PAYLOAD_SENSITIVE =
  /token|secret|passw(or)?d|pwd|passphrase|auth|cookie|credential|key$|api[-_]?key|access[-_]?key|private|session|bearer|jwt|signature|^otp|[-_]otp|^pin$|[-_]pin$|pin[-_]?code|dsn|connection[-_ ]?string|header/i;

const REDACTED = '[redacted]';

export function redactDetail(detail: AuditEvent['detail']): AuditEvent['detail'] {
  if (!detail) return undefined;
  return Object.fromEntries(Object.entries(detail).map(([k, v]) => [k, SENSITIVE.test(k) ? REDACTED : v]));
}

/** Largest serialized payload kept; a larger one is stored as a truncated preview. */
export const MAX_AUDIT_PAYLOAD_BYTES = 8 * 1024;
/** Deepest nesting a recorded payload keeps; deeper values become `[truncated]`. */
const MAX_PAYLOAD_DEPTH = 8;
/** Most entries visited per array or object; the rest are summarized as truncated. */
const MAX_PAYLOAD_ENTRIES = 1_000;
/** Most values visited in one payload, bounding CPU before the byte cap applies. */
const MAX_PAYLOAD_NODES = 5_000;
const TRUNCATED = '[truncated]';

/** Authorization-scheme credentials written into text, for example `Bearer abc...`. */
const SCHEME_CREDENTIAL = /\b(bearer|basic|token)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
/** JSON Web Tokens: three base64url segments, the first a JSON header. */
const JWT_SHAPE = /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}/g;
/** Absolute URLs in text, for example `https://user:pass@host/?token=...` or a database DSN. */
const URL_IN_TEXT = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi;

/** A URL with userinfo or a query loses them through {@link redactUrl}; other URLs stay as written. */
function redactUrlInText(match: string): string {
  try {
    const url = new URL(match);
    return url.username || url.password || url.search ? redactUrl(url) : match;
  } catch {
    return match;
  }
}

/**
 * Credential-shaped values scrubbed out of one string with no length cap: the connection's own
 * stored credential values, bearer and basic credentials, JWT-shaped tokens, and userinfo or
 * sensitive query values in URLs. For callers that bound the input themselves.
 */
export function scrubCredentialText(text: string, secrets: readonly string[]): string {
  return stripSecrets(text, secrets)
    .replace(JWT_SHAPE, REDACTED)
    .replace(SCHEME_CREDENTIAL, (_match, scheme: string) => `${scheme} ${REDACTED}`)
    .replace(URL_IN_TEXT, redactUrlInText);
}

/**
 * Scrub credential-shaped values out of one string, then cap its length. Scrubbing first means a
 * secret that straddles the cut cannot survive as a prefix; the string is pre-trimmed to a bounded
 * multiple of the cap so the scrub costs bounded work, and anything past the pre-trim is dropped by
 * the final cap anyway.
 */
function redactText(text: string, secrets: readonly string[]): string {
  const bounded = text.length > MAX_AUDIT_PAYLOAD_BYTES * 4 ? text.slice(0, MAX_AUDIT_PAYLOAD_BYTES * 4) : text;
  const scrubbed = scrubCredentialText(bounded, secrets);
  return scrubbed.length > MAX_AUDIT_PAYLOAD_BYTES || bounded.length < text.length
    ? `${scrubbed.slice(0, MAX_AUDIT_PAYLOAD_BYTES)}${TRUNCATED}`
    : scrubbed;
}

/**
 * The payload made safe to record:
 * - a value under a sensitive key (`PAYLOAD_SENSITIVE`) is replaced whatever its type;
 * - strings lose `secrets` (the connection's own stored credential values), bearer and basic
 *   credentials, JWT-shaped tokens, and userinfo or sensitive query values in URLs;
 * - nesting, entries per container and total values visited are capped, so a huge payload costs
 *   bounded work; non-JSON values (functions, symbols, bigints) are dropped.
 * The result always serializes.
 */
export function redactPayload(value: unknown, secrets: readonly string[] = []): unknown {
  let budget = MAX_PAYLOAD_NODES;
  const walk = (node: unknown, depth: number): unknown => {
    if (--budget < 0) return TRUNCATED;
    if (node === null || typeof node === 'boolean') return node;
    if (typeof node === 'string') return redactText(node, secrets);
    if (typeof node === 'number') return Number.isFinite(node) ? node : null;
    if (typeof node !== 'object') return null;
    if (depth >= MAX_PAYLOAD_DEPTH) return TRUNCATED;
    if (Array.isArray(node)) {
      const items = node.slice(0, MAX_PAYLOAD_ENTRIES).map((item) => walk(item, depth + 1));
      if (node.length > MAX_PAYLOAD_ENTRIES) items.push(`${TRUNCATED} ${node.length - MAX_PAYLOAD_ENTRIES} more`);
      return items;
    }
    // A null prototype keeps keys such as `__proto__` as ordinary entries instead of dropping them.
    const out: Record<string, unknown> = Object.create(null);
    let seen = 0;
    for (const key in node) {
      if (!Object.hasOwn(node, key)) continue;
      if (++seen > MAX_PAYLOAD_ENTRIES) {
        out[TRUNCATED] = true;
        break;
      }
      const safeKey = redactText(key, secrets);
      out[safeKey] = PAYLOAD_SENSITIVE.test(key) ? REDACTED : walk((node as Record<string, unknown>)[key], depth + 1);
    }
    return out;
  };
  return walk(value, 0);
}

/** The redacted payload as JSON, capped at {@link MAX_AUDIT_PAYLOAD_BYTES}. */
export function serializePayload(payload: unknown, secrets: readonly string[] = []): string {
  const json = JSON.stringify(redactPayload(payload, secrets)) ?? 'null';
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

/**
 * Who acted, beyond subject and client: the principal kind, a delegated principal's actor chain
 * and the owner a service principal's token names. Identifiers only, never a token or secret.
 */
export interface AuditActor {
  principalKind: string | null;
  /** JSON array of actor ids, nearest first, or null. */
  actorChain: string | null;
  /** `user:<id>` or `team:<id>`, or null. */
  serviceOwner: string | null;
  /** An enterprise principal's `org:<id>/link:<id>/grant:<id>`, or null. */
  enterprise: string | null;
}

export function auditActor(principal: Principal | undefined): AuditActor {
  return {
    principalKind: principal?.kind ?? null,
    actorChain: principal?.actors?.length ? JSON.stringify(principal.actors) : null,
    serviceOwner: principal?.serviceOwner ? serviceOwnerLabel(principal.serviceOwner) : null,
    enterprise: principal?.enterprise ? enterpriseLabel(principal.enterprise) : null,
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
        ...auditActor(principal),
        action: event.action,
        target: event.target ?? null,
        outcome: event.outcome,
        detail: redactDetail(event.detail) ?? null,
        ...(event.payload !== undefined ? { payload: JSON.parse(serializePayload(event.payload)) } : {}),
      }),
    );
  },
};

/** Longest invocation id stored in its column; the gateway issues 36-character UUIDs. */
const MAX_INVOCATION_ID_LENGTH = 128;

/** The event's server-issued `invocationId`, stored in its own indexed column, or null. */
function invocationIdOf(event: AuditEvent): string | null {
  const id = event.detail?.invocationId;
  return typeof id === 'string' && id.length > 0 && id.length <= MAX_INVOCATION_ID_LENGTH ? id : null;
}

/** Persists audit events; a write failure is logged and never fails the audited request. */
export function sqlAuditSink(db: SqlDatabase): AuditSink {
  return {
    async record(principal, event) {
      try {
        const id = crypto.randomUUID();
        const at = Date.now();
        const actor = auditActor(principal);
        const statements = [
          db
            .prepare(
              `INSERT INTO audit_events
                 (id, at, subject, client_id, principal_kind, actor_chain, service_owner, enterprise, action, target, outcome, detail, invocation_id)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .bind(
              id,
              at,
              principal?.subject ?? null,
              principal?.clientId ?? null,
              actor.principalKind,
              actor.actorChain,
              actor.serviceOwner,
              actor.enterprise,
              event.action,
              event.target ?? null,
              event.outcome,
              event.detail ? JSON.stringify(redactDetail(event.detail)) : null,
              invocationIdOf(event),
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
/**
 * Default purge rounds per call. Each round issues at most two statements, so one call stays far
 * under the 50 queries a Worker invocation may run against D1 on the Free plan.
 */
const DEFAULT_PURGE_ROUNDS = 15;

export interface AuditPurgeResult {
  /** Audit events deleted. */
  deleted: number;
  /** Recorded payloads deleted. */
  payloadsDeleted: number;
  /** False when the round cap stopped the purge with older rows possibly left; call again to continue. */
  complete: boolean;
}

/**
 * Delete audit events and recorded payloads older than `cutoff` (Unix ms, exclusive), in batches of
 * 500 rows and at most `maxRounds` rounds of two statements, so a large backlog never becomes one
 * long statement or an over-budget invocation. Rows at or after the cutoff stay. Runtime log sinks
 * are outside this purge; their retention is the log platform's.
 */
export async function purgeAuditBefore(
  db: SqlDatabase,
  cutoff: number,
  maxRounds = DEFAULT_PURGE_ROUNDS,
): Promise<AuditPurgeResult> {
  if (!Number.isSafeInteger(cutoff) || cutoff < 0) throw new RangeError('cutoff must be a Unix time in milliseconds');
  if (!Number.isSafeInteger(maxRounds) || maxRounds < 1) throw new RangeError('maxRounds must be a positive integer');
  const deleteOld = async (sql: string) => (await db.prepare(sql).bind(cutoff, PURGE_BATCH).run()).meta.changes;
  let deleted = 0;
  let payloadsDeleted = 0;
  let eventsDone = false;
  let payloadsDone = false;
  for (let round = 0; round < maxRounds && !(eventsDone && payloadsDone); round++) {
    if (!eventsDone) {
      const changes = await deleteOld(
        'DELETE FROM audit_events WHERE id IN (SELECT id FROM audit_events WHERE at < ? LIMIT ?)',
      );
      deleted += changes;
      eventsDone = changes < PURGE_BATCH;
    }
    if (!payloadsDone) {
      const changes = await deleteOld(
        'DELETE FROM audit_payloads WHERE event_id IN (SELECT event_id FROM audit_payloads WHERE at < ? LIMIT ?)',
      );
      payloadsDeleted += changes;
      payloadsDone = changes < PURGE_BATCH;
    }
  }
  return { deleted, payloadsDeleted, complete: eventsDone && payloadsDone };
}
