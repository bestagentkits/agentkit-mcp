import { describe, expect, it } from 'vitest';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import { ownerScope } from '../../src/store/owner-scope.js';
import { ensureSchema, type SqlDatabase, type SqlStatement } from '../../src/store/sql.js';
import {
  createConnectionStore,
  OAUTH_LEASE_WAITS,
  OAUTH_REFRESH_LEASE_MS,
} from '../../src/upstream/connection-store.js';
import { parseStoredCredential } from '../../src/upstream/credential.js';
import { createCredentialVault, parseKeyring } from '../../src/upstream/credential-vault.js';
import {
  authorizationServerMetadataUrls,
  parseAuthorizationServerMetadata,
  parseBearerChallenge,
  protectedResourceMetadataUrls,
  resourceCovers,
} from '../../src/upstream/oauth-discovery.js';
import {
  createOAuthFlowStore,
  MAX_CONFIRMATION_ATTEMPTS,
  MAX_PENDING_FLOWS_PER_OWNER,
  normalizeConfirmationCode,
} from '../../src/upstream/oauth-flow-store.js';
import type { OAuthGrant } from '../../src/upstream/oauth-grant.js';
import { OAuthFlowError } from '../../src/upstream/oauth-http.js';
import { createOAuthService, MAX_METADATA_REDIRECTS, MAX_START_REQUESTS } from '../../src/upstream/oauth-service.js';
import { UpstreamError } from '../../src/upstream/upstream-error.js';

const KEY = btoa(String.fromCharCode(...new Uint8Array(32).fill(9)));

describe('OAuth discovery helpers', () => {
  it('parses Bearer challenges, quoted and bare, ignoring other schemes', () => {
    expect(
      parseBearerChallenge(
        'Bearer resource_metadata="https://a.test/.well-known/oauth-protected-resource", scope="files:read files:write"',
      ),
    ).toEqual({
      resourceMetadata: 'https://a.test/.well-known/oauth-protected-resource',
      scope: 'files:read files:write',
    });
    expect(parseBearerChallenge('Basic realm="x", Bearer error=invalid_token, scope=a')).toEqual({
      error: 'invalid_token',
      scope: 'a',
    });
    expect(parseBearerChallenge('Bearer realm="r", DPoP algs="ES256"')).toEqual({});
    expect(parseBearerChallenge('Basic realm="x"')).toBeNull();
    expect(parseBearerChallenge(null)).toBeNull();
    // An invalid scope (quote character) is dropped rather than echoed into a request.
    expect(parseBearerChallenge('Bearer scope="a\\"b"')).toEqual({});
  });

  it('builds well-known URLs in the specification order', () => {
    expect(protectedResourceMetadataUrls('https://x.test/public/mcp')).toEqual([
      'https://x.test/.well-known/oauth-protected-resource/public/mcp',
      'https://x.test/.well-known/oauth-protected-resource',
    ]);
    expect(protectedResourceMetadataUrls('https://x.test/')).toEqual([
      'https://x.test/.well-known/oauth-protected-resource',
    ]);
    expect(authorizationServerMetadataUrls('https://auth.test/tenant1')).toEqual([
      'https://auth.test/.well-known/oauth-authorization-server/tenant1',
      'https://auth.test/.well-known/openid-configuration/tenant1',
      'https://auth.test/tenant1/.well-known/openid-configuration',
    ]);
    expect(authorizationServerMetadataUrls('https://auth.test')).toEqual([
      'https://auth.test/.well-known/oauth-authorization-server',
      'https://auth.test/.well-known/openid-configuration',
    ]);
  });

  it('accepts resource metadata only for the same origin and a covering path', () => {
    expect(resourceCovers('https://x.test/mcp', 'https://x.test/mcp')).toBe(true);
    expect(resourceCovers('https://x.test', 'https://x.test/mcp')).toBe(true);
    expect(resourceCovers('https://x.test/m', 'https://x.test/mcp')).toBe(false);
    expect(resourceCovers('https://evil.test/mcp', 'https://x.test/mcp')).toBe(false);
    expect(resourceCovers('https://x.test/mcp#f', 'https://x.test/mcp')).toBe(false);
  });

  it('validates authorization server metadata: issuer, PKCE and endpoint destinations', () => {
    const base = {
      issuer: 'https://auth.test',
      authorization_endpoint: 'https://auth.test/authorize',
      token_endpoint: 'https://auth.test/token',
      code_challenge_methods_supported: ['S256'],
    };
    expect(parseAuthorizationServerMetadata(base, 'https://auth.test', {})).toMatchObject({
      tokenEndpoint: 'https://auth.test/token',
      issParameterSupported: false,
    });
    const code = (body: unknown) => {
      try {
        parseAuthorizationServerMetadata(body, 'https://auth.test', {});
        return 'accepted';
      } catch (error) {
        return (error as OAuthFlowError).code;
      }
    };
    expect(code({ ...base, issuer: 'https://auth.test/' })).toBe('issuer_mismatch');
    expect(code({ ...base, code_challenge_methods_supported: undefined })).toBe('unsupported_server');
    expect(code({ ...base, token_endpoint: 'https://169.254.169.254/token' })).toBe('blocked_destination');
    expect(code({ ...base, token_endpoint: 'http://auth.test/token' })).toBe('blocked_destination');
    expect(code({ ...base, response_types_supported: ['token'] })).toBe('unsupported_server');
  });
});

