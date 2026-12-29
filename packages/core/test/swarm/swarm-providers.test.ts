import { base64url } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseConfig } from '../../src/config.js';
import { swarmModelCredential } from '../../src/swarm/providers.js';
import { KEYRING } from '../gateway/gateway-harness.js';
import { CONSOLE, SWARM_ON } from './swarm-harness.js';
import { createSurface } from './swarm-surface-harness.js';

const path = '/swarm/providers';
const save = { action: 'save', provider: 'deepseek', apiKey: 'test-personal-credential' };
const check = { action: 'test', provider: 'deepseek' };
const base = { selected: 'default', deepseek: false, openCodeGo: false, openCodeAllowed: false, chatgpt: false };
const codex = 'openai-codex';
const connect = { action: 'connect', provider: codex };
const device = { device_auth_id: 'private-login', user_code: 'ABCD-1234', interval: '5' };
const exchange = { authorization_code: 'private-code', code_verifier: 'private-verifier' };
function tokens(id: string, expires_in = 3600) {
  const claims = { name: '🇻🇳', 'https://api.openai.com/auth': { chatgpt_account_id: 'private-account' } };
  const payload = base64url.encode(JSON.stringify(claims));
  expect(payload).toContain('-');
  expect(payload).toContain('_');
  return {
    access_token: [id, payload, 'signature'].join('.'),
    refresh_token: `refresh-${id}`,
    expires_in,
  };
}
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
      expect((await s.api('POST', path, token, connect)).status).toBe(403);
    }
    for (const body of [
      { ...save, url: 'https://example.org' },
      { ...check, apiKey: save.apiKey },
      { ...save, apiKey: 'a\nb' },
      { ...save, provider: codex },
      { ...connect, userCode: device.user_code },
      { ...connect, action: 'poll', loginId: 'invalid' },
    ]) {
      expect((await s.api('POST', path, s.owner, body)).status).toBe(400);
    }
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
    expect(new Headers(f.mock.calls.at(-1)?.[1].headers).get('authorization')).toBe(`Bearer ${save.apiKey}`);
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
  it.each(['user-1', 'someone-else'])(
    'verifies and uses personal OpenCode independently of operator %s',
    async (subscriber) => {
      const s = await createSurface({ ...SWARM_ON, SWARM_OPENCODE_OWNER: subscriber });
      const f = stub();
      f.mockResolvedValueOnce(Response.json({ usage: { rolling: { status: 'ok', percent: 50 } } }));
      expect((await s.api('POST', path, s.owner, { ...save, provider: 'opencode-go' })).json).toEqual({
        ...base,
        selected: 'opencode-go',
        openCodeGo: true,
        openCodeAllowed: subscriber === 'user-1',
      });
      expect(f).toHaveBeenCalledWith(
        'https://opencode.ai/inference/go/v1/usage',
        expect.objectContaining({ method: 'GET', redirect: 'manual' }),
      );
      Object.defineProperty(s.link.runtime, 'web', {
        value: async () => ({ ok: true, search: null, personalModels: true }),
      });
      const runId = await s.started();
      const row = await s.db.prepare('SELECT id FROM swarm_model_credentials').first<{ id: string }>();
      const ref = { runId, credentialId: row?.id ?? '', provider: 'opencode-go', owner: 'user-1' };
      expect(await swarmModelCredential(s.db, config, ref)).toEqual({ apiKey: save.apiKey });
      expect(await swarmModelCredential(s.db, config, { ...ref, owner: 'someone-else' })).toBeNull();
    },
  );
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

