import { enterpriseLabel, type Principal, serviceOwnerLabel } from '../auth/principal.js';
import { redactUrl } from '../net/redact-url.js';
import { writeLog } from '../observability/log-line.js';
import type { ChangeCommit, SqlDatabase, SqlStatement, SqlValue } from '../store/sql.js';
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

/** An SQL boolean expression with its parameters, for example `EXISTS (SELECT 1 FROM t WHERE id = ?)`. */
export interface SqlGuard {
  sql: string;
  params: SqlValue[];
}

export interface AuditSink {
  /**
   * Record one event. Best effort: the SQL sink logs and counts a failed write
   * ({@link droppedAuditRecords}) and never fails the request it audits.
   */
  record(principal: Principal | undefined, event: AuditEvent): Promise<void>;
  /**
   * The statements that write `event`, for a caller that batches them with the change the event
   * records, so the change and its evidence commit together or not at all (see
   * {@link recordWithChange}). With `guard`, the row is written only when the condition holds as
   * the statement runs. Absent on a sink that cannot join a database batch.
   */
  evidence?(principal: Principal | undefined, event: AuditEvent, guard?: SqlGuard): SqlStatement[];
}

/**
 * A change that needs durable audit evidence could not be committed with it. The API answers
 * `503 audit_unavailable`. With a batching sink the change and its evidence failed together (the
 * database cannot say which statement failed, so this covers any failure of that batch) and
 * `applied` is false; with a sink that records after the change, the change was applied and only
 * its evidence failed (see {@link recordWithChange}).
 */
export class AuditWriteError extends Error {
  override name = 'AuditWriteError';
  constructor(readonly applied: boolean) {
    super(
      applied
        ? 'The change was applied, but its audit record could not be stored'
        : 'The change and its audit record could not be committed together, so neither was applied',
    );
  }
}

/**
 * Retention classes. `security` rows (approvals, policy and access changes, tool invocations and
 * every other gateway decision) keep the audit retention; `diagnostic` rows (operational checks that
 * decide nothing) are purged on the shorter diagnostics retention. An action not listed in
 * {@link DIAGNOSTIC_ACTIONS} is `security`, so a new action is never purged early by accident.
 */
export type RetentionClass = 'security' | 'diagnostic';

/** Actions recorded as non-authoritative diagnostics: operational checks that grant or change nothing. */
export const DIAGNOSTIC_ACTIONS: ReadonlySet<string> = new Set([
  'gateway.catalog.scheduled_refresh',
  'gateway.connection.test',
  'gateway.observability.query',
]);

export function retentionClassOf(action: string): RetentionClass {
  return DIAGNOSTIC_ACTIONS.has(action) ? 'diagnostic' : 'security';
}

/** Audit writes the sinks dropped in this process (a Worker isolate or a Node process) since it started. */
export interface DroppedAuditRecords {
  security: number;
  diagnostic: number;
  /** When counting started (RFC 3339): the process start, as far as this module can tell. */
  since: string;
}

const dropped = { security: 0, diagnostic: 0, since: new Date().toISOString() };

/**
 * Counts of best-effort audit writes that failed in this process. Kept in memory on purpose: a
 * write fails when storage does, so a counter in the same storage would fail with it. It resets
 * when the isolate or process restarts and is not summed across instances.
 */
export function droppedAuditRecords(): DroppedAuditRecords {
  return { ...dropped };
}