async function stores() {
  const db = openNodeSqlite();
  await ensureSchema(db);
  const vault = createCredentialVault(await parseKeyring({ k1: KEY }));
  return { db, vault };
}

const grant = (overrides: Partial<OAuthGrant> = {}): OAuthGrant => ({
  issuer: 'https://auth.test',
  tokenEndpoint: 'https://auth.test/token',
  resource: 'https://up.test/mcp',
  client: { id: 'client', authMethod: 'none', registration: 'dynamic' },
  accessToken: 'access-1',
  refreshToken: 'refresh-1',
  expiresAt: 1_000_000 + 30_000,
  obtainedAt: 1_000_000,
  ...overrides,
});

describe('sealed OAuth state', () => {
  it('derives the bearer header and refuses a grant from API input shapes it does not know', () => {
    const credential = parseStoredCredential({
      type: 'oauth',
      oauth: grant(),
      headers: { Authorization: 'Bearer forged' },
    });
    expect(credential.headers).toEqual({ Authorization: 'Bearer access-1' });
    expect(() => parseStoredCredential({ type: 'oauth', oauth: { ...grant(), extra: 1 } })).toThrow(/unknown fields/);
    expect(() => parseStoredCredential({ type: 'oauth', oauth: grant({ accessToken: 'has space' }) })).toThrow(
      /access token/,
    );
    expect(() => parseStoredCredential({ type: 'api_key', headers: { A: 'b' }, oauth: grant() })).toThrow(/grant/);
  });

  it('binds sealed flow data to owner, connection and purpose', async () => {
    const { vault } = await stores();
    const sealed = await vault.sealData({ a: 1 }, { owner: 'u1', connectionId: 'c1' }, 'oauth-flow');
    expect(await vault.openData(sealed, { owner: 'u1', connectionId: 'c1' }, 'oauth-flow')).toEqual({ a: 1 });
    await expect(vault.openData(sealed, { owner: 'u2', connectionId: 'c1' }, 'oauth-flow')).rejects.toThrow(
      /authentication/,
    );
    await expect(vault.openData(sealed, { owner: 'u1', connectionId: 'c1' }, 'other')).rejects.toThrow(
      /authentication/,
    );
    // Sealed data can never be opened as a credential.
    await expect(vault.decrypt(sealed, { owner: 'u1', connectionId: 'c1' })).rejects.toThrow(/authentication/);
  });

  it('consumes a flow once and never stores the raw state', async () => {
    const { db, vault } = await stores();
    let now = 5_000;
    const flows = createOAuthFlowStore(db, vault, () => now);
    const flow = {
      issuer: 'https://auth.test',
      tokenEndpoint: 'https://auth.test/token',
      issParameterSupported: true,
      resource: 'https://up.test/mcp',
      client: { id: 'client', authMethod: 'none' as const, registration: 'dynamic' as const },
      codeVerifier: 'v'.repeat(43),
      redirectUri: 'https://gw.test/api/v1/oauth/callback',
    };
    const { state } = await flows.create('u1', 'c1', flow);
    expect(JSON.stringify(await db.prepare('SELECT * FROM oauth_flows').all())).not.toContain(state);
    expect(JSON.stringify(await db.prepare('SELECT * FROM oauth_flows').all())).not.toContain(flow.codeVerifier);
    const [first, second] = await Promise.all([flows.consume(state), flows.consume(state)]);
    expect([first, second].filter(Boolean)).toHaveLength(1);
    expect(first ?? second).toMatchObject({ owner: 'u1', connectionId: 'c1', flow });
    const { state: late } = await flows.create('u1', 'c1', flow);
    now += 10 * 60 * 1000;
    expect(await flows.consume(late)).toBeNull();
  });
});

