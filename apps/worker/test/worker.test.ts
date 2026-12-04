import { describe, expect, it } from 'vitest';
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

  it('serves normally with a valid owner pin', async () => {
    const res = await worker.fetch(new Request('https://staging.mcp.agentkit.best/healthz'), {
      ...env,
      GATEWAY_OWNER_SUBJECT: 'user-1',
    });
    expect(res.status).toBe(200);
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
