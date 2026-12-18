import type { ApiProtocol } from './protocol-flags.js';

/**
 * Protocol credentials of a REST collection (ADR 0044): what an environment (or the collection) holds
 * when the API authenticates with more than a fixed header. Each is sealed whole by the credential
 * vault, like every credential, and never shown, logged or audited; only its non-secret shape
 * ({@link protocolShape}) is ever described, and that shape joins every operation's fingerprint, so
 * moving where a secret goes (another token endpoint, login path, signed header or template) puts the
 * operations back in quarantine and voids their approvals.
 *
 * Every credential carries `sid`, a random id issued when it is stored: the sessions, tokens and
 * cookie jars obtained with it are kept under that id, so replacing the credential never reuses a
 * session obtained with the old one. Messages name fields, never submitted values.
 */

export type ProtocolCredential =
  | OAuthClientCredentials
  | LoginCredential
  | CookieCredential
  | HmacCredential
  | SigV4Credential;

export interface OAuthClientCredentials {
  kind: 'oauth2_client_credentials';
  sid: string;
  tokenUrl: string;
  clientId: string;
  clientSecret: string;
  authMethod: 'client_secret_basic' | 'client_secret_post';
  scope?: string;
  audience?: string;
}

/** Where a login answer's session is read from. */
export type LoginSession = { from: 'json'; pointer: string } | { from: 'header'; name: string } | { from: 'cookie' };

export interface LoginCredential {
  kind: 'login';
  sid: string;
  /** The login request: a path under the environment's base URL, never another origin. */
  request: { method: 'POST' | 'PUT'; path: string; format: 'json' | 'form'; fields: Record<string, string> };
  /** Secret values the field templates name as `{{name}}`. */
  values: Record<string, string>;
  session: LoginSession;
  /** Where a token session is sent: a header and a prefix (`Bearer ` by default). */
  apply: { header: string; prefix: string };
  ttlSeconds: number;
  /** JSON pointer to a lifetime in seconds in the login answer (`expires_in`), when the API gives one. */
  expiresInPointer?: string;
}

export interface CookieCredential {
  kind: 'cookie';
  sid: string;
  /** Session cookies the jar starts from; the API's `Set-Cookie` answers update the jar. */
  cookies: Record<string, string>;
}

export type HmacAlgorithm = 'sha256' | 'sha512' | 'sha1';

export interface HmacCredential {
  kind: 'hmac';
  sid: string;
  secret: string;
  secretEncoding: 'utf8' | 'base64' | 'hex';
  algorithm: HmacAlgorithm;
  encoding: 'hex' | 'base64';
  /** The header the signature travels in, after `prefix`. */
  header: string;
  prefix: string;
  /** The canonical string template; see {@link HMAC_PLACEHOLDERS}. */
  canonical: string;
  timestamp?: { header: string; format: 'unix' | 'unix_ms' | 'iso8601' };
  nonce?: { header: string };
  keyId?: { header: string; value: string };
}

export interface SigV4Credential {
  kind: 'aws_sigv4';
  sid: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  region: string;
  service: string;
  /**
   * Amazon S3 signing rules: the path is neither normalized nor encoded twice, and the payload hash
   * travels, signed, in `x-amz-content-sha256`. Defaults to true for service `s3` only.
   */
  s3: boolean;
}

/** The credential `type` values a protocol credential is submitted as. */
export const PROTOCOL_CREDENTIAL_TYPES = ['oauth2_client_credentials', 'login', 'cookie', 'hmac', 'aws_sigv4'] as const;
export type ProtocolCredentialType = (typeof PROTOCOL_CREDENTIAL_TYPES)[number];

export function isProtocolCredentialType(type: unknown): type is ProtocolCredentialType {
  return typeof type === 'string' && (PROTOCOL_CREDENTIAL_TYPES as readonly string[]).includes(type);
}

/** Placeholders a canonical string template may use. */
export const HMAC_PLACEHOLDERS = ['method', 'path', 'query', 'host', 'body', 'body_sha256', 'timestamp', 'nonce'];