describe('pending flow steps', () => {
  const flow = {
    issuer: 'https://auth.test',
    tokenEndpoint: 'https://auth.test/token',
    issParameterSupported: true,
    resource: 'https://up.test/mcp',
    client: { id: 'client', authMethod: 'none' as const, registration: 'dynamic' as const },
    codeVerifier: 'v'.repeat(43),
    redirectUri: 'https://gw.test/api/v1/oauth/callback',
  };

  it('parks the code once, confirms only with the browser nonce, and redeems only for the owner', async () => {
    const { db, vault } = await stores();
    const flows = createOAuthFlowStore(db, vault, () => 5_000);
    const { state } = await flows.create('u1', 'c1', flow);
    const opened = await flows.find(state);
    expect(opened).toMatchObject({ stage: 'authorizing', owner: 'u1', connectionId: 'c1' });
    const nonce = await flows.park(state, opened as NonNullable<typeof opened>, 'the-code');
    expect(nonce).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await flows.park(state, opened as NonNullable<typeof opened>, 'other-code')).toBeNull();
    const rows = JSON.stringify(await db.prepare('SELECT * FROM oauth_flows').all());
    expect(rows).not.toContain('the-code');
    expect(rows).not.toContain(nonce);
    // Knowing the state alone (as whoever started the flow does) is not enough to confirm it.
    expect(await flows.confirm(state, 'A'.repeat(43))).toBeNull();
    const confirmed = await flows.confirm(state, nonce as string);
    expect(confirmed?.code).toMatch(/^[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}$/);
    expect(await flows.confirm(state, nonce as string)).toBeNull();
    const code = confirmed?.code as string;
    expect(await flows.redeem('u2', 'c1', code)).toBeNull();
    expect(await flows.redeem('u1', 'c2', code)).toBeNull();
    const redeemed = await flows.redeem('u1', 'c1', code);
    expect(redeemed?.flow.code).toBe('the-code');
    expect(await flows.redeem('u1', 'c1', code)).toBeNull();
  });

  it('enforces the pending-flow limit inside the insert, for concurrent starts too', async () => {
    const { db, vault } = await stores();
    const flows = createOAuthFlowStore(db, vault, () => 5_000);
    await Promise.all(Array.from({ length: MAX_PENDING_FLOWS_PER_OWNER - 1 }, () => flows.create('u1', 'c1', flow)));
    // Both pass the early check; only one insert finds room.
    await flows.assertRoom('u1');
    const racing = await Promise.allSettled([flows.create('u1', 'c1', flow), flows.create('u1', 'c1', flow)]);
    expect(racing.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    const refused = racing.find((result) => result.status === 'rejected') as PromiseRejectedResult;
    expect(refused.reason).toMatchObject({ code: 'too_many_pending' });
    expect(await db.prepare('SELECT COUNT(*) AS n FROM oauth_flows').first()).toEqual({
      n: MAX_PENDING_FLOWS_PER_OWNER,
    });
    // Another owner has its own room.
    await expect(flows.create('u2', 'c9', flow)).resolves.toMatchObject({ state: expect.any(String) });
  });

  it("shares the pending-flow limit across a service owner's clients and keeps it per tenant otherwise", async () => {
    const { db, vault } = await stores();
    const flows = createOAuthFlowStore(db, vault, () => 5_000);
    const record = db.prepare(
      'INSERT INTO service_tenants (subject, service_owner, first_seen_at, last_seen_at) VALUES (?, ?, 1, 1)',
    );
    await db.batch([
      record.bind('aksvc_a', 'team:t1'),
      record.bind('aksvc_b', 'team:t1'),
      record.bind('aksvc_c', 'team:t2'),
    ]);
    const team = (client: string) => ownerScope(client, 'team:t1');
    const half = MAX_PENDING_FLOWS_PER_OWNER / 2;
    await Promise.all(Array.from({ length: half }, () => flows.create('aksvc_a', 'c1', flow, team('aksvc_a'))));
    await Promise.all(Array.from({ length: half }, () => flows.create('aksvc_b', 'c2', flow, team('aksvc_b'))));
    // A third client of the same owner finds the shared room used up, before and at the insert.
    await expect(flows.assertRoom('aksvc_new', team('aksvc_new'))).rejects.toMatchObject({ code: 'too_many_pending' });
    await expect(flows.create('aksvc_a', 'c1', flow, team('aksvc_a'))).rejects.toMatchObject({
      code: 'too_many_pending',
    });
    // A client of another owner, and a person, each keep a room of their own.
    await expect(flows.create('aksvc_c', 'c3', flow, ownerScope('aksvc_c', 'team:t2'))).resolves.toMatchObject({
      state: expect.any(String),
    });
    await Promise.all(Array.from({ length: MAX_PENDING_FLOWS_PER_OWNER }, () => flows.create('u1', 'c4', flow)));
    await expect(flows.assertRoom('u1')).rejects.toMatchObject({ code: 'too_many_pending' });
    // Without a shared scope, a client is capped on its own rows only.
    await expect(flows.assertRoom('aksvc_a')).resolves.toBeUndefined();
  });

  it('drops a confirmed flow after too many wrong codes', async () => {
    const { db, vault } = await stores();
    const flows = createOAuthFlowStore(db, vault, () => 5_000);
    const { state } = await flows.create('u1', 'c1', flow);
    const opened = await flows.find(state);
    const nonce = await flows.park(state, opened as NonNullable<typeof opened>, 'the-code');
    const confirmed = await flows.confirm(state, nonce as string);
    for (let i = 0; i < MAX_CONFIRMATION_ATTEMPTS; i += 1) {
      expect(await flows.redeem('u1', 'c1', '00000-00000')).toBeNull();
    }
    expect(await flows.redeem('u1', 'c1', confirmed?.code as string)).toBeNull();
    expect(await db.prepare('SELECT COUNT(*) AS n FROM oauth_flows').first()).toEqual({ n: 0 });
  });

  it('normalizes a typed confirmation code', () => {
    expect(normalizeConfirmationCode(' abcde fghjk ')).toBe('ABCDE-FGHJK');
    expect(normalizeConfirmationCode('oiL23-45678')).toBe('01123-45678');
    expect(normalizeConfirmationCode('ABCDE-FGHJ')).toBeNull();
    expect(normalizeConfirmationCode('ABCDE-FGHJU')).toBeNull();
  });
});