function countDropped(action: string): void {
  dropped[retentionClassOf(action)] += 1;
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

/*
 * Every scrubber pattern runs on attacker-influenced text on each audit write and read, so each one
 * is linear in its input: a match may start only where no longer match could have started (the
 * lookbehinds), its repetitions are bounded, or the run is matched once and searched in code, never
 * an unbounded run tried from every position.
 */
/** Authorization-scheme credentials written into text, for example `Bearer abc...`. */
const SCHEME_CREDENTIAL = /\b(bearer|basic|token)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
/**
 * Maximal runs of base64url characters and dots, the only text a JSON Web Token can sit in. JWTs are
 * found inside each run by {@link redactJwtsInRun}, which is linear where one JWT regex retried from
 * every `-eyJ` in a long run would be quadratic.
 */
const TOKEN_RUN = /(?<![A-Za-z0-9_.-])[A-Za-z0-9_.-]{17,}/g;
/** Shortest JWT segment after the `eyJ` header prefix, and of the payload and signature. */
const MIN_JWT_SEGMENT = 4;
/**
 * Absolute URLs in text, for example `https://user:pass@host/?token=...` or a database DSN. The
 * scheme is bounded, so a match tried from each position of a long scheme-like run stays linear.
 */
const URL_IN_TEXT = /[a-z][a-z0-9+.-]{0,31}:\/\/[^\s"'<>]+/gi;
/**
 * API keys and tokens recognisable by their prefix: this gateway's own (`akgw_` verification tokens,
 * `akema_` access tokens, `akemacs_` client secrets, `akemalc_` link codes) and common vendors'
 * (`sk-`/`sk_live_` style, GitHub, GitLab, Slack, AWS access key ids, Google API keys).
 */
const VENDOR_KEY =
  '(?:akgw|akema|akemacs|akemalc)_[A-Za-z0-9_-]{8,}|(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{8,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|xox[abposr]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}';
const PREFIXED_KEY = new RegExp(`\\b(?:sk-[A-Za-z0-9_-]{16,}|${VENDOR_KEY})`, 'g');
/**
 * Email addresses: a whole local-part run (so an over-long one is still redacted whole), then a
 * domain bounded to RFC 1035 label lengths, at most ten labels and a 24-letter top-level label.
 */
const EMAIL = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,8}\.[A-Za-z]{2,24}/g;

/** Where a JWT header starts in one dot-free segment: at its start or after a `-`, else -1. */
function jwtStart(segment: string): number {
  for (let at = segment.indexOf('eyJ'); at >= 0; at = segment.indexOf('eyJ', at + 1)) {
    if (at === 0 || segment[at - 1] === '-') {
      // The earliest start has the longest header, so a later one cannot be long enough either.
      return segment.length - at >= 3 + MIN_JWT_SEGMENT ? at : -1;
    }
  }
  return -1;
}

/**
 * JSON Web Tokens inside one run: a segment holding an `eyJ` header (at its start or after a `-`,
 * as in `session-eyJ...`) followed by two segments of at least four characters is redacted from the
 * header on. Each segment is visited once.
 */
function redactJwtsInRun(run: string): string {
  if (!run.includes('eyJ')) return run;
  const segments = run.split('.');
  const out: string[] = [];
  for (let index = 0; index < segments.length; index++) {
    const segment = segments[index] ?? '';
    const payload = segments[index + 1];
    const signature = segments[index + 2];
    const at =
      payload !== undefined &&
      signature !== undefined &&
      payload.length >= MIN_JWT_SEGMENT &&
      signature.length >= MIN_JWT_SEGMENT
        ? jwtStart(segment)
        : -1;
    if (at < 0) {
      out.push(segment);
      continue;
    }
    out.push(`${segment.slice(0, at)}${REDACTED}`);
    index += 2;
  }
  return out.join('.');
}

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
    .replace(TOKEN_RUN, redactJwtsInRun)
    .replace(SCHEME_CREDENTIAL, (_match, scheme: string) => `${scheme} ${REDACTED}`)
    .replace(PREFIXED_KEY, REDACTED)
    .replace(URL_IN_TEXT, redactUrlInText);
}

const PRIVATE_KEY = /-----BEGIN (?:[A-Z0-9]{1,20} ){0,3}PRIVATE KEY(?: BLOCK)?-----/;

