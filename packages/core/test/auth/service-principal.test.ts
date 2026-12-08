import type { AuthInfo } from '@modelcontextprotocol/server';
import { OAuthError } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { canDecideApprovals, effectiveScopes, SERVICE_PRINCIPAL_SCOPES } from '../../src/auth/principal.js';
import { createTokenVerifier, principalOf } from '../../src/auth/verifier.js';
import { parseConfig } from '../../src/config.js';
import { createTestIssuer, ISSUER, RESOURCE } from '../helpers.js';

const OWNER = '6f1c2a3e-0b7d-4c55-9a10-2f3e4d5c6b7a';
const CLIENT = 'aksvc_AAAAAAAAAAAAAAAAAAAAAA';
/** The claims the AgentKit authorization server puts on a client credentials token for this gateway. */
const SERVICE = {
  sub: CLIENT,
  client_id: CLIENT,
  principal_type: 'service',
  owner_type: 'user',
  owner_id: OWNER,
  scope: 'skills:read mcp:discover',
};
const SIXTY = { expiresIn: '60s' };

async function setup() {
  const config = parseConfig(
    { MCP_RESOURCE_URL: RESOURCE, OAUTH_ISSUER: ISSUER, AUTH_MODE: 'required' },
    { version: '0.0.0-test' },
  );
  const issuer = await createTestIssuer();
  return { verifier: createTokenVerifier(config, issuer.keySet), issuer };
}

async function refused(promise: Promise<unknown>): Promise<void> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(OAuthError);
  expect((error as OAuthError).code).toBe('invalid_token');
}

afterEach(() => {
  vi.useRealTimers();
});

describe('service principal tokens (OAuth client credentials)', () => {
  it('accepts a service token for this gateway without any browser step, as its own principal', async () => {
    const { verifier, issuer } = await setup();
    const principal = principalOf(await verifier.verifyAccessToken(await issuer.sign(SERVICE, SIXTY)));
    expect(principal).toMatchObject({
      kind: 'service',
      subject: CLIENT,
      clientId: CLIENT,
      scopes: ['skills:read', 'mcp:discover'],
      serviceOwner: { type: 'user', id: OWNER },
    });
    // The owner is recorded, never adopted: the tenant key is the client ID.
    expect(principal?.subject).not.toBe(OWNER);
    expect(principal?.grantId).toBeUndefined();
  });

  it('accepts a team-owned service client', async () => {
    const { verifier, issuer } = await setup();
    const token = await issuer.sign({ ...SERVICE, owner_type: 'team' }, SIXTY);
    expect(principalOf(await verifier.verifyAccessToken(token))?.serviceOwner).toEqual({ type: 'team', id: OWNER });
  });

  it('refuses a service token issued for another resource or by another issuer', async () => {
    const { verifier, issuer } = await setup();
    // A client credentials token for a first-party API audience is not a token for the gateway.
    await refused(verifier.verifyAccessToken(await issuer.sign({ ...SERVICE, aud: `${ISSUER}/api/account` }, SIXTY)));
    await refused(verifier.verifyAccessToken(await issuer.sign({ ...SERVICE, iss: 'https://other-as.test' }, SIXTY)));
  });

  it('refuses an expired service token', async () => {
    const { verifier, issuer } = await setup();
    vi.useFakeTimers({ now: Date.now() - 120_000 });
    const token = await issuer.sign(SERVICE, SIXTY);
    vi.useRealTimers();
    await refused(verifier.verifyAccessToken(token));
  });

  it('stops accepting a token of a revoked or rotated client once it expires, at most 60 seconds on', async () => {
    const { verifier, issuer } = await setup();
    const token = await issuer.sign(SERVICE, SIXTY);
    expect((await verifier.verifyAccessToken(token)).clientId).toBe(CLIENT);
    // The gateway verifies offline: revocation reaches it through the token's short lifetime.
    vi.useFakeTimers({ now: Date.now() + 66_000 });
    await refused(verifier.verifyAccessToken(token));
  });

  it('refuses a service token that lives longer than 60 seconds or is issued in the future', async () => {
    const { verifier, issuer } = await setup();
    await refused(verifier.verifyAccessToken(await issuer.sign(SERVICE, { expiresIn: '61s' })));
    await refused(verifier.verifyAccessToken(await issuer.sign(SERVICE, { expiresIn: '1h' })));
    // Signed 30 seconds ahead of the verifier's clock (the test issuer stamps iat from the clock).
    vi.useFakeTimers({ now: Date.now() + 30_000 });
    const early = await issuer.sign(SERVICE, SIXTY);
    vi.useRealTimers();
    await refused(verifier.verifyAccessToken(early));
  });

  it.each([
    ['client_id differs from sub', { client_id: 'aksvc_other' }],
    ['no owner type', { owner_type: undefined }],
    ['an unknown owner type', { owner_type: 'organization' }],
    ['an empty owner id', { owner_id: '' }],
    ['a grant id', { grant_id: 'grant-1' }],
    ['an actor', { act: { sub: 'someone' } }],
  ])('refuses a service token with %s', async (_label, change) => {
    const { verifier, issuer } = await setup();
    await refused(verifier.verifyAccessToken(await issuer.sign({ ...SERVICE, ...change }, SIXTY)));
  });

  it('refuses an unknown principal type instead of guessing', async () => {
    const { verifier, issuer } = await setup();
    await refused(verifier.verifyAccessToken(await issuer.sign({ sub: 'agent-1', principal_type: 'agent' })));
  });

  it('ignores a leaked or misissued scope the service principal may never hold', async () => {
    const { verifier, issuer } = await setup();
    const scope = [
      'skills:read',
      'mcp:invoke',
      'account:read',
      'account:financial:read',
      'contributor:write',
      'build-with-ak:write',
      'events:read',
    ].join(' ');
    const info = await verifier.verifyAccessToken(await issuer.sign({ ...SERVICE, scope }, SIXTY));
    // Every scope check, including the HTTP scope challenge, reads AuthInfo.scopes.
    expect(info.scopes).toEqual(['skills:read', 'mcp:invoke']);
    expect(principalOf(info)?.scopes).toEqual(['skills:read', 'mcp:invoke']);
  });

  it('treats a token whose sub is its client_id as a service principal even unmarked', async () => {
    const { verifier, issuer } = await setup();
    const info = await verifier.verifyAccessToken(
      await issuer.sign({ sub: 'ci-client', client_id: 'ci-client', scope: 'skills:read account:read' }),
    );
    expect(principalOf(info)).toMatchObject({ kind: 'service', scopes: ['skills:read'] });
    expect(principalOf(info)?.serviceOwner).toBeUndefined();
  });
});

