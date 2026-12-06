import type { CredentialVault } from '../upstream/credential-vault.js';

/**
 * Where a log search stopped and the query it belongs to. The query travels inside the cursor, so a
 * next page always reads the same window and filters as the first.
 */
export interface LogCursor {
  at: number;
  id: string;
  query: CursorQuery;
}

/** The normalized query a cursor is bound to; absent filters are null. */
export interface CursorQuery {
  since: number;
  /** The window end the first page read (its `until`, clamped to that moment's now). */
  until: number;
  /** The `until` the first page was sent, or null when it named none; a later page must match it. */
  requestedUntil: number | null;
  action: string | null;
  outcome: string | null;
  target: string | null;
  connectionId: string | null;
}

/** Seals and opens cursors for one owner. `open` returns null for anything it did not seal for them. */
export interface CursorCodec {
  seal(owner: string, cursor: LogCursor): Promise<string>;
  open(owner: string, token: string): Promise<LogCursor | null>;
}

/** Longest cursor accepted; a sealed cursor is far shorter. */
export const MAX_CURSOR_LENGTH = 2048;

const PURPOSE = 'observability.cursor';
/** The binding's second half: cursors are bound to the owner and to this fixed label. */
const BINDING_LABEL = 'observability';

function toBase64Url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(token: string): string | null {
  if (!/^[A-Za-z0-9_-]+$/.test(token)) return null;
  try {
    const binary = atob(token.replace(/-/g, '+').replace(/_/g, '/'));
    return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
  } catch {
    return null;
  }
}

const nullableString = (value: unknown): value is string | null => value === null || typeof value === 'string';

function isCursor(value: unknown): value is LogCursor {
  if (value === null || typeof value !== 'object') return false;
  const { at, id, query } = value as Partial<LogCursor>;
  if (!Number.isSafeInteger(at) || typeof id !== 'string' || query === null || typeof query !== 'object') return false;
  const q = query as Partial<CursorQuery>;
  return (
    Number.isSafeInteger(q.since) &&
    Number.isSafeInteger(q.until) &&
    (q.requestedUntil === null || Number.isSafeInteger(q.requestedUntil)) &&
    nullableString(q.action) &&
    nullableString(q.outcome) &&
    nullableString(q.target) &&
    nullableString(q.connectionId)
  );
}

/**
 * Cursors sealed with the gateway keyring (AES-256-GCM through {@link CredentialVault.sealData}),
 * bound to the owner and a fixed purpose: opaque to the caller, and any change to one, or one sealed
 * for another owner, fails authentication and is refused. Every page still filters by the owner, so
 * even a cursor that opened could never read another owner's rows.
 */
export function sealedCursorCodec(vault: CredentialVault): CursorCodec {
  return {
    async seal(owner, cursor) {
      const envelope = await vault.sealData(cursor, { owner, connectionId: BINDING_LABEL }, PURPOSE);
      return toBase64Url(JSON.stringify([envelope.keyId, envelope.iv, envelope.ciphertext]));
    },
    async open(owner, token) {
      if (token.length === 0 || token.length > MAX_CURSOR_LENGTH) return null;
      const json = fromBase64Url(token);
      if (json === null) return null;
      let parts: unknown;
      try {
        parts = JSON.parse(json);
      } catch {
        return null;
      }
      if (!Array.isArray(parts) || parts.length !== 3 || !parts.every((part) => typeof part === 'string')) return null;
      const [keyId, iv, ciphertext] = parts as [string, string, string];
      try {
        const opened = await vault.openData({ keyId, iv, ciphertext }, { owner, connectionId: BINDING_LABEL }, PURPOSE);
        return isCursor(opened) ? opened : null;
      } catch {
        return null;
      }
    },
  };
}