/*
 * The check below reads whole files, up to the largest one stored here, that may be one unbroken run.
 * An unbounded repetition over such a run overflows the stack of the regular expression engine, so
 * every repetition is bounded: the shortest key is enough to find one.
 */
const VENDOR_KEY_START = new RegExp(`\\b(?:${VENDOR_KEY.replaceAll(',}', '}')})`);
/** Longest piece after `sk-` looked at in one go, and how much of it is looked at again after that. */
const MAX_SK_PIECE = 256;
const SK_OVERLAP = 64;

/**
 * An `sk-` key. Class names and other words start with `sk-` too, so what follows must look random:
 * digits with both cases, or 24 letters and digits in a row.
 */
function holdsSkKey(text: string): boolean {
  const pattern = new RegExp(`\\bsk-([A-Za-z0-9_-]{16,${MAX_SK_PIECE}})`, 'g');
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    const piece = match[1] ?? '';
    if (/[0-9]/.test(piece) && /[a-z]/.test(piece) && /[A-Z]/.test(piece)) return true;
    if (piece.split(/[_-]/).some((part) => part.length >= 24 && /[0-9]/.test(part))) return true;
    if (piece.length === MAX_SK_PIECE) pattern.lastIndex -= SK_OVERLAP;
  }
  return false;
}

/** Where the run of base64url characters starting at `at` ends. */
function segmentEnd(text: string, at: number, longest = Number.POSITIVE_INFINITY): number {
  let end = at;
  while (end < text.length && end - at < longest && /[A-Za-z0-9_-]/.test(text[end] ?? '')) end += 1;
  return end;
}

/** The tokens {@link redactJwtsInRun} redacts, found in one pass over text of any length. */
function holdsJwt(text: string): boolean {
  for (let at = text.indexOf('eyJ'); at >= 0; ) {
    if (at > 0 && /[A-Za-z0-9_]/.test(text[at - 1] ?? '')) {
      at = text.indexOf('eyJ', at + 1);
      continue;
    }
    // The earliest start has the longest header, so nothing else in this segment can match either.
    const header = segmentEnd(text, at);
    if (header - at >= 3 + MIN_JWT_SEGMENT && text[header] === '.') {
      const payload = segmentEnd(text, header + 1);
      if (payload - header > MIN_JWT_SEGMENT && text[payload] === '.') {
        if (segmentEnd(text, payload + 1, MIN_JWT_SEGMENT) - payload > MIN_JWT_SEGMENT) return true;
      }
    }
    at = text.indexOf('eyJ', header);
  }
  return false;
}

/**
 * Whether text holds something that is a credential by its very shape: a private key, a vendor's
 * prefixed key or a JSON Web Token. It cannot find a password or a key without a known shape. The
 * work grows with the length of the text and nothing else.
 */
export function holdsObviousSecret(text: string): boolean {
  return PRIVATE_KEY.test(text) || VENDOR_KEY_START.test(text) || holdsSkKey(text) || holdsJwt(text);
}

/**
 * {@link scrubCredentialText} plus email addresses, for audit metadata (detail values and targets)
 * before it is stored and again when it is read. Pattern based, so it is a second line of defense:
 * the gateway writes ids and codes into audit metadata, never free text it did not choose.
 */
export function scrubAuditText(text: string): string {
  return scrubCredentialText(text, []).replace(EMAIL, REDACTED);
}

/** Longest stored audit detail value or target; longer text is cut after scrubbing. */
export const MAX_AUDIT_TEXT_LENGTH = 1024;

/** One stored metadata string: scrubbed over a bounded prefix, then capped. */
function auditText(text: string): string {
  const bounded = text.length > MAX_AUDIT_TEXT_LENGTH * 4 ? text.slice(0, MAX_AUDIT_TEXT_LENGTH * 4) : text;
  const scrubbed = scrubAuditText(bounded);
  return scrubbed.length > MAX_AUDIT_TEXT_LENGTH || bounded.length < text.length
    ? `${scrubbed.slice(0, MAX_AUDIT_TEXT_LENGTH)}${TRUNCATED}`
    : scrubbed;
}

