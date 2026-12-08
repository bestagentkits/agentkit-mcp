import { SignJWT } from 'jose';
import { describe, expect, it } from 'vitest';
import { createTokenVerifier } from '../src/auth/verifier.js';
import { parseConfig } from '../src/config.js';
import { createGatewayApp } from '../src/http-app.js';
import { BUILTIN_SKILL_FILES } from '../src/skills/builtin-skills.js';
import { createStaticSkillProvider } from '../src/skills/skill-provider.js';
import { connectClient, createTestApp, ISSUER, RESOURCE, rpc } from './helpers.js';

const MODERN = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientCapabilities': { extensions: { 'io.modelcontextprotocol/skills': {} } },
};

function modern(method: string, params: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  const req = rpc(method, { ...params, _meta: MODERN });
  return {
    ...req,
    headers: { ...req.headers, 'mcp-protocol-version': '2026-07-28', 'mcp-method': method, ...headers },
  };
}

async function body(res: Response) {
  const text = await res.text();
  const data = text.split('\n').find((line) => line.startsWith('data: '));
  return JSON.parse(data ? data.slice(6) : text);
}

describe('Origin validation and CORS on the MCP endpoint', () => {
  it('rejects a foreign Origin with 403', async () => {
    const { fetchApp } = await createTestApp({ AUTH_MODE: 'optional' });
    const res = await fetchApp(RESOURCE, modern('tools/list', {}, { origin: 'https://evil.example' }));
    expect(res.status).toBe(403);
  });

  it('allows a configured Origin and answers its preflight without credentials', async () => {
    const { fetchApp } = await createTestApp({ AUTH_MODE: 'required', ALLOWED_ORIGINS: 'https://app.example' });
    const preflight = await fetchApp(RESOURCE, {
      method: 'OPTIONS',
      headers: { host: 'gw.test', origin: 'https://app.example', 'access-control-request-method': 'POST' },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe('https://app.example');
    expect(preflight.headers.get('access-control-allow-headers')).toMatch(/Authorization/);
    // Stateless serving has no session or stream resumption to offer.
    expect(preflight.headers.get('access-control-allow-headers')).not.toMatch(/Mcp-Session-Id|Last-Event-ID/i);

    const challenged = await fetchApp(RESOURCE, modern('tools/list', {}, { origin: 'https://app.example' }));
    expect(challenged.status).toBe(401);
    expect(challenged.headers.get('access-control-allow-origin')).toBe('https://app.example');
    expect(challenged.headers.get('access-control-expose-headers')).toMatch(/WWW-Authenticate/);
    expect(challenged.headers.get('access-control-expose-headers')).not.toMatch(/Mcp-Session-Id/i);
  });

  it('offers browsers only the methods the stateless transport serves', async () => {
    const { fetchApp } = await createTestApp({ AUTH_MODE: 'optional', ALLOWED_ORIGINS: 'https://app.example' });
    const preflight = await fetchApp(RESOURCE, {
      method: 'OPTIONS',
      headers: { host: 'gw.test', origin: 'https://app.example', 'access-control-request-method': 'DELETE' },
    });
    expect(preflight.headers.get('access-control-allow-methods')).toBe('POST, OPTIONS');
    for (const method of ['GET', 'DELETE']) {
      const res = await fetchApp(RESOURCE, {
        method,
        headers: { host: 'gw.test', origin: 'https://app.example', accept: 'application/json, text/event-stream' },
      });
      expect(res.status, method).toBe(405);
      expect(res.headers.get('allow'), method).toBe('POST');
      expect(res.headers.get('access-control-allow-methods'), method).toBe('POST, OPTIONS');
    }
  });

  it('matches scheme and port, so another localhost port is a foreign origin', async () => {
    const { fetchApp } = await createTestApp({ MCP_RESOURCE_URL: 'http://127.0.0.1:8787/mcp', AUTH_MODE: 'disabled' });
    const call = (origin: string) =>
      fetchApp('http://127.0.0.1:8787/mcp', modern('tools/list', {}, { host: '127.0.0.1:8787', origin }));
    expect((await call('http://localhost:8787')).status).toBe(200);
    expect((await call('http://localhost:3000')).status).toBe(403);
    expect((await call('https://127.0.0.1:8787')).status).toBe(403);
  });

  it('rejects ALLOWED_ORIGINS entries that are not bare origins', async () => {
    await expect(createTestApp({ ALLOWED_ORIGINS: 'app.example' })).rejects.toThrow(/ALLOWED_ORIGINS/);
    await expect(createTestApp({ ALLOWED_ORIGINS: 'https://app.example/path' })).rejects.toThrow(/bare origins/);
  });

  it('treats an empty Origin header as absent', async () => {
    const { fetchApp } = await createTestApp({ AUTH_MODE: 'optional' });
    expect((await fetchApp(RESOURCE, modern('tools/list', {}, { origin: '' }))).status).toBe(200);
  });

  it('leaves requests without an Origin unaffected', async () => {
    const { fetchApp } = await createTestApp({ AUTH_MODE: 'optional' });
    const res = await fetchApp(RESOURCE, modern('tools/list'));
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });
});

describe('token verification hardening', () => {
  it('rejects HS256 and unsigned tokens (algorithm confusion)', async () => {
    const { fetchApp } = await createTestApp();
    const hs256 = await new SignJWT({ scope: 'skills:read', client_id: 'c' })
      .setProtectedHeader({ alg: 'HS256', typ: 'at+jwt', kid: 'test-key' })
      .setIssuer(ISSUER)
      .setAudience(RESOURCE)
      .setSubject('user-1')
      .setExpirationTime('5m')
      .sign(new TextEncoder().encode('a-shared-secret-that-is-long-enough-123'));
    const header = btoa(JSON.stringify({ alg: 'none', typ: 'at+jwt' })).replace(/=+$/, '');
    const claims = btoa(
      JSON.stringify({ iss: ISSUER, aud: RESOURCE, sub: 'user-1', exp: Math.floor(Date.now() / 1000) + 300 }),
    ).replace(/=+$/, '');
    for (const token of [hs256, `${header}.${claims}.`]) {
      const res = await fetchApp(RESOURCE, modern('tools/list', {}, { authorization: `Bearer ${token}` }));
      expect(res.status).toBe(401);
    }
  });

  it('rejects HS256 even when the key set would hand out a matching symmetric key', async () => {
    const config = parseConfig(
      { MCP_RESOURCE_URL: RESOURCE, OAUTH_ISSUER: ISSUER, AUTH_MODE: 'required' },
      { version: '0.0.0-test' },
    );
    const secret = new TextEncoder().encode('a-shared-secret-that-is-long-enough-123');
    const verifier = createTokenVerifier(config, async () => secret);
    const token = await new SignJWT({ scope: 'skills:read', client_id: 'c' })
      .setProtectedHeader({ alg: 'HS256', typ: 'at+jwt' })
      .setIssuer(ISSUER)
      .setAudience(RESOURCE)
      .setSubject('user-1')
      .setExpirationTime('5m')
      .sign(secret);
    await expect(verifier.verifyAccessToken(token)).rejects.toThrow(/invalid, expired or not issued/);
  });

  it('rejects a token that is not typed at+jwt', async () => {
    const { fetchApp, issuer } = await createTestApp();
    const plainJwt = await issuer.sign({}, { typ: 'JWT' });
    const res = await fetchApp(RESOURCE, modern('tools/list', {}, { authorization: `Bearer ${plainJwt}` }));
    expect(res.status).toBe(401);
  });

  it('rejects a non-Bearer Authorization header in optional mode', async () => {
    const { fetchApp } = await createTestApp({ AUTH_MODE: 'optional' });
    const res = await fetchApp(RESOURCE, modern('tools/list', {}, { authorization: 'Basic dXNlcjpwYXNz' }));
    expect(res.status).toBe(401);
  });

  it('answers 503, not 401, when the issuer keys are unreachable', async () => {
    const config = parseConfig(
      { MCP_RESOURCE_URL: RESOURCE, OAUTH_ISSUER: ISSUER, AUTH_MODE: 'required' },
      { version: '0.0.0-test' },
    );
    const unreachable = async () => {
      throw new TypeError('fetch failed');
    };
    const verifier = createTokenVerifier(config, unreachable);
    const skills = await createStaticSkillProvider(BUILTIN_SKILL_FILES);
    const app = createGatewayApp({ config, skills, verifyAccessToken: verifier.verifyAccessToken });
    const { issuer } = await createTestApp();
    const token = await issuer.sign();
    const res = await app.fetch(new Request(RESOURCE, modern('tools/list', {}, { authorization: `Bearer ${token}` })));
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('5');
  });

  it('serves an authenticated 2026-07-28 request with the principal', async () => {
    const { fetchApp, issuer } = await createTestApp();
    const token = await issuer.sign({ sub: 'user-42' });
    const res = await fetchApp(
      RESOURCE,
      modern(
        'tools/call',
        { name: 'server_info', arguments: {} },
        { authorization: `Bearer ${token}`, 'mcp-name': 'server_info' },
      ),
    );
    const json = await body(res);
    expect(json.error, JSON.stringify(json.error)).toBeUndefined();
    expect(json.result.structuredContent.principal.subject).toBe('user-42');
  });
});

describe('skills/list cursors', () => {
  it('rejects a malformed cursor with Invalid params', async () => {
    const { fetchApp } = await createTestApp({ AUTH_MODE: 'optional' });
    for (const cursor of ['10abc', '-1', '999999']) {
      const json = await body(await fetchApp(RESOURCE, modern('skills/list', { cursor })));
      expect(json.error?.code, cursor).toBe(-32602);
    }
  });
});

describe('advertised scopes', () => {
  it('advertises only scopes this build enforces', async () => {
    const { fetchApp, issuer } = await createTestApp();
    const res = await fetchApp('https://gw.test/.well-known/oauth-protected-resource/mcp');
    expect((await res.json()).scopes_supported).toEqual(['skills:read']);
    // skills:read is enforced: a token without it is refused, the same token with it is served.
    const call = { name: 'skills_list_available', arguments: {} };
    const without = await connectClient(fetchApp, await issuer.sign({ scope: '' }));
    await expect(without.callTool(call)).rejects.toThrow(/Insufficient scope.*skills:read/);
    await without.close();
    const holder = await connectClient(fetchApp, await issuer.sign({ scope: 'skills:read' }));
    expect((await holder.callTool(call)).isError).toBeFalsy();
    await holder.close();
  });
});

describe('loopback development', () => {
  it('accepts localhost and 127.0.0.1 for a loopback resource and nothing else', async () => {
    const { fetchApp } = await createTestApp({
      MCP_RESOURCE_URL: 'http://127.0.0.1:8787/mcp',
      AUTH_MODE: 'disabled',
    });
    for (const host of ['localhost:8787', '127.0.0.1:8787']) {
      const res = await fetchApp('http://127.0.0.1:8787/healthz', { headers: { host } });
      expect(res.status, host).toBe(200);
    }
    const foreign = await fetchApp('http://127.0.0.1:8787/healthz', {
      headers: { host: 'agentkit-mcp-dev.workers.dev' },
    });
    expect(foreign.status).toBe(403);
  });
});
