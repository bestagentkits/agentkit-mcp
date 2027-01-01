import { describe, expect, it } from 'vitest';
import { credentialSecrets } from '../../src/upstream/credential.js';
import {
  CredentialError,
  createCredentialVault,
  describeCredential,
  parseCredential,
  parseKeyring,
  type UpstreamCredential,
} from '../../src/upstream/index.js';

/** Synthetic random keys, generated per run; never real key material. */
function randomKey(): string {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
}

const SECRET = 'synthetic-secret-value-123';
const credential: UpstreamCredential = { type: 'api_key', headers: { Authorization: `Bearer ${SECRET}` } };
const binding = { owner: 'user-a', connectionId: 'conn-1' };

async function expectCode(promise: Promise<unknown>, code: string) {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(CredentialError);
  expect((error as CredentialError).code).toBe(code);
  expect((error as Error).message).not.toContain(SECRET);
}

describe('parseKeyring', () => {
  it('accepts a JSON keyring and defaults the current id when there is one key', async () => {
    const ring = await parseKeyring(JSON.stringify({ k1: randomKey() }));
    expect(ring.currentKeyId).toBe('k1');
  });

  it('rejects malformed rings without echoing key material', async () => {
    const shortKey = btoa('too-short-key-material');
    await expectCode(parseKeyring('{not json'), 'invalid_keyring');
    await expectCode(parseKeyring('{}'), 'invalid_keyring');
    await expectCode(parseKeyring({ k1: randomKey(), k2: randomKey() }), 'invalid_keyring');
    await expectCode(parseKeyring({ k1: randomKey() }, 'missing'), 'invalid_keyring');
    await expectCode(parseKeyring({ 'bad id!': randomKey() }), 'invalid_keyring');
    const error = await parseKeyring({ k1: shortKey }).catch((e: Error) => e);
    expect((error as Error).message).not.toContain(shortKey);
  });
});

describe('credential vault', () => {
  it('round-trips with a fresh 12-byte IV per encryption and no plaintext in the envelope', async () => {
    const vault = createCredentialVault(await parseKeyring({ k1: randomKey() }));
    const a = await vault.encrypt(credential, binding);
    const b = await vault.encrypt(credential, binding);
    expect(a.iv).not.toBe(b.iv);
    expect(atob(a.iv)).toHaveLength(12);
    expect(JSON.stringify(a)).not.toContain(SECRET);
    expect(await vault.decrypt(a, binding)).toEqual(credential);
  });

  it('fails to decrypt for another owner or connection (AAD binding)', async () => {
    const vault = createCredentialVault(await parseKeyring({ k1: randomKey() }));
    const sealed = await vault.encrypt(credential, binding);
    await expectCode(vault.decrypt(sealed, { ...binding, owner: 'user-b' }), 'decrypt_failed');
    await expectCode(vault.decrypt(sealed, { ...binding, connectionId: 'conn-2' }), 'decrypt_failed');
  });

  it('detects ciphertext and IV tampering', async () => {
    const vault = createCredentialVault(await parseKeyring({ k1: randomKey() }));
    const sealed = await vault.encrypt(credential, binding);
    const bytes = Uint8Array.from(atob(sealed.ciphertext), (c) => c.charCodeAt(0));
    bytes[0] = (bytes[0] ?? 0) ^ 1;
    const tampered = btoa(String.fromCharCode(...bytes));
    await expectCode(vault.decrypt({ ...sealed, ciphertext: tampered }, binding), 'decrypt_failed');
    await expectCode(vault.decrypt({ ...sealed, iv: btoa('short') }, binding), 'decrypt_failed');
  });

  it('rotates: old ciphertext decrypts with its key id, new ciphertext uses the current key', async () => {
    const k1 = randomKey();
    const oldVault = createCredentialVault(await parseKeyring({ k1 }));
    const old = await oldVault.encrypt(credential, binding);
    const newVault = createCredentialVault(await parseKeyring({ k1, k2: randomKey() }, 'k2'));
    expect(newVault.needsRotation(old)).toBe(true);
    expect(await newVault.decrypt(old, binding)).toEqual(credential);
    const rotated = await newVault.encrypt(await newVault.decrypt(old, binding), binding);
    expect(rotated.keyId).toBe('k2');
    expect(newVault.needsRotation(rotated)).toBe(false);
    await expectCode(oldVault.decrypt(rotated, binding), 'unknown_key');
  });
});