/** The detail as it is stored and logged: sensitive keys redacted, string values scrubbed. */
export function storableDetail(detail: AuditEvent['detail']): AuditEvent['detail'] {
  const redacted = redactDetail(detail);
  if (!redacted) return undefined;
  return Object.fromEntries(
    Object.entries(redacted).map(([key, value]) => [key, typeof value === 'string' ? auditText(value) : value]),
  );
}

/** The target as it is stored and logged, scrubbed like a detail value. */
export function storableTarget(target: string | undefined): string | null {
  return target === undefined ? null : auditText(target);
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
      return sink.record(principal, withoutPayload(event));
    },
    ...forwardEvidence(sink),
  };
}

/** The event without its payload. */
export function withoutPayload(event: AuditEvent): AuditEvent {
  if (event.payload === undefined) return event;
  const { payload: _dropped, ...metadata } = event;
  return metadata;
}

/**
 * The `evidence` of a wrapping sink: the wrapped sink's, for the event without a payload (durable
 * evidence records decisions, never call payloads), or nothing when the wrapped sink has none.
 */
export function forwardEvidence(sink: AuditSink): Pick<AuditSink, 'evidence'> {
  const evidence = sink.evidence?.bind(sink);
  return evidence ? { evidence: (principal, event, guard) => evidence(principal, withoutPayload(event), guard) } : {};
}

/**
 * Apply a change that needs durable audit evidence (an approval decision, a policy or access change)
 * together with its audit row, so a change is never applied without its evidence.
 *
 * With a sink that can join a database batch (the SQL sink), `statements` and the evidence commit in
 * one batch; `guard` makes the evidence row conditional on the change applying (for example the row
 * the change inserts exists), and evidence placed `before` the change can guard on the state the
 * change requires. If the batch fails for any reason, nothing is applied and this throws
 * {@link AuditWriteError}.
 *
 * With a sink that cannot (a custom or log sink), the change runs first and the event is recorded
 * after it; a sink that throws turns the answer into {@link AuditWriteError} but cannot undo the
 * change. Returns the batch results of `statements`, in order.
 */
export async function recordWithChange(
  db: SqlDatabase,
  sink: AuditSink,
  principal: Principal | undefined,
  change: {
    statements: SqlStatement[];
    event: AuditEvent;
    guard?: SqlGuard;
    /** Put the evidence before the change instead of after it (for a guard on the state before). */
    before?: boolean;
    /**
     * Whether the change applied, from the results of `statements`; without a batching sink the
     * event is recorded only when it did. Defaults to always.
     */
    applied?: (results: readonly unknown[]) => boolean;
  },
): Promise<unknown[]> {
  const evidence = sink.evidence?.(principal, change.event, change.guard);
  if (evidence) {
    const ordered = change.before ? [...evidence, ...change.statements] : [...change.statements, ...evidence];
    let results: unknown[];
    try {
      results = await db.batch(ordered);
    } catch (error) {
      writeLog({
        severity: 'error',
        component: 'gateway.audit',
        event: 'durable_write_failed',
        outcome: 'error',
        error,
      });
      throw new AuditWriteError(false);
    }
    return change.before ? results.slice(evidence.length) : results.slice(0, change.statements.length);
  }
  const results = await db.batch(change.statements);
  if (change.applied && !change.applied(results)) return results;
  try {
    await sink.record(principal, change.event);
  } catch (error) {
    writeLog({ severity: 'error', component: 'gateway.audit', event: 'durable_write_failed', outcome: 'error', error });
    throw new AuditWriteError(true);
  }
  return results;
}

