import { createRuntimeHandler } from '@agentkit-mcp/swarm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ErrorEnvelope } from '../../src/openapi/schemas.js';
import { CONSOLE, SWARM_ON } from './swarm-harness.js';
import { createSurface, WORK } from './swarm-surface-harness.js';

const path = '/swarm/cloudflare';
const save = { action: 'save', accountId: 'c'.repeat(32), apiToken: 'tenant-test-token' };
const pair = { ...save, runtimeKey: 'r'.repeat(32) };
const remove = { action: 'remove' };
const linked = [{ durable_objects: { namespace_id: 'sandbox-id' } }];
const firstPage = 'workers/durable_objects/namespaces?per_page=1000&page=1';
const secondPage = 'workers/durable_objects/namespaces?per_page=1000&page=2';
const spaces = [
  { script: 'compute', class: 'SwarmRun', id: 'runs' },
  { script: 'compute', class: 'SwarmAgent', id: 'agents' },
  { script: 'isolate', class: 'SwarmSandbox', id: 'sandbox-id' },
];
const alternate = [
  { script: 'alternate', class: 'SwarmRun', id: 'alternate-runs' },
  { script: 'alternate', class: 'SwarmAgent', id: 'alternate-agents' },
  { script: 'alternate-isolate', class: 'SwarmSandbox', id: 'alternate-sandbox-id' },
];
const alternateSettings = {
  bindings: [{ name: 'SANDBOX', type: 'service', entrypoint: 'SandboxService', service: 'alternate-isolate' }],
};
function page(result: unknown[], number: number, total: number, perPage = 1000) {
  return () =>
    Response.json({
      success: true,
      result,
      result_info: { page: number, per_page: perPage, count: result.length, total_count: total },
    });
}
function redirect(body: unknown) {
  return () => Response.json(body, { status: 302, headers: { location: 'https://untrusted.example.org/' } });
}

