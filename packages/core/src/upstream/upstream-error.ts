import { ProtocolError, SdkError, SdkErrorCode, SdkHttpError, UnauthorizedError } from '@modelcontextprotocol/client';
import { SafeFetchError } from '../net/errors.js';

/**
 * Typed failures of an upstream MCP call. Messages are written by the gateway, never copied from
 * an SDK error (which can embed URLs or response bodies); upstream text is included only after
 * credential values are scrubbed and the text is truncated.
 */
export type UpstreamErrorCode =
  | 'auth_required'
  | 'blocked_destination'
  | 'transport_error'
  | 'timeout'
  /** Another runtime holds the connection's OAuth refresh lease; nothing failed, retry shortly. */
  | 'renewal_busy'
  | 'cancelled'
  | 'protocol_error'
  | 'too_large'
  | 'tool_error';

export class UpstreamError extends Error {
  override name = 'UpstreamError';
  constructor(
    readonly code: UpstreamErrorCode,
    message: string,
    /** HTTP status or JSON-RPC error code, when one applies. */
    readonly status?: number,
  ) {
    super(message);
  }
}

/**
 * Failures that can happen after a `tools/call` request left the gateway, so the upstream may have
 * run the tool even though no result came back: the connection broke, the deadline passed, the
 * caller cancelled, the answer was too large or malformed. An authentication refusal, a blocked
 * destination, a held renewal lease or a tool-level error each prove the outcome instead.
 */
const MAY_HAVE_RUN: ReadonlySet<UpstreamErrorCode> = new Set([
  'transport_error',
  'timeout',
  'cancelled',
  'too_large',
  'protocol_error',
]);

const unknownOutcomes = new WeakSet<UpstreamError>();

/** Records that `error` ended a tool call whose request was already sent, when its code leaves the outcome open. */
export function noteToolCallFailure(error: UpstreamError): void {
  if (MAY_HAVE_RUN.has(error.code)) unknownOutcomes.add(error);
}

/** True when the upstream may have run the tool call that failed with `error`: its outcome is unknown. */
export function isOutcomeUnknown(error: unknown): boolean {
  return error instanceof UpstreamError && unknownOutcomes.has(error);
}

/** What the fetch wrapper observed about the most recent upstream HTTP response. */
export interface ResponseObservation {
  status?: number;
  challenged?: boolean;
}

export interface ClassifyContext {
  /** Whether the failing operation was `tools/call` (JSON-RPC errors become `tool_error`). */
  toolCall: boolean;
  /** Our own deadline signal and the caller's signal. */
  deadline: AbortSignal;
  callerSignal?: AbortSignal | undefined;
  observed: ResponseObservation;
  secrets: readonly string[];
}

/** Upstream text is cut to this many code points. */
const MAX_UPSTREAM_TEXT = 200;

/**
 * Characters that render as line breaks or tabs; they are replaced with one space, so words stay
 * apart: tab, line feed, vertical tab, form feed, carriage return, next line (U+0085) and the line
 * and paragraph separators (U+2028, U+2029).
 */
const BREAKING_CHARACTERS = /[\t\n\v\f\r\u0085\u2028\u2029]+/gu;

/**
 * Characters that can hide or reorder text for a reader or a model; they are removed outright, before
 * credential matching, so one placed inside a credential cannot hide it from the match: the other C0
 * and C1 controls, the soft hyphen (U+00AD), the combining grapheme joiner (U+034F), the Arabic
 * letter mark (U+061C), the Hangul fillers (U+115F, U+1160, U+3164, U+FFA0), the Mongolian vowel
 * separator (U+180E), zero-width characters and marks (U+200B-U+200F), bidi embeddings and overrides
 * (U+202A-U+202E), the word joiner and invisible operators (U+2060-U+2064), bidi isolates
 * (U+2066-U+2069), variation selectors (U+FE00-U+FE0F, U+E0100-U+E01EF), the BOM (U+FEFF), the
 * interlinear annotation controls (U+FFF9-U+FFFB) and Unicode tag characters (U+E0000-U+E007F),
 * which can smuggle invisible ASCII.
 */