describe('connection store: OAuth refresh', () => {
  async function storeWithGrant(refresh: (g: OAuthGrant) => Promise<OAuthGrant>, initial = grant()) {
    const { db, vault } = await stores();
    const clock = { now: 1_000_000 };
    const store = createConnectionStore(db, vault, () => clock.now, { refreshOAuth: refresh });
    const connection = await store.add('u1', { name: 'up', url: 'https://up.test/mcp', credential: { type: 'none' } });
    await store.setCredential('u1', connection.id, { type: 'oauth', oauth: initial });
    return { db, vault, clock, store, id: connection.id };
  }

  it('shares one refresh between concurrent callers and stores the result', async () => {
    let calls = 0;
    const { store, id } = await storeWithGrant(async (g) => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 5));
      return { ...g, accessToken: 'access-2', refreshToken: 'refresh-2', expiresAt: 9_999_999, obtainedAt: 1_000_000 };
    });
    const results = await Promise.all([store.getCredential('u1', id), store.getCredential('u1', id)]);
    expect(calls).toBe(1);
    expect(results.map((c) => c?.headers?.Authorization)).toEqual(['Bearer access-2', 'Bearer access-2']);
    expect((await store.peekCredential('u1', id))?.oauth?.refreshToken).toBe('refresh-2');
  });

  it('lets a writer whose lease lapsed win instead of dropping a rotated refresh token', async () => {
    const shared = await storeWithGrant(async () => {
      throw new OAuthFlowError('invalid_grant', 'spent');
    });
    // A second runtime (another isolate) took the lease after ours lapsed and stored a new grant.
    const other = createConnectionStore(shared.db, shared.vault, () => shared.clock.now, {
      refreshOAuth: async (g) => ({
        ...g,
        accessToken: 'access-other',
        refreshToken: 'refresh-other',
        expiresAt: 9e12,
      }),
    });
    const slow = createConnectionStore(shared.db, shared.vault, () => shared.clock.now, {
      refreshOAuth: async () => {
        shared.clock.now += OAUTH_REFRESH_LEASE_MS + 1;
        await other.getCredential('u1', shared.id);
        throw new OAuthFlowError('invalid_grant', 'spent');
      },
    });
    const credential = await slow.getCredential('u1', shared.id);
    expect(credential?.headers?.Authorization).toBe('Bearer access-other');
    expect((await shared.store.peekCredential('u1', shared.id))?.oauth?.refreshToken).toBe('refresh-other');
  });

  it('gives the refresh lease back when storing the renewed grant fails', async () => {
    const shared = await storeWithGrant(async (g) => g, grant({ expiresAt: 1_000_000 - 1 }));
    // A store whose credential writes fail, as when re-sealing hits a storage error.
    const failing: SqlDatabase = {
      prepare: (sql) => {
        const statement = shared.db.prepare(sql);
        if (!sql.startsWith('UPDATE upstream_credentials SET key_id')) return statement;
        const broken: SqlStatement = {
          bind: () => broken,
          first: () => statement.first(),
          all: () => statement.all(),
          run: async () => {
            throw new Error('D1_ERROR: storage unavailable');
          },
        };
        return broken;
      },
      batch: (statements) => shared.db.batch(statements),
    };
    const store = createConnectionStore(failing, shared.vault, () => shared.clock.now, {
      refreshOAuth: async (g) => ({ ...g, accessToken: 'access-2', expiresAt: 9e12, obtainedAt: 1_000_500 }),
    });
    await expect(store.getCredential('u1', shared.id)).rejects.toThrow(/storage unavailable/);
    const lease = await shared.db
      .prepare('SELECT refresh_lease_until FROM upstream_credentials WHERE connection_id = ?')
      .bind(shared.id)
      .first<{ refresh_lease_until: number | null }>();
    expect(lease?.refresh_lease_until).toBeNull();
  });

  it('lets only the lease holder present the refresh token; another runtime waits for its renewal', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered: () => void = () => undefined;
    const renewing = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const shared = await storeWithGrant(
      async (g) => {
        entered();
        await gate;
        return { ...g, accessToken: 'access-2', refreshToken: 'refresh-2', expiresAt: 9e12, obtainedAt: 1_000_500 };
      },
      grant({ expiresAt: 1_000_000 - 1 }),
    );
    const holder = shared.store.getCredential('u1', shared.id);
    await renewing;
    let presented = 0;
    let pauses = 0;
    const other = createConnectionStore(shared.db, shared.vault, () => shared.clock.now, {
      refreshOAuth: async (g) => {
        presented += 1;
        return g;
      },
      sleep: async () => {
        pauses += 1;
        release();
        await holder;
      },
    });
    // The access token has expired, so the other runtime waits instead of sending it.
    expect((await other.getCredential('u1', shared.id))?.headers?.Authorization).toBe('Bearer access-2');
    expect((await holder)?.headers?.Authorization).toBe('Bearer access-2');
    expect({ presented, pauses }).toEqual({ presented: 0, pauses: 1 });
    const lease = await shared.db
      .prepare('SELECT refresh_lease_until FROM upstream_credentials WHERE connection_id = ?')
      .bind(shared.id)
      .first<{ refresh_lease_until: number | null }>();
    expect(lease?.refresh_lease_until).toBeNull();
  });

  it('keeps sending a still valid token while another runtime renews, and gives up waiting on an expired one', async () => {
    let entered: () => void = () => undefined;
    const renewing = new Promise<void>((resolve) => {
      entered = resolve;
    });
    // The holder never finishes (a runtime that died mid-renewal, until its lease lapses).
    const shared = await storeWithGrant(
      async () => {
        entered();
        return new Promise<OAuthGrant>(() => undefined);
      },
      grant({ expiresAt: 1_000_000 + 10_000 }),
    );
    void shared.store.getCredential('u1', shared.id);
    await renewing;
    let presented = 0;
    let pauses = 0;
    const other = createConnectionStore(shared.db, shared.vault, () => shared.clock.now, {
      refreshOAuth: async (g) => {
        presented += 1;
        return g;
      },
      sleep: async () => {
        pauses += 1;
      },
    });
    // Inside the expiry skew but not expired: used as is, without waiting.
    expect((await other.getCredential('u1', shared.id))?.headers?.Authorization).toBe('Bearer access-1');
    expect(pauses).toBe(0);
    // Expired while the holder's lease still runs: wait, then give up without presenting the token.
    shared.clock.now += 20_000;
    await expect(other.getCredential('u1', shared.id)).rejects.toSatisfy(
      (error) => error instanceof UpstreamError && error.code === 'renewal_busy',
    );
    expect({ presented, pauses }).toEqual({ presented: 0, pauses: OAUTH_LEASE_WAITS });
  });

  it('renews after a rejection only the grant the upstream rejected', async () => {
    let calls = 0;
    const { store, id, clock } = await storeWithGrant(
      async (g) => {
        calls += 1;
        return { ...g, accessToken: `access-r${calls}`, obtainedAt: clock.now };
      },
      grant({ expiresAt: 9e12 }),
    );
    clock.now += 61_000;
    // Rejected, but an earlier grant: the stored one is used as is.
    await store.update('u1', id, { status: 'auth_required', rejectedGrantAt: 999 });
    expect((await store.getCredential('u1', id))?.headers?.Authorization).toBe('Bearer access-1');
    await store.update('u1', id, { status: 'auth_required', rejectedGrantAt: 1_000_000 });
    expect((await store.getCredential('u1', id))?.headers?.Authorization).toBe('Bearer access-r1');
    clock.now += 61_000;
    expect((await store.getCredential('u1', id))?.headers?.Authorization).toBe('Bearer access-r1');
    expect(calls).toBe(1);
  });

  it('keeps a rotated grant when a concurrent refresh saw invalid_grant and stored its copy first', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const shared = await storeWithGrant(async () => {
      throw new OAuthFlowError('invalid_grant', 'unused');
    });
    // The winner: the authorization server rotated for it, but its answer arrives late.
    let entered: () => void = () => undefined;
    const renewing = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const winner = createConnectionStore(shared.db, shared.vault, () => shared.clock.now, {
      refreshOAuth: async (g) => {
        entered();
        await gate;
        return { ...g, accessToken: 'access-2', refreshToken: 'refresh-2', expiresAt: 9e12, obtainedAt: 1_000_500 };
      },
    });
    // The loser presented the spent refresh token, was refused, and stripped it before the winner stored.
    const loser = createConnectionStore(shared.db, shared.vault, () => shared.clock.now, {
      refreshOAuth: async () => {
        throw new OAuthFlowError('invalid_grant', 'spent');
      },
    });
    const pending = winner.getCredential('u1', shared.id);
    await renewing;
    // The loser runs once the winner's lease has lapsed (a stalled token request).
    shared.clock.now += OAUTH_REFRESH_LEASE_MS + 1;
    await expect(loser.getCredential('u1', shared.id)).rejects.toBeInstanceOf(UpstreamError);
    expect((await shared.store.peekCredential('u1', shared.id))?.oauth?.refreshToken).toBeUndefined();
    release();
    expect((await pending)?.headers?.Authorization).toBe('Bearer access-2');
    expect((await shared.store.peekCredential('u1', shared.id))?.oauth).toMatchObject({
      accessToken: 'access-2',
      refreshToken: 'refresh-2',
    });
  });

  it('lets a newer authorization stored during a refresh win over the refreshed grant', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { store, id } = await storeWithGrant(async (g) => {
      await gate;
      return { ...g, accessToken: 'access-refreshed', obtainedAt: 1_000_100 };
    });
    const pending = store.getCredential('u1', id);
    await store.setCredential('u1', id, {
      type: 'oauth',
      oauth: grant({
        accessToken: 'access-new-auth',
        refreshToken: 'refresh-new',
        expiresAt: 9e12,
        obtainedAt: 1_000_200,
      }),
    });
    release();
    expect((await pending)?.headers?.Authorization).toBe('Bearer access-new-auth');
    expect((await store.peekCredential('u1', id))?.oauth?.accessToken).toBe('access-new-auth');
  });

  it('drops the refresh token when the server rejects the client', async () => {
    const { store, id } = await storeWithGrant(async () => {
      throw new OAuthFlowError('invalid_client', 'client deleted');
    });
    await expect(store.getCredential('u1', id)).rejects.toSatisfy(
      (error) => error instanceof UpstreamError && error.code === 'auth_required',
    );
    expect((await store.peekCredential('u1', id))?.oauth?.refreshToken).toBeUndefined();
  });

  it('drops a rejected refresh token and reports auth_required', async () => {
    const { store, id } = await storeWithGrant(async () => {
      throw new OAuthFlowError('invalid_grant', 'revoked');
    });
    await expect(store.getCredential('u1', id)).rejects.toSatisfy(
      (error) => error instanceof UpstreamError && error.code === 'auth_required',
    );
    const stored = await store.peekCredential('u1', id);
    expect(stored?.oauth?.refreshToken).toBeUndefined();
    // Without a refresh token the stored access token is used as is; the upstream decides.
    expect((await store.getCredential('u1', id))?.headers?.Authorization).toBe('Bearer access-1');
  });

  it('does not refresh a token that is neither expiring nor rejected', async () => {
    let calls = 0;
    const { store, id } = await storeWithGrant(
      async (g) => {
        calls += 1;
        return g;
      },
      grant({ expiresAt: 1_000_000 + 3_600_000 }),
    );
    await store.getCredential('u1', id);
    expect(calls).toBe(0);
    expect(await store.refreshOAuth('u1', id)).toEqual({ renewed: false });
    expect(calls).toBe(1);
  });
});

