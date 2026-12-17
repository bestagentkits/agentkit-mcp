import { UpstreamError } from '../../upstream/upstream-error.js';
import {
  type AuthorizerDeps,
  obtainFailure,
  pausedError,
  type RequestAuthorizer,
  singleFlight,
} from './authorizer-contract.js';
import { absorbSetCookies, type CookieJar, cookieHeader, jarSecrets, seedJar } from './cookie-jar.js';
import type { CookieCredential, LoginCredential } from './credential.js';
import type { SessionKey } from './session-store.js';

/**
 * Dynamic login and session cookies (ADR 0044).
 *
 * A login credential declares one login request under the environment's base URL, its fields
 * filled from the credential's sealed values, and where the session is in the answer (a JSON
 * pointer, a header, or the cookies it sets). The session is sealed and reused until it expires
 * (its declared lifetime, or the answer's own `expires_in` when shorter). A call logs in at most
 * twice: once when no live session is stored and once more after the API refuses the session
 * (HTTP 401). A refused login, and a fresh session the API refuses at once, are counted until the
 * API accepts a session; after three in a row further logins pause, doubling up to 15 minutes, so a
 * wrong password or a session the API never accepts is never hammered. Concurrent calls in one
 * isolate share one login request.
 *
 * A cookie credential seeds the jar with its own cookies; the API's `Set-Cookie` answers update it.
 */

/** Most logins one call makes: the first, and one after the API refused the session. */
export const MAX_LOGINS_PER_CALL = 2;
const MAX_TOKEN_CHARS = 8192;

export function setCookiesOf(response: Response): string[] {
  const headers = response.headers as Headers & { getSetCookie?: () => string[] };
  if (typeof headers.getSetCookie === 'function') return headers.getSetCookie();
  const single = response.headers.get('set-cookie');
  return single ? [single] : [];
}

/** The value at an RFC 6901 pointer, or undefined. */
function pointerValue(document: unknown, pointer: string): unknown {
  let current = document;
  for (const raw of pointer.slice(1).split('/')) {
    const part = raw.replace(/~1/g, '/').replace(/~0/g, '~');
    if (current === null || typeof current !== 'object') return undefined;
    current = Array.isArray(current) ? current[Number(part)] : (current as Record<string, unknown>)[part];
  }
  return current;
}

/** The login URL: the declared path under the environment's base URL, never another origin or prefix. */
function loginUrl(baseUrl: string, path: string): URL {
  const base = new URL(baseUrl);
  const prefix = base.pathname.replace(/\/+$/, '');
  const url = new URL(`${base.origin}${prefix}${path}`);
  if (url.origin !== base.origin || !url.pathname.startsWith(`${prefix}/`)) {
    throw new UpstreamError('blocked_destination', 'The login path would leave the environment base URL');
  }
  return url;
}

function loginBody(credential: LoginCredential): string {
  const filled: Record<string, string> = {};
  for (const [name, template] of Object.entries(credential.request.fields)) {
    filled[name] = template.replace(/\{\{([^{}]*)\}\}/g, (_match, value: string) => credential.values[value] ?? '');
  }
  return credential.request.format === 'json' ? JSON.stringify(filled) : new URLSearchParams(filled).toString();
}

type LoginSession =
  | { token: string; jar: null; expiresAt: number }
  | { token: null; jar: CookieJar; expiresAt: number };

