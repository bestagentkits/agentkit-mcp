import { OAuthError } from '@modelcontextprotocol/server';
import { describe, expect, it } from 'vitest';
import { createTokenVerifier } from '../../src/auth/verifier.js';
import { parseConfig } from '../../src/config.js';
import { createTestApp, createTestIssuer, ISSUER, RESOURCE, rpc } from '../helpers.js';

const OWNER = '6f1c2a3e-0b7d-4c55-9a10-2f3e4d5c6b7a';
const OTHER = '0d9e8f7a-6b5c-4d3e-8f2a-1b0c9d8e7f6a';

async function pinnedVerifier(ownerSubject?: string) {
  const env: Record<string, string> = { MCP_RESOURCE_URL: RESOURCE, OAUTH_ISSUER: ISSUER, AUTH_MODE: 'required' };
  if (ownerSubject !== undefined) env.GATEWAY_OWNER_SUBJECT = ownerSubject;
  const config = parseConfig(env, { version: '0.0.0-test' });
  const issuer = await createTestIssuer();
  return { verifier: createTokenVerifier(config, issuer.keySet), issuer };
}

async function refusal(promise: Promise<unknown>): Promise<OAuthError> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(OAuthError);
  return error as OAuthError;
}

describe('owner pin in the token verifier', () => {
  it('accepts a token of the pinned owner', async () => {
    const { verifier, issuer } = await pinnedVerifier(OWNER);
    const info = await verifier.verifyAccessToken(await issuer.sign({ sub: OWNER }));
    expect(info.extra?.subject).toBe(OWNER);
  });

  it('refuses another user with the same invalid_token answer as a bad signature', async () => {
    const { verifier, issuer } = await pinnedVerifier(OWNER);
    const foreign = await refusal(verifier.verifyAccessToken(await issuer.sign({ sub: OTHER })));
    const forged = await refusal(verifier.verifyAccessToken(`${(await issuer.sign({ sub: OWNER })).slice(0, -4)}AAAA`));
    expect(foreign.code).toBe('invalid_token');
    expect(foreign.message).toBe(forged.message);
    expect(foreign.message).not.toContain(OTHER);
    expect(foreign.message).not.toContain(OWNER);
  });

  it('accepts a service client acting for the pinned owner', async () => {
    const { verifier, issuer } = await pinnedVerifier(OWNER);
    const delegated = await issuer.sign({ sub: OWNER, client_id: 'ci-service', act: { sub: 'ci-service' } });
    const info = await verifier.verifyAccessToken(delegated);
    expect(info.clientId).toBe('ci-service');
    expect(info.extra?.subject).toBe(OWNER);
  });

  it('refuses a service client acting for another owner', async () => {
    const { verifier, issuer } = await pinnedVerifier(OWNER);
    const delegated = await issuer.sign({ sub: OTHER, client_id: 'ci-service', act: { sub: 'ci-service' } });
    expect((await refusal(verifier.verifyAccessToken(delegated))).code).toBe('invalid_token');
  });

  it('refuses a client credentials token, which names only its client and no owner', async () => {
    const { verifier, issuer } = await pinnedVerifier(OWNER);
    const clientOnly = await issuer.sign({ sub: 'ci-service', client_id: 'ci-service' });
    expect((await refusal(verifier.verifyAccessToken(clientOnly))).code).toBe('invalid_token');
    // Pinning the client id itself does not turn the client into an owner.
    const pinnedToClient = await pinnedVerifier('ci-service');
    const token = await pinnedToClient.issuer.sign({ sub: 'ci-service', client_id: 'ci-service' });
    expect((await refusal(pinnedToClient.verifier.verifyAccessToken(token))).code).toBe('invalid_token');
  });

  it('resolves a service client token to the user that owns the client', async () => {
    const { verifier, issuer } = await pinnedVerifier(OWNER);
    const claims = { sub: 'aksvc_1', client_id: 'aksvc_1', principal_type: 'service' };
    const own = await issuer.sign({ ...claims, owner_type: 'user', owner_id: OWNER });
    expect((await verifier.verifyAccessToken(own)).clientId).toBe('aksvc_1');
    const foreign = await issuer.sign({ ...claims, owner_type: 'user', owner_id: OTHER });
    expect((await refusal(verifier.verifyAccessToken(foreign))).code).toBe('invalid_token');
  });

  it('refuses a service client owned by a team, whose members cannot be checked offline', async () => {
    const { verifier, issuer } = await pinnedVerifier(OWNER);
    const team = await issuer.sign({
      sub: 'aksvc_2',
      client_id: 'aksvc_2',
      principal_type: 'service',
      owner_type: 'team',
      owner_id: OWNER,
    });
    expect((await refusal(verifier.verifyAccessToken(team))).code).toBe('invalid_token');
  });

  it('accepts every subject, including client credentials tokens, when unset', async () => {
    const { verifier, issuer } = await pinnedVerifier();
    for (const claims of [{ sub: OWNER }, { sub: OTHER }, { sub: 'ci-service', client_id: 'ci-service' }]) {
      const info = await verifier.verifyAccessToken(await issuer.sign(claims));
      expect(info.extra?.subject).toBe(claims.sub);
    }
  });

  it('treats an empty or blank setting as unset', async () => {
    for (const value of ['', '   ']) {
      const { verifier, issuer } = await pinnedVerifier(value);
      const info = await verifier.verifyAccessToken(await issuer.sign({ sub: OTHER }));
      expect(info.extra?.subject).toBe(OTHER);
    }
  });
});

describe('owner pin on the MCP endpoint', () => {
  it('answers a foreign subject with the standard 401 challenge', async () => {
    const { fetchApp, issuer } = await createTestApp({ GATEWAY_OWNER_SUBJECT: OWNER });
    const call = (token: string) =>
      fetchApp(RESOURCE, {
        ...rpc('tools/list'),
        headers: { ...rpc('tools/list').headers, authorization: `Bearer ${token}` },
      });

    const foreign = await call(await issuer.sign({ sub: OTHER }));
    const garbage = await call('not-a-jwt');
    expect(foreign.status).toBe(401);
    expect(garbage.status).toBe(401);
    expect(foreign.headers.get('www-authenticate')).toBe(garbage.headers.get('www-authenticate'));
    expect(foreign.headers.get('www-authenticate')).toContain('invalid_token');
    expect(await foreign.text()).toBe(await garbage.text());

    const own = await call(await issuer.sign({ sub: OWNER }));
    expect(own.status).toBe(200);
  });
});
