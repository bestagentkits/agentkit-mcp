import { describe, expect, it } from 'vitest';
import type { GatewayModuleOptions } from '../../src/modules/gateway/index.js';
import { CACHE_META_KEY, cacheable, parseCacheControl } from '../../src/modules/gateway/response-cache.js';
import { MAX_CACHE_ENTRIES_PER_OWNER, purgeExpiredEntries } from '../../src/modules/gateway/response-cache-store.js';
import {
  auditRows,
  CREDENTIAL,
  countRows,
  createGatewayHarness,
  defaultTools,
  type Payload,
} from './gateway-harness.js';

const MANAGE = 'mcp:manage';
const AGENT = 'mcp:discover mcp:invoke';
const ON = { GATEWAY_RESPONSE_CACHE_ENABLED: 'true' };
const OBJECT = { type: 'object' as const, properties: { text: { type: 'string' } } };

type CallResult = { isError?: boolean; content?: { type: string; text?: string }[]; _meta?: Payload };

async function setup(
  env: Record<string, string> = ON,
  options: Pick<GatewayModuleOptions, 'recordAuditPayloads' | 'rateLimits'> = {},
) {
  const clock = { now: Date.now() };
  const callMeta: Array<Record<string, unknown> | undefined> = [];
  const h = await createGatewayHarness(env, { now: () => clock.now, ...options }, { callMeta });
  h.tools.current = [
    ...defaultTools(),
    { name: 'hop_meta', description: 'A write tool', inputSchema: OBJECT },
    { name: 'big', description: 'A large read', inputSchema: OBJECT, annotations: { readOnlyHint: true } },
  ];
  const manager = await h.token(MANAGE, 'user-1', 'console');
  const added = await h.addConnection(manager);
  expect(added.status).toBe(201);
  const connectionId = added.json.connection.id as string;
  const agent = await h.mcp(await h.token(AGENT, 'user-1', 'agent'));
  const call = async (tool: string, args: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) =>
    (await agent.callTool({
      name: 'mcp_call_tool',
      arguments: { server: 'upstream', tool, arguments: args, ...extra },
    })) as CallResult;
  const upstreamCalls = () => callMeta.length;
  const tool = async (name: string) =>
    (await h.api('GET', `/connections/${connectionId}/tools`, manager)).json.items.find(
      (item: Payload) => item.name === name,
    ) as Payload;
  const enable = async (name: string, ttlSeconds = 60) => {
    const res = await h.api('PUT', `/connections/${connectionId}/tools/${name}/cache`, manager, {
      fingerprint: (await tool(name)).fingerprint,
      ttlSeconds,
    });
    return res;
  };
  return { ...h, clock, manager, agent, call, upstreamCalls, tool, enable, connectionId };
}

const text = (result: CallResult) => result.content?.[0]?.text;
const cacheMeta = (result: CallResult) => result._meta?.[CACHE_META_KEY] as Payload | undefined;

describe('gateway response cache: flag off', () => {
  it('mounts no route, writes no row and never caches, also with audit payload recording on', async () => {
    const h = await setup({}, { recordAuditPayloads: true });
    expect((await h.api('GET', '/cache', h.manager)).status).toBe(404);
    expect((await h.api('DELETE', '/cache', h.manager)).status).toBe(404);
    const fingerprint = (await h.tool('echo')).fingerprint;
    const put = await h.api('PUT', `/connections/${h.connectionId}/tools/echo/cache`, h.manager, {
      fingerprint,
      ttlSeconds: 60,
    });
    expect(put.status).toBe(404);
    const first = await h.call('echo', { text: 'a' });
    await h.call('echo', { text: 'a' });
    expect(h.upstreamCalls()).toBe(2);
    expect(cacheMeta(first)).toBeUndefined();
    for (const table of [
      'gateway_cache_rules',
      'gateway_response_cache',
      'gateway_cache_marks',
      'gateway_cache_stats',
    ]) {
      expect(await countRows(h, `SELECT COUNT(*) AS n FROM ${table}`)).toBe(0);
    }
    // No `fresh` input is listed while the cache is off.
    const listed = (await h.agent.listTools()).tools.find((t) => t.name === 'mcp_call_tool');
    expect(Object.keys(listed?.inputSchema.properties ?? {})).not.toContain('fresh');
    // A write call purges nothing either.
    await h.api('POST', '/policies', h.manager, {
      level: 'tool',
      target: `${h.connectionId}/hop_meta`,
      action: 'invoke',
      effect: 'allow',
    });
    expect((await h.call('hop_meta')).isError).toBeFalsy();
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM gateway_cache_marks')).toBe(0);
  });
});

