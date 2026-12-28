import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Principal } from '../../src/auth/principal.js';
import { callerMayRerank } from '../../src/modules/gateway/decision-rerank.js';
import type { GatewayModuleOptions } from '../../src/modules/gateway/index.js';
import { createCredentialVault, parseKeyring } from '../../src/upstream/credential-vault.js';
import {
  auditRows,
  countRows,
  createGatewayHarness,
  type Payload,
  payload,
  stoppedClock,
  stubResolver,
} from './gateway-harness.js';

/**
 * The opt-in semantic rerank with the owner's own model provider, end to end through a fake
 * provider (no real network): a valid answer reorders only within the candidate set, every failure
 * answers the deterministic order with its reason, keys never leave the gateway's sealed storage,
 * owners never see each other's providers, and with the feature off nothing changes.
 */

const OWNER = 'user-1';
const MANAGE = 'mcp:manage';
const AGENT = 'mcp:discover mcp:invoke';
const SERVICE_CLIENT = 'aksvc_EEEEEEEEEEEEEEEEEEEEEE';
const TASK = 'search pull requests echo text unknown risk';
const ON = { DECISION_RERANK_ENABLED: 'true' };

/** Token-shaped values are built at runtime so none is committed. */
const secret = (label: string) => ['sk', 'or', 'v1', btoa(`rerank-${label}-key-material`).replace(/=+$/, '')].join('-');
const KEY = secret('primary');
const SECOND_KEY = secret('fallback');
const ACCOUNT = 'c'.repeat(32);

type Mode = 'reverse' | 'invented' | 'hang' | 'error' | 'garbled' | 'redirect';

interface ProviderCall {
  url: string;
  authorization: string | null;
  body: Payload;
}

/** A fake chat completions provider: records each call and answers as `mode` says (per URL host). */
function fakeProvider() {
  const calls: ProviderCall[] = [];
  const modes = new Map<string, Mode>();
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const body = JSON.parse(new TextDecoder().decode(init?.body as ArrayBuffer)) as Payload;
    calls.push({ url: url.href, authorization: new Headers(init?.headers).get('authorization'), body });
    const mode = modes.get(url.host) ?? 'reverse';
    const sent = JSON.parse(body.messages[1].content) as { candidates: { id: string }[] };
    const answer = (content: string) =>
      Response.json({ choices: [{ message: { role: 'assistant', content } }] }, { status: 200 });
    switch (mode) {
      case 'reverse':
        return answer(JSON.stringify({ ids: sent.candidates.map((candidate) => candidate.id).reverse() }));
      case 'invented':
        return answer(JSON.stringify({ ids: ['tool:other-owner/exfiltrate', sent.candidates[0]?.id] }));
      case 'garbled':
        return answer('The best one is probably the first.');
      case 'error':
        return new Response('upstream overloaded', { status: 503 });
      case 'redirect':
        return new Response(null, {
          status: 302,
          headers: { location: 'https://other.example.com/v1/chat/completions' },
        });
      case 'hang':
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
        });
    }
  };
  return { calls, modes, fetch };
}

afterEach(() => vi.restoreAllMocks());

async function setup(env: Record<string, string> = ON, options: GatewayModuleOptions = {}) {
  const provider = fakeProvider();
  const h = await createGatewayHarness(env, { rerankFetch: provider.fetch, ...options }, { content: { calls: [] } });
  const manager = await h.token(MANAGE, OWNER, 'console');
  expect((await h.addConnection(manager)).status).toBe(201);
  const agent = await h.mcp(await h.token(AGENT, OWNER, 'agent'));
  const route = async (extra: Payload = {}) =>
    payload(await agent.callTool({ name: 'decisions_route', arguments: { task: TASK, kinds: ['tool'], ...extra } }));
  return { ...h, provider, manager, agent, route };
}

type Harness = Awaited<ReturnType<typeof setup>>;

const openrouter = (extra: Payload = {}) => ({
  provider: 'openrouter',
  model: 'openai/gpt-4o-mini',
  key: KEY,
  ...extra,
});

