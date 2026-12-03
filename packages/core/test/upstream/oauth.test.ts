import { describe, expect, it } from 'vitest';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import { ensureSchema } from '../../src/store/sql.js';
import { createConnectionStore } from '../../src/upstream/connection-store.js';
import { parseStoredCredential } from '../../src/upstream/credential.js';
import { createCredentialVault, parseKeyring } from '../../src/upstream/credential-vault.js';
import {
  authorizationServerMetadataUrls,
  parseAuthorizationServerMetadata,
  parseBearerChallenge,
  protectedResourceMetadataUrls,
  resourceCovers,
} from '../../src/upstream/oauth-discovery.js';
import { createOAuthFlowStore } from '../../src/upstream/oauth-flow-store.js';
import type { OAuthGrant } from '../../src/upstream/oauth-grant.js';
import { OAuthFlowError } from '../../src/upstream/oauth-http.js';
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

  it('lets a concurrent writer win instead of dropping a rotated refresh token', async () => {
    const shared = await storeWithGrant(async () => {
      throw new OAuthFlowError('invalid_grant', 'spent');
    });
    // A second runtime (another isolate) refreshed first and stored a new grant meanwhile.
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
        await other.getCredential('u1', shared.id);
        throw new OAuthFlowError('invalid_grant', 'spent');
      },
    });
    const credential = await slow.getCredential('u1', shared.id);
    expect(credential?.headers?.Authorization).toBe('Bearer access-other');
    expect((await shared.store.peekCredential('u1', shared.id))?.oauth?.refreshToken).toBe('refresh-other');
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
    expect(await store.refreshOAuth('u1', id)).toBe(false);
    expect(calls).toBe(1);
  });
});
