import {
  isProtocolCredentialType,
  type ProtocolCredential,
  ProtocolCredentialError,
  parseProtocolCredential,
  protocolSecrets,
  storableProtocol,
} from '../apivault/protocols/credential.js';
import { ManagedDatabase } from './managed-database.js';
import { type OAuthGrant, parseOAuthGrant } from './oauth-grant.js';

/**
 * Upstream credential shape and validation. A credential is a set of HTTP headers the gateway
 * sends to one upstream MCP server. Values are secrets: they are never logged, echoed in errors or
 * returned to callers; only header names are ever described.
 *
 * An `oauth` credential holds a grant from the upstream's authorization server. Its only header is
 * `Authorization: Bearer <access token>`, derived from the grant whenever the credential is parsed,
 * so the header can never disagree with the stored token. It is created by the authorization flow,
 * never accepted from a request body.
 */
export type CredentialType = 'none' | 'api_key' | 'headers' | 'oauth' | 'protocol';

export interface UpstreamCredential {
  /** Only a sealed in-process database binding may have this field. Never sent as a header. */
  database?: ManagedDatabase;
  type: CredentialType;
  headers?: Record<string, string>;
  /** Present exactly when `type` is `oauth`. */
  oauth?: OAuthGrant;
  /**
   * Present exactly when `type` is `protocol` (ADR 0044): a REST collection's OAuth client
   * credentials, login, cookie, HMAC or SigV4 credential. It carries no headers: what it sends is
   * derived at send time by its protocol adapter.
   */
  protocol?: ProtocolCredential;
}

/** Safe-to-show summary of a credential: its type and header names, never values. */
export interface CredentialDescription {
  type: CredentialType;
  headerNames: string[];
}

export type CredentialErrorCode =
  | 'invalid_credential'
  | 'invalid_keyring'
  | 'unknown_key'
  | 'decrypt_failed'
  | 'protocol_disabled';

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
  'x-agentkit-database',
  'x-agentkit-database-revision',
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

/**
 * Whether a stored credential may not travel in header `name` (case-insensitive): the rule every
 * credential follows, whether the gateway places it or a device does (ADR 0041).
 */
export function isForbiddenCredentialHeader(name: string): boolean {
  return FORBIDDEN_HEADERS.has(name.toLowerCase());
}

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
 * Validate untrusted input from an API body into a credential. `none` carries no headers, `api_key`
 * exactly one, `headers` one or more. `oauth` is refused: those credentials only come from the
 * authorization flow, so a caller can never plant tokens or a token endpoint of their choosing.
 */
export function parseCredential(raw: unknown): UpstreamCredential {
  if (raw && typeof raw === 'object' && 'database' in raw) throw invalid('credential has unknown fields');
  const type = typeof raw === 'object' && raw !== null ? (raw as { type?: unknown }).type : undefined;
  if (type === 'protocol' || isProtocolCredentialType(type)) {
    throw invalid('credential type must be none, api_key or headers');
  }
  if (type === 'oauth') {
    throw invalid(
      'an "oauth" credential is created by authorizing the connection; call POST /api/v1/connections/{id}/oauth/start',
    );
  }
  return parseStoredCredential(raw);
}

/**
 * Validate a credential written by the gateway itself (decrypted plaintext, or a grant the
 * authorization flow just obtained). Accepts every type, including `oauth`.
 */
export function parseStoredCredential(raw: unknown): UpstreamCredential {
  try {
    return parseAnyCredential(raw);
  } catch (error) {
    if (error instanceof ProtocolCredentialError) throw invalid(error.message);
    throw error;
  }
}

function parseAnyCredential(raw: unknown): UpstreamCredential {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw invalid('credential must be an object');
  const record = raw as Record<string, unknown>;
  // A protocol credential is stored as its own validated form (`type` is its kind); a parsed one
  // passed back in carries it under `protocol`.
  if (record.type === 'protocol') {
    const { type: _type, protocol, headers: _headers, ...extra } = record;
    if (Object.keys(extra).length > 0) throw invalid('credential has unknown fields');
    return {
      type: 'protocol',
      protocol: parseProtocolCredential(storableProtocol(protocol as ProtocolCredential), false),
    };
  }
  if (isProtocolCredentialType(record.type)) {
    return { type: 'protocol', protocol: parseProtocolCredential(record, false) };
  }
  const { type, headers, oauth, database, ...rest } = record;
  if (database !== undefined && type !== 'api_key') throw invalid('invalid database binding');
  if (Object.keys(rest).length > 0) throw invalid('credential has unknown fields');
  if (type === 'oauth') {
    // Headers are derived, so a stored copy is ignored rather than trusted.
    const grant = parseOAuthGrant(oauth, invalid);
    return { type, oauth: grant, headers: { Authorization: `Bearer ${grant.accessToken}` } };
  }
  if (oauth !== undefined) throw invalid('only an "oauth" credential carries a grant');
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
  if (database !== undefined) {
    const parsed = ManagedDatabase.safeParse(database);
    if (!parsed.success) throw invalid('invalid database binding');
    return { type, headers: validated, database: parsed.data };
  }
  return { type, headers: validated };
}

/** The plaintext the vault seals: an `oauth` credential stores its grant, not the derived header. */
export function storableCredential(credential: UpstreamCredential): Record<string, unknown> {
  const parsed = parseStoredCredential(credential);
  if (parsed.database) return { type: parsed.type, headers: parsed.headers, database: parsed.database };
  if (parsed.type === 'oauth') return { type: 'oauth', oauth: parsed.oauth };
  if (parsed.type === 'protocol') return storableProtocol(parsed.protocol as ProtocolCredential);
  return parsed.type === 'none' ? { type: 'none' } : { type: parsed.type, headers: parsed.headers };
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
  if (credential.database) {
    const { source, revisionKey } = credential.database;
    secrets.add(revisionKey);
    secrets.add(source.url);
    if (source.token) secrets.add(source.token);
    if (source.engine !== 'sqlite') {
      try {
        const { password } = new URL(source.url);
        secrets.add(password);
        secrets.add(decodeURIComponent(password));
      } catch {
        // Retain the full URL in the scrub list even for malformed legacy data.
      }
    }
  }
  if (credential.protocol) for (const value of protocolSecrets(credential.protocol)) secrets.add(value);
  const grant = credential.oauth;
  for (const value of grant ? [grant.accessToken, grant.refreshToken, grant.client.secret] : []) {
    if (value !== undefined) secrets.add(value);
  }
  return [...secrets].filter((value) => value.length >= 4);
}
