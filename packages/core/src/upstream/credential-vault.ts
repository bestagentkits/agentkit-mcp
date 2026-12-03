import { CredentialError, parseCredential, type UpstreamCredential } from './credential.js';

/**
 * AES-256-GCM envelope encryption for upstream credentials, Web Crypto only. Keys come from a
 * keyring (`DATA_ENCRYPTION_KEYS`: JSON `{ keyId: base64 32-byte key }`) plus the id of the key new
 * ciphertexts use. Old keys stay in the ring to decrypt rows written before a rotation.
 */
export interface Keyring {
  currentKeyId: string;
  keys: ReadonlyMap<string, CryptoKey>;
}

/** Ciphertext as stored in `upstream_credentials`: base64 IV and ciphertext plus the key id. */
export interface EncryptedCredential {
  keyId: string;
  iv: string;
  ciphertext: string;
}

/** What the ciphertext is bound to. Decrypting with any other owner or connection fails. */
export interface CredentialBinding {
  owner: string;
  connectionId: string;
}

export interface CredentialVault {
  encrypt(credential: UpstreamCredential, binding: CredentialBinding): Promise<EncryptedCredential>;
  decrypt(envelope: EncryptedCredential, binding: CredentialBinding): Promise<UpstreamCredential>;
  /** True when the envelope was written with a key other than the current one. */
  needsRotation(envelope: EncryptedCredential): boolean;
}

const KEY_ID = /^[A-Za-z0-9_.-]{1,64}$/;
const IV_BYTES = 12;
const KEY_BYTES = 32;
const AAD_CONTEXT = 'agentkit-mcp/upstream-credential/v1';

const keyringError = (message: string) => new CredentialError('invalid_keyring', message);

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromBase64(value: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(value) || value.length % 4 !== 0) return null;
  try {
    return Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
}

/**
 * Parse and import a keyring. Accepts the JSON string from the environment or an already parsed
 * object. `currentKeyId` may be omitted only when the ring holds exactly one key. Errors name the
 * offending key id at most, never key material.
 */
export async function parseKeyring(raw: unknown, currentKeyId?: string): Promise<Keyring> {
  let value = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch {
      throw keyringError('encryption keyring is not valid JSON');
    }
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw keyringError('encryption keyring must be a JSON object of keyId to base64 key');
  }
  const entries = Object.entries(value);
  if (entries.length === 0) throw keyringError('encryption keyring holds no keys');
  const keys = new Map<string, CryptoKey>();
  for (const [id, encoded] of entries) {
    if (!KEY_ID.test(id)) throw keyringError('encryption key ids must match [A-Za-z0-9_.-]{1,64}');
    const bytes = typeof encoded === 'string' ? fromBase64(encoded) : null;
    if (!bytes || bytes.length !== KEY_BYTES) {
      throw keyringError(`encryption key "${id}" must be base64 encoding exactly ${KEY_BYTES} bytes`);
    }
    keys.set(id, await crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt']));
  }
  const current = currentKeyId ?? (keys.size === 1 ? entries[0]?.[0] : undefined);
  if (!current) throw keyringError('the current encryption key id is required when the keyring holds several keys');
  if (!keys.has(current)) throw keyringError(`the current encryption key id "${current}" is not in the keyring`);
  return { currentKeyId: current, keys };
}

function additionalData({ owner, connectionId }: CredentialBinding): Uint8Array<ArrayBuffer> {
  if (!owner || !connectionId) throw new CredentialError('invalid_credential', 'owner and connection id are required');
  return new TextEncoder().encode(JSON.stringify([AAD_CONTEXT, owner, connectionId]));
}

export function createCredentialVault(keyring: Keyring): CredentialVault {
  return {
    async encrypt(credential, binding) {
      const plaintext = new TextEncoder().encode(JSON.stringify(parseCredential(credential)));
      const key = keyring.keys.get(keyring.currentKeyId);
      if (!key) throw new CredentialError('unknown_key', 'the current encryption key is missing');
      const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
      const sealed = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: additionalData(binding) },
        key,
        plaintext,
      );
      return { keyId: keyring.currentKeyId, iv: toBase64(iv), ciphertext: toBase64(new Uint8Array(sealed)) };
    },

    async decrypt(envelope, binding) {
      const key = keyring.keys.get(envelope.keyId);
      if (!key) throw new CredentialError('unknown_key', `encryption key "${envelope.keyId}" is not in the keyring`);
      const iv = fromBase64(envelope.iv);
      const ciphertext = fromBase64(envelope.ciphertext);
      if (!iv || iv.length !== IV_BYTES || !ciphertext) {
        throw new CredentialError('decrypt_failed', 'stored credential is malformed');
      }
      let plaintext: ArrayBuffer;
      try {
        plaintext = await crypto.subtle.decrypt(
          { name: 'AES-GCM', iv, additionalData: additionalData(binding) },
          key,
          ciphertext,
        );
      } catch {
        throw new CredentialError('decrypt_failed', 'stored credential failed authentication');
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(new TextDecoder().decode(plaintext));
      } catch {
        throw new CredentialError('decrypt_failed', 'stored credential is not valid JSON');
      }
      return parseCredential(parsed);
    },

    needsRotation: (envelope) => envelope.keyId !== keyring.currentKeyId,
  };
}