describe('OAuth authorization start allowance', () => {
  const SERVER = 'https://mcp.example/mcp';
  const ISSUER = 'https://as.example/tenant';

  /**
   * An upstream whose every metadata URL first redirects (once, or forever with `loop`), and whose
   * metadata exists only at the last candidate, the costliest discovery a server can force.
   */
  async function start(options: { loop?: boolean } = {}) {
    const requests: string[] = [];
    const lastResourceCandidate = protectedResourceMetadataUrls(SERVER).at(-1);
    const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const request = new Request(input, init);
      requests.push(request.url);
      if (request.method === 'POST') {
        return new Response(null, { status: 401, headers: { 'www-authenticate': 'Bearer' } });
      }
      const url = new URL(request.url);
      const hop = Number(url.searchParams.get('hop') ?? 0);
      if (options.loop || hop === 0) {
        url.searchParams.set('hop', String(hop + 1));
        return new Response(null, { status: 307, headers: { location: url.href } });
      }
      url.search = '';
      if (url.href === lastResourceCandidate) {
        return Response.json({ resource: SERVER, authorization_servers: [ISSUER] });
      }
      return new Response('not found', { status: 404 });
    };
    const { db, vault } = await stores();
    const service = createOAuthService({
      db,
      vault,
      policy: {},
      fetch: fetchImpl as typeof fetch,
      now: () => 1_000_000,
      publicOrigin: 'https://gw.test',
    });
    const error = await service.start('u1', { id: 'c1', url: SERVER }).then(
      () => null,
      (caught: unknown) => caught,
    );
    return { error, requests };
  }

  it('stops discovery at the per-start request allowance', async () => {
    const { error, requests } = await start();
    expect(error).toBeInstanceOf(OAuthFlowError);
    expect((error as OAuthFlowError).code).toBe('discovery_failed');
    expect((error as OAuthFlowError).message).toContain(`more than ${MAX_START_REQUESTS} requests`);
    expect(requests).toHaveLength(MAX_START_REQUESTS);
  });

  it('follows at most one redirect per metadata fetch', async () => {
    const { error, requests } = await start({ loop: true });
    expect((error as OAuthFlowError).code).toBe('discovery_failed');
    expect((error as OAuthFlowError).message).not.toContain('requests');
    // The probe, then the first metadata URL and the one redirect it may follow.
    expect(requests).toHaveLength(1 + 1 + MAX_METADATA_REDIRECTS);
  });
});