describe('gateway response cache: hits and misses', () => {
  it('never caches without a rule, even with audit payload recording on', async () => {
    const h = await setup(ON, { recordAuditPayloads: true });
    const first = await h.call('echo', { text: 'a' });
    await h.call('echo', { text: 'a' });
    expect(h.upstreamCalls()).toBe(2);
    expect(cacheMeta(first)).toBeUndefined();
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM gateway_response_cache')).toBe(0);
  });

  it('answers identical reads within the TTL with one upstream call, marked and audited apart', async () => {
    const h = await setup();
    const listed = (await h.agent.listTools()).tools.find((t) => t.name === 'mcp_call_tool');
    expect(Object.keys(listed?.inputSchema.properties ?? {})).toContain('fresh');
    expect((await h.enable('echo', 120)).status).toBe(200);
    const first = await h.call('echo', { text: 'hello' });
    expect(cacheMeta(first)).toMatchObject({ source: 'upstream', stored: true });
    h.clock.now += 5_000;
    const second = await h.call('echo', { text: 'hello' });
    expect(h.upstreamCalls()).toBe(1);
    expect(text(second)).toBe('hello');
    expect(cacheMeta(second)).toMatchObject({ source: 'cache', ageSeconds: 5 });
    expect(Date.parse(cacheMeta(second)?.expiresAt)).toBe(Date.parse(cacheMeta(first)?.expiresAt));

    const invokes = await auditRows(h, 'gateway.tool.invoke');
    expect(invokes.filter((row) => row.target?.endsWith('/echo'))).toHaveLength(1);
    expect(invokes.at(-1)?.detail.cache).toBe('stored');
    const hits = await auditRows(h, 'gateway.tool.cache_hit');
    expect(hits).toHaveLength(1);
    expect(hits[0]?.detail).toMatchObject({ tool: 'echo', ageSeconds: 5 });
    expect(hits[0]?.detail.argsDigest).toMatch(/^sha256:/);
    // Ids and digests only: the argument value and the result never reach the audit detail.
    expect(JSON.stringify(hits)).not.toContain('hello');

    const stats = (await h.api('GET', '/cache', h.manager)).json;
    expect(stats.stats).toMatchObject({
      hits: 1,
      misses: 1,
      stores: 1,
      upstreamCallsAvoided: 1,
      hitRate: 0.5,
      entries: 1,
    });
    expect(stats.rules).toEqual([expect.objectContaining({ tool: 'echo', ttlSeconds: 120, active: true })]);
    // The entry is sealed: its row holds neither the result nor the arguments.
    const row = await h.db.prepare('SELECT cache_key, sealed FROM gateway_response_cache').first<Payload>();
    expect(row?.sealed).not.toContain('hello');
    expect(row?.cache_key).toMatch(/^[0-9a-f]{64}$/);
  });

  it('fetches fresh data after expiry and on an explicit fresh read', async () => {
    const h = await setup();
    await h.enable('echo', 30);
    await h.call('echo', { text: 'x' });
    await h.call('echo', { text: 'x' });
    expect(h.upstreamCalls()).toBe(1);
    h.clock.now += 31_000;
    expect(cacheMeta(await h.call('echo', { text: 'x' }))?.source).toBe('upstream');
    expect(h.upstreamCalls()).toBe(2);
    const fresh = await h.call('echo', { text: 'x' }, { fresh: true });
    expect(cacheMeta(fresh)).toMatchObject({ source: 'upstream', fresh: true, stored: true });
    expect(h.upstreamCalls()).toBe(3);
    // The fresh read refreshed the entry: the next call is a hit of age 0.
    expect(cacheMeta(await h.call('echo', { text: 'x' }))).toMatchObject({ source: 'cache', ageSeconds: 0 });
    expect(h.upstreamCalls()).toBe(3);
    expect((await h.api('GET', '/cache', h.manager)).json.stats.bypasses).toBe(1);
  });

  it('never reuses a result for other arguments, another client, another user or another profile', async () => {
    const h = await setup();
    await h.enable('echo');
    await h.call('echo', { text: 'one' });
    expect(text(await h.call('echo', { text: 'two' }))).toBe('two');
    expect(text(await h.call('echo', { text: 'one', extra: 1 } as Record<string, unknown>))).toBe('one');
    expect(h.upstreamCalls()).toBe(3);

    // Same user, another client.
    const other = await h.mcp(await h.token(AGENT, 'user-1', 'other-agent'));
    const otherCall = (await other.callTool({
      name: 'mcp_call_tool',
      arguments: { server: 'upstream', tool: 'echo', arguments: { text: 'one' } },
    })) as CallResult;
    expect(cacheMeta(otherCall)?.source).toBe('upstream');
    expect(h.upstreamCalls()).toBe(4);

    // Another user with their own connection and rule.
    const manager2 = await h.token(MANAGE, 'user-2', 'console');
    const added = await h.api('POST', '/connections', manager2, {
      name: 'upstream',
      url: 'https://upstream.test/mcp',
      credential: CREDENTIAL,
    });
    expect(added.status).toBe(201);
    const id2 = added.json.connection.id as string;
    const echo2 = (await h.api('GET', `/connections/${id2}/tools`, manager2)).json.items.find(
      (item: Payload) => item.name === 'echo',
    );
    await h.api('PUT', `/connections/${id2}/tools/echo/cache`, manager2, {
      fingerprint: echo2.fingerprint,
      ttlSeconds: 60,
    });
    const agent2 = await h.mcp(await h.token(AGENT, 'user-2', 'agent'));
    const user2 = (await agent2.callTool({
      name: 'mcp_call_tool',
      arguments: { server: 'upstream', tool: 'echo', arguments: { text: 'one' } },
    })) as CallResult;
    expect(cacheMeta(user2)?.source).toBe('upstream');
    expect(h.upstreamCalls()).toBe(5);

    // Another effective profile, written directly so no management purge is involved.
    const now = h.clock.now;
    await h.db
      .prepare(
        "INSERT INTO exposure_profiles (id, owner, name, is_default, mode, hybrid_limit, created_at, updated_at) VALUES ('p1', 'user-1', 'narrow', 1, 'hybrid', 20, ?, ?)",
      )
      .bind(now, now)
      .run();
    expect(cacheMeta(await h.call('echo', { text: 'one' }))?.source).toBe('upstream');
    expect(h.upstreamCalls()).toBe(6);
    expect(cacheMeta(await h.call('echo', { text: 'one' }))?.source).toBe('cache');
    expect(h.upstreamCalls()).toBe(6);
  });
});

