import { type CredentialVault, createCredentialVault, parseKeyring } from '../upstream/credential-vault.js';

/**
 * The console's browser session. It is stateless, like the rest of the gateway: the person's own
 * access token, a CSRF secret and the session's expiry are sealed with AES-256-GCM under the
 * instance keyring (`DATA_ENCRYPTION_KEYS`) and kept in one HttpOnly, SameSite=Strict cookie. The
 * gateway stores nothing; the session ends when the token expires, after
 * {@link CONSOLE_SESSION_MAX_SECONDS}, or when the cookie is cleared. Every request the session
 * makes is checked again with the sealed token, exactly as a bearer request would be.
 */
export interface ConsoleSession {
  /** The access token the person signed in with. Never leaves the server once sealed. */
  token: string;
  /** Synchronizer token every state-changing console request must echo in {@link CONSOLE_CSRF_HEADER}. */
  csrf: string;
  subject: string;
  clientId: string;
  scopes: string[];
  /** Unix seconds: the earlier of the token's expiry and the session cap. */
  expiresAt: number;
  /** Unix seconds. */
  issuedAt: number;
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

const PURPOSE = 'console.session';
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

/** The session cookie's raw value from a `Cookie` header, or null. */
export function readConsoleCookie(request: Request, resourceUrl: string): string | null {
  const header = request.headers.get('cookie');
  if (!header) return null;
  const name = consoleCookieName(resourceUrl);
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    if (part.slice(0, index).trim() === name) return part.slice(index + 1).trim() || null;
  }
  return null;
}

/** A random CSRF token (base64url, 256 bits). */
export function newCsrfToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(CSRF_BYTES));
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

export interface ConsoleSessionSealer {
  seal(session: ConsoleSession): Promise<string>;
  /** The session, or null when the value is malformed, forged, sealed for another instance or expired. */
  open(value: string, nowSeconds: number): Promise<ConsoleSession | null>;
}

/**
 * Seals sessions under the instance keyring. The ciphertext is bound to the purpose and to the
 * gateway's resource origin, so it can neither be opened as anything else the keyring seals nor be
 * replayed against another instance sharing the keyring. A key rotation keeps old sessions readable
 * while their key stays in the ring.
 */
export function createConsoleSessionSealer(
  keyring: { keys: string; currentKeyId?: string },
  resourceUrl: string,
): ConsoleSessionSealer {
  const binding = { owner: BINDING_OWNER, connectionId: new URL(resourceUrl).origin };
  let vault: Promise<CredentialVault> | undefined;
  const vaultOf = () => {
    vault ??= parseKeyring(keyring.keys, keyring.currentKeyId).then(createCredentialVault);
    return vault;
  };
  return {
    async seal(session) {
      const envelope = await (await vaultOf()).sealData(session, binding, PURPOSE);
      return [FORMAT, envelope.keyId, envelope.iv, envelope.ciphertext].join(SEPARATOR);
    },
    async open(value, nowSeconds) {
      const parts = value.split(SEPARATOR);
      if (parts.length !== 4 || parts[0] !== FORMAT) return null;
      const [, keyId = '', iv = '', ciphertext = ''] = parts;
      let data: unknown;
      try {
        data = await (await vaultOf()).openData({ keyId, iv, ciphertext }, binding, PURPOSE);
      } catch {
        return null;
      }
      const session = asSession(data);
      if (!session || session.expiresAt <= nowSeconds) return null;
      return session;
    },
  };
}

function asSession(value: unknown): ConsoleSession | null {
  if (typeof value !== 'object' || value === null) return null;
  const v = value as Record<string, unknown>;
  const strings = ['token', 'csrf', 'subject', 'clientId'] as const;
  if (!strings.every((key) => typeof v[key] === 'string' && (v[key] as string).length > 0)) return null;
  if (!Array.isArray(v.scopes) || !v.scopes.every((scope) => typeof scope === 'string')) return null;
  if (typeof v.expiresAt !== 'number' || typeof v.issuedAt !== 'number') return null;
  return {
    token: v.token as string,
    csrf: v.csrf as string,
    subject: v.subject as string,
    clientId: v.clientId as string,
    scopes: v.scopes as string[],
    expiresAt: v.expiresAt,
    issuedAt: v.issuedAt,
  };
}
