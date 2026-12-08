import type { CredentialVault, EncryptedCredential } from '../upstream/credential-vault.js';
import type { ArtifactPrincipal } from './artifact-store.js';

/**
 * Transfer intents: short-lived, AEAD-sealed tokens that authorize one upload or download of one
 * artifact. Sealed with the gateway keyring (AES-256-GCM, bound to a fixed context and the
 * `artifact.intent` purpose), so a token cannot be forged, altered, replayed as another sealed value,
 * or opened by a deployment with a different keyring. The payload names the action, the artifact,
 * the principal, the audience (this instance's origin), the expiry and a random nonce; the receiving
 * route re-checks all of them against the stored row on every use.
 *
 * The principal (owner, client, grant) is bound as a SHA-256 digest of the three values rather than
 * the values themselves: token claims have no length limit, and a digest keeps every intent the same
 * size, so a long subject never pushes a token past the length checks. The receiving route computes
 * the digest of the row's principal and requires it to equal the intent's.
 *
 * Tokens travel in the `Artifact-Intent` request header, never in a URL, so request logs and
 * browser history never hold one. Nothing logs or audits a token.
 */

export type IntentAction = 'upload' | 'download';

export interface ArtifactIntent {
  v: 2;
  action: IntentAction;
  artifactId: string;
  /** {@link principalDigest} of the artifact's owner, client and grant. */
  principal: string;
  /** The origin of the instance that issued it. */
  aud: string;
  /** Unix milliseconds. */
  exp: number;
  /** 16 random bytes, base64url: tells two intents for the same artifact apart. */
  nonce: string;
}

const toBase64Url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

/**
 * A fixed-size binding of a principal: base64url SHA-256 of the JSON array `[owner, clientId,
 * grantId]`. JSON keeps the encoding unambiguous, so two different principals never share an input.
 */
export async function principalDigest(principal: ArtifactPrincipal): Promise<string> {
  const input = new TextEncoder().encode(JSON.stringify([principal.owner, principal.clientId, principal.grantId]));
  return toBase64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', input)));
}

/** A new intent nonce. */
export function intentNonce(): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(16)));
}

/** The header that carries an intent. */
export const INTENT_HEADER = 'Artifact-Intent';
/** Lifetime of an upload intent, and of the pending artifact it creates. */
export const UPLOAD_INTENT_TTL_MS = 15 * 60 * 1000;
/**
 * How long an uploaded, not yet finalized artifact stays reserved after its upload completes, at
 * least: an upload that finishes near the end of its intent can still be finalized.
 */
export const FINALIZE_WINDOW_MS = 15 * 60 * 1000;
/** Lifetime of a download intent; it may be used for several GETs within it. */
export const DOWNLOAD_INTENT_TTL_MS = 5 * 60 * 1000;
/** Longest token accepted, checked before any decoding. */
export const MAX_INTENT_LENGTH = 2048;

const BINDING = { owner: 'agentkit-mcp', connectionId: 'artifact-intent' } as const;
const PURPOSE = 'artifact.intent';
const TOKEN = /^([A-Za-z0-9_.-]{1,64})~([A-Za-z0-9_-]{16})~([A-Za-z0-9_-]{16,1900})$/;

const toUrl = (base64: string) => base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
function fromUrl(base64url: string): string {
  const padded = base64url.replace(/-/g, '+').replace(/_/g, '/');
  return padded + '='.repeat((4 - (padded.length % 4)) % 4);
}

export async function sealIntent(vault: CredentialVault, intent: ArtifactIntent): Promise<string> {
  const sealed = await vault.sealData(intent, BINDING, PURPOSE);
  return `${sealed.keyId}~${toUrl(sealed.iv)}~${toUrl(sealed.ciphertext)}`;
}

/**
 * The intent a token carries when it is authentic, unexpired and for `expected`; null otherwise,
 * whatever the reason, so a caller learns nothing about why a token failed.
 */
export async function openIntent(
  vault: CredentialVault,
  token: string | null | undefined,
  expected: { action: IntentAction; artifactId: string; aud: string; now: number },
): Promise<ArtifactIntent | null> {
  if (!token || token.length > MAX_INTENT_LENGTH) return null;
  const match = TOKEN.exec(token);
  if (!match) return null;
  const [, keyId, iv, ciphertext] = match as unknown as [string, string, string, string];
  const envelope: EncryptedCredential = { keyId, iv: fromUrl(iv), ciphertext: fromUrl(ciphertext) };
  let opened: unknown;
  try {
    opened = await vault.openData(envelope, BINDING, PURPOSE);
  } catch {
    return null;
  }
  if (!isIntent(opened)) return null;
  if (opened.action !== expected.action || opened.artifactId !== expected.artifactId) return null;
  if (opened.aud !== expected.aud || opened.exp <= expected.now) return null;
  return opened;
}

function isIntent(value: unknown): value is ArtifactIntent {
  if (value === null || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    v.v === 2 &&
    (v.action === 'upload' || v.action === 'download') &&
    typeof v.artifactId === 'string' &&
    typeof v.principal === 'string' &&
    typeof v.aud === 'string' &&
    typeof v.exp === 'number' &&
    Number.isFinite(v.exp) &&
    typeof v.nonce === 'string'
  );
}