describe('credential validation', () => {
  const bad =
    (headers: Record<string, unknown>, type = 'headers') =>
    () =>
      parseCredential({ type, headers });

  it('accepts api_key, headers and none', () => {
    expect(parseCredential({ type: 'none' })).toEqual({ type: 'none' });
    expect(parseCredential({ type: 'headers', headers: { 'X-A': '1', 'X-B': '2' } }).headers).toEqual({
      'X-A': '1',
      'X-B': '2',
    });
  });

  it('rejects forbidden, reserved, malformed and duplicate header names', () => {
    for (const name of ['Host', 'content-length', 'Cookie', 'Connection', 'Transfer-Encoding', 'Upgrade']) {
      expect(bad({ [name]: 'v' })).toThrow(CredentialError);
    }
    expect(bad({ 'Mcp-Session-Id': 'v' })).toThrow(/Mcp-\*/);
    expect(bad({ 'bad name': 'v' })).toThrow(/invalid name/);
    expect(bad({ 'X-A': 'v', 'x-a': 'w' })).toThrow(/duplicates/);
  });

  it('rejects bad values and enforces caps without echoing values', () => {
    expect(bad({ 'X-A': `a\r\nInjected: ${SECRET}` })).toThrow(/invalid or oversized/);
    expect(bad({ 'X-A': ' ' })).toThrow(/non-empty/);
    expect(bad({ 'X-A': 'v'.repeat(5000) })).toThrow(/oversized/);
    const many = Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`X-H${i}`, 'v']));
    expect(bad(many)).toThrow(/at most 16/);
    const large = Object.fromEntries(Array.from({ length: 3 }, (_, i) => [`X-H${i}`, 'v'.repeat(4000)]));
    expect(bad(large)).toThrow(/in total/);
    expect(bad({ 'X-A': '1', 'X-B': '2' }, 'api_key')).toThrow(/exactly one/);
    expect(bad({}, 'api_key')).toThrow(/at least one/);
    expect(() => parseCredential({ type: 'oauth' })).toThrow(/oauth\/start/);
    const trailingNewline = bad({ 'X-A': `${SECRET}\n` });
    expect(trailingNewline).toThrow(/invalid or oversized/);
    expect(trailingNewline).not.toThrow(SECRET);
  });

  it('describes a credential by header names only', () => {
    const described = describeCredential(credential);
    expect(described).toEqual({ type: 'api_key', headerNames: ['Authorization'] });
    expect(JSON.stringify(described)).not.toContain(SECRET);
  });
});

it('keeps internal database bindings out of user credentials and scrubs source secrets', () => {
  const password = `${crypto.randomUUID()}/suffix`;
  const url = new URL('postgres://reporter@db.example/orders');
  url.password = password;
  const internal: UpstreamCredential = {
    type: 'api_key',
    headers: { Authorization: `Bearer ${crypto.randomUUID()}` },
    database: {
      source: { engine: 'postgres', url: url.href },
      revisionKey: crypto.randomUUID(),
      revision: crypto.randomUUID(),
      objects: [{ name: 'orders', fields: { status: 'string' }, filters: {} }],
      operations: [],
      tools: ['db_select'],
      roleOnly: true,
    },
  };
  expect(() => parseCredential(internal)).toThrow(CredentialError);
  expect(JSON.stringify(describeCredential(internal)).includes(url.host)).toBe(false);
  const secrets = credentialSecrets(internal);
  for (const value of [password, url.password, url.href]) expect(secrets.includes(value)).toBe(true);
});
