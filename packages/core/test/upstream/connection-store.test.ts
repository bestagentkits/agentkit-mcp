import { beforeEach, describe, expect, it } from 'vitest';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import { ensureSchema, type SqlDatabase } from '../../src/store/sql.js';
import {
  type ConnectionStore,
  ConnectionStoreError,
  createConnectionStore,
  createCredentialVault,
  isCredentialParamName,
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
  it('enforces the per-owner connection limit inside the insert, for concurrent adds too', async () => {
    const vault = createCredentialVault(await parseKeyring({ k1 }));
    const limited = createConnectionStore(db, vault, Date.now, { maxConnections: 2 });
    const add = (name: string, owner = 'u1') =>
      codeOf(limited.add(owner, { name, url: 'https://up.test/mcp', credential: { type: 'none' } }));
    const results = await Promise.all([add('a'), add('b'), add('c')]);
    expect(results.filter((r) => r === 'resolved')).toHaveLength(2);
    expect(results.filter((r) => r === 'limit_reached')).toHaveLength(1);
    expect(await limited.list('u1')).toHaveLength(2);
    expect(await db.prepare('SELECT COUNT(*) AS n FROM upstream_credentials').first()).toEqual({ n: 2 });
    // The limit is per owner.
    expect(await add('a', 'u2')).toBe('resolved');
  });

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

  it.each(['access_key', 'subscription-key', 'private_key', 'X-Amz-Signature', 'client_secret'])(
    'redacts the %s query parameter',
    (name) => {
      const { url, redactedParams } = redactUpstreamUrl(`https://h.test/mcp?${name}=synthetic-secret`);
      expect(url).not.toContain('synthetic-secret');
      expect(redactedParams).toEqual([name]);
    },
  );

  it.each(['keyword', 'design', 'region_code', 'monkey', 'state'])(
    'keeps the harmless %s query parameter unchanged',
    (name) => {
      const raw = `https://h.test/mcp?${name}=value-1`;
      expect(redactUpstreamUrl(raw)).toEqual({ url: raw, redactedParams: [] });
    },
  );

  it.each(['api_key', 'apiKey', 'accesstoken', 'X-Amz-Credential', 'code', 'sig'])(
    'treats %s as a credential parameter',
    (name) => expect(isCredentialParamName(name)).toBe(true),
  );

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

  it('removes the connection catalog, approvals and its own policies, and nothing else', async () => {
    const a = await store.add('alice', { name: 'gone2', url: URL_A, credential: keyA });
    const b = await store.add('alice', { name: 'kept', url: URL_A, credential: keyA });
    for (const id of [a.id, b.id]) {
      await db
        .prepare(
          `INSERT INTO catalog_tools (connection_id, owner, name, revision, input_schema, fingerprint, risk, state, discovered_at)
           VALUES (?, 'alice', 'echo', 1, '{}', 'fp', 'read', 'active', 0)`,
        )
        .bind(id)
        .run();
      await db
        .prepare(
          `INSERT INTO approvals (id, owner, requester_client_id, connection_id, tool_name, fingerprint, args_digest, status, created_at, expires_at)
           VALUES (?, 'alice', 'c', ?, 'echo', 'fp', 'd', 'pending', 0, 1)`,
        )
        .bind(`ap-${id}`, id)
        .run();
      for (const [level, target] of [
        ['connection', id],
        ['tool', `${id}/echo`],
      ] as const) {
        await db
          .prepare(
            `INSERT INTO policies (id, owner, level, target, action, effect, created_at) VALUES (?, 'alice', ?, ?, 'invoke', 'deny', 0)`,
          )
          .bind(`${level}-${id}`, level, target)
          .run();
      }
    }
    await db
      .prepare(
        `INSERT INTO policies (id, owner, level, target, action, effect, created_at) VALUES ('u', 'alice', 'user', '*', 'invoke', 'deny', 0)`,
      )
      .run();
    expect(await store.remove('alice', a.id)).toBe(true);
    const count = async (table: string, column: string, value: string) =>
      (
        await db
          .prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} LIKE ?`)
          .bind(`${value}%`)
          .first<{ n: number }>()
      )?.n;
    expect(await count('catalog_tools', 'connection_id', a.id)).toBe(0);
    expect(await count('approvals', 'connection_id', a.id)).toBe(0);
    expect(await count('policies', 'target', a.id)).toBe(0);
    expect(await count('catalog_tools', 'connection_id', b.id)).toBe(1);
    expect(await count('approvals', 'connection_id', b.id)).toBe(1);
    expect(await count('policies', 'target', b.id)).toBe(2);
    expect(await count('policies', 'target', '*')).toBe(1);
  });

  it('does not undo a credential replaced while a rotation read is in flight', async () => {
    const a = await store.add('alice', { name: 'race', url: URL_A, credential: keyA });
    const keyring = await parseKeyring({ k1, k2: randomKey() }, 'k2');
    const vault = createCredentialVault(keyring);
    const writer = createConnectionStore(db, vault);
    const racing = createConnectionStore(db, {
      ...vault,
      decrypt: async (envelope, binding) => {
        const value = await vault.decrypt(envelope, binding);
        await writer.setCredential('alice', a.id, keyB); // the user replaces the leaked key meanwhile
        return value;
      },
    });
    expect(await racing.getCredential('alice', a.id)).toEqual(keyA);
    expect(await writer.getCredential('alice', a.id)).toEqual(keyB);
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

  it('leaves an old-key credential sealed as it is when re-sealing is turned off', async () => {
    const a = await store.add('alice', { name: 'keep', url: URL_A, credential: keyA });
    const rotated = createConnectionStore(db, createCredentialVault(await parseKeyring({ k1, k2: randomKey() }, 'k2')));
    expect(await rotated.getCredential('alice', a.id, { reseal: false })).toEqual(keyA);
    const row = await db
      .prepare('SELECT key_id FROM upstream_credentials WHERE connection_id = ?')
      .bind(a.id)
      .first<{ key_id: string }>();
    expect(row?.key_id).toBe('k1');
  });

  it('restores connected only while the connection still holds the credential the call used', async () => {
    const created = await store.add('alice', { name: 'github', url: URL_A, credential: keyA });
    const status = async () => (await store.get('alice', created.id))?.status;
    // A call reads the old credential; meanwhile the owner replaces it and the new one is rejected.
    const used = await store.getCredential('alice', created.id);
    if (!used) throw new Error('no credential');
    await store.setCredential('alice', created.id, keyB);
    await store.update('alice', created.id, { status: 'auth_required', lastErrorCode: 'auth_required' });
    // The call on the old credential succeeds: the rejection of the new one stands.
    await store.restoreConnected('alice', created.id, used);
    expect(await status()).toBe('auth_required');
    // A credential the store did not return restores nothing either.
    await store.restoreConnected('alice', created.id, { ...keyB });
    expect(await status()).toBe('auth_required');
    // A call that succeeds on the stored credential restores the connection.
    const current = await store.getCredential('alice', created.id);
    if (!current) throw new Error('no credential');
    await store.restoreConnected('alice', created.id, current);
    expect(await status()).toBe('connected');
    // Never over any other status.
    await store.update('alice', created.id, { status: 'error' });
    await store.restoreConnected('alice', created.id, current);
    expect(await status()).toBe('error');
  });

  it('replaces a credential and updates the auth type', async () => {
    const a = await store.add('alice', { name: 'swap', url: URL_A, credential: { type: 'none' } });
    const headers = { type: 'headers' as const, headers: { 'X-One': '1', 'X-Two': '2' } };
    expect(await store.setCredential('alice', a.id, headers)).toBe(true);
    expect(await store.getCredential('alice', a.id)).toEqual(headers);
    expect((await store.get('alice', a.id))?.authType).toBe('headers');
  });
});
