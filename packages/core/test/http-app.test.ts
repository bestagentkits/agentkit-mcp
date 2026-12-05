import { describe, expect, it } from 'vitest';
import { connectClient, createTestApp, ISSUER, RESOURCE, rpc } from './helpers.js';

describe('gateway HTTP surface', () => {
  it('serves health and protected resource metadata', async () => {
    const { fetchApp } = await createTestApp();
    const health = await fetchApp('https://gw.test/healthz');
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ status: 'ok', environment: 'test' });

    const prm = await fetchApp('https://gw.test/.well-known/oauth-protected-resource/mcp');
    expect(prm.status).toBe(200);
    expect(await prm.json()).toMatchObject({ resource: RESOURCE, authorization_servers: [ISSUER] });
  });

  it('rejects a foreign Host header (DNS rebinding)', async () => {
    const { app } = await createTestApp();
    const res = await app.fetch(new Request('https://evil.test/healthz'));
    expect(res.status).toBe(403);
  });

  it('serves a self-hosted registration proof only when tokens are configured', async () => {
    const off = await createTestApp();
    expect((await off.fetchApp('https://gw.test/.well-known/agentkit-mcp-gateway')).status).toBe(404);

    const { fetchApp } = await createTestApp({
      GATEWAY_VERIFICATION_TOKENS:
        'akgw_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa, akgw_B-_9B-_9B-_9B-_9B-_9B-_9B-_9B-_9B-_9B-_9B-_9',
    });
    // The authorization server fetches it without credentials, even on a required-auth instance.
    const proof = await fetchApp('https://gw.test/.well-known/agentkit-mcp-gateway');
    expect(proof.status).toBe(200);
    expect(proof.headers.get('content-type')).toMatch(/^text\/plain/);
    expect(proof.headers.get('cache-control')).toBe('no-store');
    expect(await proof.text()).toBe(
      'akgw_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\nakgw_B-_9B-_9B-_9B-_9B-_9B-_9B-_9B-_9B-_9B-_9B-_9\n',
    );
    // The Host check still applies to the public proof.
    const { app } = await createTestApp({ GATEWAY_VERIFICATION_TOKENS: `akgw_${'a'.repeat(43)}` });
    expect((await app.fetch(new Request('https://evil.test/.well-known/agentkit-mcp-gateway'))).status).toBe(403);
  });

  it('answers unknown routes with a JSON 404', async () => {
    const { fetchApp } = await createTestApp();
    const res = await fetchApp('https://gw.test/nope');
    expect(res.status).toBe(404);
  });
});

describe('authorization (AUTH_MODE=required)', () => {
  it('challenges an anonymous request with the resource metadata URL', async () => {
    const { fetchApp } = await createTestApp();
    const res = await fetchApp(RESOURCE, rpc('tools/list'));
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toContain(
      'resource_metadata="https://gw.test/.well-known/oauth-protected-resource/mcp"',
    );
  });

  it.each([
    ['wrong audience', { aud: 'https://mcp.agentkit.best/mcp' }],
    ['wrong issuer', { iss: 'https://evil.test' }],
  ])('rejects a token with %s', async (_label, claims) => {
    const { fetchApp, issuer } = await createTestApp();
    const token = await issuer.sign(claims);
    const res = await fetchApp(RESOURCE, {
      ...rpc('tools/list'),
      headers: { ...rpc('tools/list').headers, authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(401);
  });

  it('rejects an expired token', async () => {
    const { fetchApp, issuer } = await createTestApp();
    const token = await issuer.sign({}, { expiresIn: Math.floor(Date.now() / 1000) - 60 });
    const req = rpc('tools/list');
    const res = await fetchApp(RESOURCE, { ...req, headers: { ...req.headers, authorization: `Bearer ${token}` } });
    expect(res.status).toBe(401);
  });

  it('rejects a token signed by an unknown key', async () => {
    const { fetchApp } = await createTestApp();
    const other = await (await import('./helpers.js')).createTestIssuer();
    const token = await other.sign();
    const req = rpc('tools/list');
    const res = await fetchApp(RESOURCE, { ...req, headers: { ...req.headers, authorization: `Bearer ${token}` } });
    expect(res.status).toBe(401);
  });

  it('serves a valid token and reports the principal in server_info', async () => {
    const { fetchApp, issuer } = await createTestApp();
    const token = await issuer.sign({ sub: 'user-42', scope: 'skills:read skills:install' });
    const client = await connectClient(fetchApp, token);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(
      expect.arrayContaining(['server_info', 'server_health', 'skills_search', 'skills_read']),
    );
    const info = await client.callTool({ name: 'server_info', arguments: {} });
    expect(info.structuredContent).toMatchObject({
      resource: RESOURCE,
      principal: { subject: 'user-42', scopes: ['skills:read', 'skills:install'] },
    });
    await client.close();
  });
});

describe('AUTH_MODE=optional', () => {
  it('lets anonymous callers reach public capabilities', async () => {
    const { fetchApp } = await createTestApp({ AUTH_MODE: 'optional' });
    const client = await connectClient(fetchApp);
    const info = await client.callTool({ name: 'server_info', arguments: {} });
    expect(info.structuredContent).toMatchObject({ principal: null, authMode: 'optional' });
    await client.close();
  });

  it('still rejects an invalid presented token', async () => {
    const { fetchApp } = await createTestApp({ AUTH_MODE: 'optional' });
    const req = rpc('tools/list');
    const res = await fetchApp(RESOURCE, { ...req, headers: { ...req.headers, authorization: 'Bearer not-a-jwt' } });
    expect(res.status).toBe(401);
  });
});
