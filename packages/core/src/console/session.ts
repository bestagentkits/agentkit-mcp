import { type CredentialVault, createCredentialVault, parseKeyring } from '../upstream/credential-vault.js';
import { prefillPath } from './prefill.js';

/**
 * The console's browser session. It is stateless, like the rest of the gateway: the person's own
 * access token, a CSRF secret and the session's expiry (plus, after signing in through the
 * authorization server, its refresh token) are sealed with AES-256-GCM under the instance keyring
 * (`DATA_ENCRYPTION_KEYS`) and kept in one HttpOnly, SameSite=Strict cookie. The gateway stores
 * nothing. A session made from a pasted token ends when that token expires; one with a refresh
 * token renews its access token as it lapses. Either ends after
 * {@link CONSOLE_SESSION_MAX_SECONDS} or when the cookie is cleared. Every request the session
 * makes is checked again with the sealed token, exactly as a bearer request would be.
 */
export interface ConsoleSession {
  /** The access token the person signed in with. Never leaves the server once sealed. */
  token: string;
  /** Synchronizer token every state-changing console request must echo in {@link CONSOLE_CSRF_HEADER}. */
  csrf: string;
  subject: string;
  accountLabel?: string;
  clientId: string;
  scopes: string[];
  /**
   * Unix seconds. Without a refresh token: the earlier of the token's expiry and the session cap.
   * With one: the session cap, since the access token is renewed as it lapses.
   */
  expiresAt: number;
  /** Unix seconds. */
  issuedAt: number;
  /** Refresh token from signing in through the authorization server. Never leaves the server once sealed. */
  refreshToken?: string;
  /** Unix seconds: when {@link token} expires; set whenever {@link refreshToken} is. */
  accessExpiresAt?: number;
}

/** Path prefix of every console route. */
export const CONSOLE_PATH = '/console';
/** Header carrying the CSRF token on state-changing console requests. */
export const CONSOLE_CSRF_HEADER = 'x-console-csrf';
/** Longest a console session lives, whatever the token's own expiry: 8 hours. */
export const CONSOLE_SESSION_MAX_SECONDS = 8 * 60 * 60;
/**
 * Longest access token a session accepts. A sealed session must fit one cookie (browsers keep at
 * least 4096 bytes per cookie, name included), and base64 sealing grows the payload by a third.
 */
export const CONSOLE_MAX_TOKEN_LENGTH = 2400;

/** Largest `name=value` of a console cookie; browsers keep at least 4096 bytes per cookie. */
export const CONSOLE_COOKIE_MAX_BYTES = 4096;
/** How long a started sign-in through the authorization server may take: 10 minutes. */
export const CONSOLE_LOGIN_MAX_SECONDS = 10 * 60;

const PURPOSE = 'console.session';
const LOGIN_PURPOSE = 'console.login';
const BINDING_OWNER = 'console';
const FORMAT = 'v1';
const SEPARATOR = '~';
const CSRF_BYTES = 32;

/**
 * The cookie name: `__Host-` (Secure, Path=/, no Domain, so no subdomain can set or shadow it) on an
 * `https` resource; a plain name on a loopback `http` resource, where browsers may refuse Secure.
 */
export function consoleCookieName(resourceUrl: string): string {
  return new URL(resourceUrl).protocol === 'https:' ? '__Host-akmcp_console' : 'akmcp_console';
}

/** `Set-Cookie` for a sealed session, or for clearing it when `value` is null. */
export function consoleCookie(resourceUrl: string, value: string | null, maxAgeSeconds = 0): string {
  const secure = new URL(resourceUrl).protocol === 'https:';
  const attributes = [
    `${consoleCookieName(resourceUrl)}=${value ?? ''}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${value === null ? 0 : Math.max(0, Math.floor(maxAgeSeconds))}`,
  ];
  if (secure) attributes.push('Secure');
  return attributes.join('; ');
}

