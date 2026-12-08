import type { CredentialVault } from '../upstream/credential-vault.js';

/**
 * Where a log search stopped and the query it belongs to. The query travels inside the cursor, so a
 * next page always reads the same window and filters as the first.
 */
export interface LogCursor {
  at: number;
  id: string;
  query: CursorQuery;
}

/** The normalized query a cursor is bound to; absent filters are null. */
export interface CursorQuery {
  since: number;
  /** The window end the first page read (its `until`, clamped to that moment's now). */
  until: number;
  /** The `until` the first page was sent, or null when it named none; a later page must match it. */
  requestedUntil: number | null;
  action: string | null;
  outcome: string | null;
  target: string | null;
  connectionId: string | null;
}

/** Seals and opens cursors for one owner. `open` returns null for anything it did not seal for them. */
export interface CursorCodec<T = LogCursor> {
  seal(owner: string, cursor: T): Promise<string>;
  open(owner: string, token: string): Promise<T | null>;
}

/** Audit Explorer filters a cursor is bound to; absent filters are null. */
export interface AuditCursorFilters {
  action: string | null;
  outcome: string | null;
  severity: string | null;
  errorCode: string | null;
  clientId: string | null;
  actor: string | null;
  connectionId: string | null;
  tool: string | null;
}

/** Where an Audit Explorer page stopped (newest first), with its window and filters. */
export interface AuditPageCursor {
  at: number;
  id: string;
  since: number;
  until: number;
  requestedUntil: number | null;
  filters: AuditCursorFilters;
}

/** The newest record a poll has delivered, with the filters it polls; the next poll reads after it. */
export interface AuditPollCursor {
  at: number;
  id: string;
  filters: AuditCursorFilters;
}

/** The cursors of the Audit Explorer: pages and polls are sealed apart, so one never opens as the other. */
export interface AuditCursorCodecs {
  page: CursorCodec<AuditPageCursor>;
  poll: CursorCodec<AuditPollCursor>;
}

/** Trace Explorer filters a cursor is bound to; absent filters are null. */
export interface TraceCursorFilters {
  traceId: string | null;
  spanId: string | null;
  invocationId: string | null;
  connectionId: string | null;
  error: boolean | null;
  minDurationMs: number | null;
}

/** Where a Trace Explorer page stopped (newest first), with its window and filters. */
export interface TracePageCursor {
  at: number;
  id: string;
  since: number;
  until: number;
  requestedUntil: number | null;
  filters: TraceCursorFilters;
}

/** Where a usage tool drilldown stopped: the next offset into its ranking, with the window and filters. */
export interface UsageToolsCursor {
  offset: number;
  since: number;
  until: number;
  requestedUntil: number | null;
  connectionId: string | null;
  via: string | null;
}

/** Attention Inbox filters a cursor is bound to; absent ones are null. */
export interface IncidentCursorFilters {
  status: string;
  severity: string | null;
  rule: string | null;
}

/** Where an Attention Inbox page stopped (most recently seen first), with its filters. */
export interface IncidentPageCursor {
  at: number;
  id: string;
  filters: IncidentCursorFilters;
}

/** Where a diagnostics share list page stopped (newest first), and which list it pages. */
export interface SharePageCursor {
  at: number;
  id: string;
  role: 'owned' | 'received';
}

/** Longest cursor accepted; a sealed cursor is far shorter. */
export const MAX_CURSOR_LENGTH = 2048;

const PURPOSE = 'observability.cursor';
const AUDIT_PAGE_PURPOSE = 'observability.audit.page';
const AUDIT_POLL_PURPOSE = 'observability.audit.poll';
const TRACE_PAGE_PURPOSE = 'observability.traces.page';
const USAGE_TOOLS_PURPOSE = 'observability.usage.tools';
const INCIDENT_PAGE_PURPOSE = 'observability.incidents.page';
const SHARE_PAGE_PURPOSE = 'observability.shares.page';
/** The binding's second half: cursors are bound to the owner and to this fixed label. */
const BINDING_LABEL = 'observability';