describe('gateway response cache: access and invalidation', () => {
  it('denies a warm read once access is revoked, also when the entry is still stored', async () => {
    const h = await setup();
    await h.enable('echo');
    await h.call('echo', { text: 'secret-ish' });
    // A deny policy written directly: the entry stays, and the live policy check still refuses.
    await h.db
      .prepare(
        "INSERT INTO policies (id, owner, level, target, action, effect, created_at) VALUES ('deny1', 'user-1', 'tool', ?, 'invoke', 'deny', 1)",
      )
      .bind(`${h.connectionId}/echo`)
      .run();
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM gateway_response_cache')).toBe(1);
    const denied = await h.call('echo', { text: 'secret-ish' });
    expect(denied.isError).toBe(true);
    expect(text(denied)).toContain('policy_denied');
    expect(await auditRows(h, 'gateway.tool.cache_hit')).toHaveLength(0);
    expect(h.upstreamCalls()).toBe(1);

    // An approval requirement is never answered from the cache either.
    await h.db.prepare("UPDATE policies SET effect = 'approve' WHERE id = 'deny1'").run();
    const gated = JSON.parse(text(await h.call('echo', { text: 'secret-ish' })) ?? '{}');
    expect(gated.status).toBe('approval_required');
    expect(h.upstreamCalls()).toBe(1);

    // A policy change through the API purges the owner's entries.
    await h.db.prepare("DELETE FROM policies WHERE id = 'deny1'").run();
    await h.call('echo', { text: 'secret-ish' });
    expect(h.upstreamCalls()).toBe(1);
    const res = await h.api('POST', '/policies', h.manager, {
      level: 'tool',
      target: `${h.connectionId}/search_pull_requests`,
      action: 'invoke',
      effect: 'deny',
    });
    expect(res.status).toBeLessThan(300);
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM gateway_response_cache')).toBe(0);
  });

  it('denies a warm read on a disabled connection or tool', async () => {
    const h = await setup();
    await h.enable('echo');
    await h.call('echo', { text: 'a' });
    await h.db.prepare("UPDATE catalog_tools SET enabled = 0 WHERE name = 'echo'").run();
    expect((await h.call('echo', { text: 'a' })).isError).toBe(true);
    await h.db.prepare("UPDATE catalog_tools SET enabled = 1 WHERE name = 'echo'").run();
    await h.db.prepare("UPDATE upstream_connections SET status = 'auth_required'").run();
    // A rejected credential bypasses the cache: the call goes upstream again.
    expect(cacheMeta(await h.call('echo', { text: 'a' }))).toBeUndefined();
    expect(h.upstreamCalls()).toBe(2);
  });

  it('misses after a credential change', async () => {
    const h = await setup();
    await h.enable('echo');
    await h.call('echo', { text: 'a' });
    // Re-sealed under a new IV without the management purge: the key alone no longer matches.
    await h.db.prepare("UPDATE upstream_credentials SET iv = 'changed'").run();
    expect(cacheMeta(await h.call('echo', { text: 'a' }))).toBeUndefined();
    const patched = await h.api('PATCH', `/connections/${h.connectionId}`, h.manager, { credential: CREDENTIAL });
    expect(patched.status).toBe(200);
    expect(cacheMeta(await h.call('echo', { text: 'a' }))?.source).toBe('upstream');
    expect(cacheMeta(await h.call('echo', { text: 'a' }))?.source).toBe('cache');
  });

  it('deactivates a rule when the tool definition changes, until it is reviewed again', async () => {
    const h = await setup();
    await h.enable('echo');
    await h.call('echo', { text: 'a' });
    h.tools.current = h.tools.current.map((t) => (t.name === 'echo' ? { ...t, description: 'Echo, changed' } : t));
    expect((await h.api('POST', `/connections/${h.connectionId}/refresh`, h.manager)).status).toBe(200);
    const echo = await h.tool('echo');
    expect((await h.api('GET', `/connections/${h.connectionId}/tools/echo/cache`, h.manager)).json.rule.active).toBe(
      false,
    );
    await h.api('PATCH', `/connections/${h.connectionId}/tools/echo`, h.manager, {
      approve: true,
      fingerprint: echo.fingerprint,
    });
    const before = h.upstreamCalls();
    expect(cacheMeta(await h.call('echo', { text: 'a' }))).toBeUndefined();
    expect(cacheMeta(await h.call('echo', { text: 'a' }))).toBeUndefined();
    expect(h.upstreamCalls()).toBe(before + 2);
    // Reviewing the new fingerprint turns caching back on.
    expect((await h.enable('echo')).json.rule.active).toBe(true);
    await h.call('echo', { text: 'a' });
    expect(cacheMeta(await h.call('echo', { text: 'a' }))?.source).toBe('cache');
  });

  it('purges the connection on a write call through it', async () => {
    const h = await setup();
    await h.api('POST', '/policies', h.manager, {
      level: 'tool',
      target: `${h.connectionId}/hop_meta`,
      action: 'invoke',
      effect: 'allow',
    });
    await h.enable('echo');
    await h.call('echo', { text: 'a' });
    expect(cacheMeta(await h.call('echo', { text: 'a' }))?.source).toBe('cache');
    expect((await h.call('hop_meta', { text: 'w' })).isError).toBeFalsy();
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM gateway_response_cache')).toBe(0);
    expect(cacheMeta(await h.call('echo', { text: 'a' }))?.source).toBe('upstream');
  });

  it('refuses a rule for a tool that is not read-only, a stale fingerprint or a service principal', async () => {
    const h = await setup();
    const fails = await h.tool('fails');
    const refused = await h.api('PUT', `/connections/${h.connectionId}/tools/fails/cache`, h.manager, {
      fingerprint: fails.fingerprint,
      ttlSeconds: 60,
    });
    expect(refused.status).toBe(409);
    expect(refused.json.error).toBe('not_read_only');
    const stale = await h.api('PUT', `/connections/${h.connectionId}/tools/echo/cache`, h.manager, {
      fingerprint: 'sha256:stale',
      ttlSeconds: 60,
    });
    expect(stale.json.error).toBe('fingerprint_mismatch');
    const tooLong = await h.api('PUT', `/connections/${h.connectionId}/tools/echo/cache`, h.manager, {
      fingerprint: (await h.tool('echo')).fingerprint,
      ttlSeconds: 3601,
    });
    expect(tooLong.status).toBe(400);
    const service = await h.token(MANAGE, 'aksvc_cache', 'aksvc_cache');
    const byService = await h.api('PUT', `/connections/${h.connectionId}/tools/echo/cache`, service, {
      fingerprint: (await h.tool('echo')).fingerprint,
      ttlSeconds: 60,
    });
    expect(byService.status).toBe(403);
    expect(byService.json.error).toBe('principal_not_allowed');
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM gateway_cache_rules')).toBe(0);
    expect((await auditRows(h, 'gateway.cache_rule.set')).map((row) => row.detail.reason)).toEqual([
      'not_read_only',
      'fingerprint_mismatch',
      'principal_not_allowed',
    ]);
  });

  it('removes a rule with its entries, audited', async () => {
    const h = await setup();
    await h.enable('echo');
    await h.call('echo', { text: 'a' });
    expect((await h.api('DELETE', `/connections/${h.connectionId}/tools/echo/cache`, h.manager)).status).toBe(204);
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM gateway_response_cache')).toBe(0);
    expect(cacheMeta(await h.call('echo', { text: 'a' }))).toBeUndefined();
    expect((await auditRows(h, 'gateway.cache_rule.set')).map((row) => row.outcome)).toEqual(['success']);
    expect((await auditRows(h, 'gateway.cache_rule.remove')).map((row) => row.outcome)).toEqual(['success']);
    expect((await h.api('DELETE', `/connections/${h.connectionId}/tools/echo/cache`, h.manager)).status).toBe(404);
  });
});

