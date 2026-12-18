/// <reference path="../../../packages/core/src/store/node-sqlite-types.d.ts" />
import { parseConfig } from '@agentkit-mcp/core';
import { openNodeSqlite } from '@agentkit-mcp/core/node-sqlite';
import { describe, expect, it } from 'vitest';
import worker, { type Env } from '../src/index.js';
// Vite's raw import: the file's text, as wrangler reads it.
import wranglerText from '../wrangler.jsonc?raw';

/** Synthetic 32-byte keyring (every byte 7); never a real key. */
const KEYRING = JSON.stringify({ k1: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))) });
/** The Worker secrets the staging vars expect; synthetic values built at runtime. */
const SECRETS = {
  DATA_ENCRYPTION_KEYS: KEYRING,
  AGENTKIT_MCP_GATEWAY_CLIENT_SECRET: 's'.repeat(40),
  API_VAULT_DEVICE_GRANT_KEY: 'A'.repeat(43),
};
const FLAGS = ['SUBSCRIPTIONS_ENABLED', 'SUBSCRIPTION_SCHEDULING_ENABLED', 'SUBSCRIPTIONS_OPENCODE_GO_GATEWAY_ENABLED'];

/** Strips JSONC comments and trailing commas outside string literals, then parses. */
function parseJsonc(text: string): Record<string, unknown> {
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
    } else if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i += 1;
      out += '\n';
    } else if (ch === '/' && text[i + 1] === '*') {
      i = text.indexOf('*/', i + 2) + 1;
    } else {
      out += ch;
    }
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}

type Vars = Record<string, string>;
const wrangler = parseJsonc(wranglerText) as {
  vars: Vars;
  env: Record<string, { vars: Vars }>;
};
const staging = wrangler.env.staging?.vars as Vars;
const production = wrangler.env.production?.vars as Vars;

describe('subscription flags in wrangler.jsonc', () => {
  it('turns subscriptions on for staging only, with scheduling and the OpenCode Go source off', () => {
    expect(staging.SUBSCRIPTIONS_ENABLED).toBe('true');
    for (const flag of FLAGS) {
      expect(production[flag], `production ${flag}`).toBeUndefined();
      expect(wrangler.vars[flag], `top-level ${flag}`).toBeUndefined();
    }
    expect(staging.SUBSCRIPTION_SCHEDULING_ENABLED).toBeUndefined();
    expect(staging.SUBSCRIPTIONS_OPENCODE_GO_GATEWAY_ENABLED).toBeUndefined();
  });

  it('passes the startup refusal rules with the staging vars, pinned to the console client', () => {
    const config = parseConfig({ ...staging, ...SECRETS }, { version: '1' });
    expect(config.subscriptionsEnabled).toBe(true);
    expect(config.subscriptionSchedulingEnabled).toBe(false);
    expect(config.subscriptionsOpenCodeGoGatewayEnabled).toBe(false);
    expect(config.consoleOAuthClientId).toBe(staging.CONSOLE_OAUTH_CLIENT_ID);
    // The same vars without the pinned decider client are refused at startup.
    const { CONSOLE_OAUTH_CLIENT_ID: _pinned, ...unpinned } = staging;
    expect(() => parseConfig({ ...unpinned, ...SECRETS }, { version: '1' })).toThrow(/CONSOLE_OAUTH_CLIENT_ID/);
  });

  it('serves the subscription routes with the staging vars and refuses them with the production vars', async () => {
    const as = (vars: Vars): Env => ({
      ...(vars as unknown as Env),
      ...SECRETS,
      DB: openNodeSqlite(),
    });
    const stagingRes = await worker.fetch(
      new Request(new URL('/api/v1/subscriptions', staging.MCP_RESOURCE_URL)),
      as(staging),
    );
    // On, the route asks for a token instead of answering subscriptions_disabled.
    expect(stagingRes.status).toBe(401);
    const productionRes = await worker.fetch(
      new Request(new URL('/api/v1/subscriptions', production.MCP_RESOURCE_URL)),
      as(production),
    );
    expect(productionRes.status).toBe(404);
    expect(((await productionRes.json()) as { error: string }).error).toBe('subscriptions_disabled');
  });

  it('lists every gateway tool with its scopes in the staging capability document', async () => {
    const env = { ...(staging as unknown as Env), ...SECRETS, DB: openNodeSqlite() };
    const res = await worker.fetch(new Request(new URL('/api/v1/capabilities', staging.MCP_RESOURCE_URL)), env);
    const document = (await res.json()) as {
      modules: { id: string; status: string }[];
      tools: { name: string; scopes: string[]; scopesAnyOf?: string[][] }[];
    };
    // More than eight gateway scopes are enforced on staging; the probe must still list its tools.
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
