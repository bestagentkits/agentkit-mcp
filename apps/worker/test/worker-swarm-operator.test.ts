/// <reference path="../../../packages/core/src/store/node-sqlite-types.d.ts" />
import { openNodeSqlite } from '@agentkit-mcp/core/node-sqlite';
import { describe, expect, it, vi } from 'vitest';
import { applySwarmOperator, type Env } from '../src/index.js';
import { production, staging } from './wrangler-config.js';

const owner = 'owner-1';
const denied = { ok: false, code: 'not_authorized' };
const unavailable = { ok: false, code: 'unavailable' };
const stop = { owner, action: 'stop', version: 0, reason: 'spending_risk' };
const status = { owner, action: 'status' };
const release = { owner, action: 'release', version: 1, reason: 'reviewed' };

const encode = (input: Uint8Array) =>
  btoa(String.fromCharCode(...input))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '');
const bytes = (input: string) => new TextEncoder().encode(input);
const field = (value: object) => encode(bytes(JSON.stringify(value)));

async function setup() {
  const db = openNodeSqlite();
  const { privateKey, publicKey } = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, [
    'sign',
    'verify',
  ]);
  const { kty, crv, x, y } = await crypto.subtle.exportKey('jwk', publicKey);
  const env: Env = {
    MCP_RESOURCE_URL: 'https://staging.mcp.agentkit.best/mcp',
    OAUTH_ISSUER: 'https://staging.agentkit.best',
    DEPLOY_ENV: 'staging',
    DB: db,
    MODULES: 'gateway',
    DATA_ENCRYPTION_KEYS: JSON.stringify({ first: btoa('a'.repeat(32)) }),
    CONSOLE_ENABLED: 'true',
    CONSOLE_OAUTH_CLIENT_ID: 'console',
    SWARM_ENABLED: 'true',
    SWARM_RUNTIME_KEY: 'x'.repeat(32),
    SWARM_RUNTIME: { fetch: vi.fn(async () => new Response(null, { status: 503 })) },
    SWARM_OPERATOR_PUBLIC_JWK: JSON.stringify({ kty, crv, x, y }),
    SWARM_OPERATOR_ENABLED: 'true',
  };
  const operator = crypto.randomUUID();
  const sign = async (command: object, overrides: object = {}, header: object = {}) => {
    const now = Math.floor(Date.now() / 1000);
    const unsigned =
      field({ alg: 'ES256', typ: 'swarm-operator+jwt', ...header }) +
      '.' +
      field({
        iss: 'https://staging.agentkit.best/admin/swarm',
        aud: 'https://staging.mcp.agentkit.best/swarm/operator',
        iat: now,
        exp: now + 45,
        sub: operator,
        jti: crypto.randomUUID(),
        command,
        ...overrides,
      });
    const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, bytes(unsigned));
    return `${unsigned}.${encode(new Uint8Array(signature))}`;
  };
  const apply = (proof: unknown, override: Partial<Env> = {}) => applySwarmOperator({ ...env, ...override }, proof);
  const audit = async () =>
    (
      await db
        .prepare(
          "SELECT target,action,outcome,detail FROM audit_events WHERE action LIKE 'swarm.operator.%' ORDER BY rowid",
        )
        .all<{ target: string | null; action: string; outcome: string; detail: string }>()
    ).results;
  return { db, env, operator, sign, apply, audit };
}