/**
 * The cookie carrying a started sign-in through the authorization server (PKCE verifier and state).
 * `SameSite=Lax`, unlike the session cookie: the authorization server sends the browser back with a
 * cross-site top-level redirect, on which browsers send Lax cookies but never Strict ones.
 */
export function consoleLoginCookieName(resourceUrl: string): string {
  return new URL(resourceUrl).protocol === 'https:' ? '__Host-akmcp_console_login' : 'akmcp_console_login';
}

/** `Set-Cookie` for a started sign-in, or for clearing it when `value` is null. */
export function consoleLoginCookie(resourceUrl: string, value: string | null): string {
  const attributes = [
    `${consoleLoginCookieName(resourceUrl)}=${value ?? ''}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${value === null ? 0 : CONSOLE_LOGIN_MAX_SECONDS}`,
  ];
  if (new URL(resourceUrl).protocol === 'https:') attributes.push('Secure');
  return attributes.join('; ');
}

/** Whether a sealed value fits one session cookie, name included. */
export function consoleCookieFits(resourceUrl: string, value: string): boolean {
  return consoleCookieName(resourceUrl).length + 1 + value.length <= CONSOLE_COOKIE_MAX_BYTES;
}

/** The session cookie's raw value from a `Cookie` header, or null. */
export function readConsoleCookie(request: Request, resourceUrl: string): string | null {
  return readCookie(request, consoleCookieName(resourceUrl));
}

/** The started sign-in cookie's raw value from a `Cookie` header, or null. */
export function readConsoleLoginCookie(request: Request, resourceUrl: string): string | null {
  return readCookie(request, consoleLoginCookieName(resourceUrl));
}

function readCookie(request: Request, name: string): string | null {
  const header = request.headers.get('cookie');
  if (!header) return null;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    if (part.slice(0, index).trim() === name) return part.slice(index + 1).trim() || null;
  }
  return null;
}

/** A random CSRF token (base64url, 256 bits). */
export function newCsrfToken(): string {
  return base64Url(crypto.getRandomValues(new Uint8Array(CSRF_BYTES)));
}

/** Unpadded base64url of `bytes`. */
export function base64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Constant-time comparison of two strings of possibly different lengths. */
export function timingSafeEqual(a: string, b: string): boolean {
  const left = new TextEncoder().encode(a);
  const right = new TextEncoder().encode(b);
  let diff = left.length ^ right.length;
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i++) diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
  return diff === 0;
}

/** Seals one kind of console value; `open` answers null for anything malformed, forged or expired. */
export interface ConsoleSealer<T extends { expiresAt: number }> {
  seal(value: T): Promise<string>;
  /** The value, or null when it is malformed, forged, sealed for another instance or expired. */
  open(value: string, nowSeconds: number): Promise<T | null>;
}

export type ConsoleSessionSealer = ConsoleSealer<ConsoleSession>;

/** A sign-in through the authorization server, between `/console/login` and `/console/callback`. */
export interface ConsoleLoginState {
  /** The `state` sent to the authorization server; the callback must echo it. */
  state: string;
  /** The PKCE code verifier. */
  verifier: string;
  /** Unix seconds. */
  expiresAt: number;
  /** The console page to open after signing in ({@link consoleReturnPath}); the console's home when unset. */
  returnTo?: string;
}

/** Console paths a sign-in never returns to: they are not pages. */
const NOT_PAGES = ['/console/api/', '/console/assets/', '/console/login', '/console/callback', '/console/session'];

/** A link that fills a form (`prefill.ts`) is longer than a page path; the sign-in cookie holds it. */
const MAX_PREFILL_RETURN = 1800;

/**
 * The console page a sign-in may return to for `value`, else null: an absolute path under `/console/`
 * of unreserved characters and percent escapes only (no fragment, backslash, empty or dot segment, or
 * encoded slash, dot or backslash), so it can never name another origin or leave the console, and
 * never an API, asset or sign-in path. A query is refused, except on the pages whose form a link may
 * fill, where only the known, valid parameters are kept ({@link prefillPath}).
 */
