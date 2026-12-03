/**
 * Upstream credential shape and validation. A credential is a set of HTTP headers the gateway
 * sends to one upstream MCP server. Values are secrets: they are never logged, echoed in errors or
 * returned to callers; only header names are ever described.
 */
export type CredentialType = 'none' | 'api_key' | 'headers';

export interface UpstreamCredential {
  type: CredentialType;
  headers?: Record<string, string>;
}

/** Safe-to-show summary of a credential: its type and header names, never values. */
export interface CredentialDescription {
  type: CredentialType;
  headerNames: string[];
}

export type CredentialErrorCode = 'invalid_credential' | 'invalid_keyring' | 'unknown_key' | 'decrypt_failed';

/** Credential and keyring failures. Messages never contain secret values. */
export class CredentialError extends Error {
  override name = 'CredentialError';
  constructor(
    readonly code: CredentialErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export const CREDENTIAL_LIMITS = {
  maxHeaders: 16,
  maxNameLength: 64,
  maxValueLength: 4096,
  maxTotalBytes: 8192,
} as const;

/** RFC 9110 `token`. */
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
/** Visible ASCII, space and tab; no CR, LF, NUL or other control characters. */
const HEADER_VALUE = /^[\t\x20-\x7e]*$/;

/**
 * Headers the transport, the HTTP stack or the MCP protocol own, plus ambient browser credentials.
 * Letting a stored credential set them could break framing, smuggle requests or spoof protocol state.
 */
const FORBIDDEN_HEADERS = new Set([
  'host',
  'content-length',
  'content-type',
  'accept',
  'cookie',
  'set-cookie',
  'origin',
  'expect',
  'last-event-id',
  // Hop-by-hop (RFC 9110 section 7.6.1) and their common legacy siblings.
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

const invalid = (message: string) => new CredentialError('invalid_credential', message);

function validateHeaders(raw: unknown): Record<string, string> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw invalid('headers must be an object');
  const entries = Object.entries(raw);
  if (entries.length > CREDENTIAL_LIMITS.maxHeaders) {
    throw invalid(`at most ${CREDENTIAL_LIMITS.maxHeaders} headers are allowed`);
  }
  const seen = new Set<string>();
  const headers: Record<string, string> = {};
  let total = 0;
  entries.forEach(([name, value], index) => {
    const position = `header ${index + 1}`;
    if (name.length === 0 || name.length > CREDENTIAL_LIMITS.maxNameLength || !HEADER_NAME.test(name)) {
      throw invalid(`${position} has an invalid name`);
    }
    const lower = name.toLowerCase();
    // Names from the fixed deny list are safe to echo; arbitrary names are not.
    if (FORBIDDEN_HEADERS.has(lower)) throw invalid(`header "${lower}" cannot be set by a credential`);
    if (lower.startsWith('mcp-')) throw invalid(`${position} uses the reserved Mcp-* prefix`);
    if (seen.has(lower)) throw invalid(`${position} duplicates an earlier header name`);
    seen.add(lower);
    if (typeof value !== 'string' || value.trim().length === 0) throw invalid(`${position} needs a non-empty value`);
    if (value.length > CREDENTIAL_LIMITS.maxValueLength || !HEADER_VALUE.test(value)) {
      throw invalid(`${position} has an invalid or oversized value`);
    }
    total += name.length + value.length;
    headers[name] = value;
  });
  if (total > CREDENTIAL_LIMITS.maxTotalBytes) {
    throw invalid(`headers exceed ${CREDENTIAL_LIMITS.maxTotalBytes} bytes in total`);
  }
  return headers;
}

/**
 * Validate untrusted input (API body or decrypted plaintext) into a credential. `none` carries no
 * headers, `api_key` exactly one, `headers` one or more.
 */
export function parseCredential(raw: unknown): UpstreamCredential {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw invalid('credential must be an object');
  const { type, headers, ...rest } = raw as Record<string, unknown>;
  if (Object.keys(rest).length > 0) throw invalid('credential has unknown fields');
  if (type === 'none') {
    if (headers !== undefined && Object.keys(validateHeaders(headers)).length > 0) {
      throw invalid('a "none" credential cannot carry headers');
    }
    return { type: 'none' };
  }
  if (type !== 'api_key' && type !== 'headers') throw invalid('credential type must be none, api_key or headers');
  const validated = validateHeaders(headers ?? {});
  const count = Object.keys(validated).length;
  if (count === 0) throw invalid(`a "${type}" credential needs at least one header`);
  if (type === 'api_key' && count !== 1) throw invalid('an "api_key" credential carries exactly one header');
  return { type, headers: validated };
}

export function describeCredential(credential: UpstreamCredential): CredentialDescription {
  return { type: credential.type, headerNames: Object.keys(credential.headers ?? {}) };
}

/** Every secret value in a credential, for scrubbing upstream-supplied text before it is surfaced. */
export function credentialSecrets(credential: UpstreamCredential): string[] {
  const secrets = new Set<string>();
  for (const value of Object.values(credential.headers ?? {})) {
    secrets.add(value);
    // `Bearer <token>` is stored whole, but the token alone can be echoed back too.
    const token = /^[A-Za-z][A-Za-z0-9-]*\s+(\S.*)$/.exec(value)?.[1];
    if (token) secrets.add(token);
  }
  return [...secrets].filter((value) => value.length >= 4);
}
