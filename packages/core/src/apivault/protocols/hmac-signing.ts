import { decodeSecret, type HmacAlgorithm, type HmacCredential, type SigV4Credential } from './credential.js';

/**
 * HMAC request signing (ADR 0044), computed at send time over the request exactly as it leaves the
 * gateway, with Web Crypto only. Two schemes: a declared template (`hmac`), filled from the request
 * and signed with the sealed secret, and AWS Signature Version 4 (`aws_sigv4`). The signature, and
 * the headers it travels with, are set last, so no argument or fixed value can set or shadow them.
 */

/** The request as it will be sent: the signer reads it and sets its own headers on it. */
export interface SignableRequest {
  url: URL;
  method: string;
  headers: Headers;
  body: string | null;
}

const HASH: Record<HmacAlgorithm, string> = { sha1: 'SHA-1', sha256: 'SHA-256', sha512: 'SHA-512' };

export function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export async function hmacBytes(
  key: Uint8Array<ArrayBuffer>,
  message: string | Uint8Array<ArrayBuffer>,
  algorithm: HmacAlgorithm = 'sha256',
): Promise<Uint8Array<ArrayBuffer>> {
  const cryptoKey = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: HASH[algorithm] }, false, ['sign']);
  const data = typeof message === 'string' ? new TextEncoder().encode(message) : message;
  return new Uint8Array(await crypto.subtle.sign('HMAC', cryptoKey, data));
}

export async function sha256Hex(text: string): Promise<string> {
  return toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))));
}

function timestampOf(format: 'unix' | 'unix_ms' | 'iso8601', now: number): string {
  if (format === 'unix_ms') return String(now);
  if (format === 'iso8601') return new Date(now).toISOString();
  return String(Math.floor(now / 1000));
}

/** The canonical string of a template credential for `request` (exported for tests and docs). */
export async function canonicalString(
  credential: HmacCredential,
  request: SignableRequest,
  values: { timestamp: string; nonce: string },
): Promise<string> {
  const body = request.body ?? '';
  const bodyHash = credential.canonical.includes('{body_sha256}') ? await sha256Hex(body) : '';
  return credential.canonical.replace(/\{([^{}]*)\}/g, (_match, name: string) => {
    if (name.startsWith('header:')) return request.headers.get(name.slice('header:'.length)) ?? '';
    switch (name) {
      case 'method':
        return request.method.toUpperCase();
      case 'path':
        return request.url.pathname;
      case 'query':
        return request.url.search.replace(/^\?/, '');
      case 'host':
        return request.url.host;
      case 'body':
        return body;
      case 'body_sha256':
        return bodyHash;
      case 'timestamp':
        return values.timestamp;
      case 'nonce':
        return values.nonce;
      default:
        return '';
    }
  });
}

/**
 * Sign `request` with a template credential: sets the timestamp, nonce and key id headers it
 * declares, then the signature header (prefix plus signature). Returns the derived values to scrub.
 */
export async function signTemplate(
  credential: HmacCredential,
  request: SignableRequest,
  now: number,
): Promise<string[]> {
  const timestamp = credential.timestamp ? timestampOf(credential.timestamp.format, now) : '';
  const nonce = credential.nonce ? toHex(crypto.getRandomValues(new Uint8Array(16))) : '';
  if (credential.timestamp) request.headers.set(credential.timestamp.header, timestamp);
  if (credential.nonce) request.headers.set(credential.nonce.header, nonce);
  if (credential.keyId) request.headers.set(credential.keyId.header, credential.keyId.value);
  const message = await canonicalString(credential, request, { timestamp, nonce });
  const mac = await hmacBytes(
    decodeSecret(credential.secret, credential.secretEncoding),
    message,
    credential.algorithm,
  );
  const signature = credential.encoding === 'hex' ? toHex(mac) : toBase64(mac);
  request.headers.set(credential.header, `${credential.prefix}${signature}`);
  return [signature];
}

