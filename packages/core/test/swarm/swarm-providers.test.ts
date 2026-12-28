import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseConfig } from '../../src/config.js';
import { swarmModelCredential } from '../../src/swarm/providers.js';
import { KEYRING } from '../gateway/gateway-harness.js';
import { CONSOLE, SWARM_ON } from './swarm-harness.js';
import { createSurface } from './swarm-surface-harness.js';

const path = '/swarm/providers';
const save = { action: 'save', provider: 'deepseek', apiKey: 'test-personal-credential' };
const check = { action: 'test', provider: 'deepseek' };
const base = { selected: 'default', deepseek: false, openCodeGo: false, openCodeAllowed: false };
const config = parseConfig(
  {
    OAUTH_ISSUER: 'https://as.test',
    MCP_RESOURCE_URL: 'https://gw.test/mcp',
    MODULES: 'gateway',
    DATA_ENCRYPTION_KEYS: KEYRING,
    ...SWARM_ON,
  },
  { version: '1' },
);
function stub() {
  const fetcher = vi.fn(async (_url: string, _init: RequestInit) =>
    Response.json({ data: [{ id: 'deepseek-flash' }] }),
  );
  vi.stubGlobal('fetch', fetcher);
  return fetcher;
}
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('personal Swarm model credentials', () => {
  it('requires the pinned console and a management-only grant even for status', async () => {
    const s = await createSurface();
    const tokens = [
      s.agent,
      await s.token('swarm:manage'),
      await s.token('swarm:read', 'user-1', CONSOLE),
      await s.token('swarm:manage swarm:run', 'user-1', CONSOLE),
      await s.token('swarm:manage mcp:invoke', 'user-1', CONSOLE),
    ];
    const f = stub();
    for (const token of tokens) {
      expect((await s.api('GET', path, token)).status).toBe(403);
      expect((await s.api('POST', path, token, save)).status).toBe(403);
    }
    for (const body of [
      { ...save, url: 'https://example.org' },
      { ...check, apiKey: save.apiKey },
      { ...save, apiKey: 'a\nb' },
    ]) {
      expect((await s.api('POST', path, s.owner, body)).status).toBe(400);
    }
    expect((await s.api('POST', path, s.owner, { ...save, provider: 'opencode-go' })).status).toBe(403);
    expect(f).not.toHaveBeenCalled();
    expect(s.bodies.join('')).not.toContain(save.apiKey);
  });
  it('isolates owners, checks saved keys and preserves the last good ciphertext on rejection', async () => {
    const s = await createSurface();
    const other = await s.token('swarm:manage', 'user-2', CONSOLE);
    const f = stub();
    expect((await s.api('GET', path, s.owner)).json).toEqual(base);
    const saved = await s.api('POST', path, s.owner, save);
    expect(saved.json).toEqual({ ...base, selected: 'deepseek', deepseek: true });
    expect(f).toHaveBeenCalledWith(
      'https://api.deepseek.com/models',
      expect.objectContaining({ method: 'GET', redirect: 'manual' }),
    );
    expect((await s.api('GET', path, other)).json).toEqual(base);
    expect((await s.api('POST', path, other, check)).status).toBe(400);
    const rows = () => s.db.prepare('SELECT * FROM swarm_model_credentials').all();
    const stored = await rows();
    expect(stored.results).toHaveLength(1);
    expect(JSON.stringify(stored)).not.toContain(save.apiKey);
    f.mockResolvedValueOnce(new Response(save.apiKey, { status: 401 }));
    expect((await s.api('POST', path, s.owner, { ...save, apiKey: 'replacement-key' })).status).toBe(502);
    expect((await rows()).results).toEqual(stored.results);
    expect((await s.api('POST', path, s.owner, check)).status).toBe(200);
    expect(new Headers(f.mock.calls.at(-1)?.[1].headers).get('authorization')).toBe('Bearer ' + save.apiKey);
    for (const provider of ['default', 'deepseek']) {
      expect((await s.api('POST', path, s.owner, { action: 'select', provider })).json.selected).toBe(provider);
    }
    expect((await s.api('POST', path, s.owner, { ...check, action: 'remove' })).json).toEqual(base);
    expect((await rows()).results).toHaveLength(0);
    const audit = await s.db.prepare("SELECT * FROM audit_events WHERE action LIKE 'swarm.provider.%'").all();
    expect(audit.results.length).toBeGreaterThan(3);
    for (const key of [save.apiKey, 'replacement-key'])
      expect(s.bodies.join('') + JSON.stringify(audit)).not.toContain(key);
  });
  it('checks the configured subscriber through the usage endpoint', async () => {
    const s = await createSurface({ ...SWARM_ON, SWARM_OPENCODE_OWNER: 'user-1' });
    const f = stub();
    f.mockResolvedValueOnce(Response.json({ usage: { rolling: { status: 'ok', percent: 50 } } }));
    expect((await s.api('POST', path, s.owner, { ...save, provider: 'opencode-go' })).json).toEqual({
      ...base,
      selected: 'opencode-go',
      openCodeGo: true,
      openCodeAllowed: true,
    });
    expect(f).toHaveBeenCalledWith(
      'https://opencode.ai/inference/go/v1/usage',
      expect.objectContaining({ method: 'GET', redirect: 'manual' }),
    );
  });
  it('binds resolution to one active run, owner, provider and credential generation', async () => {
    const s = await createSurface();
    stub();
    expect((await s.api('POST', path, s.owner, save)).status).toBe(200);
    const row = await s.db.prepare('SELECT id FROM swarm_model_credentials').first<{ id: string }>();
    Object.defineProperty(s.link.runtime, 'web', {
      value: async () => ({ ok: true, search: null, personalModels: true }),
    });
    const runId = await s.started();
    const ref = { runId, credentialId: row?.id ?? '', provider: 'deepseek', owner: 'user-1' };
    const resolve = (patch: Partial<typeof ref> = {}) => swarmModelCredential(s.db, config, { ...ref, ...patch });
    expect(await resolve()).toEqual({ apiKey: save.apiKey });
    for (const change of [
      { owner: 'user-2' },
      { provider: 'opencode-go' },
      { runId: 'other' },
      { credentialId: 'other' },
    ])
      expect(await resolve(change)).toBeNull();
    expect((await s.api('POST', path, s.owner, { ...save, apiKey: 'replacement-key' })).status).toBe(200);
    expect(await resolve()).toBeNull();
    expect(s.bodies.join('')).not.toContain(save.apiKey);
  });
});
