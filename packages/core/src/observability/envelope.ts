import * as z from 'zod/v4';
import { type AuditEvent, redactDetail, scrubAuditText } from '../audit/audit.js';

/**
 * The versioned diagnostics envelope (`diagnostics/v1`) every observability surface answers with:
 * the REST routes under `/api/v1/observability`, the `observability_*` MCP tools and, later, the
 * dashboard and the `ak` CLI. Fields the gateway did not record are `null`, never inferred: an audit
 * row written before a field existed, or by a path that has no such id, says so by its `null`.
 * Adding a field or an enum value is not a breaking change; removing or renaming one needs `v2`.
 */
export const DIAGNOSTICS_SCHEMA = 'diagnostics/v1' as const;

/**
 * Where a record comes from. Only `audit` records are served as records today; the other sources
 * feed the overview's summaries and are reserved for record views of their own.
 */
export const DIAGNOSTIC_SOURCES = ['audit', 'connection', 'approval', 'job', 'event_delivery', 'artifact'] as const;
export type DiagnosticSource = (typeof DIAGNOSTIC_SOURCES)[number];

export const DIAGNOSTIC_SEVERITIES = ['info', 'warning', 'error'] as const;
export type DiagnosticSeverity = (typeof DIAGNOSTIC_SEVERITIES)[number];

export const AUDIT_OUTCOMES = ['allowed', 'denied', 'error', 'success', 'approval_required'] as const;
export type AuditOutcome = AuditEvent['outcome'];

/** Longest detail string value a record carries; longer values are cut. */
export const MAX_DETAIL_VALUE_LENGTH = 256;
/** Most detail entries a record carries. */
export const MAX_DETAIL_ENTRIES = 32;

const nullableId = (what: string) => z.string().nullable().describe(`${what}, or null when not recorded`);

export const DiagnosticRecordSchema = z.object({
  schema: z.literal(DIAGNOSTICS_SCHEMA),
  id: z.string().describe('Opaque record id (the audit event id)'),
  source: z.enum(DIAGNOSTIC_SOURCES),
  eventTime: z.string().describe('When the event happened (RFC 3339, UTC)'),
  ingestTime: z
    .string()
    .describe('When the gateway stored the record (RFC 3339, UTC); audit rows are stored as the event happens'),
  severity: z.enum(DIAGNOSTIC_SEVERITIES).describe('`error` for failures, `warning` for refusals, else `info`'),
  component: z.string().describe('The first two segments of the action, for example `gateway.tool`'),
  action: z.string(),
  outcome: z.enum(AUDIT_OUTCOMES).describe('Operational outcome of the gateway step, not task success'),
  errorCode: z
    .string()
    .nullable()
    .describe('The recorded failure or refusal code for `error` and `denied` outcomes, else null'),
  target: z.string().nullable(),
  principal: z.object({
    kind: z.string().nullable(),
    clientId: z.string().nullable(),
    actorChain: z.array(z.string()).nullable(),
    serviceOwner: z.string().nullable(),
    enterprise: z.string().nullable(),
  }),
  correlation: z.object({
    requestId: nullableId('Request id'),
    traceId: nullableId('W3C trace id of the request, recorded only while trace export is on'),
    spanId: nullableId('Span id of the request root span'),
    invocationId: nullableId('Server-issued id shared by every record of one tool invocation'),
    connectionId: nullableId('Upstream connection id'),
    approvalId: nullableId('Approval id'),
    jobId: nullableId('Durable job id'),
    eventId: nullableId('MCP Events event id'),
    artifactId: nullableId('Artifact id'),
  }),
  detail: z
    .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))
    .describe('Gateway-written, redacted metadata; never arguments, results, payloads or credentials'),
});

export type DiagnosticRecord = z.infer<typeof DiagnosticRecordSchema>;

/** An `audit_events` row as the query service selects it. */
export interface AuditRow {
  id: string;
  at: number;
  client_id: string | null;
  principal_kind: string | null;
  actor_chain: string | null;
  service_owner: string | null;
  enterprise: string | null;
  action: string;
  target: string | null;
  outcome: string;
  detail: string | null;
  invocation_id: string | null;
}

/** The columns {@link AuditRow} names, for SELECT lists. */
export const AUDIT_COLUMNS =
  'id, at, client_id, principal_kind, actor_chain, service_owner, enterprise, action, target, outcome, detail, invocation_id';

type Detail = Record<string, string | number | boolean | null>;

