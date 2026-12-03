import { beforeEach, describe, expect, it } from 'vitest';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import { ensureSchema, type SqlDatabase } from '../../src/store/sql.js';
import {
  type ConnectionStore,
  ConnectionStoreError,
  createConnectionStore,
  createCredentialVault,
  parseKeyring,
  redactUpstreamUrl,
} from '../../src/upstream/index.js';

const randomKey = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
const URL_A = 'https://mcp.example.test/mcp';
const keyA = { type: 'api_key' as const, headers: { 'X-Api-Key': 'synthetic-key-a' } };
const keyB = { type: 'api_key' as const, headers: { 'X-Api-Key': 'synthetic-key-b' } };

let db: SqlDatabase;
let store: ConnectionStore;
let k1: string;

async function codeOf(promise: Promise<unknown>) {
  return promise.then(
    () => 'resolved',
    (e: unknown) => (e instanceof ConnectionStoreError ? e.code : String(e)),
  );
}

beforeEach(async () => {
  db = openNodeSqlite();
  await ensureSchema(db);
  k1 = randomKey();
  store = createConnectionStore(db, createCredentialVault(await parseKeyring({ k1 })));
});

describe('connection store', () => {
  it('adds, lists, gets and updates a connection', async () => {
    const created = await store.add('alice', { name: 'github', url: URL_A, credential: keyA });
    expect(created).toMatchObject({ owner: 'alice', name: 'github', authType: 'api_key', status: 'pending' });
    expect(created.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(await store.list('alice')).toHaveLength(1);
    expect((await store.getByName('alice', 'github'))?.id).toBe(created.id);

    const updated = await store.update('alice', created.id, {
      status: 'connected',
      enabled: false,
      negotiatedVersion: '2025-11-25',
      serverInfo: { name: 'upstream', version: '1.0.0' },
      lastError: null,
    });
    expect(updated).toMatchObject({ status: 'connected', enabled: false, negotiatedVersion: '2025-11-25' });
    expect(updated?.serverInfo).toEqual({ name: 'upstream', version: '1.0.0' });
    expect(await codeOf(store.update('alice', created.id, {}))).toBe('invalid_update');
  });

  it('validates names, URLs and uniqueness per owner', async () => {
    expect(await codeOf(store.add('alice', { name: 'Bad Name', url: URL_A, credential: keyA }))).toBe('invalid_name');
    expect(await codeOf(store.add('alice', { name: 'x', url: 'https://u:p@h.test/mcp', credential: keyA }))).toBe(
      'invalid_url',
    );
    expect(await codeOf(store.add('alice', { name: 'x', url: 'ftp://h.test/', credential: keyA }))).toBe('invalid_url');
    await store.add('alice', { name: 'dup', url: URL_A, credential: keyA });
    expect(await codeOf(store.add('alice', { name: 'dup', url: URL_A, credential: keyA }))).toBe('name_taken');
    await expect(store.add('bob', { name: 'dup', url: URL_A, credential: keyB })).resolves.toBeTruthy();
  });

  it('stores URLs with credential query values redacted', async () => {
    const created = await store.add('alice', {
      name: 'q',
      url: 'https://h.test/mcp?api_key=synthetic-secret&region=eu#frag',
      credential: { type: 'none' },
    });
    expect(created.url).toBe('https://h.test/mcp?api_key=REDACTED&region=eu');
    expect(redactUpstreamUrl('https://h.test/mcp?a=1').redactedParams).toEqual([]);
  });

  it('isolates owners: same URL gives separate rows and credentials, and ids do not cross owners', async () => {
    const a = await store.add('alice', { name: 'shared', url: URL_A, credential: keyA });
    const b = await store.add('bob', { name: 'shared', url: URL_A, credential: keyB });
    expect(a.id).not.toBe(b.id);
    expect(await store.getCredential('alice', a.id)).toEqual(keyA);
    expect(await store.getCredential('bob', b.id)).toEqual(keyB);

    expect(await store.get('bob', a.id)).toBeNull();
    expect(await store.getCredential('bob', a.id)).toBeNull();
    expect(await store.update('bob', a.id, { enabled: false })).toBeNull();
    expect(await store.setCredential('bob', a.id, keyB)).toBe(false);
    expect(await store.remove('bob', a.id)).toBe(false);
    expect((await store.list('bob')).map((c) => c.id)).toEqual([b.id]);
    expect(await store.getCredential('alice', a.id)).toEqual(keyA);
  });

  it('rejects a credential row copied to another connection', async () => {
    const a = await store.add('alice', { name: 'a', url: URL_A, credential: keyA });
    const b = await store.add('alice', { name: 'b', url: URL_A, credential: { type: 'none' } });
    await db
      .prepare(
        `UPDATE upstream_credentials SET (key_id, iv, ciphertext) =
         (SELECT key_id, iv, ciphertext FROM upstream_credentials WHERE connection_id = ?) WHERE connection_id = ?`,
      )
      .bind(a.id, b.id)
      .run();
    await expect(store.getCredential('alice', b.id)).rejects.toMatchObject({ code: 'decrypt_failed' });
  });

  it('removes the connection and its credential atomically', async () => {
    const a = await store.add('alice', { name: 'gone', url: URL_A, credential: keyA });
    expect(await store.remove('alice', a.id)).toBe(true);
    expect(await store.get('alice', a.id)).toBeNull();
    const left = await db.prepare('SELECT COUNT(*) AS n FROM upstream_credentials').first<{ n: number }>();
    expect(left?.n).toBe(0);
  });

  it('re-encrypts a credential with the current key on read after rotation', async () => {
    const a = await store.add('alice', { name: 'rot', url: URL_A, credential: keyA });
    const rotated = createConnectionStore(db, createCredentialVault(await parseKeyring({ k1, k2: randomKey() }, 'k2')));
    expect(await rotated.getCredential('alice', a.id)).toEqual(keyA);
    const row = await db
      .prepare('SELECT key_id FROM upstream_credentials WHERE connection_id = ?')
      .bind(a.id)
      .first<{ key_id: string }>();
    expect(row?.key_id).toBe('k2');
    expect(await rotated.getCredential('alice', a.id)).toEqual(keyA);
  });

  it('replaces a credential and updates the auth type', async () => {
    const a = await store.add('alice', { name: 'swap', url: URL_A, credential: { type: 'none' } });
    const headers = { type: 'headers' as const, headers: { 'X-One': '1', 'X-Two': '2' } };
    expect(await store.setCredential('alice', a.id, headers)).toBe(true);
    expect(await store.getCredential('alice', a.id)).toEqual(headers);
    expect((await store.get('alice', a.id))?.authType).toBe('headers');
  });
});
