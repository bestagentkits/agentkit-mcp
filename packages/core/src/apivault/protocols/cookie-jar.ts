/**
 * The session cookie jar of one owner, environment and credential (ADR 0044): what the API's
 * `Set-Cookie` answers set, sent back only to the environment's own origin, under each cookie's path,
 * `Secure` cookies only over HTTPS, and never after they expire. A `Domain` attribute that does not
 * cover the origin's host drops the cookie (an empty one is ignored); one that does is stored
 * host-only, because a REST call never leaves its environment's origin. The `__Secure-` and
 * `__Host-` name prefixes are enforced. The jar is sealed at rest and its values are scrubbed from
 * every answer; `Set-Cookie` itself never reaches an agent (the answer's header allowlist drops it).
 */
export interface JarCookie {
  name: string;
  value: string;
  path: string;
  secure: boolean;
  /** Unix milliseconds, or null for a session cookie (kept while the jar is). */
  expiresAt: number | null;
}

export interface CookieJar {
  /** The origin every cookie belongs to. */
  origin: string;
  cookies: JarCookie[];
}

export const COOKIE_LIMITS = { maxCookies: 32, maxCookieBytes: 4096 } as const;

const NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,256}$/;
const VALUE = /^"?[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]*"?$/;

/** The default path of a cookie set by a request to `path` (RFC 6265 section 5.1.4). */
function defaultPath(path: string): string {
  if (!path.startsWith('/')) return '/';
  const last = path.lastIndexOf('/');
  return last <= 0 ? '/' : path.slice(0, last);
}

/** Whether `requestPath` is under `cookiePath` (RFC 6265 section 5.1.4). */
export function pathMatches(requestPath: string, cookiePath: string): boolean {
  if (requestPath === cookiePath) return true;
  if (!requestPath.startsWith(cookiePath)) return false;
  return cookiePath.endsWith('/') || requestPath[cookiePath.length] === '/';
}

/** One parsed `Set-Cookie` header: a cookie to store, a name to remove, or null to ignore. */
export function parseSetCookie(
  header: string,
  url: URL,
  now: number,
): { set: JarCookie } | { remove: { name: string; path: string } } | null {
  const [pair = '', ...attributes] = header.split(';');
  const eq = pair.indexOf('=');
  if (eq <= 0) return null;
  const name = pair.slice(0, eq).trim();
  const value = pair.slice(eq + 1).trim();
  if (!NAME.test(name) || !VALUE.test(value) || name.length + value.length > COOKIE_LIMITS.maxCookieBytes) return null;
  let path = defaultPath(url.pathname);
  let secure = false;
  let expiresAt: number | null = null;
  let maxAgeSeen = false;
  let domainSeen = false;
  let pathSeen = false;
  for (const attribute of attributes) {
    const at = attribute.indexOf('=');
    const key = (at < 0 ? attribute : attribute.slice(0, at)).trim().toLowerCase();
    const raw = at < 0 ? '' : attribute.slice(at + 1).trim();
    if (key === 'path' && raw.startsWith('/')) {
      path = raw;
      pathSeen = true;
    } else if (key === 'secure') secure = true;
    else if (key === 'domain') {
      // An empty Domain attribute is ignored (RFC 6265 section 5.2.3): the cookie stays host-only.
      if (raw === '') continue;
      domainSeen = true;
      const domain = raw.replace(/^\./, '').toLowerCase();
      const host = url.hostname.toLowerCase();
      if (domain !== host && !host.endsWith(`.${domain}`)) return null;
    } else if (key === 'max-age' && /^-?\d{1,10}$/.test(raw)) {
      maxAgeSeen = true;
      const seconds = Number(raw);
      expiresAt = seconds <= 0 ? 0 : now + seconds * 1000;
    } else if (key === 'expires' && !maxAgeSeen) {
      const parsed = Date.parse(raw);
      if (Number.isFinite(parsed)) expiresAt = parsed;
    }
  }
  if (secure && url.protocol !== 'https:') return null;
  // Cookie name prefixes (RFC 6265bis section 4.1.3), matched case-insensitively as browsers do:
  // `__Secure-` needs Secure; `__Host-` also needs no Domain and Path `/`.
  const lower = name.toLowerCase();
  if ((lower.startsWith('__secure-') || lower.startsWith('__host-')) && !secure) return null;
  if (lower.startsWith('__host-') && (domainSeen || !pathSeen || path !== '/')) return null;
  if (expiresAt !== null && expiresAt <= now) return { remove: { name, path } };
  return { set: { name, value, path, secure, expiresAt } };
}

/** A new jar for `origin`, from the credential's own cookies (path `/`, session lifetime). */
export function seedJar(origin: string, cookies: Readonly<Record<string, string>>): CookieJar {
  return {
    origin,
    cookies: Object.entries(cookies).map(([name, value]) => ({
      name,
      value,
      path: '/',
      secure: false,
      expiresAt: null,
    })),
  };
}

/**
 * Merge the `Set-Cookie` headers of an answer from `url` into the jar; returns the new jar, or null
 * when nothing changed. Answers from another origin change nothing.
 */
export function absorbSetCookies(jar: CookieJar, headers: readonly string[], url: URL, now: number): CookieJar | null {
  if (url.origin !== jar.origin || headers.length === 0) return null;
  let cookies = jar.cookies.filter((cookie) => cookie.expiresAt === null || cookie.expiresAt > now);
  let changed = cookies.length !== jar.cookies.length;
  for (const header of headers) {
    const parsed = parseSetCookie(header, url, now);
    if (!parsed) continue;
    const target = 'set' in parsed ? parsed.set : parsed.remove;
    const before = cookies.length;
    const existing = cookies.find((cookie) => cookie.name === target.name && cookie.path === target.path);
    cookies = cookies.filter((cookie) => !(cookie.name === target.name && cookie.path === target.path));
    if ('set' in parsed) {
      if (JSON.stringify(existing) !== JSON.stringify(parsed.set)) changed = true;
      cookies.push(parsed.set);
    } else if (cookies.length !== before) changed = true;
  }
  if (!changed) return null;
  // Oldest beyond the cap go first.
  return { origin: jar.origin, cookies: cookies.slice(-COOKIE_LIMITS.maxCookies) };
}

/** The `Cookie` header value for a request to `url`, or null when no cookie applies. */
export function cookieHeader(jar: CookieJar, url: URL, now: number): string | null {
  if (url.origin !== jar.origin) return null;
  const applicable = jar.cookies
    .filter(
      (cookie) =>
        (cookie.expiresAt === null || cookie.expiresAt > now) &&
        (!cookie.secure || url.protocol === 'https:') &&
        pathMatches(url.pathname, cookie.path),
    )
    // Longer paths first (RFC 6265 section 5.4).
    .sort((a, b) => b.path.length - a.path.length);
  return applicable.length === 0 ? null : applicable.map((cookie) => `${cookie.name}=${cookie.value}`).join('; ');
}

/** Every cookie value in the jar, for scrubbing answers. */
export function jarSecrets(jar: CookieJar | null): string[] {
  return (jar?.cookies ?? []).map((cookie) => cookie.value.replace(/^"|"$/g, '')).filter((value) => value.length >= 4);
}