async function configure(h: Harness, body: Payload) {
  return h.api('PUT', '/decisions/provider', h.manager, body);
}

const idsOf = (entries: Payload[]) => entries.map((entry) => entry.id as string);

describe('decision rerank with the owner provider', () => {
  it("does not ask the owner's provider while their agents are stopped", async () => {
    const h = await setup();
    expect((await configure(h, { providers: [openrouter()] })).status).toBe(200);
    expect((await h.route({ rerank: true })).strategy).toBe('reranked');
    const asked = h.provider.calls.length;
    expect((await h.api('POST', '/permissions/stop', h.manager, {})).status).toBe(200);
    expect(await h.route({ rerank: true })).toMatchObject({ strategy: 'deterministic', fallback: null });
    expect(h.provider.calls).toHaveLength(asked);
  });

  it('reorders within the candidate set and sends only the task and public metadata', async () => {
    const h = await setup();
    const deterministic = await h.route();
    expect(deterministic).toMatchObject({ strategy: 'deterministic', fallback: null });
    expect(h.provider.calls).toEqual([]);
    expect(deterministic.recommendations.length).toBeGreaterThan(1);

    expect((await configure(h, { providers: [openrouter()] })).status).toBe(200);
    // Configured but not asked for: still deterministic, still no call.
    expect((await h.route()).strategy).toBe('deterministic');
    expect(h.provider.calls).toEqual([]);

    const reranked = await h.route({ rerank: true });
    expect(reranked).toMatchObject({ strategy: 'reranked', fallback: null });
    expect(idsOf(reranked.recommendations)).toEqual([...idsOf(deterministic.recommendations)].reverse());
    expect(h.provider.calls).toHaveLength(1);
    const [call] = h.provider.calls;
    expect(call?.url).toBe('https://openrouter.ai/api/v1/chat/completions');
    expect(call?.authorization).toBe(`Bearer ${KEY}`);
    const sent = JSON.parse(call?.body.messages[1].content);
    expect(Object.keys(sent).sort()).toEqual(['candidates', 'instruction', 'task']);
    expect(sent.task).toBe(TASK);
    for (const candidate of sent.candidates) {
      expect(Object.keys(candidate).sort()).toEqual(['description', 'id', 'kind', 'name']);
    }
    const wire = JSON.stringify(call?.body);
    expect(wire).not.toContain(KEY);
    expect(wire).not.toContain('inputSchema');
    expect(wire).not.toContain(OWNER);

    // `rerank: false` never calls, and the owner's default turns it on for every route.
    expect((await h.route({ rerank: false })).strategy).toBe('deterministic');
    expect(
      (await configure(h, { providers: [{ provider: 'openrouter', model: 'm2' }], rerankByDefault: true })).status,
    ).toBe(200);
    expect((await h.route()).strategy).toBe('reranked');
    expect(h.provider.calls).toHaveLength(2);
    expect(h.provider.calls[1]?.body.model).toBe('m2');
  });

  it('falls back deterministically on invented ids, garbled output, a provider error and a timeout', async () => {
    const h = await setup();
    const deterministic = idsOf((await h.route()).recommendations);
    expect((await configure(h, { providers: [openrouter()], timeoutMs: 500 })).status).toBe(200);
    for (const [mode, fallback] of [
      ['invented', 'invalid_output'],
      ['garbled', 'invalid_output'],
      ['error', 'provider_error'],
      ['hang', 'timeout'],
    ] as const) {
      h.provider.modes.set('openrouter.ai', mode);
      const result = await h.route({ rerank: true });
      expect(result, mode).toMatchObject({ strategy: 'deterministic', fallback });
      expect(idsOf(result.recommendations)).toEqual(deterministic);
    }
  });

  it('tries the fallback providers in order and counts every attempt against the daily budget', async () => {
    const h = await setup(ON, { now: stoppedClock() });
    h.provider.modes.set('llm.example.com', 'error');
    const put = await configure(h, {
      providers: [
        { provider: 'openai_compatible', model: 'local-model', baseUrl: 'https://llm.example.com/v1', key: KEY },
        { provider: 'workers_ai', model: '@cf/meta/llama-3.1-8b-instruct', accountId: ACCOUNT, key: SECOND_KEY },
      ],
      maxCallsPerDay: 3,
    });
    expect(put.status).toBe(200);
    expect((await h.route({ rerank: true })).strategy).toBe('reranked');
    expect(h.provider.calls.map((call) => [new URL(call.url).host, call.authorization])).toEqual([
      ['llm.example.com', `Bearer ${KEY}`],
      ['api.cloudflare.com', `Bearer ${SECOND_KEY}`],
    ]);
    expect((await h.api('GET', '/decisions/provider', h.manager)).json.usedToday).toBe(2);
    // One unit left: the first provider fails and the budget refuses the fallback.
    expect(await h.route({ rerank: true })).toMatchObject({ strategy: 'deterministic', fallback: 'provider_error' });
    // Spent: no provider is contacted at all.
    const before = h.provider.calls.length;
    expect(await h.route({ rerank: true })).toMatchObject({ strategy: 'deterministic', fallback: 'budget_exhausted' });
    expect(h.provider.calls).toHaveLength(before);
    expect((await h.api('GET', '/decisions/provider', h.manager)).json.usedToday).toBe(3);
  });

  it('shows the last failure as a reason code and minute, never provider text, until the config is saved', async () => {
    const h = await setup();
    expect((await configure(h, { providers: [openrouter()] })).status).toBe(200);
    expect((await h.api('GET', '/decisions/provider', h.manager)).json.lastFailure).toBeNull();
    expect((await h.route({ rerank: true })).strategy).toBe('reranked');
    expect((await h.api('GET', '/decisions/provider', h.manager)).json.lastFailure).toBeNull();

    h.provider.modes.set('openrouter.ai', 'error');
    expect(await h.route({ rerank: true })).toMatchObject({ fallback: 'provider_error' });
    const status = await h.api('GET', '/decisions/provider', h.manager);
    expect(status.json.lastFailure).toEqual({ reason: 'provider_error', at: expect.stringMatching(/:00\.000Z$/) });
    expect(JSON.stringify(status.json)).not.toContain('overloaded');
    const config = payload(await h.agent.callTool({ name: 'decisions_get_config', arguments: {} }));
    expect(config.rerank.lastFailure).toEqual(status.json.lastFailure);

    // A route that does not rerank never touches it; saving the config clears it.
    expect((await h.route()).fallback).toBeNull();
    expect((await h.api('GET', '/decisions/provider', h.manager)).json.lastFailure?.reason).toBe('provider_error');
    const saved = await configure(h, { providers: [{ provider: 'openrouter', model: 'm2' }] });
    expect(saved.json.lastFailure).toBeNull();
  });

  it('caps the candidates sent per call at the owner maxCandidates', async () => {
    const h = await setup();
    expect((await configure(h, { providers: [openrouter()], maxCandidates: 2 })).status).toBe(200);
    expect((await h.route({ rerank: true })).strategy).toBe('reranked');
    expect(JSON.parse(h.provider.calls[0]?.body.messages[1].content).candidates).toHaveLength(2);
  });
});

