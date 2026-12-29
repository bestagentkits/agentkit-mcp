/// <reference path="../../../packages/core/src/store/node-sqlite-types.d.ts" />
import { parseConfig } from '@agentkit-mcp/core';
import { openNodeSqlite } from '@agentkit-mcp/core/node-sqlite';
import { describe, expect, it } from 'vitest';
import worker, { type Env } from '../src/index.js';
import { production, staging, wrangler } from './wrangler-config.js';

/** Synthetic 32-byte keyring (every byte 7); never a real key. */
const KEYRING = JSON.stringify({ k1: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))) });
/** The Worker secrets the hosted vars expect; synthetic values built at runtime. */
const SECRETS = {
  DATA_ENCRYPTION_KEYS: KEYRING,
  AGENTKIT_MCP_GATEWAY_CLIENT_SECRET: 's'.repeat(40),
  API_VAULT_DEVICE_GRANT_KEY: 'A'.repeat(43),
  SWARM_RUNTIME_KEY: 'k'.repeat(40),
  SWARM_OPENCODE_OWNER: 'person-1',
};
/** The Workers that staging binds. No test here calls them. */
const unused = () => Promise.reject(new Error('not called in this test'));
const SERVICES = {
  SWARM_RUNTIME: { fetch: unused },
  SWARM_GITHUB: { authorizeUrl: unused, identify: unused, resolve: unused, confirm: unused },
} as unknown as Pick<Env, 'SWARM_RUNTIME' | 'SWARM_GITHUB'>;
const FLAGS = ['SUBSCRIPTIONS_ENABLED', 'SUBSCRIPTION_SCHEDULING_ENABLED', 'SUBSCRIPTIONS_OPENCODE_GO_GATEWAY_ENABLED'];

describe('subscription flags in wrangler.jsonc', () => {
  it('keeps the local defaults off', () => {
    for (const flag of FLAGS) expect(wrangler.vars[flag]).toBeUndefined();
  });
  describe.each([
    ['staging', staging],
    ['production', production],
  ] as const)('%s', (environment, vars) => {
    it('enables device reporting only with a pinned console', () => {
      expect(vars.SUBSCRIPTIONS_ENABLED).toBe('true');
      const config = parseConfig({ ...vars, ...SECRETS }, { version: '1' });
      expect(config.subscriptionsEnabled).toBe(true);
      expect(config.subscriptionSchedulingEnabled).toBe(false);
      expect(config.subscriptionsOpenCodeGoGatewayEnabled).toBe(false);
      expect(config.consoleOAuthClientId).toBe(vars.CONSOLE_OAUTH_CLIENT_ID);
      const { CONSOLE_OAUTH_CLIENT_ID: _pinned, ...unpinned } = vars;
      expect(() => parseConfig({ ...unpinned, ...SECRETS }, { version: '1' })).toThrow(/CONSOLE_OAUTH_CLIENT_ID/);
    });
    it('requires authorization and requests management without invocation or reporting', async () => {
      const env = { ...(vars as unknown as Env), ...SECRETS, ...SERVICES, DB: openNodeSqlite() };
      const get = (path: string) => worker.fetch(new Request(new URL(path, vars.MCP_RESOURCE_URL)), env);
      expect((await get('/api/v1/subscriptions')).status).toBe(401);
      expect((await get('/api/v1/decisions/provider')).status).toBe(401);
      const metadata = await get('/.well-known/oauth-protected-resource/mcp');
      expect(metadata.status).toBe(200);
      const resource = (await metadata.json()) as { scopes_supported: string[] };
      expect(resource.scopes_supported.filter((scope) => scope.startsWith('ssh:')).sort()).toEqual(
        environment === 'staging'
          ? ['ssh:discover', 'ssh:files:export', 'ssh:files:read', 'ssh:files:write', 'ssh:run']
          : [],
      );
      const response = await get('/console/session/options');
      expect(response.status).toBe(200);
      const options = (await response.json()) as { scopes: string[] };
      expect(vars.ACCOUNT_API_AUDIENCE).toBe(`${vars.OAUTH_ISSUER}/api/account`);
      expect(options.scopes).toEqual([
        'mcp:manage',
        'observability:read',
        'subscriptions:manage',
        'swarm:manage',
        ...(environment === 'staging' ? ['ssh:manage', 'ssh:approve'] : []),
        'account:read',
        'skills:read',
      ]);
    });

    it('lists every gateway tool with its scopes in the hosted capability document', async () => {
      const env = { ...(vars as unknown as Env), ...SECRETS, ...SERVICES, DB: openNodeSqlite() };
      const res = await worker.fetch(new Request(new URL('/api/v1/capabilities', vars.MCP_RESOURCE_URL)), env);
      const document = (await res.json()) as {
        modules: { id: string; status: string }[];
        tools: { name: string; scopes: string[]; scopesAnyOf?: string[][] }[];
      };
      // More than eight gateway scopes are enforced on the gateway; the probe must still list its tools.
      expect(document.modules.find((entry) => entry.id === 'gateway')?.status).not.toContain('could not be listed');
      const tool = (name: string) => document.tools.find((entry) => entry.name === name);
      expect(tool('subscription_usage')?.scopes).toEqual(['subscriptions:read']);
      expect(tool('subscription_disconnect')?.scopes).toEqual(['subscriptions:manage']);
      expect(tool('subscription_connect')?.scopesAnyOf).toHaveLength(4);
      expect(tool('mcp_call_tool')?.scopes).toEqual(['mcp:invoke']);
      expect(tool('observability_get_overview')?.scopes).toEqual(['observability:read']);
      expect(tool('subscription_schedule')).toBeUndefined();
    });
  });
});