/** RFC 3986 unreserved-only encoding, as SigV4 requires. */
function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** `20150830T123600Z` from Unix milliseconds. */
export function amzDate(now: number): string {
  return new Date(now)
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '');
}

/** Decode one percent-encoded path segment, or keep it as it is when it does not decode. */
function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * The canonical URI of a path as it is sent. Every service but S3 normalizes it (empty, `.` and `..`
 * segments removed; a trailing slash kept) and encodes it once more, as the AWS SDKs do and the AWS
 * `normalize-path` vectors expect. S3 takes the path as it is: it is sent in its RFC 3986 form
 * (see {@link signSigV4}), which is then also its canonical form.
 */
export function canonicalUri(path: string, s3: boolean): string {
  if (s3) return path;
  const segments: string[] = [];
  for (const segment of path.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') segments.pop();
    else segments.push(segment);
  }
  const trailing = segments.length > 0 && path.endsWith('/') ? '/' : '';
  return `/${segments.map((segment) => encodeRfc3986(segment)).join('/')}${trailing}`;
}

/** The canonical query string: each name and value RFC 3986 encoded (a space as `%20`), sorted. */
export function canonicalQuery(params: URLSearchParams): string {
  return [...params]
    .map(([key, value]) => [encodeRfc3986(key), encodeRfc3986(value)] as const)
    .sort(([a, av], [b, bv]) => (a < b ? -1 : a > b ? 1 : av < bv ? -1 : av > bv ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`)
    .join('&');
}

/**
 * Sign `request` with AWS Signature Version 4 (header form): sets `X-Amz-Date`,
 * `X-Amz-Security-Token` (with a session token), for S3 `X-Amz-Content-Sha256`, and
 * `Authorization`. Signed headers: `host`, every `x-amz-*` header and `content-type` when present.
 *
 * The request is rewritten so the wire carries exactly what was signed: the query in its canonical
 * form (a space is `%20`, never `+`, which AWS would read as a plus sign), and for S3 the path in
 * its RFC 3986 form. Returns the derived values to scrub.
 */
export async function signSigV4(credential: SigV4Credential, request: SignableRequest, now: number): Promise<string[]> {
  const date = amzDate(now);
  const day = date.slice(0, 8);
  const payloadHash = await sha256Hex(request.body ?? '');
  request.headers.set('x-amz-date', date);
  if (credential.sessionToken) request.headers.set('x-amz-security-token', credential.sessionToken);
  if (credential.s3) {
    request.headers.set('x-amz-content-sha256', payloadHash);
    request.url.pathname = request.url.pathname
      .split('/')
      .map((segment) => encodeRfc3986(decodeSegment(segment)))
      .join('/');
  }
  const query = canonicalQuery(request.url.searchParams);
  request.url.search = query ? `?${query}` : '';
  const signed = new Map<string, string>([['host', request.url.host]]);
  for (const [name, value] of request.headers) {
    if (name.startsWith('x-amz-') || name === 'content-type') signed.set(name, value.trim().replace(/\s+/g, ' '));
  }
  const names = [...signed.keys()].sort();
  const canonicalHeaders = names.map((name) => `${name}:${signed.get(name)}\n`).join('');
  const signedHeaders = names.join(';');
  const canonicalRequest = [
    request.method.toUpperCase(),
    canonicalUri(request.url.pathname, credential.s3),
    query,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');
  const scope = `${day}/${credential.region}/${credential.service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', date, scope, await sha256Hex(canonicalRequest)].join('\n');
  let key = await hmacBytes(new TextEncoder().encode(`AWS4${credential.secretAccessKey}`), day);
  for (const part of [credential.region, credential.service, 'aws4_request']) key = await hmacBytes(key, part);
  const signature = toHex(await hmacBytes(key, stringToSign));
  request.headers.set(
    'authorization',
    `AWS4-HMAC-SHA256 Credential=${credential.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  );
  return [signature];
}