describe('staging operator binding', () => {
  it('is disabled without explicit staging trust, even if production accidentally sets both variables', async () => {
    for (const vars of [staging, production]) {
      expect(vars).not.toHaveProperty('SWARM_OPERATOR_ENABLED');
      expect(vars).not.toHaveProperty('SWARM_OPERATOR_PUBLIC_JWK');
    }
    const s = await setup();
    const proof = await s.sign(stop);
    for (const disabled of [
      { SWARM_OPERATOR_ENABLED: '' },
      { SWARM_OPERATOR_PUBLIC_JWK: '' },
      { DEPLOY_ENV: 'production' },
      { MCP_RESOURCE_URL: 'https://mcp.agentkit.best/mcp' },
      { OAUTH_ISSUER: 'https://agentkit.best' },
      { SWARM_ENABLED: 'false' },
    ]) {
      expect(await s.apply(proof, disabled)).toEqual(unavailable);
    }
    expect(await s.db.prepare("SELECT name FROM sqlite_master WHERE name = 'swarm_operator_stops'").first()).toBeNull();
  });
  it('audits authenticated status and decisions, returning the original receipt on a retry after release', async () => {
    const s = await setup();
    const current = async () => s.apply(await s.sign(status));
    expect(await current()).toEqual({ ok: true, replayed: false, version: 0, stoppedAt: null });
    const proof = await s.sign(stop);
    const accepted = await s.apply(proof);
    expect(accepted).toEqual({ ok: true, replayed: false, version: 1, stoppedAt: expect.any(Number) });
    expect(await current()).toEqual(accepted);
    expect(await s.apply(await s.sign(stop))).toEqual({ ok: false, code: 'version_conflict' });
    expect(await s.apply(await s.sign(release))).toEqual({ ok: true, replayed: false, version: 2, stoppedAt: null });
    expect(await s.apply(proof)).toEqual({ ...accepted, replayed: true });
    expect(await current()).toEqual({ ok: true, replayed: false, version: 2, stoppedAt: null });
    const events = await s.audit();
    expect(events.map((e) => [e.action, e.outcome])).toEqual([
      ['swarm.operator.status', 'success'],
      ['swarm.operator.stop', 'success'],
      ['swarm.operator.status', 'success'],
      ['swarm.operator.stop', 'denied'],
      ['swarm.operator.release', 'success'],
      ['swarm.operator.status', 'success'],
    ]);
    expect(events.every((e) => e.target === owner && JSON.parse(e.detail).operatorId === s.operator)).toBe(true);
    expect(JSON.stringify(events).includes(proof)).toBe(false);
  });
  it('rejects all other credentials, destinations and unsigned changes without retaining proof material', async () => {
    const s = await setup();
    const now = Math.floor(Date.now() / 1000);
    const wrong = await setup();
    const valid = await s.sign(stop);
    const proofs = [
      stop,
      { proof: valid },
      'a'.repeat(4097),
      await wrong.sign(stop),
      valid.replace(valid.split('.')[1] ?? '', field({ command: release })),
      await s.sign(stop, {}, { typ: 'at+jwt' }),
      await s.sign(stop, {}, { kid: 'unused' }),
      await s.sign(stop, { iss: s.env.OAUTH_ISSUER }),
      await s.sign(stop, { aud: s.env.MCP_RESOURCE_URL }),
      await s.sign(stop, { aud: ['https://staging.mcp.agentkit.best/swarm/operator'] }),
      await s.sign(stop, { iat: now - 60, exp: now }),
      await s.sign(stop, { iat: now + 20 }),
      await s.sign(stop, { exp: now + 120 }),
      await s.sign(stop, { sub: 'service' }),
      await s.sign(stop, { jti: 'other' }),
      await s.sign({ ...stop, reason: 'unsafe' }),
      await s.sign({ ...stop, operatorId: crypto.randomUUID() }),
      await s.sign({ ...status, version: 0 }),
      await s.sign({ ...release, reason: 'incident' }),
    ];
    for (const proof of proofs) expect(await s.apply(proof)).toEqual(denied);
    expect(await s.apply(valid, { SWARM_OPERATOR_PUBLIC_JWK: '{}' })).toEqual(denied);
    const events = await s.audit();
    expect(events).toHaveLength(proofs.length + 1);
    expect(
      events.every(
        (e) => e.outcome === 'denied' && e.target === null && JSON.parse(e.detail).reason === 'not_authorized',
      ),
    ).toBe(true);
    expect((await s.db.prepare('SELECT version FROM swarm_operator_stops').all()).results).toHaveLength(0);
  });
});
