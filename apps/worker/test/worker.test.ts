import { describe, expect, it, vi } from 'vitest';
import worker, { type Env } from '../src/index.js';

const env: Env = {
  MCP_RESOURCE_URL: 'https://staging.mcp.agentkit.best/mcp',
  OAUTH_ISSUER: 'https://staging.agentkit.best',
  AUTH_MODE: 'optional',
  DEPLOY_ENV: 'staging',
};

const headers = {
  host: 'staging.mcp.agentkit.best',
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
};

describe('worker entry', () => {
  it('serves health with the staging environment', async () => {
    const res = await worker.fetch(new Request('https://staging.mcp.agentkit.best/healthz'), env);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ environment: 'staging' });
  });

  it('answers an anonymous legacy initialize in optional auth mode', async () => {
    const res = await worker.fetch(
      new Request('https://staging.mcp.agentkit.best/mcp', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } },
        }),
      }),
      env,
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('agentkit-mcp');
  });

  it('returns 503 without leaking details when configuration is invalid', async () => {
    const res = await worker.fetch(new Request('https://x.test/healthz'), { ...env, MCP_RESOURCE_URL: 'not a url' });
    expect(res.status).toBe(503);
    expect(await res.text()).not.toContain('not a url');
  });

  it('refuses to serve with an owner pin that is not a single subject id', async () => {
    const res = await worker.fetch(new Request('https://staging.mcp.agentkit.best/healthz'), {
      ...env,
      GATEWAY_OWNER_SUBJECT: 'user-1 user-2',
    });
    expect(res.status).toBe(503);
    expect(await res.text()).not.toContain('user-2');
  });

  it('serves normally with a valid owner pin and reports it in the capability registry', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const pinned = { ...env, GATEWAY_OWNER_SUBJECT: '6f1c2a3e-0b7d-4c55-9a10-2f3e4d5c6b7a' };
    const res = await worker.fetch(new Request('https://staging.mcp.agentkit.best/api/v1/capabilities'), pinned);
    expect(res.status).toBe(200);
    expect((await res.json()).auth.ownerPinned).toBe(true);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('serves a changed registration proof without a redeploy', async () => {
    const url = 'https://staging.mcp.agentkit.best/.well-known/agentkit-mcp-gateway';
    expect((await worker.fetch(new Request(url), env)).status).toBe(404);
    const first = `akgw_${'a'.repeat(43)}`;
    const second = `akgw_${'b'.repeat(43)}`;
    expect(await (await worker.fetch(new Request(url), { ...env, GATEWAY_VERIFICATION_TOKENS: first })).text()).toBe(
      `${first}\n`,
    );
    // Only this key changed: the cached app is rebuilt with the new tokens.
    expect(await (await worker.fetch(new Request(url), { ...env, GATEWAY_VERIFICATION_TOKENS: second })).text()).toBe(
      `${second}\n`,
    );
  });

  it('logs a warning, without the value, for an owner pin that is not a lowercase UUID', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const res = await worker.fetch(new Request('https://staging.mcp.agentkit.best/healthz'), {
      ...env,
      GATEWAY_OWNER_SUBJECT: 'owner-x',
    });
    expect(res.status).toBe(200);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('GATEWAY_OWNER_SUBJECT does not look like'));
    expect(JSON.stringify(warn.mock.calls)).not.toContain('owner-x');
    warn.mockRestore();
  });

  it('requires a token in required mode', async () => {
    const res = await worker.fetch(
      new Request('https://staging.mcp.agentkit.best/mcp', {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      }),
      { ...env, AUTH_MODE: 'required' },
    );
    expect(res.status).toBe(401);
  });
});