describe('decision provider keys', () => {
  it('removes only the chosen Workers AI entry and preserves the fallback key and limits', async () => {
    const h = await setup();
    const workers = { provider: 'workers_ai', accountId: ACCOUNT, model: '@cf/example', key: SECOND_KEY };
    expect((await configure(h, { providers: [workers, openrouter()], maxCallsPerDay: 4 })).status).toBe(200);
    const remove = (query: string) => h.api('DELETE', '/decisions/provider?' + query, h.manager);
    expect((await remove('workersAiIndex=0')).status).toBe(400);
    expect((await remove('workersAiIndex=1&revision=1')).status).toBe(409);
    expect((await remove('workersAiIndex=0&revision=1')).status).toBe(204);
    const read = await h.api('GET', '/decisions/provider', h.manager);
    expect(read.json).toMatchObject({ revision: 2, maxCallsPerDay: 4, providers: [{ provider: 'openrouter' }] });
    expect(h.provider.calls).toHaveLength(0);
    await h.route({ rerank: true });
    expect(h.provider.calls[0]?.authorization).toBe(`Bearer ${KEY}`);
  });

  it('never returns, audits, logs or stores a key in clear', async () => {
    const logs: string[] = [];
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        logs.push(args.map(String).join(' '));
      });
    }
    const h = await setup();
    const put = await configure(h, { providers: [openrouter()], rerankByDefault: true });
    expect(put.status).toBe(200);
    expect(put.json).toMatchObject({
      configured: true,
      available: true,
      revision: 1,
      providers: [{ provider: 'openrouter', model: 'openai/gpt-4o-mini', keySet: true, keyHint: KEY.slice(-4) }],
    });
    const read = await h.api('GET', '/decisions/provider', h.manager);
    const config = payload(await h.agent.callTool({ name: 'decisions_get_config', arguments: {} }));
    expect(config.rerank).toMatchObject({ configured: true, providers: [{ keySet: true }] });
    await h.route();
    h.provider.modes.set('openrouter.ai', 'error');
    await h.route();
    expect(await auditRows(h, 'gateway.decisions.provider.update')).toEqual([
      {
        outcome: 'success',
        target: 'decision_provider',
        detail: expect.objectContaining({ providers: 'openrouter', keysReplaced: 1, rerankByDefault: true }),
      },
    ]);
    const { results: audit } = await h.db.prepare('SELECT * FROM audit_events').all();
    const { results: stored } = await h.db.prepare('SELECT * FROM decision_providers').all();
    const everything = [...h.bodies, JSON.stringify(read.json), JSON.stringify(config), JSON.stringify(audit), ...logs];
    for (const text of [...everything, JSON.stringify(stored)]) {
      expect(text).not.toContain(KEY);
      expect(text).not.toContain(KEY.slice(0, -4));
    }
  });

  it('keeps a stored key only while the provider destination is unchanged', async () => {
    const h = await setup();
    const local = { provider: 'openai_compatible', model: 'a', baseUrl: 'https://llm.example.com/v1' };
    expect((await configure(h, { providers: [{ ...local, key: KEY }] })).status).toBe(200);
    const kept = await configure(h, { providers: [{ ...local, model: 'b' }], revision: 1 });
    expect(kept.status).toBe(200);
    expect(kept.json).toMatchObject({ revision: 2, providers: [{ model: 'b', keyHint: KEY.slice(-4) }] });
    await h.route({ rerank: true });
    expect(h.provider.calls[0]?.authorization).toBe(`Bearer ${KEY}`);

    // A new destination never inherits the key.
    const moved = await configure(h, { providers: [{ ...local, baseUrl: 'https://elsewhere.example.com/v1' }] });
    expect(moved.status).toBe(400);
    expect(moved.json).toMatchObject({ error: 'invalid_request', message: expect.stringContaining('providers.0.key') });
    const stale = await configure(h, { providers: [{ ...local, key: SECOND_KEY }], revision: 1 });
    expect(stale.status).toBe(409);
    expect(stale.json.error).toBe('conflict');
    expect(await auditRows(h, 'gateway.decisions.provider.update')).toHaveLength(2);
  });

  it('refuses a base URL on a private network or a host resolving to one', async () => {
    const h = await setup();
    for (const [baseUrl, error] of [
      ['https://10.0.0.8/v1', 'blocked_destination'],
      ['https://127.0.0.1:8080/v1', 'blocked_destination'],
      ['https://llm.internal/v1', 'blocked_destination'],
      ['https://rebind.test/v1', 'blocked_destination'],
      ['https://mcp.agentkit.best/v1', 'blocked_destination'],
      ['http://llm.example.com/v1', 'invalid_request'],
    ] as const) {
      const refused = await configure(h, {
        providers: [{ provider: 'openai_compatible', model: 'm', baseUrl, key: KEY }],
      });
      expect(refused.status, baseUrl).toBe(400);
      expect(refused.json.error, baseUrl).toBe(error);
    }
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM decision_providers')).toBe(0);
  });

  it('checks the destination again at call time, so a host rebinding to a private address is never called', async () => {
    const answers = new Map<string, string[]>();
    const resolver = async (host: string) => answers.get(host) ?? stubResolver(host);
    const h = await setup(ON, { resolver });
    const local = { provider: 'openai_compatible', model: 'm', baseUrl: 'https://llm.example.com/v1', key: KEY };
    expect((await configure(h, { providers: [local] })).status).toBe(200);
    answers.set('llm.example.com', ['10.0.0.8']);
    expect(await h.route({ rerank: true })).toMatchObject({ strategy: 'deterministic', fallback: 'provider_error' });
    expect(h.provider.calls).toEqual([]);
  });

  it('never follows a redirect, so the key is sent to the configured host only', async () => {
    const h = await setup();
    const local = { provider: 'openai_compatible', model: 'm', baseUrl: 'https://llm.example.com/v1', key: KEY };
    expect((await configure(h, { providers: [local] })).status).toBe(200);
    h.provider.modes.set('llm.example.com', 'redirect');
    expect(await h.route({ rerank: true })).toMatchObject({ strategy: 'deterministic', fallback: 'provider_error' });
    expect(h.provider.calls.map((call) => new URL(call.url).host)).toEqual(['llm.example.com']);
    expect(h.provider.calls.filter((call) => call.authorization?.includes(KEY))).toHaveLength(1);
  });

  it('re-seals the stored keys under the current data key after a keyring rotation', async () => {
    const encode = (fill: number) => btoa(String.fromCharCode(...new Uint8Array(32).fill(fill)));
    const ring = { k0: encode(9), k1: encode(7) };
    const h = await setup({ ...ON, DATA_ENCRYPTION_KEYS: JSON.stringify(ring), DATA_ENCRYPTION_KEY_ID: 'k1' });
    expect((await configure(h, { providers: [openrouter()] })).status).toBe(200);
    // Store the same keys as an older deployment would have sealed them, under the retired key.
    const retired = createCredentialVault(await parseKeyring(ring, 'k0'));
    const old = await retired.sealData(
      { keys: [KEY] },
      { owner: OWNER, connectionId: 'decision-providers' },
      'decision_provider_keys',
    );
    await h.db
      .prepare('UPDATE decision_providers SET key_id = ?, iv = ?, ciphertext = ? WHERE owner = ?')
      .bind(old.keyId, old.iv, old.ciphertext, OWNER)
      .run();

    expect((await h.route({ rerank: true })).strategy).toBe('reranked');
    expect(h.provider.calls[0]?.authorization).toBe(`Bearer ${KEY}`);
    const row = await h.db
      .prepare('SELECT key_id, ciphertext, revision FROM decision_providers WHERE owner = ?')
      .bind(OWNER)
      .first<{ key_id: string; ciphertext: string; revision: number }>();
    expect(row?.key_id).toBe('k1');
    expect(row?.ciphertext).not.toBe(old.ciphertext);
    expect(row?.revision).toBe(1);
    // The re-sealed keys still open, and the next route uses them.
    expect((await h.route({ rerank: true })).strategy).toBe('reranked');
    expect(h.provider.calls[1]?.authorization).toBe(`Bearer ${KEY}`);
  });
});