function cloud(s: Awaited<ReturnType<typeof createSurface>>) {
  const handler = createRuntimeHandler({
    key: pair.runtimeKey,
    runtime: () => s.link.runtime,
    web: () => ({ search: null, directModelConfigured: true }),
  });
  const requests: Request[] = [];
  const api: Record<string, unknown> = {
    [firstPage]: spaces,
    'workers/scripts/compute/settings': {
      bindings: [{ name: 'SANDBOX', type: 'service', entrypoint: 'SandboxService', service: 'isolate' }],
    },
    'workers/subdomain': { subdomain: 'tenant' },
    'containers/applications': linked,
  };
  const runtime = { response: undefined as (() => Response) | undefined };
  const http = vi.fn(async (input: Request | string, init?: RequestInit) => {
    if (input instanceof Request) {
      if (
        !['https://compute.tenant.workers.dev', 'https://alternate.tenant.workers.dev'].includes(
          new URL(input.url).origin,
        )
      )
        throw new Error('Wrong deployment');
      if (init?.redirect !== 'manual') throw new Error('Signed request must use manual redirects');
      requests.push(input.clone());
      return runtime.response?.() ?? handler(input);
    }
    const base = `https://api.cloudflare.com/client/v4/accounts/${save.accountId}/`;
    if (
      !input.startsWith(base) ||
      init?.redirect !== 'manual' ||
      new Headers(init.headers).get('authorization') !== `Bearer ${save.apiToken}`
    )
      return new Response(null, { status: 403 });
    const result = api[input.slice(base.length)];
    if (input.endsWith(firstPage) && Array.isArray(result)) return page(result, 1, result.length)();
    return typeof result === 'function' ? result() : Response.json({ success: true, result });
  });
  vi.stubGlobal('fetch', http);
  return { api, requests, http, runtime };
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
  it('discovers runtime and Container namespaces across paginated Cloudflare results', async () => {
    const s = await createSurface();
    const { api, http } = cloud(s);
    const initial = Array.from({ length: 999 }, (_, i) => ({ script: 'other', class: 'Other', id: `other-${i}` }));
    api[firstPage] = page([...initial, spaces[0]], 1, 1002);
    api[secondPage] = page(spaces.slice(1), 2, 1002);
    expect((await s.api('POST', path, s.owner, save)).json).toMatchObject({
      connected: true,
      runtime: 'compute',
      sandbox: 'isolate',
    });
    const urls = http.mock.calls.flatMap(([input]) => (typeof input === 'string' ? [input] : []));
    expect(urls).toContain(`https://api.cloudflare.com/client/v4/accounts/${save.accountId}/${firstPage}`);
    expect(urls).toContain(`https://api.cloudflare.com/client/v4/accounts/${save.accountId}/${secondPage}`);
    expect(urls).toContain(`https://api.cloudflare.com/client/v4/accounts/${save.accountId}/containers/applications`);
  });
  it('requires an explicit choice among multiple runtimes and revalidates the selected deployment', async () => {
    const s = await createSurface();
    const { api, requests } = cloud(s);
    const unrelated = Array.from({ length: 31 }, (_, i) => ({ script: 'other', class: 'Other', id: String(i) }));
    api[firstPage] = page([...spaces, ...unrelated.slice(0, 17)], 1, 37, 20);
    api[secondPage] = page([...unrelated.slice(17), ...alternate], 2, 37, 20);
    api['workers/scripts/alternate/settings'] = alternateSettings;
    api['containers/applications'] = [...linked, { durable_objects: { namespace_id: 'alternate-sandbox-id' } }];
    for (const body of [save, { ...save, runtime: 'missing' }]) {
      const response = await s.api('POST', path, s.owner, body);
      expect(response.status).toBe(400);
      expect(ErrorEnvelope.parse(response.json)).toEqual(response.json);
      expect(response.json).toMatchObject({
        error: 'invalid_request',
        details: { runtimes: ['alternate', 'compute'], applied: false },
      });
      expect((await s.api('GET', path, s.owner)).json).toEqual({ connected: false });
    }
    api[firstPage] = spaces;
    const missing = await s.api('POST', path, s.owner, { ...save, runtime: 'alternate' });
    expect(missing.status).toBe(400);
    expect(missing.json).toMatchObject({
      error: 'invalid_request',
      details: { runtimes: ['compute'], applied: false },
    });
    expect((await s.api('GET', path, s.owner)).json).toEqual({ connected: false });
    api[firstPage] = [...spaces, ...alternate];
    const selected = { ...pair, runtime: 'alternate' };
    api['workers/scripts/alternate/settings'] = {
      bindings: [{ name: 'SANDBOX', type: 'service', entrypoint: 'WrongService', service: 'alternate-isolate' }],
    };
    expect((await s.api('POST', path, s.owner, selected)).status).toBe(502);
    api['workers/scripts/alternate/settings'] = alternateSettings;
    api['containers/applications'] = linked;
    expect((await s.api('POST', path, s.owner, selected)).status).toBe(502);
    expect(requests).toHaveLength(0);
    expect((await s.api('GET', path, s.owner)).json).toEqual({ connected: false });
    api['containers/applications'] = [...linked, { durable_objects: { namespace_id: 'alternate-sandbox-id' } }];
    expect((await s.api('POST', path, s.owner, selected)).json).toMatchObject({
      active: true,
      runtime: 'alternate',
      sandbox: 'alternate-isolate',
    });
    expect(requests.length).toBeGreaterThan(0);
    for (const request of requests) {
      expect(new URL(request.url).origin).toBe('https://alternate.tenant.workers.dev');
      expect(request.headers.get('authorization')).toMatch(/^Bearer /);
      expect(request.headers.get('authorization')).not.toContain(save.apiToken);
    }
  });
  it('tests the saved runtime without changing it when candidates or the account subdomain change', async () => {
    const s = await createSurface();
    const { api, http } = cloud(s);
    expect((await s.api('POST', path, s.owner, pair)).status).toBe(200);
    api[firstPage] = [...spaces, ...alternate];
    expect((await s.api('POST', path, s.owner, { action: 'test' })).json).toMatchObject({ runtime: 'compute' });
    const rows = () => s.db.prepare('SELECT * FROM swarm_cloudflare').all();
    const prior = await rows();
    api[firstPage] = alternate;
    api['workers/scripts/alternate/settings'] = alternateSettings;
    api['containers/applications'] = [{ durable_objects: { namespace_id: 'alternate-sandbox-id' } }];
    const stale = await s.api('POST', path, s.owner, { action: 'test' });
    expect(stale.status).toBe(502);
    expect(stale.json).toMatchObject({ error: 'provider_unavailable', details: { applied: false } });
    expect(await rows()).toEqual(prior);
    api[firstPage] = spaces;
    api['containers/applications'] = linked;
    const signedCalls = () => http.mock.calls.filter(([input]) => input instanceof Request);
    const before = signedCalls().length;
    api[firstPage] = [...spaces, alternate[2]];
    api['workers/scripts/compute/settings'] = alternateSettings;
    api['containers/applications'] = [{ durable_objects: { namespace_id: 'alternate-sandbox-id' } }];
    expect((await s.api('POST', path, s.owner, { action: 'test' })).status).toBe(502);
    expect(signedCalls()).toHaveLength(before);
    expect(await rows()).toEqual(prior);
    api['workers/scripts/compute/settings'] = {
      bindings: [{ name: 'SANDBOX', type: 'service', entrypoint: 'SandboxService', service: 'isolate' }],
    };
    api[firstPage] = spaces;
    api['containers/applications'] = linked;
    api['workers/subdomain'] = { subdomain: 'changed' };
    expect((await s.api('POST', path, s.owner, { action: 'test' })).status).toBe(502);
    expect(signedCalls()).toHaveLength(before);
    expect(await rows()).toEqual(prior);
  });
  it('rejects malformed pagination and redirects with success-shaped response bodies', async () => {
    const s = await createSurface();
    const { api, runtime } = cloud(s);
    const badResponses = [
      () => Response.json({ success: true, result: spaces }),
      page(spaces, 2, 3),
      page(spaces, 1, 2),
      redirect({ success: true, result: spaces }),
    ];
    for (const response of badResponses) {
      api[firstPage] = response;
      const failed = await s.api('POST', path, s.owner, save);
      expect(failed.status).toBe(502);
      expect(ErrorEnvelope.parse(failed.json)).toEqual(failed.json);
      expect(failed.json).toMatchObject({ error: 'provider_unavailable', details: { applied: false } });
      expect((await s.api('GET', path, s.owner)).json).toEqual({ connected: false });
    }
    api[firstPage] = spaces;
    runtime.response = redirect({ ok: true, search: null, directModelConfigured: true });
    const failed = await s.api('POST', path, s.owner, pair);
    expect(failed.status).toBe(502);
    expect(failed.json).toMatchObject({ error: 'provider_unavailable', details: { applied: false } });
    expect((await s.api('GET', path, s.owner)).json).toEqual({ connected: false });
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
