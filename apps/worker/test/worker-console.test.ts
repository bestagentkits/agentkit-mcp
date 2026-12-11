/// <reference path="../../../packages/core/src/store/node-sqlite-types.d.ts" />
import { openNodeSqlite } from '@agentkit-mcp/core/node-sqlite';
import { describe, expect, it } from 'vitest';
import worker, { type Env } from '../src/index.js';

/** Synthetic 32-byte keyring (every byte 7); never a real key. */
const KEYRING = JSON.stringify({ k1: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))) });
const ORIGIN = 'https://staging.mcp.agentkit.best';

const baseEnv: Env = {
  MCP_RESOURCE_URL: `${ORIGIN}/mcp`,
  OAUTH_ISSUER: 'https://staging.agentkit.best',
  AUTH_MODE: 'optional',
  DEPLOY_ENV: 'staging',
  MODULES: 'gateway',
  DATA_ENCRYPTION_KEYS: KEYRING,
};

describe('worker console', () => {
  it('serves the console only with CONSOLE_ENABLED, as staging sets it', async () => {
    const off = { ...baseEnv, DB: openNodeSqlite() };
    expect((await worker.fetch(new Request(`${ORIGIN}/console`), off)).status).toBe(404);

    const on = { ...baseEnv, CONSOLE_ENABLED: 'true', DB: openNodeSqlite() };
    const session = await worker.fetch(new Request(`${ORIGIN}/console/session`), on);
    expect(session.status).toBe(401);
    expect((await session.json()).error).toBe('no_session');
    const shell = await worker.fetch(new Request(`${ORIGIN}/console/connections`), on);
    // 200 once `wrangler` ran the console build; 503 when tests run on sources alone.
    expect([200, 503]).toContain(shell.status);
    expect(shell.headers.get('content-security-policy')).toContain("script-src 'self'");
    expect(shell.headers.get('x-frame-options')).toBe('DENY');
  });

  it('offers sign-in through the authorization server when CONSOLE_OAUTH_CLIENT_ID is set', async () => {
    const plain = { ...baseEnv, CONSOLE_ENABLED: 'true', DB: openNodeSqlite() };
    const options = await worker.fetch(new Request(`${ORIGIN}/console/session/options`), plain);
    expect(await options.json()).toMatchObject({ authorizationServer: false });
    expect((await worker.fetch(new Request(`${ORIGIN}/console/login`), plain)).status).toBe(404);

    const sso = { ...plain, CONSOLE_OAUTH_CLIENT_ID: 'console-client', DB: openNodeSqlite() };
    const enabled = await worker.fetch(new Request(`${ORIGIN}/console/session/options`), sso);
    expect(await enabled.json()).toMatchObject({ authorizationServer: true });
    const callback = await worker.fetch(new Request(`${ORIGIN}/console/callback?code=c&state=s`), sso);
    expect(callback.status).toBe(303);
    expect(callback.headers.get('location')).toBe('/console?signin_error=login_expired');
  });

  it('refuses a cross-site sign-in before reading the token', async () => {
    const on = { ...baseEnv, CONSOLE_ENABLED: 'true', DB: openNodeSqlite() };
    const response = await worker.fetch(
      new Request(`${ORIGIN}/console/session`, {
        method: 'POST',
        headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
        body: JSON.stringify({ token: 'not-a-token' }),
      }),
      on,
    );
    expect(response.status).toBe(403);
    expect((await response.json()).error).toBe('forbidden_origin');
  });
});