/**
 * Record an event that is itself the grant it describes (a console sign-in, whose session is issued
 * only once its record is stored). Unlike {@link AuditSink.record}, which drops a failed write, this
 * throws {@link AuditWriteError} when the record cannot be stored, so the caller can refuse the grant.
 * With a batching sink the record is committed as its own batch; with any other sink it is recorded
 * through `record`, which must throw to report a failure.
 */
export async function recordDurably(
  db: SqlDatabase,
  sink: AuditSink,
  principal: Principal | undefined,
  event: AuditEvent,
): Promise<void> {
  const evidence = sink.evidence?.(principal, event);
  try {
    if (evidence) await db.batch(evidence);
    else await sink.record(principal, event);
  } catch (error) {
    writeLog({ severity: 'error', component: 'gateway.audit', event: 'durable_write_failed', outcome: 'error', error });
    throw new AuditWriteError(false);
  }
}

/**
 * A {@link ChangeCommit} that commits each change with `event` as its durable evidence
 * ({@link recordWithChange}); the store's facts add the guard and the detail it knows. A change the
 * guard says did not apply records nothing, and one whose evidence cannot be committed is not
 * applied (it throws {@link AuditWriteError}).
 */
export function durableCommit(
  db: SqlDatabase,
  sink: AuditSink,
  principal: Principal | undefined,
  event: AuditEvent,
): ChangeCommit {
  return (statements, facts = {}) =>
    recordWithChange(db, sink, principal, {
      statements,
      event: facts.detail ? { ...event, detail: { ...event.detail, ...facts.detail } } : event,
      ...(facts.guard ? { guard: facts.guard } : {}),
      ...(facts.before ? { before: true } : {}),
      ...(facts.applied ? { applied: facts.applied } : {}),
    });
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
        target: storableTarget(event.target),
        outcome: event.outcome,
        detail: storableDetail(event.detail) ?? null,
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

/**
 * Persists audit events. `record` is best effort: a write failure is logged as a `log/v1` line,
 * counted in {@link droppedAuditRecords} and never fails the audited request. `evidence` returns the
 * statements instead, for {@link recordWithChange} to commit with the change they record.
 */
export function sqlAuditSink(db: SqlDatabase): AuditSink {
  const statementsFor = (principal: Principal | undefined, event: AuditEvent, guard?: SqlGuard): SqlStatement[] => {
    const id = crypto.randomUUID();
    const at = Date.now();
    const actor = auditActor(principal);
    const where = guard ? ` WHERE ${guard.sql}` : '';
    const guardParams = guard?.params ?? [];
    const retention = retentionClassOf(event.action);
    const statements = [
      db
        .prepare(
          `INSERT INTO audit_events
             (id, at, subject, client_id, principal_kind, actor_chain, service_owner, enterprise, action, target, outcome, detail, invocation_id, retention_class)
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${where}`,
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
          storableTarget(event.target),
          event.outcome,
          event.detail ? JSON.stringify(storableDetail(event.detail)) : null,
          invocationIdOf(event),
          // Security rows keep the column null, so rows written before it existed read the same.
          retention === 'diagnostic' ? retention : null,
          ...guardParams,
        ),
    ];
    if (event.payload !== undefined) {
      statements.push(
        db
          .prepare(`INSERT INTO audit_payloads (event_id, at, payload) SELECT ?, ?, ?${where}`)
          .bind(id, at, serializePayload(event.payload), ...guardParams),
      );
    }
    return statements;
  };
  return {
    async record(principal, event) {
      try {
        await db.batch(statementsFor(principal, event));
      } catch (error) {
        countDropped(event.action);
        writeLog({
          severity: 'error',
          component: 'gateway.audit',
          event: 'audit_write_dropped',
          outcome: 'error',
          errorCode: 'audit_write_failed',
          error,
        });
      }
    },
    evidence: statementsFor,
  };
}

/** Rows one purge statement deletes per retention; small enough for a single D1 statement's time budget. */
const PURGE_BATCH = 500;
/**
 * Default purge rounds per call. Each round issues at most two statements, so one call stays far
 * under the 50 queries a Worker invocation may run against D1 on the Free plan.
 */
const DEFAULT_PURGE_ROUNDS = 15;

export interface AuditPurgeResult {
  /** Audit events deleted, past the audit retention or (diagnostic events) the diagnostics retention. */
  deleted: number;
  /** Recorded payloads deleted. */
  payloadsDeleted: number;
  /** False when the round cap stopped the purge with older rows possibly left; call again to continue. */
  complete: boolean;
}

const validCutoff = (value: number, name: string) => {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`${name} must be a Unix time in milliseconds`);
};

