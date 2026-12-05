/// <reference path="../../../packages/core/src/store/node-sqlite-types.d.ts" />
import { openNodeSqlite } from '@agentkit-mcp/core/node-sqlite';
import { describe, expect, it } from 'vitest';
import worker, { type Env } from '../src/index.js';

/** Synthetic 32-byte keyring (every byte 7); never a real key. */
const KEYRING = JSON.stringify({ k1: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))) });

const env: Env = {
  MCP_RESOURCE_URL: 'https://staging.mcp.agentkit.best/mcp',
  OAUTH_ISSUER: 'https://staging.agentkit.best',
  AUTH_MODE: 'optional',
  DEPLOY_ENV: 'staging',
  MODULES: 'gateway',
  DATA_ENCRYPTION_KEYS: KEYRING,
  EMA_ENABLED: 'true',
  EMA_ADMIN_SUBJECTS: 'admin-a',
};

describe('worker enterprise-managed authorization', () => {
  it('serves the token endpoint with the organization registry as the entitlement, with nothing else configured', async () => {
    const withDb = { ...env, DB: openNodeSqlite() };
    const res = await worker.fetch(new Request('https://staging.mcp.agentkit.best/api/v1/capabilities'), withDb);
    expect(res.status).toBe(200);
    const capabilities = await res.json();
    expect(capabilities.modules.find((module: { id: string }) => module.id === 'gateway').enabled).toBe(true);
    expect(capabilities.auth.enterpriseManaged).toMatchObject({
      entitlement: 'organization-registry',
      verified: false,
    });
    const token = await worker.fetch(
      new Request('https://staging.mcp.agentkit.best/api/v1/ema/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'grant_type=client_credentials',
      }),
      withDb,
    );
    expect(token.status).toBe(400);
    expect((await token.json()).error).toBe('unsupported_grant_type');
  });
});