describe('gateway response cache: what is stored', () => {
  it('never stores error results or results over the size cap', async () => {
    const h = await setup();
    // `fails` is not read-only, so mark it read through its annotations for this check.
    h.tools.current = h.tools.current.map((t) =>
      t.name === 'fails' ? { ...t, annotations: { readOnlyHint: true } } : t,
    );
    await h.api('POST', `/connections/${h.connectionId}/refresh`, h.manager);
    const fails = await h.tool('fails');
    if (fails.state !== 'active') {
      await h.api('PATCH', `/connections/${h.connectionId}/tools/fails`, h.manager, {
        approve: true,
        fingerprint: fails.fingerprint,
      });
    }
    expect((await h.enable('fails')).status).toBe(200);
    expect(cacheMeta(await h.call('fails'))).toMatchObject({ source: 'upstream', stored: false });
    await h.call('fails');
    expect(h.upstreamCalls()).toBe(2);
    expect((await auditRows(h, 'gateway.tool.invoke')).at(-1)?.detail.cache).toBe('error');

    await h.enable('big');
    expect(cacheMeta(await h.call('big', { bytes: 70_000 }))).toMatchObject({ stored: false });
    await h.call('big', { bytes: 70_000 });
    expect(h.upstreamCalls()).toBe(4);
    expect((await auditRows(h, 'gateway.tool.invoke')).at(-1)?.detail.cache).toBe('too_large');
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM gateway_response_cache')).toBe(0);
  });

  it('keeps non-text, no-store and credential-looking results out and honours a shorter max-age', () => {
    const text = (t: string) => ({ content: [{ type: 'text' as const, text: t }] });
    expect(cacheable(text('ok'), 1000, []).ok).toBe(true);
    expect(cacheable({ ...text('ok'), isError: true }, 1000, [])).toEqual({ ok: false, reason: 'error' });
    expect(cacheable({ content: [{ type: 'resource_link', uri: 'file:///a', name: 'a' }] } as never, 1000, [])).toEqual(
      { ok: false, reason: 'non_text_content' },
    );
    expect(cacheable({ ...text('ok'), _meta: { 'best.agentkit/cache-control': 'no-store' } }, 1000, [])).toEqual({
      ok: false,
      reason: 'no_store',
    });
    expect(cacheable({ ...text('ok'), _meta: { 'best.agentkit/cache-control': 'max-age=5' } }, 1000, [])).toMatchObject(
      {
        ok: true,
        maxAgeSeconds: 5,
      },
    );
    expect(cacheable(text('Bearer abcdefghijklmnop'), 1000, []).ok).toBe(false);
    expect(cacheable(text('uses synthetic-upstream-key-0001'), 1000, ['synthetic-upstream-key-0001']).ok).toBe(false);
    expect(cacheable({ ...text('ok'), structuredContent: { api_key: 'x' } }, 1000, []).ok).toBe(false);
    expect(cacheable({ ...text('ok'), task: {} } as never, 1000, [])).toEqual({
      ok: false,
      reason: 'unsupported_shape',
    });
    // The upstream cannot forge the gateway's own annotation: it is dropped before storing.
    const verdict = cacheable({ ...text('ok'), _meta: { [CACHE_META_KEY]: { source: 'cache' } } }, 1000, []);
    expect(verdict.ok && (verdict.stored._meta as Payload)[CACHE_META_KEY]).toBeUndefined();
    expect(parseCacheControl('max-age=10, private')).toBe(10);
    expect(parseCacheControl('no-cache')).toBe(0);
    expect(parseCacheControl(42)).toBe(0);
    expect(parseCacheControl('private')).toBeUndefined();
  });
});