/**
 * Delete audit events and recorded payloads older than `cutoff` (Unix ms, exclusive), and diagnostic
 * events (see {@link DIAGNOSTIC_ACTIONS}) older than `diagnosticCutoff` when one is given, in batches
 * of up to 500 rows per retention and at most `maxRounds` rounds of two statements, so a large
 * backlog never becomes one long statement or an over-budget invocation. The two retentions are
 * independent: security rows never follow the diagnostics cutoff. Rows at or after their cutoff
 * stay. Runtime log sinks are outside this purge; their retention is the log platform's.
 */
export async function purgeAuditBefore(
  db: SqlDatabase,
  cutoff: number,
  maxRounds = DEFAULT_PURGE_ROUNDS,
  diagnosticCutoff?: number,
): Promise<AuditPurgeResult> {
  validCutoff(cutoff, 'cutoff');
  if (diagnosticCutoff !== undefined) validCutoff(diagnosticCutoff, 'diagnosticCutoff');
  if (!Number.isSafeInteger(maxRounds) || maxRounds < 1) throw new RangeError('maxRounds must be a positive integer');
  // A diagnostics cutoff at or before the audit cutoff removes nothing the audit delete does not.
  const diagnostics = diagnosticCutoff !== undefined && diagnosticCutoff > cutoff ? diagnosticCutoff : null;
  // One statement for both retentions, so the diagnostics retention costs no extra query: the first
  // subquery reads the `audit_events_at` index, the second the partial `audit_events_diagnostic_at`
  // index, which never holds a security row. Each takes at most PURGE_BATCH rows, and either set is
  // a subset of what the statement deletes, so fewer than PURGE_BATCH deletions means both are done.
  const eventsSql =
    diagnostics === null
      ? 'DELETE FROM audit_events WHERE id IN (SELECT id FROM audit_events WHERE at < ? LIMIT ?)'
      : `DELETE FROM audit_events WHERE id IN (SELECT id FROM audit_events WHERE at < ? LIMIT ?)
           OR id IN (SELECT id FROM audit_events WHERE retention_class = 'diagnostic' AND at < ? LIMIT ?)`;
  const eventsParams = diagnostics === null ? [cutoff, PURGE_BATCH] : [cutoff, PURGE_BATCH, diagnostics, PURGE_BATCH];
  let deleted = 0;
  let payloadsDeleted = 0;
  let eventsDone = false;
  let payloadsDone = false;
  for (let round = 0; round < maxRounds && !(eventsDone && payloadsDone); round++) {
    if (!eventsDone) {
      const changes = (
        await db
          .prepare(eventsSql)
          .bind(...eventsParams)
          .run()
      ).meta.changes;
      deleted += changes;
      eventsDone = changes < PURGE_BATCH;
    }
    if (!payloadsDone) {
      const changes = (
        await db
          .prepare(
            'DELETE FROM audit_payloads WHERE event_id IN (SELECT event_id FROM audit_payloads WHERE at < ? LIMIT ?)',
          )
          .bind(cutoff, PURGE_BATCH)
          .run()
      ).meta.changes;
      payloadsDeleted += changes;
      payloadsDone = changes < PURGE_BATCH;
    }
  }
  return { deleted, payloadsDeleted, complete: eventsDone && payloadsDone };
}