/** C0 and C1 controls, DEL, and the line and paragraph separators. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: neutralizing control characters is the point.
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
/** Bidirectional formatting characters (embeddings, overrides, isolates and marks). */
const BIDI = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
/** Characters with a meaning in HTML or Markdown code spans, mapped to their fullwidth forms. */
const HTML_SIGNIFICANT: Readonly<Record<string, string>> = {
  '<': '\uff1c',
  '>': '\uff1e',
  '&': '\uff06',
  '"': '\uff02',
  "'": '\uff07',
  '`': '\uff40',
};

/**
 * Text from a stored record made safe to render anywhere: controls and bidirectional formatting
 * characters become U+FFFD (visible, so a reader sees something was there), and `<`, `>`, `&`,
 * quotes and backticks become their fullwidth forms, so the text cannot open markup, an attribute
 * or a code span even where a consumer forgets to escape it. One character in, one out, so lengths
 * and truncation are unchanged. Gateway codes and ids never contain these characters.
 */
export function neutralizeText(text: string): string {
  return text
    .replace(CONTROL, '\ufffd')
    .replace(BIDI, '\ufffd')
    .replace(/[<>&"'`]/g, (char) => HTML_SIGNIFICANT[char] ?? char);
}

const neutralOrNull = (value: string | null): string | null => (value === null ? null : neutralizeText(value));

/** The stored detail as a JSON object, or null when it is absent, malformed or not an object. */
function parseDetailObject(raw: string | null): Record<string, unknown> | null {
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : null;
}

/**
 * The stored detail made safe to return: parsed defensively (a malformed row yields `{}`), only
 * scalar values kept, credential-shaped text and email addresses scrubbed out of strings (URL
 * userinfo and sensitive query values, bearer and basic credentials, JWTs, prefixed API keys),
 * strings cut to {@link MAX_DETAIL_VALUE_LENGTH} and neutralized for rendering
 * ({@link neutralizeText}), at most {@link MAX_DETAIL_ENTRIES} entries, and sensitive keys redacted
 * again on read (rows written before a redaction rule changed are covered too).
 */
export function readDetail(raw: string | null): Detail {
  const parsed = parseDetailObject(raw);
  if (parsed === null) return {};
  const out: Detail = {};
  let kept = 0;
  for (const [key, value] of Object.entries(parsed)) {
    if (kept >= MAX_DETAIL_ENTRIES) break;
    if (value === null || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) {
      out[key] = value;
    } else if (typeof value === 'string') {
      // Bounded before the scrub, so a huge stored value costs bounded work.
      const scrubbed = scrubAuditText(value.slice(0, MAX_DETAIL_VALUE_LENGTH * 4));
      out[key] = neutralizeText(
        scrubbed.length > MAX_DETAIL_VALUE_LENGTH ? scrubbed.slice(0, MAX_DETAIL_VALUE_LENGTH) : scrubbed,
      );
    } else {
      continue;
    }
    kept += 1;
  }
  return redactDetail(out) ?? {};
}

const text = (value: unknown): string | null => (typeof value === 'string' && value.length > 0 ? value : null);

const isFailure = (outcome: string) => outcome === 'error' || outcome === 'denied';

/**
 * One stored `code` or `reason` value as an error code, or null when it does not name one: text cut
 * to its first {@link MAX_DETAIL_VALUE_LENGTH} characters (empty text names none), or `true`/`false`.
 * Numbers, null, objects and arrays name none: JSON number text (`1.0`, `1e3`) is not recoverable
 * after parsing, so no rendering of one could match SQLite's. {@link codeSql} is the same rule.
 */
function codeValue(value: unknown): string | null {
  if (typeof value === 'string') {
    if (value.length === 0) return null;
    // Code points, as SQLite's substr counts them, not UTF-16 units.
    const chars = Array.from(value.slice(0, MAX_DETAIL_VALUE_LENGTH * 2));
    return chars.length > MAX_DETAIL_VALUE_LENGTH ? chars.slice(0, MAX_DETAIL_VALUE_LENGTH).join('') : chars.join('');
  }
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return null;
}

/**
 * The failure or refusal code of a record, for `error` and `denied` outcomes only: the recorded
 * `code`, `tool_error` for an upstream tool that answered with an error result, else the recorded
 * `reason`, else `unknown`. Read from the stored detail before any display truncation, so it is
 * identical to {@link ERROR_CODE_SQL}, which groups by it.
 */
export function errorCodeOf(outcome: string, rawDetail: string | null): string | null {
  if (!isFailure(outcome)) return null;
  const detail = parseDetailObject(rawDetail);
  if (detail === null) return 'unknown';
  const code = codeValue(detail.code);
  if (code !== null) return code;
  if (detail.upstreamError === true) return 'tool_error';
  return codeValue(detail.reason) ?? 'unknown';
}

/** {@link codeValue} in SQL for one JSON path of the stored, already validated `detail`. */
const codeSql = (path: string) => `CASE json_type(detail, '${path}')
    WHEN 'text' THEN NULLIF(substr(json_extract(detail, '${path}'), 1, ${MAX_DETAIL_VALUE_LENGTH}), '')
    WHEN 'true' THEN 'true'
    WHEN 'false' THEN 'false'
  END`;

/**
 * {@link errorCodeOf} in SQL, over the stored `detail` column of rows already filtered to failures.
 * A missing, malformed or non-object detail is `unknown`, and never fails the query.
 */
export const ERROR_CODE_SQL = `CASE WHEN json_valid(detail) THEN CASE WHEN json_type(detail) = 'object' THEN COALESCE(
  ${codeSql('$.code')},
  CASE WHEN json_type(detail, '$.upstreamError') = 'true' THEN 'tool_error' END,
  ${codeSql('$.reason')},
  'unknown'
) ELSE 'unknown' END ELSE 'unknown' END`;

/** `detail ->> path` in SQL, null for a missing or malformed detail instead of an error. */
export const detailFieldSql = (path: string) => `CASE WHEN json_valid(detail) THEN json_extract(detail, '${path}') END`;

export function severityOf(outcome: string): DiagnosticSeverity {
  if (outcome === 'error') return 'error';
  if (outcome === 'denied') return 'warning';
  return 'info';
}

export function componentOf(action: string): string {
  return action.split('.').slice(0, 2).join('.');
}

/**
 * Actions whose `target` is the id of the named object, so correlation can read it from there. An
 * approval action's target can be an id the caller sent, so it names an approval only when the step
 * succeeded; a refused step that resolved its approval records `approvalId` in its detail instead.
 */
function targetIdKind(action: string, outcome: string): 'connection' | 'approval' | 'job' | 'artifact' | null {
  if (action.startsWith('gateway.connection.') && action !== 'gateway.connection.import') return 'connection';
  if (action.startsWith('gateway.approval.')) return outcome === 'success' ? 'approval' : null;
  // A refused job creation names the connection it was for, not a job.
  if (action === 'gateway.job.cancel' || (action === 'gateway.job.create' && outcome === 'success')) return 'job';
  if (action === 'gateway.job.create') return 'connection';
  // A pull names the source host until the artifact exists.
  if (action.startsWith('gateway.artifact.') && action !== 'gateway.artifact.pull') return 'artifact';
  return null;
}

function parseActors(raw: string | null): string[] | null {
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) && parsed.every((item) => typeof item === 'string') ? parsed : null;
  } catch {
    return null;
  }
}