/** A protocol credential is refused; the message names a field, never a value. */
export class ProtocolCredentialError extends Error {
  override name = 'ProtocolCredentialError';
}

const fail = (message: string): never => {
  throw new ProtocolCredentialError(message);
};

/** RFC 9110 `token`. */
const HEADER_TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,64}$/;
/** Visible ASCII without spaces. */
const OPAQUE = /^[\x21-\x7e]+$/;
/** Visible ASCII, space and tab. */
const HEADER_VALUE = /^[\t\x20-\x7e]*$/;
/** A login path: URL path characters without `%`, braces or a query. */
const LOGIN_PATH = /^\/[A-Za-z0-9\-._~!$&'()*+,;=:@/]{0,255}$/;
const FIELD_NAME = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;
const VALUE_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const COOKIE_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,64}$/;
/** RFC 6265 cookie-octet. */
const COOKIE_VALUE = /^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]{1,4000}$/;
const JSON_POINTER = /^(\/([^~/]|~[01])*){1,8}$/;
const SCOPE = /^[\x21\x23-\x5b\x5d-\x7e]+( [\x21\x23-\x5b\x5d-\x7e]+)*$/;

/** Headers no protocol credential may set: framing, host, ambient credentials and protocol state. */
const FORBIDDEN = new Set([
  'host',
  'content-length',
  'content-type',
  'cookie',
  'set-cookie',
  'connection',
  'transfer-encoding',
  'te',
  'trailer',
  'upgrade',
  'keep-alive',
  'expect',
  'origin',
  'proxy-authorization',
  'traceparent',
  'tracestate',
]);

function headerName(value: unknown, field: string): string {
  if (typeof value !== 'string' || !HEADER_TOKEN.test(value)) fail(`${field} must be an HTTP header name`);
  const lower = (value as string).toLowerCase();
  if (FORBIDDEN.has(lower) || lower.startsWith('mcp-') || lower.startsWith('proxy-') || lower.startsWith('sec-')) {
    fail(`${field} names a header a credential may not set`);
  }
  return value as string;
}

function text(value: unknown, field: string, max: number, pattern: RegExp = OPAQUE): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max || !pattern.test(value)) {
    fail(`${field} must be 1 to ${max} visible ASCII characters`);
  }
  return value as string;
}

function object(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail(`${field} must be an object`);
  return value as Record<string, unknown>;
}

function onlyKeys(value: Record<string, unknown>, allowed: readonly string[], field: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) fail(`${field} has an unknown field`);
  }
}

