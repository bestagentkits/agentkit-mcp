import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { wrangler } from './wrangler-config.js';

type Bindings = Map<string, string>;
interface Api {
  names(worker: string): Promise<Bindings>;
  provision(worker: string, key: string): Promise<void>;
}
const path = fileURLToPath(new URL('../../../scripts/lib/swarm-production.mjs', import.meta.url));
const { checkProductionBindings, checkIssuer, prepareProductionSwarm, workerBindings } = (await import(path)) as {
  checkProductionBindings(target: unknown): void;
  checkIssuer(get: typeof fetch): Promise<void>;
  prepareProductionSwarm(api: Api, vars: Record<string, string>): Promise<string[]>;
  workerBindings(account: string, token: string, get: typeof fetch): Api;
};
const gateway = 'agentkit-mcp';
const runtime = 'agentkit-swarm-runtime';
const github = 'agentkit-swarm-github-production';
const signing = 'SWARM_RUNTIME_KEY';
const settings = { SWARM_GITHUB_ENABLED: 'true', SWARM_CI_FIX_ENABLED: 'true' };
function fixture() {
  const gw: Bindings = new Map();
  const rt: Bindings = new Map();
  const gh: Bindings = new Map();
  const stored: Record<string, string> = {};
  const api: Api = {
    async names(worker) {
      const result = { [gateway]: gw, [runtime]: rt, [github]: gh }[worker];
      if (!result) throw new Error('Unexpected Worker');
      return result;
    },
    async provision(worker, key) {
      if (worker === github) throw new Error('GitHub must not receive a signing key');
      stored[worker] = key;
      (await api.names(worker)).set(signing, 'secret_text');
    },
  };
  return { gw, rt, gh, stored, api };
}
describe('production gateway activation', () => {
  it('pins all and only the hosted service targets', () => {
    checkProductionBindings(wrangler.env.production);
    expect(() => checkProductionBindings(wrangler.env.staging)).toThrow('service binding');
    expect(() => checkProductionBindings({ services: [] })).toThrow('service binding');
  });
  it('requires issuer consent scopes without advertising console management', async () => {
    const issuer = 'https://agentkit.best';
    const ok = ['swarm:read', 'swarm:run'];
    const metadata =
      (scopes: string[], origin = issuer) =>
      async () =>
        Response.json({ issuer: origin, scopes_supported: scopes });
    await checkIssuer(metadata(ok));
    for (const get of [
      metadata([]),
      metadata(['swarm:read']),
      metadata([...ok, 'swarm:manage']),
      metadata(ok, 'https://staging.agentkit.best'),
      async () => new Response(null, { status: 502 }),
    ]) {
      await expect(checkIssuer(get)).rejects.toThrow('issuer');
    }
  });
  it('installs one new signing pair once, then leaves it alone and defers missing GitHub integration', async () => {
    const { api, stored } = fixture();
    expect(await prepareProductionSwarm(api, settings)).toEqual([
      '--var',
      'SWARM_GITHUB_ENABLED:false',
      '--var',
      'SWARM_CI_FIX_ENABLED:false',
    ]);
    expect(Object.keys(stored)).toEqual([runtime, gateway]);
    expect(stored[runtime] === stored[gateway] && stored[gateway]?.length === 64).toBe(true);
    api.provision = async () => {
      throw new Error('Rotated an existing secret');
    };
    await prepareProductionSwarm(api, settings);
  });
  it('rejects partial subscriptions and plaintext model credentials before writing anything', async () => {
    const { api, gw, rt, stored } = fixture();
    gw.set('SWARM_OPENCODE_OWNER', 'secret_text');
    await expect(prepareProductionSwarm(api, settings)).rejects.toThrow('subscriber');
    rt.set('SWARM_OPENCODE_OWNER', 'secret_text')
      .set('OPENCODE_API_KEY', 'secret_text')
      .set('DEEPSEEK_API_KEY', 'plain_text');
    await expect(prepareProductionSwarm(api, settings)).rejects.toThrow('Worker secret');
    expect(Object.keys(stored)).toHaveLength(0);
    rt.set('DEEPSEEK_API_KEY', 'secret_text');
    await prepareProductionSwarm(api, settings);
    expect(Object.keys(stored)).toHaveLength(2);
  });
  it('never replaces an unmatched or plaintext signing key', async () => {
    for (const where of ['runtime', 'gateway', 'both']) {
      const { api, rt, gw, stored } = fixture();
      if (where !== 'runtime') gw.set(signing, 'secret_text');
      if (where !== 'gateway') rt.set(signing, where === 'both' ? 'plain_text' : 'secret_text');
      await expect(prepareProductionSwarm(api, settings)).rejects.toThrow('Incomplete');
      expect(Object.keys(stored)).toHaveLength(0);
    }
  });
  it('keeps GitHub off with partial or plaintext credentials and requires a webhook secret for triggers', async () => {
    const { api, gw, gh, rt } = fixture();
    rt.set('DEEPSEEK_API_KEY', 'secret_text');
    gh.set('GITHUB_APP_ID', 'plain_text')
      .set('GITHUB_APP_CLIENT_ID', 'plain_text')
      .set('GITHUB_APP_CLIENT_SECRET', 'secret_text');
    expect(await prepareProductionSwarm(api, settings)).toContain('SWARM_GITHUB_ENABLED:false');
    gh.set('GITHUB_APP_PRIVATE_KEY', 'plain_text');
    expect(await prepareProductionSwarm(api, settings)).toContain('SWARM_CI_FIX_ENABLED:false');
    gh.set('GITHUB_APP_PRIVATE_KEY', 'secret_text');
    expect(await prepareProductionSwarm(api, settings)).toEqual([]);
    const triggers = { ...settings, SWARM_GITHUB_TRIGGERS_ENABLED: 'true' };
    await expect(prepareProductionSwarm(api, triggers)).rejects.toThrow('webhook secret');
    gw.set('SWARM_GITHUB_WEBHOOK_SECRET', 'secret_text');
    expect(await prepareProductionSwarm(api, triggers)).toEqual([]);
  });
  it('returns binding names and types only and never forwards a provider diagnostic', async () => {
    const api = workerBindings('account', 'fixture', async () =>
      Response.json({ success: true, result: { bindings: [{ type: 'plain_text', name: 'label', text: 'private' }] } }),
    );
    expect([...(await api.names(gateway))]).toEqual([['label', 'plain_text']]);
    const broken = workerBindings('account', 'fixture', async () => {
      throw new Error('sensitive');
    });
    await expect(broken.provision(runtime, 'test')).rejects.toThrow(
      /^Could not verify agentkit-swarm-runtime secrets\. Check production Worker access\.$/,
    );
  });
});