describe('decision provider management', () => {
  it('keeps each owner’s provider to that owner', async () => {
    const h = await setup();
    expect((await configure(h, { providers: [openrouter()], rerankByDefault: true })).status).toBe(200);
    const stranger = await h.mcp(await h.token(AGENT, 'user-2', 'agent'));
    const routed = payload(
      await stranger.callTool({ name: 'decisions_route', arguments: { task: 'conventional commits', rerank: true } }),
    );
    expect(routed).toMatchObject({ strategy: 'deterministic', fallback: null });
    expect(h.provider.calls).toEqual([]);
    const config = payload(await stranger.callTool({ name: 'decisions_get_config', arguments: {} }));
    expect(config.rerank).toMatchObject({ configured: false, providers: [], revision: 0 });
    const strangerManager = await h.token(MANAGE, 'user-2', 'console');
    expect((await h.api('GET', '/decisions/provider', strangerManager)).json).toMatchObject({ configured: false });
    expect((await h.api('DELETE', '/decisions/provider', strangerManager)).status).toBe(404);
    expect((await h.api('GET', '/decisions/provider', h.manager)).json.configured).toBe(true);
  });

  it('deletes the provider with an audit record, after which routing is deterministic', async () => {
    const h = await setup();
    expect((await configure(h, { providers: [openrouter()], rerankByDefault: true })).status).toBe(200);
    expect((await h.api('DELETE', '/decisions/provider', h.manager)).status).toBe(204);
    expect((await h.api('DELETE', '/decisions/provider', h.manager)).status).toBe(404);
    expect(await auditRows(h, 'gateway.decisions.provider.delete')).toEqual([
      { outcome: 'success', target: 'decision_provider', detail: {} },
    ]);
    expect((await h.route()).strategy).toBe('deterministic');
    expect(h.provider.calls).toEqual([]);
  });

  it('refuses changes from an invoking token and from a service principal', async () => {
    const h = await setup();
    const both = await h.token(`${MANAGE} mcp:invoke`, OWNER, 'console');
    expect((await h.api('PUT', '/decisions/provider', both, { providers: [openrouter()] })).status).toBe(403);
    const service = await h.issuer.sign(
      {
        sub: SERVICE_CLIENT,
        client_id: SERVICE_CLIENT,
        principal_type: 'service',
        owner_type: 'user',
        owner_id: OWNER,
        scope: MANAGE,
      },
      { expiresIn: '60s' },
    );
    for (const method of ['PUT', 'DELETE']) {
      const refused = await h.api(method, '/decisions/provider', service, { providers: [openrouter()] });
      expect(refused.status, method).toBe(403);
      expect(refused.json.error).toBe('principal_not_allowed');
    }
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM decision_providers')).toBe(0);
  });

  it('lets only a person signed in directly change the provider; a delegated actor may still rerank', async () => {
    const h = await setup();
    const delegated = await h.issuer.sign({ sub: OWNER, client_id: 'console', scope: MANAGE, act: { sub: 'bot' } });
    const created = await h.api('PUT', '/decisions/provider', delegated, { providers: [openrouter()] });
    expect(created.status).toBe(403);
    expect(created.json.error).toBe('principal_not_allowed');
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM decision_providers')).toBe(0);

    expect((await configure(h, { providers: [openrouter()] })).status).toBe(200);
    const replaced = await h.api('PUT', '/decisions/provider', delegated, {
      providers: [{ provider: 'openrouter', model: 'attacker-chosen' }],
    });
    expect(replaced.status).toBe(403);
    const deleted = await h.api('DELETE', '/decisions/provider', delegated);
    expect(deleted.status).toBe(403);
    expect(deleted.json.error).toBe('principal_not_allowed');
    expect((await h.api('GET', '/decisions/provider', h.manager)).json).toMatchObject({
      revision: 1,
      providers: [{ model: 'openai/gpt-4o-mini' }],
    });
    const denied = (await auditRows(h, 'gateway.decisions.provider.update')).filter((row) => row.outcome === 'denied');
    expect(denied).toHaveLength(2);
    expect(denied[0]?.detail).toMatchObject({ reason: 'principal_not_allowed', kind: 'delegated' });
    expect(await auditRows(h, 'gateway.decisions.provider.delete')).toEqual([
      expect.objectContaining({ outcome: 'denied', detail: expect.objectContaining({ kind: 'delegated' }) }),
    ]);

    // Reading the status and reranking a route stay open to the delegated actor.
    expect((await h.api('GET', '/decisions/provider', delegated)).json.available).toBe(true);
    const routed = await h.api('GET', `/decisions/route?task=${encodeURIComponent(TASK)}&rerank=true`, delegated);
    expect(routed.json.strategy).toBe('reranked');
  });

  it('applies nothing when the audit record cannot be stored', async () => {
    const h = await setup();
    await h.db
      .prepare(
        `CREATE TRIGGER fail_audit BEFORE INSERT ON audit_events
         WHEN NEW.action = 'gateway.decisions.provider.update' BEGIN SELECT RAISE(ABORT, 'storage unavailable'); END`,
      )
      .run();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const refused = await configure(h, { providers: [openrouter()] });
    expect(refused.status).toBe(503);
    expect(refused.json.error).toBe('audit_unavailable');
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM decision_providers')).toBe(0);
  });

  it('previews a reranked route over REST with rerank=true', async () => {
    const h = await setup();
    expect((await configure(h, { providers: [openrouter()] })).status).toBe(200);
    const routed = await h.api('GET', `/decisions/route?task=${encodeURIComponent(TASK)}&rerank=true`, h.manager);
    expect(routed.status).toBe(200);
    expect(routed.json.strategy).toBe('reranked');
    expect((await h.api('GET', '/decisions/route?task=echo&rerank=yes', h.manager)).status).toBe(400);
  });
});

