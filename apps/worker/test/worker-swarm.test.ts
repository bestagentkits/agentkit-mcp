/// <reference path="../../../packages/core/src/store/node-sqlite-types.d.ts" />
import { openNodeSqlite } from '@agentkit-mcp/core/node-sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import worker, { type Env, getSwarmModelCredential } from '../src/index.js';

const KEYRING = JSON.stringify({ k1: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))) });
const EVENT = { scheduledTime: Date.UTC(2026, 11, 3, 12), cron: '*/15 * * * *' };

/** The next quarter-hour. */
const NEXT = { ...EVENT, scheduledTime: EVENT.scheduledTime + 15 * 60_000 };
/** A runtime that never answers. */
const silent = () => ({ fetch: vi.fn(async () => new Response(null, { status: 503 })) });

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

/** An authorization server with one key, which signs tokens for user-1. */
async function issuer() {
  const algorithm = { name: 'ECDSA', namedCurve: 'P-256' };
  const { publicKey, privateKey } = await crypto.subtle.generateKey(algorithm, true, ['sign', 'verify']);
  const base64url = (bytes: Uint8Array) =>
    btoa(String.fromCharCode(...bytes))
      .replaceAll('+', '-')
      .replaceAll('/', '_')
      .replaceAll('=', '');
  const bytes = (text: string) => new TextEncoder().encode(text);
  const encode = (value: object) => base64url(bytes(JSON.stringify(value)));
  const signed = async (claims: { client_id: string; scope: string }) => {
    const iat = Math.floor(Date.now() / 1000);
    const content = `${encode({ alg: 'ES256', typ: 'at+jwt', kid: 'k' })}.${encode({
      iss: on.OAUTH_ISSUER,
      aud: on.MCP_RESOURCE_URL,
      sub: 'user-1',
      iat,
      exp: iat + 300,
      ...claims,
    })}`;
    const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, bytes(content));
    return `${content}.${base64url(new Uint8Array(signature))}`;
  };
  return { signed, jwks: { keys: [{ ...(await crypto.subtle.exportKey('jwk', publicKey)), kid: 'k', alg: 'ES256' }] } };
}

