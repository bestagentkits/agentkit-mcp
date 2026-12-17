import { assertJsonDepth } from '../import/structured.js';
import { ImportError } from '../import/types.js';
import { isCredentialName, looksLikeCredential } from '../literal-secrets.js';
import { HTTP_METHODS, type HttpMethod } from '../model.js';
import { type InferContext, inferSchema, type JsonSchema, scalarTypeOf } from './infer-schema.js';

/**
 * Sanitized evidence from a user-supplied HAR file or network log (ADR 0045). The log is untrusted
 * and routinely full of secrets (an `Authorization` header, a session cookie, a key in a query
 * string, a token in a response), so it is never stored: it is parsed once within strict bounds,
 * reduced to observations that hold only methods, URLs relative to one of the collection's
 * environments, parameter names with inferred scalar types, types-only body schemas and status
 * codes, and dropped. Every place a secret could sit is removed by rule, and each removal is reported
 * by where and what kind, never by value (`secretsRemoved`):
 *
 * - every request and response header (only a JSON content type is read), cookies, and `Set-Cookie`;
 * - query parameters whose name denotes a credential or whose value looks like one;
 * - URL userinfo and fragments;
 * - body values, which become types only (a credential-looking string value is still counted);
 * - a path segment that looks like a credential, replaced by a `{param}` placeholder.
 *
 * What cannot be removed without changing the evidence (a JSON key or a query parameter name that is
 * itself a credential) refuses the whole log with `secret_in_log`, so a secret never lands in a
 * schema or a proposal. Only entries on the origin and path prefix of one of the collection's
 * environments are read; the rest are skipped and counted. All scans are linear in the log size.
 */

export const LOG_FORMATS = ['auto', 'har', 'network_log'] as const;
export type LogFormat = (typeof LOG_FORMATS)[number];

export const LOG_LIMITS = {
  /** One uploaded log, in bytes. */
  maxLogBytes: 4 * 1024 * 1024,
  /** Entries read from one log. */
  maxEntries: 1000,
  /** One request or response body read for its schema; a longer one is skipped. */
  maxBodyChars: 256 * 1024,
  /** Nesting of the log document and of each body. */
  maxDepth: 64,
  /** Removals listed one by one; the rest are only counted. */
  maxListed: 100,
} as const;

export const SECRET_REMOVAL_KINDS = [
  'credential_header',
  'cookie',
  'credential_query',
  'url_userinfo',
  'path_segment',
  'body_value',
] as const;
export type SecretRemovalKind = (typeof SECRET_REMOVAL_KINDS)[number];

export interface SecretRemoval {
  /** Where (an entry index and part), never the value. */
  at: string;
  kind: SecretRemovalKind;
}

/** One request and its answer, as much as the evidence keeps. In memory only; never stored. */
export interface Observation {
  index: number;
  method: HttpMethod;
  /** The environment whose origin and path prefix the request used. */
  environment: string;
  /** The path below the environment's prefix, `{param}` where a segment looked like a credential. */
  path: string;
  /** Query parameter names (credential ones removed) with the scalar type of their value. */
  query: Record<string, string>;
  /** Types-only schema of a JSON request body; null without one. */
  requestBody: JsonSchema | null;
  /** Whether the request sent a body that was not JSON (or could not be read). */
  requestOther: boolean;
  status: number | null;
  /** Types-only schema of a JSON response body; null without one. */
  responseBody: JsonSchema | null;
}

export interface EvidenceEnvironment {
  name: string;
  baseUrl: string;
}

export interface SanitizedEvidence {
  format: 'har' | 'network_log';
  observations: Observation[];
  entries: number;
  skipped: { otherOrigin: number; insecure: number; unreadable: number; overLimit: number };
  secretsRemoved: SecretRemoval[];
  secretsRemovedTotal: number;
  truncated: string[];
}