describe('personal ChatGPT OAuth', () => {
  async function login() {
    const s = await createSurface();
    Object.defineProperty(s.link.runtime, 'web', {
      value: async () => ({ ok: true, search: null, personalModels: true }),
    });
    const f = stub();
    const post = (body: object) => s.api('POST', path, s.owner, body);
    f.mockResolvedValueOnce(Response.json(device));
    const start = await post(connect);
    expect(start.json).toMatchObject({ ...base, device: { userCode: device.user_code, intervalMs: 5000 } });
    const loginId = start.json.device.loginId;
    const poll = { provider: codex, action: 'poll', loginId };
    const ready = () => s.db.prepare('UPDATE swarm_chatgpt_logins SET poll_at = 0 WHERE id = ?').bind(loginId).run();
    return { s, f, post, poll, ready };
  }

  it('bounds the device flow to the owner and polling interval, then seals the grant for a live run', async () => {
    const { s, f, post, poll, ready } = await login();
    const other = await s.token('swarm:manage', 'user-2', CONSOLE);
    expect((await s.api('GET', path, s.owner)).json).toEqual(base);
    expect((await s.api('POST', path, other, poll)).status).toBe(400);
    expect((await post(poll)).json.device.intervalMs).toBeGreaterThan(0);
    expect(f).toHaveBeenCalledTimes(1);
    const pending = JSON.stringify(await s.db.prepare('SELECT * FROM swarm_chatgpt_logins').all());
    expect(pending).not.toContain(device.user_code);
    expect(pending).not.toContain(device.device_auth_id);
    for (const response of [
      new Response(null, { status: 403 }),
      Response.json({ error: 'slow_down' }, { status: 400 }),
    ]) {
      await ready();
      f.mockResolvedValueOnce(response);
      expect((await post(poll)).json.device.intervalMs).toBe(response.status === 403 ? 5000 : 10000);
    }
    await ready();
    const grant = tokens('first');
    f.mockResolvedValueOnce(Response.json(exchange)).mockResolvedValueOnce(Response.json(grant));
    expect((await post(poll)).json).toEqual({ ...base, selected: codex, chatgpt: true });
    expect((await post(poll)).status).toBe(400);
    expect((await s.api('GET', path, other)).json).toEqual(base);
    expect(f.mock.calls.map(([url]) => url)).toEqual([
      'https://auth.openai.com/api/accounts/deviceauth/usercode',
      ...Array(3).fill('https://auth.openai.com/api/accounts/deviceauth/token'),
      'https://auth.openai.com/oauth/token',
    ]);
    expect(f.mock.calls.every(([, init]) => init.method === 'POST' && init.redirect === 'manual')).toBe(true);
    const form = new URLSearchParams(String(f.mock.calls.at(-1)?.[1].body));
    expect(Object.fromEntries(form)).toMatchObject({
      grant_type: 'authorization_code',
      code: exchange.authorization_code,
      code_verifier: exchange.code_verifier,
      redirect_uri: 'https://auth.openai.com/deviceauth/callback',
    });
    const rows = await s.db.prepare('SELECT * FROM swarm_model_credentials').all<{ id: string }>();
    const quote = await s.api('POST', '/swarm/quotes', s.agent, { goal: 'Review my plan' });
    expect(quote.json.terms.model).toEqual({ provider: codex, model: 'gpt-6-luna' });
    expect(quote.json.dataHandling.sharedWith[0].name).toBe('OpenAI (ChatGPT)');
    expect(quote.json.dataHandling.notes.join(' ')).toContain('ChatGPT allowance');
    const runId = await s.started();
    const ref = { runId, provider: codex, owner: 'user-1', credentialId: rows.results[0]?.id ?? '' };
    expect(await swarmModelCredential(s.db, config, ref)).toEqual({ apiKey: grant.access_token });
    expect(await swarmModelCredential(s.db, config, { ...ref, owner: 'user-2' })).toBeNull();
    expect((await post({ provider: 'default', action: 'select' })).json.selected).toBe('default');
    expect((await post({ provider: codex, action: 'select' })).json.selected).toBe(codex);
    expect((await post({ provider: codex, action: 'remove' })).json).toEqual(base);
    expect(await swarmModelCredential(s.db, config, ref)).toBeNull();
    const audit = await s.db.prepare("SELECT * FROM audit_events WHERE action LIKE 'swarm.provider.%'").all();
    for (const secret of [device.device_auth_id, ...Object.values(exchange), grant.refresh_token, grant.access_token]) {
      expect(s.bodies.join('') + JSON.stringify({ rows, audit })).not.toContain(secret);
    }
    expect(JSON.stringify(audit)).not.toContain(device.user_code);
  });

  it('refreshes once for concurrent turns and never lets a refresh restore a disconnected grant', async () => {
    const { s, f, post, poll, ready } = await login();
    await ready();
    const old = tokens('original', 30);
    const fresh = tokens('rotated', 30);
    f.mockResolvedValueOnce(Response.json(exchange)).mockResolvedValueOnce(Response.json(old));
    expect((await post(poll)).status).toBe(200);
    const row = await s.db.prepare('SELECT id FROM swarm_model_credentials').first<{ id: string }>();
    const runId = await s.started();
    const ref = { runId, provider: codex, owner: 'user-1', credentialId: row?.id ?? '' };
    const resolve = () => swarmModelCredential(s.db, config, ref);
    f.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return Response.json(fresh);
    });
    expect(await Promise.all([resolve(), resolve()])).toEqual([
      { apiKey: fresh.access_token },
      { apiKey: fresh.access_token },
    ]);
    expect(f).toHaveBeenCalledTimes(4);
    const refresh = () => Object.fromEntries(new URLSearchParams(String(f.mock.calls.at(-1)?.[1].body)));
    expect(refresh()).toMatchObject({ grant_type: 'refresh_token', refresh_token: old.refresh_token });
    const saved = () => s.db.prepare('SELECT * FROM swarm_model_credentials').first();
    const before = await saved();
    const noAccount = ['example', base64url.encode('{}'), 'signature'].join('.');
    f.mockResolvedValueOnce(Response.json({ ...tokens('rejected'), access_token: noAccount }));
    expect(await resolve()).toBeNull();
    expect(await saved()).toEqual(before);
    f.mockImplementationOnce(async () => {
      await post({ provider: codex, action: 'remove' });
      return Response.json(tokens('late'));
    });
    expect(await resolve()).toBeNull();
    expect(refresh().refresh_token).toBe(fresh.refresh_token);
    expect((await s.api('GET', path, s.owner)).json).toEqual(base);
  });

  it('discards a completed sign-in if cancelled during exchange and leaves the old selection intact', async () => {
    const { s, f, post, poll, ready } = await login();
    await post(save);
    await ready();
    f.mockResolvedValueOnce(Response.json(exchange)).mockImplementationOnce(async () => {
      await post({ ...poll, action: 'cancel' });
      return Response.json(tokens('late'));
    });
    expect((await post(poll)).status).toBe(400);
    expect((await s.api('GET', path, s.owner)).json).toEqual({ ...base, selected: 'deepseek', deepseek: true });
  });

  it('rejects expired device codes, redirects and unusable tokens without exposing provider errors', async () => {
    const { s, f, post, poll, ready } = await login();
    await ready();
    f.mockResolvedValueOnce(Response.json(exchange)).mockResolvedValueOnce(
      Response.json({ ...tokens('bad'), access_token: 'private-error' }),
    );
    expect((await post(poll)).status).toBe(502);
    await s.db.prepare('UPDATE swarm_chatgpt_logins SET expires_at = 0').run();
    expect((await post(poll)).status).toBe(400);
    f.mockResolvedValueOnce(
      new Response('private-error', { status: 307, headers: { location: 'https://example.org/' } }),
    );
    expect((await post(connect)).status).toBe(502);
    expect(f).toHaveBeenCalledTimes(4);
    expect(s.bodies.join('')).not.toContain('private-error');
    expect((await s.api('GET', path, s.owner)).json).toEqual(base);
  });
});