describe('user and delegated principals', () => {
  it('keeps a user token as a user principal with its scopes unchanged', async () => {
    const { verifier, issuer } = await setup();
    const info = await verifier.verifyAccessToken(
      await issuer.sign({ sub: OWNER, scope: 'skills:read account:read', grant_id: 'grant-1' }),
    );
    expect(principalOf(info)).toMatchObject({
      kind: 'user',
      subject: OWNER,
      clientId: 'client-1',
      scopes: ['skills:read', 'account:read'],
      grantId: 'grant-1',
    });
  });

  it('records the delegation chain of a delegated token, nearest actor first', async () => {
    const { verifier, issuer } = await setup();
    const token = await issuer.sign({ sub: OWNER, act: { sub: 'agent-b', act: { sub: 'agent-a' } } });
    expect(principalOf(await verifier.verifyAccessToken(token))).toMatchObject({
      kind: 'delegated',
      subject: OWNER,
      actors: ['agent-b', 'agent-a'],
    });
  });

  it.each([
    ['a string actor', 'agent'],
    ['an actor without sub', { client: 'agent' }],
    ['an empty actor sub', { sub: '' }],
    ['an array actor', [{ sub: 'agent' }]],
    [
      'a chain deeper than four',
      { sub: 'a', act: { sub: 'b', act: { sub: 'c', act: { sub: 'd', act: { sub: 'e' } } } } },
    ],
  ])('refuses %s', async (_label, act) => {
    const { verifier, issuer } = await setup();
    await refused(verifier.verifyAccessToken(await issuer.sign({ sub: OWNER, act })));
  });
});

describe('principal rules', () => {
  const info = (extra: Record<string, unknown>, scopes: string[]): AuthInfo => ({
    token: 't',
    clientId: 'c',
    scopes,
    extra,
  });

  it('narrows a custom verifier that reports a service principal with broad scopes', () => {
    const principal = principalOf(info({ subject: 'svc', principalKind: 'service' }, ['mcp:manage', 'account:read']));
    expect(principal).toMatchObject({ kind: 'service', scopes: ['mcp:manage'] });
  });

  it('treats auth info without a principal kind as a user, as before kinds existed', () => {
    expect(principalOf(info({ subject: 'u' }, ['account:read']))).toMatchObject({
      kind: 'user',
      scopes: ['account:read'],
    });
  });

  it('refuses auth info that names the gateway-internal or an unknown principal kind', () => {
    for (const principalKind of ['system', 'robot', '', null, 1]) {
      const refusal = (() => {
        try {
          principalOf(info({ subject: 'u', principalKind }, ['mcp:manage']));
        } catch (error) {
          return error;
        }
      })();
      expect(refusal).toBeInstanceOf(OAuthError);
      expect((refusal as OAuthError).code).toBe('invalid_token');
    }
  });

  it('gives a service principal only the gateway scopes and a system principal none', () => {
    expect(SERVICE_PRINCIPAL_SCOPES).toEqual(['skills:read', 'mcp:discover', 'mcp:invoke', 'mcp:manage']);
    expect(effectiveScopes('system', ['mcp:manage'])).toEqual([]);
    expect(effectiveScopes('user', ['a', 'a', 'b'])).toEqual(['a', 'b']);
  });

  it('lets only a person acting directly decide approvals', () => {
    const base = { subject: 's', clientId: 'c', scopes: ['mcp:manage'], expiresAt: 0 };
    expect(canDecideApprovals({ ...base, kind: 'user' })).toBe(true);
    // An enterprise principal is an organization's client acting for its linked user, not the
    // person: it neither decides approvals nor manages webhook subscriptions.
    for (const kind of ['service', 'delegated', 'enterprise', 'system'] as const) {
      expect(canDecideApprovals({ ...base, kind })).toBe(false);
    }
  });
});
