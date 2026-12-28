// What passes between a visitor's browser and the app. Requests are cleaned and responses are built from a
// list of allowed headers, so that a header nobody thought about does not reach the browser by accident.
import { PREVIEW_HEADER_PREFIX } from './runtime.js';

export const SESSION_COOKIE = '__Host-preview-session';
/** Browsers never accept this prefix with a `Domain`, so no other preview can plant such a cookie. */
export const APP_COOKIE_PREFIX = '__Host-app-';

/** The shape of grants and sessions. */
export const TOKEN = /^[A-Za-z0-9_-]{32,128}$/;

/**
 * Only space and tab may surround a name or a value. `trim` would also remove Unicode spaces and so turn a
 * name that any preview may set for the whole domain into one of ours.
 */
const unpadded = (text: string) => text.replace(/^[ \t]+|[ \t]+$/g, '');

function cookiePairs(header: string | null): [string, string][] {
  return (header ?? '').split(';').flatMap((part): [string, string][] => {
    const at = part.indexOf('=');
    return at < 0 ? [] : [[unpadded(part.slice(0, at)), unpadded(part.slice(at + 1))]];
  });
}

export function sessionCookie(header: string | null): string | null {
  const values = cookiePairs(header).filter(([name]) => name === SESSION_COOKIE);
  const value = values.length === 1 ? values[0]?.[1] : undefined;
  return value && TOKEN.test(value) ? value : null;
}

/** The app's own cookies under their old names. Our session and everything else stays out. */
export function appCookies(header: string | null): string {
  return cookiePairs(header)
    .filter(([name]) => name.startsWith(APP_COOKIE_PREFIX) && name.length > APP_COOKIE_PREFIX.length)
    .map(([name, value]) => `${name.slice(APP_COOKIE_PREFIX.length)}=${value}`)
    .join('; ');
}

/** A cookie of the app, held to this one address. Null for a line without a usable name. */
export function renameSetCookie(line: string): string | null {
  const [pair = '', ...attributes] = line.split(';');
  const at = pair.indexOf('=');
  const name = pair.slice(0, at).trim();
  if (at < 0 || !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name)) return null;
  const kept = attributes
    .map((attribute) => attribute.trim())
    .filter((attribute) => /^(expires|max-age|httponly|samesite|partitioned)\s*(=|$)/i.test(attribute));
  return [`${APP_COOKIE_PREFIX}${name}=${pair.slice(at + 1).trim()}`, ...kept, 'Path=/', 'Secure'].join('; ');
}

const DROPPED = new Set([
  'host',
  'cookie',
  'forwarded',
  'via',
  'cdn-loop',
  'x-real-ip',
  'x-client-ip',
  'true-client-ip',
  'connection',
  'keep-alive',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'expect',
  'sec-websocket-extensions',
]);

/** The headers the app sees. It is told that it is on `localhost`, which development servers insist on. */
export function requestHeaders(incoming: Headers, origin: string, port: number): Headers {
  const local = `localhost:${port}`;
  const headers = new Headers();
  for (const [name, value] of incoming) {
    if (DROPPED.has(name) || name.startsWith('cf-') || name.startsWith('x-forwarded-')) continue;
    if (name.startsWith(PREVIEW_HEADER_PREFIX)) continue;
    headers.set(name, value);
  }
  headers.set('host', local);
  if (incoming.has('origin')) headers.set('origin', `http://${local}`);
  const referer = incoming.get('referer');
  if (referer?.startsWith(`${origin}/`)) headers.set('referer', `http://${local}${referer.slice(origin.length)}`);
  else headers.delete('referer');
  const cookie = appCookies(incoming.get('cookie'));
  if (cookie) headers.set('cookie', cookie);
  // Bytes pass unchanged; compressing for the visitor is the edge's work.
  headers.set('accept-encoding', 'identity');
  return headers;
}

/** Besides these, only `set-cookie` and `location` pass. */
const ALLOWED = new Set([
  'content-type',
  'content-length',
  'content-encoding',
  'content-language',
  'content-disposition',
  'content-range',
  'etag',
  'last-modified',
  'vary',
  'allow',
  'retry-after',
  'x-powered-by',
  'x-request-id',
  'x-sourcemap',
  'x-total-count',
]);

export function appPolicy(host: string, frameOrigin: string): string {
  return [
    "default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:",
    `connect-src 'self' wss://${host} data: blob:`,
    "form-action 'self'",
    "base-uri 'self'",
    "object-src 'none'",
    `frame-ancestors ${frameOrigin}`,
  ].join('; ');
}

/** Headers that every answer on the preview domain carries. */
export const POLICY_HEADERS = {
  'cache-control': 'no-store',
  'x-robots-tag': 'noindex',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'x-dns-prefetch-control': 'off',
} as const;

/**
 * Where a `Location` of the app leads on the preview address, or null when it leaves it. The app knows itself
 * as `localhost` with its port, so those names and relative addresses are its own.
 */
export function ownLocation(location: string, path: string, origin: string, port: number): string | null {
  let target: URL;
  try {
    target = new URL(location, `http://localhost:${port}${path}`);
  } catch {
    return null;
  }
  const local =
    (target.protocol === 'http:' || target.protocol === 'https:') &&
    ['localhost', '127.0.0.1', '0.0.0.0', '[::1]'].includes(target.hostname) &&
    target.port === String(port);
  if (target.username || target.password || (!local && target.origin !== origin)) return null;
  return `${origin}${target.pathname}${target.search}${target.hash}`;
}

/** Null when the app redirects elsewhere. */
export function responseHeaders(
  upstream: Response,
  at: { host: string; path: string; frameOrigin: string; port: number },
): Headers | null {
  const headers = new Headers();
  for (const [name, value] of upstream.headers) {
    if (ALLOWED.has(name)) headers.set(name, value);
  }
  for (const line of upstream.headers.getSetCookie()) {
    const cookie = renameSetCookie(line);
    if (cookie) headers.append('set-cookie', cookie);
  }
  const location = upstream.headers.get('location');
  if (location !== null) {
    const own = ownLocation(location, at.path, `https://${at.host}`, at.port);
    if (own) headers.set('location', own);
    else if (upstream.status >= 300 && upstream.status < 400) return null;
  }
  for (const [name, value] of Object.entries(POLICY_HEADERS)) headers.set(name, value);
  headers.set('content-security-policy', appPolicy(at.host, at.frameOrigin));
  return headers;
}