describe('gateway response cache: capacity', () => {
  it(`keeps at most ${MAX_CACHE_ENTRIES_PER_OWNER} entries per owner, evicting the oldest`, async () => {
    const h = await setup(ON, { rateLimits: { tool_call: [] } });
    await h.enable('echo');
    for (let i = 0; i < MAX_CACHE_ENTRIES_PER_OWNER + 3; i += 1) {
      h.clock.now += 1;
      await h.call('echo', { text: `v${i}` });
    }
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM gateway_response_cache')).toBe(MAX_CACHE_ENTRIES_PER_OWNER);
    const before = h.upstreamCalls();
    expect(cacheMeta(await h.call('echo', { text: 'v0' }))?.source).toBe('upstream');
    expect(cacheMeta(await h.call('echo', { text: `v${MAX_CACHE_ENTRIES_PER_OWNER + 2}` }))?.source).toBe('cache');
    expect(h.upstreamCalls()).toBe(before + 1);
  });
});

describe('gateway response cache: purge and isolation', () => {
  it("purges only the caller's entries", async () => {
    const h = await setup();
    await h.enable('echo');
    await h.call('echo', { text: 'a' });
    const manager2 = await h.token(MANAGE, 'user-2', 'console');
    const added = await h.api('POST', '/connections', manager2, {
      name: 'upstream',
      url: 'https://upstream.test/mcp',
      credential: CREDENTIAL,
    });
    const id2 = added.json.connection.id as string;
    // Another owner can neither read nor purge this owner's connection or rule.
    expect((await h.api('DELETE', `/cache?connectionId=${h.connectionId}`, manager2)).status).toBe(404);
    expect((await h.api('GET', `/connections/${h.connectionId}/tools/echo/cache`, manager2)).status).toBe(404);
    const purged2 = await h.api('DELETE', '/cache', manager2);
    expect(purged2.json.purged).toBe(0);
    expect((await h.api('GET', '/cache', manager2)).json.stats.entries).toBe(0);
    expect(cacheMeta(await h.call('echo', { text: 'a' }))?.source).toBe('cache');
    expect(id2).not.toBe(h.connectionId);

    const purged = await h.api('DELETE', `/cache?connectionId=${h.connectionId}`, h.manager);
    expect(purged.json.purged).toBe(1);
    expect((await auditRows(h, 'gateway.cache.purge')).map((row) => row.outcome)).toEqual(['success', 'success']);
    expect(cacheMeta(await h.call('echo', { text: 'a' }))?.source).toBe('upstream');
  });

  it('deletes expired entries in bounded retention and rules with their connection', async () => {
    const h = await setup();
    await h.enable('echo', 10);
    await h.call('echo', { text: 'a' });
    expect(await purgeExpiredEntries(h.db, h.clock.now)).toBe(0);
    expect(await purgeExpiredEntries(h.db, h.clock.now + 10_000)).toBe(1);
    await h.call('echo', { text: 'a' });
    expect((await h.api('DELETE', `/connections/${h.connectionId}`, h.manager)).status).toBe(204);
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM gateway_cache_rules')).toBe(0);
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM gateway_response_cache')).toBe(0);
  });
});
