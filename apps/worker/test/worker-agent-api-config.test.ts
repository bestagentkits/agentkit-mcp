/// <reference path="../../../packages/core/src/store/node-sqlite-types.d.ts" />
import { openNodeSqlite } from '@agentkit-mcp/core/node-sqlite';
import { describe, expect, it } from 'vitest';
import worker, { type Env } from '../src/index.js';
import { production, staging, type Vars } from './wrangler-config.js';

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

const AGENT_TOOLS = ['search', 'describe', 'read', 'write', 'action'].map((name) => `agentkit_api_${name}`);

async function get(vars: Vars, path: string): Promise<unknown> {
  const env = { ...(vars as unknown as Env), ...SECRETS, ...SERVICES, DB: openNodeSqlite() };
  const response = await worker.fetch(new Request(new URL(path, vars.MCP_RESOURCE_URL)), env);
  expect(response.status).toBe(200);
  return response.json();
}

const advertised = async (vars: Vars): Promise<string[]> =>
  ((await get(vars, '/.well-known/oauth-protected-resource/mcp')) as { scopes_supported: string[] }).scopes_supported;

const modules = (vars: Vars): string[] => (vars.MODULES ?? '').split(',').map((entry) => entry.trim());

describe('AgentKit website modules in wrangler.jsonc', () => {
  it('turns on the website, account and contributor modules on staging with their issuer audiences', () => {
    expect(modules(staging)).toEqual(expect.arrayContaining(['account', 'contributor', 'agentkit_api']));
    expect(staging.ACCOUNT_API_AUDIENCE).toBe(`${staging.OAUTH_ISSUER}/api/account`);
    expect(staging.CONTRIBUTOR_API_AUDIENCE).toBe(`${staging.OAUTH_ISSUER}/api/contributor`);
    expect(staging.AGENTKIT_API_AUDIENCE).toBe(`${staging.OAUTH_ISSUER}/api/agent`);
  });

  it('advertises the website read and write scopes on staging, never the admin ones', async () => {
    const scopes = await advertised(staging);
    expect(scopes.filter((scope) => scope.startsWith('site:')).sort()).toEqual(['site:read', 'site:write']);
    expect(scopes).toEqual(expect.arrayContaining(['account:read', 'contributor:read']));
  });

  it('lists the website tools in the staging capability document', async () => {
    const document = (await get(staging, '/api/v1/capabilities')) as {
      modules: { id: string; status: string }[];
      tools: { name: string; scopes: string[]; scopesAnyOf?: string[][] }[];
    };
    for (const id of ['account', 'contributor', 'agentkit_api']) {
      expect(document.modules.find((entry) => entry.id === id)?.status).not.toContain('could not be listed');
    }
    const tools = document.tools.filter((entry) => entry.name.startsWith('agentkit_api_'));
    expect(tools.map((entry) => entry.name).sort()).toEqual([...AGENT_TOOLS].sort());
    expect(tools.find((entry) => entry.name === 'agentkit_api_write')?.scopesAnyOf).toEqual([
      ['site:write'],
      ['site:admin:write'],
    ]);
  });

  it('leaves production without the website module or its scopes', async () => {
    expect(modules(production)).not.toContain('agentkit_api');
    expect(production.AGENTKIT_API_AUDIENCE).toBeUndefined();
    expect((await advertised(production)).filter((scope) => scope.startsWith('site:'))).toEqual([]);
  });
});