describe('Swarm on the Worker', () => {
  it('discloses no personal model key when unbound, disabled or the run store is unavailable', async () => {
    const request = { provider: 'deepseek', owner: 'user-1', runId: 'swr_0123456789abcdef', credentialId: 'opaque' };
    const binding = silent();
    const DB = openNodeSqlite();
    await expect(getSwarmModelCredential({ ...on, DB }, request)).resolves.toBeNull();
    await expect(getSwarmModelCredential({ ...off, DB, SWARM_RUNTIME: binding }, request)).resolves.toBeNull();
    await expect(getSwarmModelCredential({ ...on, DB, SWARM_RUNTIME: binding }, request)).resolves.toBeNull();
    expect(binding.fetch).not.toHaveBeenCalled();
  });

  it('serves the module and its scheduled pass over the service binding', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const binding = silent();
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

  it('serves the Swarm skill only with the flag on, also when one isolate meets both settings', async () => {
    const skill = async (env: Env) => {
      const answer = await worker.fetch(
        new Request('https://gw.test/mcp', {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'skills_read', arguments: { uri: 'skill://swarm/SKILL.md' } },
          }),
        }),
        env,
      );
      return answer.text();
    };
    const enabled = { ...on, SWARM_RUNTIME: silent(), DB: openNodeSqlite() };
    const disabled = { ...off, DB: openNodeSqlite() };
    expect(await skill(disabled)).toContain('skill_not_found');
    expect(await skill(enabled)).toContain('# Swarm');
    expect(await skill(disabled)).toContain('skill_not_found');
  });

  it('connects GitHub over the service binding, only with its flag', async () => {
    const { signed, jwks } = await issuer();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json(jwks));
    const github = {
      authorizeUrl: vi.fn(async () => ({ ok: true as const, url: 'https://github.com/login/oauth/authorize' })),
      identify: vi.fn(),
      resolve: vi.fn(),
      confirm: vi.fn(),
    };
    const base = {
      ...on,
      OAUTH_JWKS_URL: 'https://as.test/jwks',
      SWARM_RUNTIME: silent(),
      SWARM_GITHUB: github,
      DB: openNodeSqlite(),
    };
    const send = (env: Env, method: string, path: string, token: string) =>
      worker.fetch(
        new Request(`https://gw.test/api/v1/swarm/github${path}`, {
          method,
          headers: { authorization: `Bearer ${token}` },
        }),
        env,
      );
    const person = await signed({ client_id: 'console', scope: 'swarm:manage' });
    const flagged = { ...base, SWARM_GITHUB_ENABLED: 'true' };
    expect((await send(base, 'GET', '', person)).status).toBe(404);
    expect(await (await send(flagged, 'GET', '', person)).json()).toEqual({ available: true, account: null });
    const agent = await signed({ client_id: 'client-1', scope: 'swarm:read swarm:run' });
    expect((await send(flagged, 'POST', '/connect', agent)).status).toBe(403);
    expect(github.authorizeUrl).not.toHaveBeenCalled();
    expect(await (await send(flagged, 'POST', '/connect', person)).json()).toEqual({
      url: 'https://github.com/login/oauth/authorize',
    });
    expect(github.authorizeUrl).toHaveBeenCalledTimes(1);
    // Without the binding the person learns that this gateway cannot do it.
    const { SWARM_GITHUB: _binding, ...unbound } = flagged;
    expect(await (await send(unbound, 'GET', '', person)).json()).toEqual({ available: false, account: null });
  });

  it('purges as much on a paid plan with Swarm on as without it', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const db = openNodeSqlite();
    const env = { ...on, SWARM_RUNTIME: silent(), DB: db, SCHEDULED_RUN_BUDGET: 'paid' };
    await worker.scheduled(EVENT, env);
    await worker.scheduled(NEXT, env);
    for (const event of [EVENT, NEXT]) {
      await db
        .prepare(
          `INSERT INTO jobs (id, owner, client_id, required_scope, kind, params, request_digest, origin, status,
             poll_interval_ms, created_at, updated_at, expires_at)
           SELECT 'job-' || key, 'user-1', 'client-1', 'mcp:discover', 'catalog_refresh', '{}', 'd', 'mcp', 'completed',
             1000, 1, 1, 1
           FROM json_each(?)`,
        )
        .bind(JSON.stringify(Array.from({ length: 1_500 }, (_, i) => i)))
        .run();
      await worker.scheduled(event, env);
      expect(JSON.parse(String(log.mock.calls.at(-1)?.[0])).jobs.purged).toBe(1_500);
    }
  });

  it('lets neither Swarm nor the other steps wait longer than one run on a free plan', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const db = openNodeSqlite();
    const env = { ...on, SWARM_RUNTIME: silent(), DB: db };
    await worker.scheduled(EVENT, env);
    await worker.scheduled(NEXT, env);
    const summaries = [];
    for (const event of [EVENT, NEXT, EVENT, NEXT]) {
      // A run that is due every time, because its runtime never answers.
      await db
        .prepare(
          `INSERT OR REPLACE INTO swarm_runs (owner, id, client_id, grant_id, idempotency_key, request_digest, request,
             origin, approval_id, lease_id, phase, submitted_at, state, cap_micros, price_version, checked_at,
             created_at, updated_at, deadline_at, expires_at)
           VALUES ('user-1', 'swr_1', 'client-1', '', 'key-1', 'd', '{}', 'mcp', 'swa_1', 'lease-1', 'running', 1,
             'active', 5000000, 'simulated-1', 1, 1, 1, ?1, ?1)`,
        )
        .bind(Date.now() + 3_600_000)
        .run();
      await worker.scheduled(event, env);
      summaries.push(JSON.parse(String(log.mock.calls.at(-1)?.[0])));
    }
    expect(summaries.map(({ swarm }) => swarm.reconciled)).toEqual([0, 1, 0, 1]);
    const others = summaries.map(({ deferred }) => deferred.includes('refresh') || deferred.includes('job_recovery'));
    expect(others).toEqual([false, true, false, true]);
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