/** An absolute HTTPS URL without credentials or fragment (an `http` loopback URL is left to the SSRF guard). */
function endpointUrl(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length > 2048) fail(`${field} must be an absolute https URL`);
  let url: URL;
  try {
    url = new URL(value as string);
  } catch {
    return fail(`${field} must be an absolute https URL`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') fail(`${field} must use https`);
  if (url.username || url.password || url.hash) fail(`${field} must not carry credentials or a fragment`);
  return url.href;
}

function sid(raw: unknown, issue: boolean): string {
  if (issue) return crypto.randomUUID();
  if (typeof raw !== 'string' || !/^[0-9a-f-]{36}$/.test(raw)) fail('stored protocol credential has no session id');
  return raw as string;
}

/**
 * Validate a protocol credential. `issue` (input from a request) issues a fresh `sid` and refuses
 * one sent in; without it (a stored credential the vault opened) the stored `sid` is kept.
 */
export function parseProtocolCredential(raw: unknown, issue: boolean): ProtocolCredential {
  const input = object(raw, 'credential');
  const { type, sid: rawSid, ...rest } = input;
  if (issue && rawSid !== undefined) fail('credential has an unknown field');
  const id = sid(rawSid, issue);
  switch (type) {
    case 'oauth2_client_credentials': {
      onlyKeys(rest, ['tokenUrl', 'clientId', 'clientSecret', 'authMethod', 'scope', 'audience'], 'credential');
      const authMethod = rest.authMethod ?? 'client_secret_basic';
      if (authMethod !== 'client_secret_basic' && authMethod !== 'client_secret_post') {
        fail('credential.authMethod must be client_secret_basic or client_secret_post');
      }
      if (
        rest.scope !== undefined &&
        (typeof rest.scope !== 'string' || rest.scope.length > 2048 || !SCOPE.test(rest.scope))
      ) {
        fail('credential.scope must be an OAuth scope');
      }
      return {
        kind: 'oauth2_client_credentials',
        sid: id,
        tokenUrl: endpointUrl(rest.tokenUrl, 'credential.tokenUrl'),
        clientId: text(rest.clientId, 'credential.clientId', 2048),
        clientSecret: text(rest.clientSecret, 'credential.clientSecret', 1024),
        authMethod: authMethod as OAuthClientCredentials['authMethod'],
        ...(rest.scope !== undefined ? { scope: rest.scope as string } : {}),
        ...(rest.audience !== undefined ? { audience: text(rest.audience, 'credential.audience', 2048) } : {}),
      };
    }
    case 'login':
      return parseLogin(rest, id);
    case 'cookie': {
      onlyKeys(rest, ['cookies'], 'credential');
      const cookies = object(rest.cookies, 'credential.cookies');
      const entries = Object.entries(cookies);
      if (entries.length === 0 || entries.length > 16) fail('credential.cookies holds 1 to 16 cookies');
      const out: Record<string, string> = {};
      for (const [name, value] of entries) {
        if (!COOKIE_NAME.test(name)) fail('credential.cookies has an invalid cookie name');
        if (typeof value !== 'string' || !COOKIE_VALUE.test(value))
          fail('credential.cookies has an invalid cookie value');
        out[name] = value as string;
      }
      return { kind: 'cookie', sid: id, cookies: out };
    }
    case 'hmac':
      return parseHmac(rest, id);
    case 'aws_sigv4': {
      onlyKeys(rest, ['accessKeyId', 'secretAccessKey', 'sessionToken', 'region', 'service', 's3'], 'credential');
      if (rest.s3 !== undefined && typeof rest.s3 !== 'boolean') fail('credential.s3 must be a boolean');
      const service = text(rest.service, 'credential.service', 64, /^[a-z0-9-]{1,64}$/);
      return {
        kind: 'aws_sigv4',
        sid: id,
        accessKeyId: text(rest.accessKeyId, 'credential.accessKeyId', 128, /^[A-Z0-9]{4,128}$/),
        secretAccessKey: text(rest.secretAccessKey, 'credential.secretAccessKey', 256),
        ...(rest.sessionToken !== undefined
          ? { sessionToken: text(rest.sessionToken, 'credential.sessionToken', 4096) }
          : {}),
        region: text(rest.region, 'credential.region', 32, /^[a-z0-9-]{1,32}$/),
        service,
        s3: (rest.s3 as boolean | undefined) ?? service === 's3',
      };
    }
    default:
      return fail(`credential type must be one of ${PROTOCOL_CREDENTIAL_TYPES.join(', ')}`);
  }
}

function parseLogin(rest: Record<string, unknown>, id: string): LoginCredential {
  onlyKeys(rest, ['request', 'values', 'session', 'apply', 'ttlSeconds', 'expiresInPointer'], 'credential');
  const request = object(rest.request, 'credential.request');
  onlyKeys(request, ['method', 'path', 'format', 'fields'], 'credential.request');
  const method = request.method ?? 'POST';
  if (method !== 'POST' && method !== 'PUT') fail('credential.request.method must be POST or PUT');
  const path = request.path;
  if (typeof path !== 'string' || !LOGIN_PATH.test(path)) {
    fail('credential.request.path must be a URL path starting with / without a query, braces or %');
  }
  for (const segment of (path as string).slice(1).split('/')) {
    if (segment === '.' || segment === '..') fail('credential.request.path has a dot segment');
  }
  const format = request.format ?? 'json';
  if (format !== 'json' && format !== 'form') fail('credential.request.format must be json or form');
  const values = object(rest.values ?? {}, 'credential.values');
  const valueEntries = Object.entries(values);
  if (valueEntries.length === 0 || valueEntries.length > 8) fail('credential.values holds 1 to 8 secret values');
  const secretValues: Record<string, string> = {};
  for (const [name, value] of valueEntries) {
    if (!VALUE_NAME.test(name)) fail('credential.values has an invalid name');
    if (typeof value !== 'string' || value.length === 0 || value.length > 2048 || /[\r\n\0]/.test(value)) {
      fail('credential.values entries must be 1 to 2048 characters without line breaks');
    }
    secretValues[name] = value as string;
  }
  const fields = object(request.fields, 'credential.request.fields');
  const fieldEntries = Object.entries(fields);
  if (fieldEntries.length === 0 || fieldEntries.length > 16) fail('credential.request.fields holds 1 to 16 fields');
  const outFields: Record<string, string> = {};
  for (const [name, template] of fieldEntries) {
    if (!FIELD_NAME.test(name)) fail('credential.request.fields has an invalid field name');
    if (typeof template !== 'string' || template.length > 1024 || /[\r\n\0]/.test(template)) {
      fail('credential.request.fields entries must be strings of at most 1024 characters');
    }
    for (const match of (template as string).matchAll(/\{\{([^{}]*)\}\}/g)) {
      if (!Object.hasOwn(secretValues, match[1] ?? ''))
        fail('credential.request.fields names a value not in credential.values');
    }
    outFields[name] = template as string;
  }
  const session = object(rest.session, 'credential.session');
  let parsedSession: LoginSession;
  if (session.from === 'json') {
    onlyKeys(session, ['from', 'pointer'], 'credential.session');
    if (typeof session.pointer !== 'string' || !JSON_POINTER.test(session.pointer)) {
      fail('credential.session.pointer must be a JSON pointer such as /access_token');
    }
    parsedSession = { from: 'json', pointer: session.pointer as string };
  } else if (session.from === 'header') {
    onlyKeys(session, ['from', 'name'], 'credential.session');
    parsedSession = { from: 'header', name: text(session.name, 'credential.session.name', 64, HEADER_TOKEN) };
  } else if (session.from === 'cookie') {
    onlyKeys(session, ['from'], 'credential.session');
    parsedSession = { from: 'cookie' };
  } else {
    return fail('credential.session.from must be json, header or cookie');
  }
  const apply = object(rest.apply ?? {}, 'credential.apply');
  onlyKeys(apply, ['header', 'prefix'], 'credential.apply');
  const prefix = apply.prefix ?? 'Bearer ';
  if (typeof prefix !== 'string' || prefix.length > 32 || !HEADER_VALUE.test(prefix)) {
    fail('credential.apply.prefix must be at most 32 visible ASCII characters');
  }
  const ttl = rest.ttlSeconds ?? 3600;
  if (typeof ttl !== 'number' || !Number.isInteger(ttl) || ttl < 60 || ttl > 86_400) {
    fail('credential.ttlSeconds must be an integer from 60 to 86400');
  }
  if (
    rest.expiresInPointer !== undefined &&
    (typeof rest.expiresInPointer !== 'string' || !JSON_POINTER.test(rest.expiresInPointer))
  ) {
    fail('credential.expiresInPointer must be a JSON pointer');
  }
  return {
    kind: 'login',
    sid: id,
    request: {
      method: method as 'POST' | 'PUT',
      path: path as string,
      format: format as 'json' | 'form',
      fields: outFields,
    },
    values: secretValues,
    session: parsedSession,
    apply: { header: headerName(apply.header ?? 'Authorization', 'credential.apply.header'), prefix: prefix as string },
    ttlSeconds: ttl as number,
    ...(rest.expiresInPointer !== undefined ? { expiresInPointer: rest.expiresInPointer as string } : {}),
  };
}

function parseHmac(rest: Record<string, unknown>, id: string): HmacCredential {
  onlyKeys(
    rest,
    [
      'secret',
      'secretEncoding',
      'algorithm',
      'encoding',
      'header',
      'prefix',
      'canonical',
      'timestamp',
      'nonce',
      'keyId',
    ],
    'credential',
  );
  const secretEncoding = rest.secretEncoding ?? 'utf8';
  if (secretEncoding !== 'utf8' && secretEncoding !== 'base64' && secretEncoding !== 'hex') {
    fail('credential.secretEncoding must be utf8, base64 or hex');
  }
  const secret = text(rest.secret, 'credential.secret', 1024);
  if (decodeSecret(secret, secretEncoding as HmacCredential['secretEncoding']).byteLength < 16) {
    fail('credential.secret must decode to at least 16 bytes');
  }
  const algorithm = rest.algorithm ?? 'sha256';
  if (algorithm !== 'sha256' && algorithm !== 'sha512' && algorithm !== 'sha1') {
    fail('credential.algorithm must be sha256, sha512 or sha1');
  }
  const encoding = rest.encoding ?? 'hex';
  if (encoding !== 'hex' && encoding !== 'base64') fail('credential.encoding must be hex or base64');
  const prefix = rest.prefix ?? '';
  if (typeof prefix !== 'string' || prefix.length > 64 || !HEADER_VALUE.test(prefix)) {
    fail('credential.prefix must be at most 64 visible ASCII characters');
  }
  const canonical = rest.canonical;
  if (typeof canonical !== 'string' || canonical.length === 0 || canonical.length > 1024) {
    fail('credential.canonical must be a template of 1 to 1024 characters');
  }
  const used = new Set<string>();
  const stripped = (canonical as string).replace(/\{([^{}]*)\}/g, (_match, name: string) => {
    if (name.startsWith('header:')) {
      headerName(name.slice('header:'.length), 'credential.canonical {header:...}');
    } else if (!HMAC_PLACEHOLDERS.includes(name)) {
      fail(`credential.canonical uses an unknown placeholder; use ${HMAC_PLACEHOLDERS.join(', ')} or header:<name>`);
    }
    used.add(name);
    return '';
  });
  if (stripped.includes('{') || stripped.includes('}')) fail('credential.canonical has an unbalanced brace');
  if (!used.has('method') && !used.has('path') && !used.has('body') && !used.has('body_sha256')) {
    fail('credential.canonical must sign the request: use {method}, {path}, {body} or {body_sha256}');
  }
  let timestamp: HmacCredential['timestamp'];
  if (rest.timestamp !== undefined) {
    const raw = object(rest.timestamp, 'credential.timestamp');
    onlyKeys(raw, ['header', 'format'], 'credential.timestamp');
    const format = raw.format ?? 'unix';
    if (format !== 'unix' && format !== 'unix_ms' && format !== 'iso8601') {
      fail('credential.timestamp.format must be unix, unix_ms or iso8601');
    }
    timestamp = { header: headerName(raw.header, 'credential.timestamp.header'), format: format as 'unix' };
  }
  if (used.has('timestamp') && !timestamp)
    fail('credential.canonical uses {timestamp}: declare credential.timestamp.header');
  let nonce: HmacCredential['nonce'];
  if (rest.nonce !== undefined) {
    const raw = object(rest.nonce, 'credential.nonce');
    onlyKeys(raw, ['header'], 'credential.nonce');
    nonce = { header: headerName(raw.header, 'credential.nonce.header') };
  }
  if (used.has('nonce') && !nonce) fail('credential.canonical uses {nonce}: declare credential.nonce.header');
  let keyId: HmacCredential['keyId'];
  if (rest.keyId !== undefined) {
    const raw = object(rest.keyId, 'credential.keyId');
    onlyKeys(raw, ['header', 'value'], 'credential.keyId');
    keyId = {
      header: headerName(raw.header, 'credential.keyId.header'),
      value: text(raw.value, 'credential.keyId.value', 256),
    };
  }
  const header = headerName(rest.header, 'credential.header');
  const headers = [header, timestamp?.header, nonce?.header, keyId?.header].filter((name): name is string => !!name);
  if (new Set(headers.map((name) => name.toLowerCase())).size !== headers.length)
    fail('credential names one header twice');
  return {
    kind: 'hmac',
    sid: id,
    secret,
    secretEncoding: secretEncoding as HmacCredential['secretEncoding'],
    algorithm: algorithm as HmacAlgorithm,
    encoding: encoding as 'hex' | 'base64',
    header,
    prefix: prefix as string,
    canonical: canonical as string,
    ...(timestamp ? { timestamp } : {}),
    ...(nonce ? { nonce } : {}),
    ...(keyId ? { keyId } : {}),
  };
}

/** The key bytes of an HMAC secret in its declared encoding; empty when it does not decode. */
export function decodeSecret(secret: string, encoding: HmacCredential['secretEncoding']): Uint8Array<ArrayBuffer> {
  if (encoding === 'utf8') return new TextEncoder().encode(secret);
  if (encoding === 'hex') {
    if (!/^([0-9a-fA-F]{2})+$/.test(secret)) return new Uint8Array(0);
    return new Uint8Array(secret.match(/../g)?.map((pair) => Number.parseInt(pair, 16)) ?? []);
  }
  try {
    const binary = atob(secret.replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from(binary, (char) => char.charCodeAt(0));
  } catch {
    return new Uint8Array(0);
  }
}

/** The protocol a credential needs staged (`API_VAULT_PROTOCOLS`); a cookie login needs `cookies` too. */
export function protocolsOf(credential: ProtocolCredential): ApiProtocol[] {
  switch (credential.kind) {
    case 'oauth2_client_credentials':
      return ['oauth'];
    case 'login':
      return credential.session.from === 'cookie' ? ['login', 'cookies'] : ['login'];
    case 'cookie':
      return ['cookies'];
    case 'hmac':
    case 'aws_sigv4':
      return ['hmac'];
  }
}

/** Every secret value a protocol credential holds, for scrubbing (at least 4 characters each). */
export function protocolSecrets(credential: ProtocolCredential): string[] {
  const values: string[] = [];
  switch (credential.kind) {
    case 'oauth2_client_credentials':
      values.push(credential.clientSecret);
      break;
    case 'login':
      values.push(...Object.values(credential.values));
      break;
    case 'cookie':
      values.push(...Object.values(credential.cookies));
      break;
    case 'hmac':
      values.push(credential.secret);
      break;
    case 'aws_sigv4':
      values.push(credential.secretAccessKey, ...(credential.sessionToken ? [credential.sessionToken] : []));
      break;
  }
  return values.filter((value) => value.length >= 4);
}

/**
 * The non-secret shape of a protocol credential: where its secrets go and what its derived values
 * sign or apply, never a value. It joins the credential placement, and so every fingerprint.
 */
export function protocolShape(credential: ProtocolCredential): Record<string, unknown> {
  switch (credential.kind) {
    case 'oauth2_client_credentials':
      return {
        kind: credential.kind,
        tokenUrl: credential.tokenUrl,
        authMethod: credential.authMethod,
        scope: credential.scope ?? null,
        audience: credential.audience ?? null,
      };
    case 'login':
      return {
        kind: credential.kind,
        method: credential.request.method,
        path: credential.request.path,
        format: credential.request.format,
        // The templates, not only the names: moving a sealed value to another field moves the secret.
        fields: Object.entries(credential.request.fields).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        session: credential.session,
        apply:
          credential.session.from === 'cookie'
            ? null
            : { header: credential.apply.header.toLowerCase(), prefix: credential.apply.prefix },
      };
    case 'cookie':
      return { kind: credential.kind, cookies: Object.keys(credential.cookies).sort() };
    case 'hmac':
      return {
        kind: credential.kind,
        algorithm: credential.algorithm,
        encoding: credential.encoding,
        header: credential.header.toLowerCase(),
        prefix: credential.prefix,
        canonical: credential.canonical,
        timestamp: credential.timestamp ?? null,
        nonce: credential.nonce?.header.toLowerCase() ?? null,
        keyId: credential.keyId?.header.toLowerCase() ?? null,
      };
    case 'aws_sigv4':
      return { kind: credential.kind, region: credential.region, service: credential.service, s3: credential.s3 };
  }
}

/** The plaintext the vault seals for a protocol credential (its own validated form). */
export function storableProtocol(credential: ProtocolCredential): Record<string, unknown> {
  const { kind, ...rest } = credential;
  return { type: kind, ...rest };
}