const iso = (ms: number) => new Date(ms).toISOString();

/** A stored target or principal field as rendered: scrubbed like detail, then neutralized. */
const safeField = (value: string | null): string | null =>
  value === null ? null : neutralizeText(scrubAuditText(value.slice(0, MAX_DETAIL_VALUE_LENGTH * 4)));

/** One audit row as a `diagnostics/v1` record. */
export function auditRecord(row: AuditRow): DiagnosticRecord {
  const detail = readDetail(row.detail);
  const kind = targetIdKind(row.action, row.outcome);
  const target = safeField(row.target);
  const fromTarget = (wanted: typeof kind) => (kind === wanted ? text(target) : null);
  const outcome = (AUDIT_OUTCOMES as readonly string[]).includes(row.outcome) ? (row.outcome as AuditOutcome) : 'error';
  return {
    schema: DIAGNOSTICS_SCHEMA,
    id: row.id,
    source: 'audit',
    eventTime: iso(row.at),
    ingestTime: iso(row.at),
    severity: severityOf(row.outcome),
    component: componentOf(row.action),
    action: row.action,
    outcome,
    errorCode: neutralOrNull(errorCodeOf(row.outcome, row.detail)),
    target,
    principal: {
      kind: neutralOrNull(row.principal_kind),
      clientId: safeField(row.client_id),
      actorChain: parseActors(row.actor_chain)?.map(neutralizeText) ?? null,
      serviceOwner: neutralOrNull(row.service_owner),
      enterprise: neutralOrNull(row.enterprise),
    },
    correlation: {
      requestId: text(detail.requestId),
      traceId: text(detail.traceId),
      spanId: text(detail.spanId),
      invocationId: neutralOrNull(text(row.invocation_id)) ?? text(detail.invocationId),
      connectionId: text(detail.connectionId) ?? fromTarget('connection'),
      approvalId: text(detail.approvalId) ?? fromTarget('approval'),
      jobId: text(detail.jobId) ?? fromTarget('job'),
      eventId: text(detail.eventId),
      artifactId: text(detail.artifactId) ?? fromTarget('artifact'),
    },
    detail,
  };
}
