import { describe, expect, it } from 'vitest';
import { createNodeGateway } from '../src/index.js';

/** Synthetic 32-byte keyring (every byte 7); never a real key. */
const KEYRING = JSON.stringify({ k1: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))) });
const ORIGIN = 'http://127.0.0.1:8787';
const ENV = {
  MCP_RESOURCE_URL: `${ORIGIN}/mcp`,
  OAUTH_ISSUER: 'https://as.test',
  AUTH_MODE: 'optional',
  DEPLOY_ENV: 'node-test',
  DATABASE_PATH: ':memory:',
  MODULES: 'gateway',
  DATA_ENCRYPTION_KEYS: KEYRING,
};

describe('node console', () => {
  it('serves nothing under /console unless CONSOLE_ENABLED is on', async () => {
    const gateway = await createNodeGateway(ENV);
    try {
      expect((await gateway.app.fetch(new Request(`${ORIGIN}/console`))).status).toBe(404);
      expect((await gateway.app.fetch(new Request(`${ORIGIN}/console/session`))).status).toBe(404);
    } finally {
      gateway.close();
    }
  });

  it('serves the console with its security headers when enabled', async () => {
    const gateway = await createNodeGateway({ ...ENV, CONSOLE_ENABLED: 'true' });
    try {
      const session = await gateway.app.fetch(new Request(`${ORIGIN}/console/session`));
      expect(session.status).toBe(401);
      expect((await session.json()).error).toBe('no_session');

      const shell = await gateway.app.fetch(new Request(`${ORIGIN}/console`));
      // 200 when the bundle was built (the adapter build does it first), 503 in a source-only checkout.
      expect([200, 503]).toContain(shell.status);
      expect(shell.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
      // The built shell is also marked no-transform so an edge cannot inject scripts; the 503 hint is not.
      expect(shell.headers.get('cache-control')).toBe(shell.status === 200 ? 'no-store, no-transform' : 'no-store');
    } finally {
      gateway.close();
    }
  });

  it('offers sign-in through the authorization server only with CONSOLE_OAUTH_CLIENT_ID', async () => {
    const plain = await createNodeGateway({ ...ENV, CONSOLE_ENABLED: 'true' });
    const sso = await createNodeGateway({ ...ENV, CONSOLE_ENABLED: 'true', CONSOLE_OAUTH_CLIENT_ID: 'console-client' });
    try {
      const options = (gateway: typeof plain) => gateway.app.fetch(new Request(`${ORIGIN}/console/session/options`));
      expect(await (await options(plain)).json()).toMatchObject({ authorizationServer: false });
      expect(await (await options(sso)).json()).toMatchObject({ authorizationServer: true });
      expect((await plain.app.fetch(new Request(`${ORIGIN}/console/login`))).status).toBe(404);
      // A callback without the login cookie never reaches the authorization server.
      const callback = await sso.app.fetch(new Request(`${ORIGIN}/console/callback?code=c&state=s`));
      expect(callback.status).toBe(303);
      expect(callback.headers.get('location')).toBe('/console?signin_error=login_expired');
    } finally {
      plain.close();
      sso.close();
    }
  });

  it('refuses to start the console without the keyring that seals its sessions', async () => {
    const { DATA_ENCRYPTION_KEYS: _keys, ...withoutKeys } = ENV;
    await expect(createNodeGateway({ ...withoutKeys, CONSOLE_ENABLED: 'true' })).rejects.toThrow(
      /CONSOLE_ENABLED needs DATA_ENCRYPTION_KEYS/,
    );
  });
});