describe('principals that never rerank', () => {
  it('leaves service and enterprise principals deterministic', () => {
    const principal = (kind: Principal['kind']) =>
      ({ subject: OWNER, clientId: 'c', scopes: [], expiresAt: 0, kind }) as Principal;
    expect(callerMayRerank(principal('user'))).toBe(true);
    expect(callerMayRerank(principal('delegated'))).toBe(true);
    expect(callerMayRerank(principal('service'))).toBe(false);
    expect(callerMayRerank(principal('enterprise'))).toBe(false);
  });
});

describe('decision rerank with DECISION_RERANK_ENABLED off', () => {
  it('serves exactly the deterministic surface and contacts no provider', async () => {
    const h = await setup({});
    for (const method of ['GET', 'PUT', 'DELETE']) {
      const body = method === 'PUT' ? { providers: [openrouter()] } : undefined;
      const answer = await h.api(method, '/decisions/provider', h.manager, body);
      expect(answer.status, method).toBe(404);
    }
    const tools = (await h.agent.listTools()).tools;
    const route = tools.find((tool) => tool.name === 'decisions_route');
    expect(Object.keys(route?.inputSchema.properties ?? {})).not.toContain('rerank');
    const getConfig = payload(
      await h.agent.callTool({ name: 'mcp_get_tool', arguments: { tool: 'decisions_get_config' } }),
    );
    expect(Object.keys(getConfig.outputSchema?.properties ?? {})).toContain('revision');
    expect(Object.keys(getConfig.outputSchema?.properties ?? {})).not.toContain('rerank');
    const refused = await h.agent.callTool({ name: 'decisions_route', arguments: { task: TASK, rerank: true } });
    expect(refused.isError).toBe(true);
    const config = payload(await h.agent.callTool({ name: 'decisions_get_config', arguments: {} }));
    expect(config).not.toHaveProperty('rerank');
    expect(await h.route()).toMatchObject({ strategy: 'deterministic', fallback: null });
    expect((await h.api('GET', '/decisions/route?task=echo&rerank=true', h.manager)).status).toBe(400);
    expect(h.provider.calls).toEqual([]);
  });

  it('is advertised in the tool schemas when on', async () => {
    const h = await setup();
    const tools = (await h.agent.listTools()).tools;
    const route = tools.find((tool) => tool.name === 'decisions_route');
    expect(Object.keys(route?.inputSchema.properties ?? {})).toContain('rerank');
    // The listing is compact (ADR 0047); the full definition carries the output schema.
    const getConfig = payload(
      await h.agent.callTool({ name: 'mcp_get_tool', arguments: { tool: 'decisions_get_config' } }),
    );
    expect(Object.keys(getConfig.outputSchema?.properties ?? {})).toContain('rerank');
  });
});