function toBase64Url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(token: string): string | null {
  if (!/^[A-Za-z0-9_-]+$/.test(token)) return null;
  try {
    const binary = atob(token.replace(/-/g, '+').replace(/_/g, '/'));
    return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
  } catch {
    return null;
  }
}

const nullableString = (value: unknown): value is string | null => value === null || typeof value === 'string';

const FILTER_KEYS = [
  'action',
  'outcome',
  'severity',
  'errorCode',
  'clientId',
  'actor',
  'connectionId',
  'tool',
] as const;

function isFilters(value: unknown): value is AuditCursorFilters {
  if (value === null || typeof value !== 'object') return false;
  const filters = value as Record<string, unknown>;
  return FILTER_KEYS.every((key) => nullableString(filters[key]));
}

function isPosition(value: unknown): value is { at: number; id: string } {
  if (value === null || typeof value !== 'object') return false;
  const { at, id } = value as { at?: unknown; id?: unknown };
  return Number.isSafeInteger(at) && typeof id === 'string';
}

function isAuditPageCursor(value: unknown): value is AuditPageCursor {
  if (!isPosition(value)) return false;
  const cursor = value as Partial<AuditPageCursor>;
  return (
    Number.isSafeInteger(cursor.since) &&
    Number.isSafeInteger(cursor.until) &&
    (cursor.requestedUntil === null || Number.isSafeInteger(cursor.requestedUntil)) &&
    isFilters(cursor.filters)
  );
}

function isAuditPollCursor(value: unknown): value is AuditPollCursor {
  return isPosition(value) && isFilters((value as Partial<AuditPollCursor>).filters);
}

function isTraceFilters(value: unknown): value is TraceCursorFilters {
  if (value === null || typeof value !== 'object') return false;
  const filters = value as Record<string, unknown>;
  return (
    nullableString(filters.traceId) &&
    nullableString(filters.spanId) &&
    nullableString(filters.invocationId) &&
    nullableString(filters.connectionId) &&
    (filters.error === null || typeof filters.error === 'boolean') &&
    (filters.minDurationMs === null || Number.isSafeInteger(filters.minDurationMs))
  );
}

function isTracePageCursor(value: unknown): value is TracePageCursor {
  if (!isPosition(value)) return false;
  const cursor = value as Partial<TracePageCursor>;
  return (
    Number.isSafeInteger(cursor.since) &&
    Number.isSafeInteger(cursor.until) &&
    (cursor.requestedUntil === null || Number.isSafeInteger(cursor.requestedUntil)) &&
    isTraceFilters(cursor.filters)
  );
}

function isUsageToolsCursor(value: unknown): value is UsageToolsCursor {
  if (value === null || typeof value !== 'object') return false;
  const cursor = value as Partial<UsageToolsCursor>;
  return (
    Number.isSafeInteger(cursor.offset) &&
    (cursor.offset ?? -1) >= 0 &&
    Number.isSafeInteger(cursor.since) &&
    Number.isSafeInteger(cursor.until) &&
    (cursor.requestedUntil === null || Number.isSafeInteger(cursor.requestedUntil)) &&
    nullableString(cursor.connectionId) &&
    nullableString(cursor.via)
  );
}

function isIncidentPageCursor(value: unknown): value is IncidentPageCursor {
  if (!isPosition(value)) return false;
  const filters = (value as Partial<IncidentPageCursor>).filters;
  if (filters === null || typeof filters !== 'object') return false;
  return typeof filters.status === 'string' && nullableString(filters.severity) && nullableString(filters.rule);
}

function isSharePageCursor(value: unknown): value is SharePageCursor {
  if (!isPosition(value)) return false;
  const { role } = value as Partial<SharePageCursor>;
  return role === 'owned' || role === 'received';
}

