import { createRuntimeHandler } from '@agentkit-mcp/swarm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CONSOLE, SWARM_ON } from './swarm-harness.js';
import { createSurface, WORK } from './swarm-surface-harness.js';

const path = '/swarm/cloudflare';
const save = { action: 'save', accountId: 'c'.repeat(32), apiToken: 'tenant-test-token' };
const pair = { ...save, runtimeKey: 'r'.repeat(32) };
const remove = { action: 'remove' };
const linked = [{ durable_objects: { namespace_id: 'sandbox-id' } }];

function cloud(s: Awaited<ReturnType<typeof createSurface>>) {
  const handler = createRuntimeHandler({
    key: pair.runtimeKey,
    runtime: () => s.link.runtime,
    web: () => ({ search: null, directModelConfigured: true }),
  });
  const requests: Request[] = [];
  const api: Record<string, unknown> = {
    'workers/durable_objects/namespaces': [
      { script: 'compute', class: 'SwarmRun', id: 'runs' },
      { script: 'compute', class: 'SwarmAgent', id: 'agents' },
      { script: 'isolate', class: 'SwarmSandbox', id: 'sandbox-id' },
    ],
    'workers/scripts/compute/settings': {
      bindings: [{ name: 'SANDBOX', type: 'service', entrypoint: 'SandboxService', service: 'isolate' }],
    },
    'workers/subdomain': { subdomain: 'tenant' },
    'containers/applications': linked,
  };
  const http = vi.fn(async (input: Request | string, init?: RequestInit) => {
    if (input instanceof Request) {
      if (new URL(input.url).origin !== 'https://compute.tenant.workers.dev') throw new Error('Wrong deployment');
      requests.push(input.clone());
      return handler(input);
    }
    const base = `https://api.cloudflare.com/client/v4/accounts/${save.accountId}/`;
    if (
      !input.startsWith(base) ||
      init?.redirect !== 'error' ||
      new Headers(init.headers).get('authorization') !== `Bearer ${save.apiToken}`
    )
      return new Response(null, { status: 403 });
    return Response.json({ success: true, result: api[input.slice(base.length)] });
  });
  vi.stubGlobal('fetch', http);
  return { api, requests, http };
}

afterEach(() => vi.unstubAllGlobals());
describe('personal Swarm infrastructure', () => {
  it('keeps credentials encrypted, restricted to the managing console and tied to the owner and bound Container', async () => {
    const s = await createSurface();
    const { api, http } = cloud(s);
    const other = await s.token('swarm:manage', 'user-2', CONSOLE);
    for (const token of [
      s.agent,
      await s.token('swarm:manage'),
      await s.token('swarm:run swarm:manage', 'user-1', CONSOLE),
    ]) {
      expect((await s.api('GET', path, token)).status).toBe(403);
      expect((await s.api('POST', path, token, save)).status).toBe(403);
    }
    for (const data of [
      { ...save, url: 'https://example.org' },
      { ...save, accountId: '../../../' },
      { ...pair, runtimeKey: 'short' },
    ]) {
      expect((await s.api('POST', path, s.owner, data)).status).toBe(400);
    }
    expect(http).not.toHaveBeenCalled();
    expect((await s.api('POST', path, s.owner, save)).json).toMatchObject({
      connected: true,
      active: false,
      accountSuffix: 'cccc',
      runtime: 'compute',
      sandbox: 'isolate',
    });
    expect((await s.api('GET', path, other)).json).toEqual({ connected: false });
    const rows = () => s.db.prepare('SELECT * FROM swarm_cloudflare').all();
    const prior = await rows();
    expect(prior.results).toHaveLength(1);
    api['containers/applications'] = [{ durable_objects: { namespace_id: 'elsewhere' } }];
    expect((await s.api('POST', path, s.owner, pair)).status).toBe(502);
    expect(await rows()).toEqual(prior);
    api['containers/applications'] = linked;
    expect((await s.api('POST', path, s.owner, { action: 'test' })).status).toBe(200);
    expect((await s.api('POST', path, s.owner, remove)).json).toEqual({ connected: false });
    expect((await rows()).results).toHaveLength(0);
    const audit = await s.db.prepare("SELECT * FROM audit_events WHERE action LIKE 'swarm.cloudflare.%'").all();
    for (const value of [save.accountId, save.apiToken, pair.runtimeKey]) {
      expect(JSON.stringify([prior, audit, s.bodies])).not.toContain(value);
    }
  });
  it('refuses GitHub work before admission on a dedicated runtime without its delivery binding', async () => {
    const s = await createSurface({ ...SWARM_ON, SWARM_GITHUB_ENABLED: 'true' });
    cloud(s);
    expect((await s.api('POST', path, s.owner, pair)).json).toMatchObject({ active: true });
    const quote = { goal: 'Fix sign-in', profile: 'coding', repository: { repository: 'acme/app' } };
    for (const [url, body] of [
      ['/swarm/quotes', quote],
      ['/swarm/runs', { ...quote, idempotencyKey: 'pair' }],
    ] as const) {
      expect((await s.api('POST', url, s.agent, body)).json).toMatchObject({
        error: 'coding_unavailable',
        message: expect.stringContaining('GitHub delivery'),
      });
    }
    expect((await s.db.prepare('SELECT id FROM swarm_runs').all()).results).toHaveLength(0);
  });
  it('routes signed calls to the paired deployment, including reads, and protects retained sessions', async () => {
    const s = await createSurface();
    const { requests } = cloud(s);
    expect((await s.api('POST', path, s.owner, pair)).json).toMatchObject({ active: true });
    const result = await s.api('POST', '/swarm/runs', s.agent, WORK);
    expect(result.json).toMatchObject({ run: { runId: expect.stringMatching(/^swr_[a-f0-9]{32}$/) } });
    const runId = result.json.run.runId;
    const before = requests.length;
    expect(before).toBeGreaterThan(2);
    await s.later();
    expect((await s.api('GET', `/swarm/runs/${runId}`, s.owner)).status).toBe(200);
    expect(requests.length).toBeGreaterThan(before);
    expect((await s.api('POST', path, s.owner, remove)).status).toBe(502);
    expect((await s.api('POST', path, s.owner, save)).status).toBe(502);
    for (const request of requests) {
      expect(JSON.stringify([...request.headers]) + (await request.text())).not.toContain(save.apiToken);
    }
    expect(s.bodies.join('')).not.toContain(pair.runtimeKey);
  });
});