const HIDDEN_CHARACTERS = new RegExp(
  // Built from a string: variation selectors and the grapheme joiner are combining characters, which
  // a class literal flags as misleading even though matching them alone is exactly the intent here.
  '[\\u0000-\\u0008\\u000e-\\u001f\\u007f-\\u0084\\u0086-\\u009f\\u00ad\\u061c\\u115f\\u1160\\u180e' +
    '\\u200b-\\u200f\\u202a-\\u202e\\u2060-\\u2064\\u2066-\\u2069\\u3164\\ufeff\\uffa0\\ufff9-\\ufffb' +
    '\\u{e0000}-\\u{e007f}]|\\u034f|[\\ufe00-\\ufe0f]|[\\u{e0100}-\\u{e01ef}]',
  'gu',
);

/** `text` without the {@link HIDDEN_CHARACTERS} that can hide or reorder it for a reader or a model. */
export function stripHiddenCharacters(text: string): string {
  return text.replace(HIDDEN_CHARACTERS, '');
}

function base64Utf8(value: string): string {
  let binary = '';
  for (const byte of new TextEncoder().encode(value)) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** The `user:pass` inside a `Basic <base64>` credential, or `undefined` when it is not one. */
function decodedBasic(secret: string): string | undefined {
  const token = /^basic\s+([A-Za-z0-9+/]+={0,2})$/i.exec(secret)?.[1];
  if (!token) return undefined;
  try {
    const bytes = Uint8Array.from(atob(token), (char) => char.charCodeAt(0));
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

/** Hex of the UTF-8 bytes of `value`, lower case. */
function hexUtf8(value: string): string {
  let hex = '';
  for (const byte of new TextEncoder().encode(value)) hex += byte.toString(16).padStart(2, '0');
  return hex;
}

/**
 * Every credential value with the encoded forms it commonly travels in (percent-encoded with upper
 * or lower case hex, form-encoded as `URLSearchParams` writes it, base64 and base64url, padded or
 * not, and hex in either case), plus the decoded `user:pass` of a Basic credential and its
 * password, longest first so a shorter form never splits a longer one before it is redacted.
 */
function secretForms(secrets: readonly string[]): string[] {
  const values = new Set(secrets);
  for (const secret of secrets) {
    const pair = decodedBasic(secret);
    if (pair === undefined) continue;
    values.add(pair);
    const colon = pair.indexOf(':');
    if (colon >= 0) values.add(pair.slice(colon + 1));
  }
  const forms = new Set<string>();
  const lowerHex = (text: string) => text.replace(/%[0-9A-F]{2}/g, (hex) => hex.toLowerCase());
  for (const value of values) {
    const percent = encodeURIComponent(value);
    // `application/x-www-form-urlencoded`, as a query parameter is put on the wire: a space as `+`,
    // and `~ ! ' ( ) *` encoded, which `encodeURIComponent` leaves alone.
    const form = new URLSearchParams([['', value]]).toString().slice(1);
    const base64 = base64Utf8(value);
    const base64url = base64.replace(/\+/g, '-').replace(/\//g, '_');
    const hex = hexUtf8(value);
    for (const encoded of [
      value,
      percent,
      lowerHex(percent),
      form,
      lowerHex(form),
      base64,
      base64.replace(/=+$/, ''),
      base64url,
      base64url.replace(/=+$/, ''),
      hex,
      hex.toUpperCase(),
    ]) {
      forms.add(encoded);
    }
  }
  return [...forms].filter((form) => form.length >= 4).sort((a, b) => b.length - a.length);
}

/**
 * Secrets at least this long are also redacted where only a part of them is echoed (a prefix, a
 * suffix or a run in between): any run of at least half the secret, and never fewer than
 * {@link PARTIAL_MIN_RUN} characters, counts as the secret.
 */
const PARTIAL_MIN_SECRET = 16;
const PARTIAL_MIN_RUN = 12;

interface PartialProbe {
  secret: string;
  /** Windows of the secret: every run that long starting at one of these offsets is searched. */
  offsets: number[];
  length: number;
}

function partialProbes(secrets: readonly string[]): PartialProbe[] {
  const probes: PartialProbe[] = [];
  for (const secret of new Set(secrets)) {
    if (secret.length < PARTIAL_MIN_SECRET) continue;
    const length = Math.max(PARTIAL_MIN_RUN, Math.ceil(secret.length / 2));
    // Every window for a short secret; for a long one (a JWT) a stride, so a run of `length +
    // stride - 1` characters always holds a whole window. A prefix and a suffix are always found.
    const stride = secret.length <= 64 ? 1 : Math.ceil(length / 8);
    const offsets: number[] = [];
    for (let at = 0; at + length <= secret.length; at += stride) offsets.push(at);
    if (offsets[offsets.length - 1] !== secret.length - length) offsets.push(secret.length - length);
    probes.push({ secret, offsets, length });
  }
  return probes;
}

/** Redact every run of `text` that is a long enough part of a secret, grown to its whole match. */
function stripPartials(text: string, probes: readonly PartialProbe[]): string {
  const ranges: Array<[number, number]> = [];
  for (const { secret, offsets, length } of probes) {
    for (const offset of offsets) {
      const window = secret.slice(offset, offset + length);
      for (let found = text.indexOf(window); found >= 0; found = text.indexOf(window, found + 1)) {
        let start = found;
        let end = found + length;
        let left = offset;
        let right = offset + length;
        while (start > 0 && left > 0 && text[start - 1] === secret[left - 1]) {
          start -= 1;
          left -= 1;
        }
        while (end < text.length && right < secret.length && text[end] === secret[right]) {
          end += 1;
          right += 1;
        }
        ranges.push([start, end]);
      }
    }
  }
  if (ranges.length === 0) return text;
  ranges.sort((a, b) => a[0] - b[0]);
  let out = '';
  let cursor = 0;
  for (const [start, end] of ranges) {
    if (end <= cursor) continue;
    out += `${text.slice(cursor, Math.max(cursor, start))}[redacted]`;
    cursor = end;
  }
  return out + text.slice(cursor);
}

/**
 * Encoded forms and partial probes per secrets list. Callers pass one list per call (a connection's
 * credential values) to every string they scrub, so they are computed once per call, not per string.
 */
const formsCache = new WeakMap<readonly string[], { forms: string[]; probes: PartialProbe[] }>();

/**
 * Replace every occurrence of each credential value, also encoded (see `secretForms`) or echoed in
 * part (see {@link PARTIAL_MIN_SECRET}), with `[redacted]`.
 */
export function stripSecrets(text: string, secrets: readonly string[]): string {
  if (secrets.length === 0) return text;
  let cached = formsCache.get(secrets);
  if (!cached) {
    cached = { forms: secretForms(secrets), probes: partialProbes(secrets) };
    formsCache.set(secrets, cached);
  }
  let scrubbed = text;
  for (const form of cached.forms) scrubbed = scrubbed.split(form).join('[redacted]');
  return cached.probes.length === 0 ? scrubbed : stripPartials(scrubbed, cached.probes);
}

/** Rounds of decoding {@link revealsSecret} applies, so a value escaped twice is still found. */
const MAX_DECODE_ROUNDS = 4;

/**
 * One round of the decodings an upstream answer may wrap a value in, which a plain string check
 * does not see: JSON string escapes (`\u0063`, `\/`, `\"`, `\\`), HTML numeric character
 * references (`&#99;`, `&#x63;`) and percent-encoding (`%63`, case-insensitive). Lenient: anything
 * that is not a well-formed escape is left as it is.
 */
export function decodeEscapes(text: string): string {
  let out = text;
  if (out.includes('\\')) {
    out = out.replace(/\\(?:u([0-9a-fA-F]{4})|(["\\/bfnrt]))/g, (_match, hex: string | undefined, single: string) => {
      if (hex !== undefined) return String.fromCharCode(Number.parseInt(hex, 16));
      return ({ b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' } as Record<string, string>)[single] ?? single;
    });
  }
  if (out.includes('&#')) {
    out = out.replace(/&#(?:x([0-9a-fA-F]{1,6})|([0-9]{1,7}));?/g, (match, hex: string | undefined, dec: string) => {
      const code = hex !== undefined ? Number.parseInt(hex, 16) : Number(dec);
      return code <= 0x10ffff ? String.fromCodePoint(code) : match;
    });
  }
  if (out.includes('%')) {
    out = out.replace(/(?:%[0-9a-fA-F]{2})+/g, (run) => {
      try {
        return decodeURIComponent(run);
      } catch {
        // Not UTF-8: one character per byte, so an ASCII secret is still found.
        return run.replace(/%([0-9a-fA-F]{2})/g, (_match, hex: string) =>
          String.fromCharCode(Number.parseInt(hex, 16)),
        );
      }
    });
  }
  return out;
}

/**
 * Whether `text` holds any form of a credential value, also once its escapes are decoded (up to
 * {@link MAX_DECODE_ROUNDS} rounds): text that passes this check shows no secret however a reader
 * decodes its JSON, HTML or percent escapes.
 */
export function revealsSecret(text: string, secrets: readonly string[]): boolean {
  if (secrets.length === 0) return false;
  let current = text;
  for (let round = 0; round <= MAX_DECODE_ROUNDS; round += 1) {
    if (stripSecrets(current, secrets) !== current) return true;
    const decoded = decodeEscapes(current);
    if (decoded === current) return false;
    current = decoded;
  }
  return false;
}

/**
 * `text` scrubbed like {@link scrubUpstreamContent}, or null when a secret would still show once its
 * escapes are decoded: such text cannot be patched safely, so the caller withholds it.
 */
export function scrubDecodedContent(text: string, secrets: readonly string[]): string | null {
  const scrubbed = scrubUpstreamContent(text, secrets);
  return revealsSecret(scrubbed, secrets) ? null : scrubbed;
}

/** `text` cut to at most `max` code points, never splitting a surrogate pair, with `...` when cut. */
function truncateCodePoints(text: string, max: number): string {
  // A string never has more code points than UTF-16 code units.
  if (text.length <= max) return text;
  let end = 0;
  for (let count = 0; count < max && end < text.length; count++) {
    end += (text.codePointAt(end) ?? 0) > 0xffff ? 2 : 1;
  }
  return end < text.length ? `${text.slice(0, end)}...` : text;
}

/**
 * Make upstream text safe to show: remove hidden characters first (so one inside a credential
 * cannot hide it), turn line breaks into spaces, remove credential values (also encoded), and cut
 * the result to `MAX_UPSTREAM_TEXT` code points.
 */
export function scrubUpstreamText(text: string, secrets: readonly string[]): string {
  const visible = text.replace(HIDDEN_CHARACTERS, '').replace(BREAKING_CHARACTERS, ' ');
  return truncateCodePoints(stripSecrets(visible, secrets).trim(), MAX_UPSTREAM_TEXT);
}

/**
 * Make longer upstream content (a resource's text, a prompt message) safe to pass on without
 * reformatting it: remove hidden characters first, so one inside a credential cannot hide it, then
 * credential values (also encoded). Line breaks and length are kept; the caller caps the size.
 */
export function scrubUpstreamContent(text: string, secrets: readonly string[]): string {
  return stripSecrets(text.replace(HIDDEN_CHARACTERS, ''), secrets);
}

/** MIME types whose content is text, so a blob of one is scrubbed like a text block. */
const TEXT_MIME =
  /^(text\/|application\/(json|xml|yaml|x-yaml|toml|javascript|ecmascript|graphql|sql|x-www-form-urlencoded|x-sh|x-ndjson)\b|[^;]*\+(json|xml|yaml)\b)/i;

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function base64Bytes(bytes: Uint8Array): string {
  let binary = '';
  // Chunked, so a large blob never exceeds the argument limit of String.fromCharCode.
  for (let at = 0; at < bytes.length; at += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  }
  return btoa(binary);
}

/**
 * Make an upstream base64 blob safe to pass on. Base64 hides a credential from text scrubbing, so a
 * blob that decodes as UTF-8 text is decoded and scrubbed: fully, like {@link scrubUpstreamContent},
 * when its MIME type is textual or absent, and of credential values only otherwise (hidden
 * characters are left alone so a text-like binary is not rewritten), then encoded again. A blob that
 * is not UTF-8 is binary data (an image, an archive) and passes unchanged: nothing in it can be
 * recognized as a credential, and the result byte cap bounds it. Returns null for a blob that is not
 * base64, which the caller drops.
 */
export function scrubUpstreamBlob(blob: string, mimeType: string | null, secrets: readonly string[]): string | null {
  const compact = blob.replace(/\s+/g, '');
  if (!BASE64.test(compact)) return null;
  const bytes = Uint8Array.from(atob(compact), (char) => char.charCodeAt(0));
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return compact;
  }
  const textual = mimeType === null || TEXT_MIME.test(mimeType);
  const scrubbed = textual ? scrubUpstreamContent(text, secrets) : stripSecrets(text, secrets);
  return scrubbed === text ? compact : base64Bytes(new TextEncoder().encode(scrubbed));
}

function httpError(status: number, observed: ResponseObservation): UpstreamError {
  if (status === 401 || (status === 403 && observed.challenged)) {
    return new UpstreamError(
      'auth_required',
      `Upstream server requires authentication (HTTP ${status}); check or replace the stored credential`,
      status,
    );
  }
  return new UpstreamError('transport_error', `Upstream server answered HTTP ${status}`, status);
}

/** The SSRF guard's refusal, if one is anywhere in the error's cause chain (the SDK wraps it). */
function findSafeFetchError(error: unknown): SafeFetchError | undefined {
  for (let current = error, depth = 0; current && depth < 5; depth++) {
    if (current instanceof SafeFetchError) return current;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

function guardError(refusal: SafeFetchError): UpstreamError {
  if (refusal.code === 'timeout') return new UpstreamError('timeout', 'Upstream server did not answer in time');
  if (refusal.code === 'response_too_large') return new UpstreamError('too_large', 'Upstream response was too large');
  // The guard's messages name at most scheme://host, so they are safe to show.
  return new UpstreamError('blocked_destination', `Upstream destination refused (${refusal.code}): ${refusal.message}`);
}

export function classifyUpstreamError(error: unknown, ctx: ClassifyContext): UpstreamError {
  if (error instanceof UpstreamError) return error;
  if (ctx.callerSignal?.aborted) return new UpstreamError('cancelled', 'Upstream request was cancelled');
  const refusal = findSafeFetchError(error);
  if (refusal) return guardError(refusal);
  if (ctx.deadline.aborted) return new UpstreamError('timeout', 'Upstream server did not answer in time');
  if (SdkError.isInstance(error) && error.code === SdkErrorCode.RequestTimeout) {
    return new UpstreamError('timeout', 'Upstream server did not answer in time');
  }
  if (UnauthorizedError.isInstance(error)) return httpError(ctx.observed.status ?? 401, ctx.observed);
  if (SdkHttpError.isInstance(error)) return httpError(error.status, ctx.observed);
  if (ctx.observed.status === 401 || (ctx.observed.status === 403 && ctx.observed.challenged)) {
    return httpError(ctx.observed.status, ctx.observed);
  }
  if (ProtocolError.isInstance(error)) {
    const detail = scrubUpstreamText(error.message, ctx.secrets);
    return ctx.toolCall
      ? new UpstreamError('tool_error', `Upstream rejected the tool call (${error.code}): ${detail}`, error.code)
      : new UpstreamError('protocol_error', `Upstream protocol error (${error.code}): ${detail}`, error.code);
  }
  if (SdkError.isInstance(error)) {
    const transport = String(error.code).startsWith('CLIENT_HTTP') || error.code === SdkErrorCode.ConnectionClosed;
    return transport
      ? new UpstreamError('transport_error', `Upstream transport failed (${error.code})`)
      : new UpstreamError('protocol_error', `Upstream protocol failure (${error.code})`);
  }
  if (error instanceof Error && error.name === 'AbortError') {
    return new UpstreamError('cancelled', 'Upstream request was cancelled');
  }
  return new UpstreamError('transport_error', 'Upstream server could not be reached');
}