function isCursor(value: unknown): value is LogCursor {
  if (value === null || typeof value !== 'object') return false;
  const { at, id, query } = value as Partial<LogCursor>;
  if (!Number.isSafeInteger(at) || typeof id !== 'string' || query === null || typeof query !== 'object') return false;
  const q = query as Partial<CursorQuery>;
  return (
    Number.isSafeInteger(q.since) &&
    Number.isSafeInteger(q.until) &&
    (q.requestedUntil === null || Number.isSafeInteger(q.requestedUntil)) &&
    nullableString(q.action) &&
    nullableString(q.outcome) &&
    nullableString(q.target) &&
    nullableString(q.connectionId)
  );
}

/**
 * A codec over the gateway keyring (AES-256-GCM through {@link CredentialVault.sealData}) whose
 * tokens are bound to the owner and to `purpose`: opaque to the caller, and any change to one, one
 * sealed for another owner or for another purpose, fails authentication and is refused, as is a
 * token that opens to the wrong shape.
 */
function sealedCodec<T>(
  vault: CredentialVault,
  purpose: string,
  valid: (value: unknown) => value is T,
): CursorCodec<T> {
  return {
    async seal(owner, cursor) {
      const envelope = await vault.sealData(cursor, { owner, connectionId: BINDING_LABEL }, purpose);
      return toBase64Url(JSON.stringify([envelope.keyId, envelope.iv, envelope.ciphertext]));
    },
    async open(owner, token) {
      if (token.length === 0 || token.length > MAX_CURSOR_LENGTH) return null;
      const json = fromBase64Url(token);
      if (json === null) return null;
      let parts: unknown;
      try {
        parts = JSON.parse(json);
      } catch {
        return null;
      }
      if (!Array.isArray(parts) || parts.length !== 3 || !parts.every((part) => typeof part === 'string')) return null;
      const [keyId, iv, ciphertext] = parts as [string, string, string];
      try {
        const opened = await vault.openData({ keyId, iv, ciphertext }, { owner, connectionId: BINDING_LABEL }, purpose);
        return valid(opened) ? opened : null;
      } catch {
        return null;
      }
    },
  };
}

/**
 * Log search cursors, sealed with the gateway keyring and bound to the owner and a fixed purpose.
 * Every page still filters by the owner, so even a cursor that opened could never read another
 * owner's rows.
 */
export function sealedCursorCodec(vault: CredentialVault): CursorCodec {
  return sealedCodec(vault, PURPOSE, isCursor);
}

/** The Audit Explorer's page and poll cursors, each under its own purpose. */
export function sealedAuditCursorCodecs(vault: CredentialVault): AuditCursorCodecs {
  return {
    page: sealedCodec(vault, AUDIT_PAGE_PURPOSE, isAuditPageCursor),
    poll: sealedCodec(vault, AUDIT_POLL_PURPOSE, isAuditPollCursor),
  };
}

/** The Trace Explorer's page cursors, under their own purpose, so no other cursor opens as one. */
export function sealedTraceCursorCodec(vault: CredentialVault): CursorCodec<TracePageCursor> {
  return sealedCodec(vault, TRACE_PAGE_PURPOSE, isTracePageCursor);
}

/** The usage tool drilldown's page cursors, under their own purpose, so no other cursor opens as one. */
export function sealedUsageCursorCodec(vault: CredentialVault): CursorCodec<UsageToolsCursor> {
  return sealedCodec(vault, USAGE_TOOLS_PURPOSE, isUsageToolsCursor);
}

/** The Attention Inbox's page cursors, under their own purpose, so no other cursor opens as one. */
export function sealedIncidentCursorCodec(vault: CredentialVault): CursorCodec<IncidentPageCursor> {
  return sealedCodec(vault, INCIDENT_PAGE_PURPOSE, isIncidentPageCursor);
}

/** The diagnostics share lists' page cursors, under their own purpose, so no other cursor opens as one. */
export function sealedShareCursorCodec(vault: CredentialVault): CursorCodec<SharePageCursor> {
  return sealedCodec(vault, SHARE_PAGE_PURPOSE, isSharePageCursor);
}
