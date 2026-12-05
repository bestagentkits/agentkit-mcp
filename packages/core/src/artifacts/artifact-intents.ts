import type { CredentialVault, EncryptedCredential } from '../upstream/credential-vault.js';

/**
 * Transfer intents: short-lived, AEAD-sealed tokens that authorize one upload or download of one
 * artifact. Sealed with the gateway keyring (AES-256-GCM, bound to a fixed context and the
 * `artifact.intent` purpose), so a token cannot be forged, altered, replayed as another sealed value,
 * or opened by a deployment with a different keyring. The payload names the action, the artifact,
 * the principal (owner, client, grant), the audience (this instance's origin) and the expiry; the
 * receiving route re-checks all of them against the stored row on every use.
 *
 * Tokens travel in the `Artifact-Intent` request header, never in a URL, so request logs and
 * browser history never hold one. Nothing logs or audits a token.
 */

export type IntentAction = 'upload' | 'download';

export interface ArtifactIntent {
  v: 1;
  action: IntentAction;
  artifactId: string;
  owner: string;
  clientId: string;
  grantId: string | null;
  /** The origin of the instance that issued it. */
  aud: string;
  /** Unix milliseconds. */
  exp: number;
}

/** The header that carries an intent. */
export const INTENT_HEADER = 'Artifact-Intent';
/** Lifetime of an upload intent, and of the pending artifact it creates. */
export const UPLOAD_INTENT_TTL_MS = 15 * 60 * 1000;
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
    v.v === 1 &&
    (v.action === 'upload' || v.action === 'download') &&
    typeof v.artifactId === 'string' &&
    typeof v.owner === 'string' &&
    typeof v.clientId === 'string' &&
    (v.grantId === null || typeof v.grantId === 'string') &&
    typeof v.aud === 'string' &&
    typeof v.exp === 'number' &&
    Number.isFinite(v.exp)
  );
}
