/// <reference path="../../../packages/core/src/store/node-sqlite-types.d.ts" />
import { openNodeSqlite } from '@agentkit-mcp/core/node-sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import worker, { type Env } from '../src/index.js';

const KEYRING = JSON.stringify({ k1: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))) });
const EVENT = { scheduledTime: Date.UTC(2026, 11, 3, 12), cron: '*/15 * * * *' };

const off: Env = {
  MCP_RESOURCE_URL: 'https://gw.test/mcp',
  OAUTH_ISSUER: 'https://as.test',
  AUTH_MODE: 'optional',
  DEPLOY_ENV: 'test',
  MODULES: 'gateway',
  DATA_ENCRYPTION_KEYS: KEYRING,
};
const on: Env = {
  ...off,
  CONSOLE_ENABLED: 'true',
  CONSOLE_OAUTH_CLIENT_ID: 'console',
  SWARM_ENABLED: 'true',
  SWARM_RUNTIME_KEY: 'k'.repeat(32),
};
const capabilities = (env: Env) => worker.fetch(new Request('https://gw.test/api/v1/capabilities'), env);

afterEach(() => vi.restoreAllMocks());

describe('Swarm on the Worker', () => {
  it('serves the module and its scheduled pass over the service binding', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const binding = { fetch: vi.fn(async () => new Response(null, { status: 503 })) };
    const env = { ...on, SWARM_RUNTIME: binding, DB: openNodeSqlite() };
    const answer = await capabilities(env);
    expect(answer.status).toBe(200);
    expect(await answer.text()).toContain('swarm_start');
    // The first pass on a new database spends its budget on the migrations.
    await worker.scheduled(EVENT, env);
    await worker.scheduled(EVENT, env);
    const summary = JSON.parse(String(log.mock.calls.at(-1)?.[0]));
    expect(summary).toMatchObject({ swarm: { reconciled: 0, purged: 0 }, failed: [] });
    // Nothing was started, so the runtime was never called.
    expect(binding.fetch).not.toHaveBeenCalled();
  });

  it('refuses to serve with the flag on and no binding, naming the binding', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const env = { ...on, DB: openNodeSqlite() };
    expect((await capabilities(env)).status).toBeGreaterThanOrEqual(500);
    expect(JSON.stringify(logged.mock.calls)).toContain('SWARM_RUNTIME');
    expect(JSON.stringify(logged.mock.calls)).not.toContain(on.SWARM_RUNTIME_KEY);
    await expect(worker.scheduled(EVENT, env)).rejects.toThrow('SWARM_RUNTIME service binding');
  });

  it('leaves the other modules and the scheduled summary as they were with the flag off', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const env = { ...off, DB: openNodeSqlite() };
    expect(await (await capabilities(env)).text()).not.toContain('swarm_');
    await worker.scheduled(EVENT, env);
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).not.toHaveProperty('swarm');
  });
});