export function consoleReturnPath(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > MAX_PREFILL_RETURN) return null;
  const mark = value.indexOf('?');
  const path = mark < 0 ? value : value.slice(0, mark);
  if (path.length > 512 || !/^\/console\/[A-Za-z0-9._~%/-]+$/.test(path)) return null;
  if (path.includes('//') || /%(?:2e|2f|5c)/i.test(path)) return null;
  if (path.split('/').some((part) => part === '.' || part === '..')) return null;
  if (NOT_PAGES.some((prefix) => path === prefix.replace(/\/$/, '') || path.startsWith(prefix))) return null;
  return mark < 0 ? path : prefillPath(path, value.slice(mark + 1));
}

type Keyring = { keys: string; currentKeyId?: string };

/**
 * Seals values under the instance keyring. The ciphertext is bound to the purpose and to the
 * gateway's resource origin, so it can neither be opened as anything else the keyring seals nor be
 * replayed against another instance sharing the keyring. A key rotation keeps old values readable
 * while their key stays in the ring.
 */
function createSealer<T extends { expiresAt: number }>(
  keyring: Keyring,
  resourceUrl: string,
  purpose: string,
  parse: (value: unknown) => T | null,
): ConsoleSealer<T> {
  const binding = { owner: BINDING_OWNER, connectionId: new URL(resourceUrl).origin };
  let vault: Promise<CredentialVault> | undefined;
  const vaultOf = () => {
    vault ??= parseKeyring(keyring.keys, keyring.currentKeyId).then(createCredentialVault);
    return vault;
  };
  return {
    async seal(value) {
      const envelope = await (await vaultOf()).sealData(value, binding, purpose);
      return [FORMAT, envelope.keyId, envelope.iv, envelope.ciphertext].join(SEPARATOR);
    },
    async open(value, nowSeconds) {
      const parts = value.split(SEPARATOR);
      if (parts.length !== 4 || parts[0] !== FORMAT) return null;
      const [, keyId = '', iv = '', ciphertext = ''] = parts;
      let data: unknown;
      try {
        data = await (await vaultOf()).openData({ keyId, iv, ciphertext }, binding, purpose);
      } catch {
        return null;
      }
      const opened = parse(data);
      if (!opened || opened.expiresAt <= nowSeconds) return null;
      return opened;
    },
  };
}

/** Seals browser sessions (purpose `console.session`). */
export function createConsoleSessionSealer(keyring: Keyring, resourceUrl: string): ConsoleSessionSealer {
  return createSealer(keyring, resourceUrl, PURPOSE, asSession);
}

/** Seals started sign-ins (purpose `console.login`), so neither can be opened as the other. */
export function createConsoleLoginSealer(keyring: Keyring, resourceUrl: string): ConsoleSealer<ConsoleLoginState> {
  return createSealer(keyring, resourceUrl, LOGIN_PURPOSE, asLoginState);
}

function asLoginState(value: unknown): ConsoleLoginState | null {
  if (typeof value !== 'object' || value === null) return null;
  const v = value as Record<string, unknown>;
  if (typeof v.state !== 'string' || v.state.length === 0) return null;
  if (typeof v.verifier !== 'string' || v.verifier.length === 0) return null;
  if (typeof v.expiresAt !== 'number') return null;
  const returnTo = consoleReturnPath(v.returnTo);
  return { state: v.state, verifier: v.verifier, expiresAt: v.expiresAt, ...(returnTo ? { returnTo } : {}) };
}