export function loginAuthorizer(credential: LoginCredential, deps: AuthorizerDeps): RequestAuthorizer {
  const usesCookies = credential.session.from === 'cookie';
  const key: SessionKey = { ...deps.key, kind: usesCookies ? 'cookies' : 'login' };
  const origin = new URL(deps.baseUrl).origin;
  let token: string | null = null;
  let jar: CookieJar | null = null;
  let expiresAt: number | null = null;
  let logins = 0;
  let retried = false;
  // Failures recorded for this session, and whether the session was obtained by this call: an API
  // that refuses a session it just issued counts as a failure, so repeated refusals pause.
  let failures = 0;
  let fresh = false;

  /** One login request; a refusal is recorded (and may pause) before it is thrown. */
  async function login(previous: number): Promise<LoginSession> {
    const url = loginUrl(deps.baseUrl, credential.request.path);
    let response: Response;
    let text: string;
    try {
      response = await deps.fetch(url.href, {
        method: credential.request.method,
        headers: {
          'content-type':
            credential.request.format === 'json' ? 'application/json' : 'application/x-www-form-urlencoded',
          accept: 'application/json, */*;q=0.1',
        },
        body: loginBody(credential),
        signal: deps.signal,
      });
      text = await response.text();
    } catch (error) {
      throw obtainFailure(error, 'login request');
    }
    const refuse = async (message: string): Promise<never> => {
      await deps.sessions.noteFailure(key, previous);
      throw new UpstreamError('auth_required', message);
    };
    if (response.status < 200 || response.status >= 300) {
      return refuse(`The login request was refused (HTTP ${response.status}); check the stored login credential`);
    }
    let lifetime = credential.ttlSeconds;
    let parsed: unknown;
    if (credential.session.from === 'json' || credential.expiresInPointer) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = undefined;
      }
    }
    if (credential.expiresInPointer) {
      const seconds = Number(pointerValue(parsed, credential.expiresInPointer));
      if (Number.isFinite(seconds) && seconds > 0) lifetime = Math.min(lifetime, Math.floor(seconds));
    }
    const now = deps.now();
    const until = now + lifetime * 1000;
    if (usesCookies) {
      const next = absorbSetCookies(seedJar(origin, {}), setCookiesOf(response), url, now);
      if (!next || next.cookies.length === 0) return refuse('The login answer set no session cookie');
      await deps.sessions.write(key, next, until);
      return { token: null, jar: next, expiresAt: until };
    }
    const raw =
      credential.session.from === 'json'
        ? pointerValue(parsed, credential.session.pointer)
        : response.headers.get((credential.session as { name: string }).name);
    const value = typeof raw === 'number' ? String(raw) : raw;
    if (
      typeof value !== 'string' ||
      value.length === 0 ||
      value.length > MAX_TOKEN_CHARS ||
      !/^[\x21-\x7e]+$/.test(value)
    ) {
      return refuse('The login answer carried no usable session token where the credential says');
    }
    await deps.sessions.write(key, { token: value }, until);
    return { token: value, jar: null, expiresAt: until };
  }

  async function obtain(): Promise<void> {
    const stored = await deps.sessions.read<{ token?: string } & Partial<CookieJar>>(key);
    const now = deps.now();
    failures = stored.failures;
    fresh = false;
    if (stored.value && stored.expiresAt !== null && stored.expiresAt > now) {
      expiresAt = stored.expiresAt;
      if (usesCookies && Array.isArray(stored.value.cookies)) {
        jar = stored.value as CookieJar;
        deps.secrets.push(...jarSecrets(jar));
        return;
      }
      if (!usesCookies && typeof stored.value.token === 'string') {
        token = stored.value.token;
        deps.secrets.push(token);
        return;
      }
    }
    if (stored.retryAfter !== null && stored.retryAfter > now) throw pausedError('Login', stored.retryAfter, now);
    if (logins >= MAX_LOGINS_PER_CALL) {
      throw new UpstreamError(
        'auth_required',
        'The API refused the new login session; check the stored login credential',
      );
    }
    logins += 1;
    const session = await singleFlight(key, () => login(stored.failures));
    expiresAt = session.expiresAt;
    token = session.token;
    jar = session.jar;
    deps.secrets.push(...(session.token !== null ? [session.token] : jarSecrets(session.jar)));
    fresh = true;
  }

  return {
    async authorize(request) {
      if (usesCookies) {
        if (!jar) await obtain();
        const header = jar ? cookieHeader(jar, request.url, deps.now()) : null;
        if (header) request.headers.set('cookie', header);
        return;
      }
      if (!token) await obtain();
      request.headers.set(credential.apply.header, `${credential.apply.prefix}${token}`);
    },
    async absorb(response, url) {
      if (response.status !== 401 && failures > 0) {
        failures = 0;
        await deps.sessions.clearFailures(key);
      }
      if (!usesCookies || !jar) return;
      const next = absorbSetCookies(jar, setCookiesOf(response), url, deps.now());
      if (!next) return;
      jar = next;
      deps.secrets.push(...jarSecrets(jar));
      await deps.sessions.write(key, jar, expiresAt);
    },
    async refused() {
      token = null;
      jar = null;
      if (fresh) {
        // A session issued for this call and refused at once: the next one would likely be refused too.
        await deps.sessions.noteFailure(key, failures);
        failures += 1;
      } else {
        await deps.sessions.forget(key);
      }
      fresh = false;
      if (retried) return false;
      retried = true;
      return true;
    },
  };
}

export function cookieAuthorizer(credential: CookieCredential, deps: AuthorizerDeps): RequestAuthorizer {
  const key: SessionKey = { ...deps.key, kind: 'cookies' };
  const origin = new URL(deps.baseUrl).origin;
  let jar: CookieJar | null = null;

  return {
    async authorize(request) {
      if (!jar) {
        const stored = await deps.sessions.read<CookieJar>(key);
        jar =
          stored.value && Array.isArray(stored.value.cookies) && stored.value.origin === origin
            ? stored.value
            : seedJar(origin, credential.cookies);
        deps.secrets.push(...jarSecrets(jar));
      }
      const header = cookieHeader(jar, request.url, deps.now());
      if (header) request.headers.set('cookie', header);
    },
    async absorb(response, url) {
      if (!jar) return;
      const next = absorbSetCookies(jar, setCookiesOf(response), url, deps.now());
      if (!next) return;
      jar = next;
      deps.secrets.push(...jarSecrets(jar));
      await deps.sessions.write(key, jar, null);
    },
    // Stored cookies cannot be renewed by the gateway: a person sets new ones.
    async refused() {
      return false;
    },
  };
}