/** A log refused as a whole; the message names a place, never a value. */
export class EvidenceError extends Error {
  override name = 'EvidenceError';
  constructor(
    readonly code: 'invalid_log' | 'log_too_large' | 'log_too_complex' | 'secret_in_log' | 'origin_mismatch',
    message: string,
  ) {
    super(message);
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function parseJson(text: string, what: string): unknown {
  try {
    assertJsonDepth(text, LOG_LIMITS.maxDepth);
  } catch (error) {
    if (error instanceof ImportError) throw new EvidenceError('log_too_complex', `${what} nests too deeply`);
    throw error;
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new EvidenceError('invalid_log', `${what} is not valid JSON`);
  }
}

/** A raw entry, whatever the format: what the sanitizer reads. */
interface RawEntry {
  method: unknown;
  url: unknown;
  status: unknown;
  requestHeaders: unknown;
  requestBody: unknown;
  requestMime: unknown;
  responseHeaders: unknown;
  responseBody: unknown;
  responseMime: unknown;
  cookies: boolean;
}

function harEntries(log: Record<string, unknown>): unknown[] {
  const inner = isRecord(log.log) ? log.log : null;
  if (!inner || !Array.isArray(inner.entries)) throw new EvidenceError('invalid_log', 'A HAR file needs log.entries');
  return inner.entries;
}

function harEntry(entry: unknown): RawEntry | null {
  if (!isRecord(entry) || !isRecord(entry.request)) return null;
  const request = entry.request;
  const response = isRecord(entry.response) ? entry.response : {};
  const postData = isRecord(request.postData) ? request.postData : {};
  const content = isRecord(response.content) ? response.content : {};
  const cookies =
    (Array.isArray(request.cookies) && request.cookies.length > 0) ||
    (Array.isArray(response.cookies) && response.cookies.length > 0);
  return {
    method: request.method,
    url: request.url,
    status: response.status,
    requestHeaders: request.headers,
    requestBody: postData.text,
    requestMime: postData.mimeType,
    responseHeaders: response.headers,
    // Base64 content (binary answers) is never decoded.
    responseBody: content.encoding === 'base64' ? undefined : content.text,
    responseMime: content.mimeType,
    cookies,
  };
}

function networkEntry(entry: unknown): RawEntry | null {
  if (!isRecord(entry)) return null;
  return {
    method: entry.method,
    url: entry.url,
    status: entry.status,
    requestHeaders: entry.requestHeaders,
    requestBody: entry.requestBody,
    requestMime: entry.requestContentType,
    responseHeaders: entry.responseHeaders,
    responseBody: entry.responseBody,
    responseMime: entry.responseContentType,
    cookies: false,
  };
}

/** The raw entries of a log of either format. */
function readEntries(text: string, format: LogFormat): { format: 'har' | 'network_log'; entries: unknown[] } {
  const trimmed = text.trim();
  if (trimmed === '') throw new EvidenceError('invalid_log', 'The log is empty');
  if (trimmed.startsWith('{') && format !== 'network_log') {
    let value: unknown;
    try {
      value = parseJson(trimmed, 'The log');
    } catch (error) {
      // In `auto`, a text that is not one JSON document may be JSON lines, which also start with `{`.
      if (!(format === 'auto' && error instanceof EvidenceError && error.code === 'invalid_log')) throw error;
      value = undefined;
    }
    if (isRecord(value) && isRecord(value.log)) return { format: 'har', entries: harEntries(value) };
    if (format === 'har') throw new EvidenceError('invalid_log', 'A HAR file needs log.entries');
    // One JSON object per line: a network log.
  }
  if (format === 'har') throw new EvidenceError('invalid_log', 'A HAR file is one JSON object with log.entries');
  if (trimmed.startsWith('[')) {
    const value = parseJson(trimmed, 'The log');
    if (!Array.isArray(value)) throw new EvidenceError('invalid_log', 'A network log is a JSON array or JSON lines');
    return { format: 'network_log', entries: value };
  }
  const entries: unknown[] = [];
  let line = 0;
  for (const raw of trimmed.split('\n')) {
    line++;
    const text = raw.trim();
    if (text === '') continue;
    if (entries.length >= LOG_LIMITS.maxEntries + 1) break;
    entries.push(parseJson(text, `Line ${line}`));
  }
  return { format: 'network_log', entries };
}

/** Header names and values of a HAR list (`[{name, value}]`) or a plain object. */
function headerPairs(headers: unknown): [string, string][] {
  if (Array.isArray(headers)) {
    return headers
      .filter(isRecord)
      .map(
        (header) =>
          [String(header.name ?? ''), typeof header.value === 'string' ? header.value : ''] as [string, string],
      );
  }
  if (isRecord(headers)) {
    return Object.entries(headers).map(
      ([name, value]) => [name, typeof value === 'string' ? value : ''] as [string, string],
    );
  }
  return [];
}

/** Headers that never carry a credential and are read (only the content type) or dropped silently. */
const PLAIN_HEADERS = new Set([
  'accept',
  'accept-encoding',
  'accept-language',
  'cache-control',
  'connection',
  'content-encoding',
  'content-length',
  'content-type',
  'date',
  'etag',
  'host',
  'last-modified',
  'origin',
  'pragma',
  'referer',
  'server',
  'user-agent',
  'vary',
]);

const SECRET_HEADERS = new Set(['authorization', 'proxy-authorization', 'x-api-key']);

/**
 * Header names a removal may report as they are: well-known credential carriers. Any other name is
 * reported as `<redacted>`, because a log can put a token in a header's name as well as its value.
 */
const REPORTED_HEADERS = new Set([
  ...SECRET_HEADERS,
  'cookie',
  'set-cookie',
  'x-auth-token',
  'x-access-token',
  'x-csrf-token',
  'x-xsrf-token',
  'x-session-token',
  'api-key',
  'apikey',
]);

const isJsonMime = (mime: string) => /^application\/([a-z0-9.+-]*\+)?json\b|^application\/json/i.test(mime.trim());

/** A path segment that should not be kept literally: a credential, or a long random token. */
function secretSegment(segment: string): boolean {
  let decoded = segment;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    // Checked as written.
  }
  if (looksLikeCredential(decoded) || looksLikeCredential(segment)) return true;
  if (/:[A-Za-z0-9_-]{8,}/.test(decoded)) return true;
  for (const run of decoded.match(/[A-Za-z0-9]+/g) ?? []) {
    if (run.length >= 32) return true;
    if (run.length >= 20 && /\d/.test(run) && /[A-Za-z]/.test(run)) return true;
  }
  return false;
}

/** Parse, sanitize and reduce a log to observations; throws {@link EvidenceError}. */
export function sanitizeLog(
  text: string,
  format: LogFormat,
  environments: readonly EvidenceEnvironment[],
): SanitizedEvidence {
  if (new TextEncoder().encode(text).byteLength > LOG_LIMITS.maxLogBytes) {
    throw new EvidenceError('log_too_large', `The log exceeds ${LOG_LIMITS.maxLogBytes} bytes`);
  }
  const read = readEntries(text, format);
  if (read.entries.length > LOG_LIMITS.maxEntries) {
    throw new EvidenceError('log_too_complex', `The log holds more than ${LOG_LIMITS.maxEntries} entries`);
  }
  const removed: SecretRemoval[] = [];
  let removedTotal = 0;
  const remove = (at: string, kind: SecretRemovalKind) => {
    removedTotal++;
    if (removed.length < LOG_LIMITS.maxListed) removed.push({ at, kind });
  };
  const truncated = new Set<string>();
  const skipped = { otherOrigin: 0, insecure: 0, unreadable: 0, overLimit: 0 };
  const observations: Observation[] = [];
  const bases = environments.map((environment) => ({ ...environment, url: new URL(environment.baseUrl) }));

  read.entries.forEach((rawEntry, index) => {
    const at = `entries[${index}]`;
    const entry = read.format === 'har' ? harEntry(rawEntry) : networkEntry(rawEntry);
    if (!entry || typeof entry.url !== 'string' || typeof entry.method !== 'string') {
      skipped.unreadable++;
      return;
    }
    const method = entry.method.toUpperCase();
    if (!(HTTP_METHODS as readonly string[]).includes(method)) {
      skipped.unreadable++;
      return;
    }
    let url: URL;
    try {
      url = new URL(entry.url);
    } catch {
      skipped.unreadable++;
      return;
    }
    // Credentials anywhere in the request or answer are removed by rule, whatever origin it went to.
    if (url.username || url.password) remove(`${at}.request.url`, 'url_userinfo');
    for (const [name, value] of [...headerPairs(entry.requestHeaders), ...headerPairs(entry.responseHeaders)]) {
      const lower = name.toLowerCase();
      const where = `${at}.headers.${REPORTED_HEADERS.has(lower) ? lower : '<redacted>'}`;
      if (lower === 'cookie' || lower === 'set-cookie') remove(where, 'cookie');
      else if (SECRET_HEADERS.has(lower) || isCredentialName(lower)) remove(where, 'credential_header');
      else if (!PLAIN_HEADERS.has(lower) && (looksLikeCredential(value) || looksLikeCredential(name)))
        remove(where, 'credential_header');
    }
    if (entry.cookies) remove(`${at}.cookies`, 'cookie');
    if (url.protocol !== 'https:') {
      skipped.insecure++;
      return;
    }
    const base = bases.find(
      (candidate) =>
        candidate.url.origin === url.origin &&
        (candidate.url.pathname === '/' ||
          url.pathname === candidate.url.pathname ||
          url.pathname.startsWith(`${candidate.url.pathname.replace(/\/$/, '')}/`)),
    );
    if (!base) {
      skipped.otherOrigin++;
      return;
    }
    const query: Record<string, string> = {};
    for (const [name, value] of url.searchParams) {
      if (isCredentialName(name) || looksLikeCredential(value) || looksLikeCredential(`${name}=${value}`)) {
        remove(`${at}.request.query`, 'credential_query');
        continue;
      }
      if (looksLikeCredential(name) || !/^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/.test(name)) {
        if (looksLikeCredential(name)) {
          throw new EvidenceError('secret_in_log', `${at} has a query parameter name that looks like a credential`);
        }
        truncated.add(`${at}.request.query`);
        continue;
      }
      Object.defineProperty(query, name, {
        value: scalarTypeOf(value),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    const prefix = base.url.pathname === '/' ? '' : base.url.pathname.replace(/\/$/, '');
    const relative = url.pathname.slice(prefix.length) || '/';
    const segments = relative.split('/').map((segment, position) => {
      if (position === 0 || segment === '') return segment;
      if (secretSegment(segment)) {
        remove(`${at}.request.path`, 'path_segment');
        return '{param}';
      }
      return segment;
    });
    const context = (part: string): InferContext => ({
      onSecretName: (where) => {
        throw new EvidenceError('secret_in_log', `${at}.${part} has a key that looks like a credential (${where})`);
      },
      onTruncated: (where) => truncated.add(`${at}.${part}${where === '$' ? '' : where.slice(1)}`),
      onSecretValue: () => remove(`${at}.${part}`, 'body_value'),
    });
    const body = (raw: unknown, mime: unknown, part: string): { schema: JsonSchema | null; other: boolean } => {
      if (raw === undefined || raw === null || raw === '') return { schema: null, other: false };
      if (typeof raw !== 'string') {
        // A network log may hold the body as JSON already.
        if (typeof raw !== 'object') return { schema: null, other: true };
        const serialized = JSON.stringify(raw);
        if (serialized.length > LOG_LIMITS.maxBodyChars) {
          skipped.overLimit++;
          return { schema: null, other: true };
        }
        return { schema: inferSchema(raw, context(part)), other: false };
      }
      const declared = typeof mime === 'string' ? mime : '';
      const looksJson = /^[[{]/.test(raw.trimStart());
      if (!(isJsonMime(declared) || (declared === '' && looksJson))) {
        // Form, multipart and text bodies are never read: a form body is where passwords go.
        if (looksLikeCredential(raw.slice(0, LOG_LIMITS.maxBodyChars))) remove(`${at}.${part}`, 'body_value');
        return { schema: null, other: true };
      }
      if (raw.length > LOG_LIMITS.maxBodyChars) {
        skipped.overLimit++;
        return { schema: null, other: true };
      }
      let value: unknown;
      try {
        assertJsonDepth(raw, LOG_LIMITS.maxDepth);
        value = JSON.parse(raw);
      } catch {
        return { schema: null, other: true };
      }
      return { schema: inferSchema(value, context(part)), other: false };
    };
    const request = body(entry.requestBody, entry.requestMime, 'request.body');
    const response = body(entry.responseBody, entry.responseMime, 'response.body');
    const status =
      typeof entry.status === 'number' && Number.isInteger(entry.status) && entry.status >= 100 && entry.status <= 599
        ? entry.status
        : null;
    observations.push({
      index,
      method: method as HttpMethod,
      environment: base.name,
      path: segments.join('/'),
      query,
      requestBody: request.schema,
      requestOther: request.other,
      status,
      responseBody: response.schema,
    });
  });
  if (observations.length === 0) {
    throw new EvidenceError(
      'origin_mismatch',
      "No entry of the log was sent over HTTPS to one of the collection's environments; nothing was read",
    );
  }
  return {
    format: read.format,
    observations,
    entries: read.entries.length,
    skipped,
    secretsRemoved: removed,
    secretsRemovedTotal: removedTotal,
    truncated: [...truncated].slice(0, LOG_LIMITS.maxListed),
  };
}