function asSession(value: unknown): ConsoleSession | null {
  if (typeof value !== 'object' || value === null) return null;
  const v = value as Record<string, unknown>;
  const strings = ['token', 'csrf', 'subject', 'clientId'] as const;
  if (!strings.every((key) => typeof v[key] === 'string' && (v[key] as string).length > 0)) return null;
  if (!Array.isArray(v.scopes) || !v.scopes.every((scope) => typeof scope === 'string')) return null;
  if (typeof v.expiresAt !== 'number' || typeof v.issuedAt !== 'number') return null;
  const session: ConsoleSession = {
    token: v.token as string,
    csrf: v.csrf as string,
    subject: v.subject as string,
    ...(typeof v.accountLabel === 'string' && { accountLabel: v.accountLabel }),
    clientId: v.clientId as string,
    scopes: v.scopes as string[],
    expiresAt: v.expiresAt,
    issuedAt: v.issuedAt,
  };
  if (v.refreshToken !== undefined) {
    if (typeof v.refreshToken !== 'string' || v.refreshToken.length === 0) return null;
    if (typeof v.accessExpiresAt !== 'number') return null;
    session.refreshToken = v.refreshToken;
    session.accessExpiresAt = v.accessExpiresAt;
  }
  return session;
}

/**
 * Where the browser finishes an upstream OAuth authorization with the console session, instead of
 * the owner typing a confirmation code into the management API (see `console/oauth-finish.ts`).
 */
export const OAUTH_FINISH_PATH = `${CONSOLE_PATH}/oauth/finish`;

/**
 * A confirmed upstream OAuth flow waiting for its owner to finish it in this browser. Sealed into
 * an HttpOnly cookie by the callback's confirm step; only the flow's owner, signed in to the
 * console, can redeem it.
 */
export interface OAuthFinishState {
  /** The gateway subject that started the flow. */
  owner: string;
  connectionId: string;
  /** The connection's name, for the page only. */
  connectionName: string;
  /** The one-time confirmation code the management API redeems. Never shown to the browser. */
  code: string;
  /** Unix seconds: when the flow expires. */
  expiresAt: number;
}

const OAUTH_FINISH_PURPOSE = 'console.oauth_finish';

/**
 * The cookie carrying an {@link OAuthFinishState}. `SameSite=Lax`, like the sign-in cookie: the way
 * back from "Sign in with AgentKit" is a cross-site redirect chain.
 */
export function oauthFinishCookieName(resourceUrl: string): string {
  return new URL(resourceUrl).protocol === 'https:' ? '__Host-akmcp_oauth_finish' : 'akmcp_oauth_finish';
}

/** `Set-Cookie` for a pending OAuth finish, or for clearing it when `value` is null. */
export function oauthFinishCookie(resourceUrl: string, value: string | null, maxAgeSeconds = 0): string {
  const attributes = [
    `${oauthFinishCookieName(resourceUrl)}=${value ?? ''}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${value === null ? 0 : Math.max(0, Math.floor(maxAgeSeconds))}`,
  ];
  if (new URL(resourceUrl).protocol === 'https:') attributes.push('Secure');
  return attributes.join('; ');
}

/** The pending OAuth finish cookie's raw value from a `Cookie` header, or null. */
export function readOAuthFinishCookie(request: Request, resourceUrl: string): string | null {
  return readCookie(request, oauthFinishCookieName(resourceUrl));
}

/** Seals pending OAuth finishes (purpose `console.oauth_finish`). */
export function createOAuthFinishSealer(keyring: Keyring, resourceUrl: string): ConsoleSealer<OAuthFinishState> {
  return createSealer(keyring, resourceUrl, OAUTH_FINISH_PURPOSE, asOAuthFinishState);
}

function asOAuthFinishState(value: unknown): OAuthFinishState | null {
  if (typeof value !== 'object' || value === null) return null;
  const v = value as Record<string, unknown>;
  const strings = ['owner', 'connectionId', 'code'] as const;
  if (!strings.every((key) => typeof v[key] === 'string' && (v[key] as string).length > 0)) return null;
  if (typeof v.connectionName !== 'string' || typeof v.expiresAt !== 'number') return null;
  return {
    owner: v.owner as string,
    connectionId: v.connectionId as string,
    connectionName: v.connectionName,
    code: v.code as string,
    expiresAt: v.expiresAt,
  };
}
