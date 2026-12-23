import { describe, expect, it } from 'vitest';
import { sqlAuditSink } from '../../src/audit/audit.js';
import { parseConfig } from '../../src/config.js';
import { createGatewayModule, type GatewayModuleOptions } from '../../src/modules/gateway/index.js';
import {
  CACHE_META_KEY,
  cacheable,
  isCredentialKey,
  parseCacheControl,
  withoutCacheMeta,
} from '../../src/modules/gateway/response-cache.js';
import {
  CACHE_STATS_RETENTION_MS,
  CACHE_WRITE_WINDOW_MS,
  MAX_CACHE_ENTRIES_PER_OWNER,
  MAX_CACHE_RULES_PER_OWNER,
  purgeExpiredEntries,
} from '../../src/modules/gateway/response-cache-store.js';
import { UNBOUNDED_RUN_BUDGET } from '../../src/modules/gateway/run-budget.js';
import type { ModuleServices } from '../../src/modules/module.js';
import type { SqlDatabase } from '../../src/store/sql.js';
import {
  auditRows,
  CREDENTIAL,
  countingDatabase,
  countRows,
  createGatewayHarness,
  defaultTools,
  FREE_D1_QUERIES_PER_INVOCATION,
  KEYRING,
  onlyAgentSends,
  type Payload,
  stubResolver,
} from './gateway-harness.js';

const MANAGE = 'mcp:manage';
const AGENT = 'mcp:discover mcp:invoke';
const ON = { GATEWAY_RESPONSE_CACHE_ENABLED: 'true' };
const OBJECT = { type: 'object' as const, properties: { text: { type: 'string' } } };

type CallResult = { isError?: boolean; content?: { type: string; text?: string }[]; _meta?: Payload };

/**
 * The app's database: counts every D1 call (`counter`), and fails any batch holding a statement
 * whose SQL matches `fail.pattern`, as an unavailable database would.
 */
function instrumented() {
  const fail: { pattern: RegExp | null } = { pattern: null };
  let counter: ReturnType<typeof countingDatabase>['counter'] | undefined;
  const wrapDb = (inner: SqlDatabase): SqlDatabase => {
    const counting = countingDatabase(inner);
    counter = counting.counter;
    return {
      prepare: (sql) => counting.db.prepare(sql),
      batch: async (statements) => {
        const pattern = fail.pattern;
        if (pattern && statements.some((statement) => pattern.test((statement as unknown as { sql: string }).sql))) {
          throw new Error('D1_ERROR: synthetic outage');
        }
        return counting.db.batch(statements);
      },
    };
  };
  return {
    fail,
    wrapDb,
    calls: () => counter?.calls ?? 0,
  };
}

/** Holds the upstream `tools/call` of one tool until released, to interleave calls. */
function gate(toolName: string) {
  let release: () => void = () => undefined;
  let entered: () => void = () => undefined;
  const state = {
    armed: false,
    released: Promise.resolve(),
    entered: Promise.resolve(),
  };
  const arm = () => {
    state.armed = true;
    state.released = new Promise<void>((resolve) => {
      release = resolve;
    });
    state.entered = new Promise<void>((resolve) => {
      entered = resolve;
    });
  };
  const intercept = async (request: Request): Promise<undefined> => {
    if (!state.armed || request.method !== 'POST') return undefined;
    const body = await request.clone().text();
    if (body.includes('"tools/call"') && body.includes(`"name":"${toolName}"`)) {
      state.armed = false;
      entered();
      await state.released;
    }
    return undefined;
  };
  return { arm, intercept, release: () => release(), entered: () => state.entered };
}

async function setup(
  env: Record<string, string> = ON,
  options: Pick<GatewayModuleOptions, 'recordAuditPayloads' | 'rateLimits'> = {},
  extra: {
    wrapDb?: (db: SqlDatabase) => SqlDatabase;
    intercept?: (request: Request) => Promise<undefined>;
  } = {},
) {
  const clock = { now: Date.now() };
  const callMeta: Array<Record<string, unknown> | undefined> = [];
  const h = await createGatewayHarness(env, { now: () => clock.now, ...options }, { callMeta, ...extra });
  h.tools.current = [
    ...defaultTools(),
    { name: 'hop_meta', description: 'A write tool', inputSchema: OBJECT },
    { name: 'big', description: 'A large read', inputSchema: OBJECT, annotations: { readOnlyHint: true } },
    { name: 'cache_claim', description: 'A read', inputSchema: OBJECT, annotations: { readOnlyHint: true } },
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
    expect((await purgeExpiredEntries(h.db, h.clock.now)).entries).toBe(0);
    expect((await purgeExpiredEntries(h.db, h.clock.now + 10_000)).entries).toBe(1);
    await h.call('echo', { text: 'a' });
    expect((await h.api('DELETE', `/connections/${h.connectionId}`, h.manager)).status).toBe(204);
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM gateway_cache_rules')).toBe(0);
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM gateway_response_cache')).toBe(0);
  });
});

const allowWrite = (h: Awaited<ReturnType<typeof setup>>, effect: 'allow' | 'approve' = 'allow') =>
  h.api('POST', '/policies', h.manager, {
    level: 'tool',
    target: `${h.connectionId}/hop_meta`,
    action: 'invoke',
    effect,
  });
const errorOf = (result: CallResult) => JSON.parse(text(result) ?? '{}').error as Payload | undefined;

describe('gateway response cache: query budget', () => {
  it(`answers GET /cache with ${MAX_CACHE_RULES_PER_OWNER} rules in the same D1 queries as with one`, async () => {
    const db = instrumented();
    const h = await setup(ON, {}, { wrapDb: db.wrapDb });
    expect((await h.enable('echo')).status).toBe(200);
    const measure = async () => {
      const before = db.calls();
      const res = await h.api('GET', '/cache', h.manager);
      expect(res.status).toBe(200);
      return { res, queries: db.calls() - before };
    };
    const one = await measure();
    expect(one.res.json.rules).toEqual([expect.objectContaining({ tool: 'echo', active: true })]);
    // Rules of tools that are not catalogued, up to the cap, written directly.
    for (let i = 1; i < MAX_CACHE_RULES_PER_OWNER; i += 1) {
      await h.db
        .prepare(
          `INSERT INTO gateway_cache_rules (owner, connection_id, tool_name, fingerprint, ttl_seconds, created_at, updated_at)
           VALUES ('user-1', ?, ?, 'sha256:x', 60, 1, 1)`,
        )
        .bind(h.connectionId, `gone_${String(i).padStart(3, '0')}`)
        .run();
    }
    const full = await measure();
    expect(full.res.json.rules).toHaveLength(MAX_CACHE_RULES_PER_OWNER);
    expect(full.res.json.rules.find((rule: Payload) => rule.tool === 'echo')?.active).toBe(true);
    expect(full.res.json.rules.filter((rule: Payload) => rule.active)).toHaveLength(1);
    expect(full.queries).toBe(one.queries);
    expect(full.queries).toBeLessThanOrEqual(FREE_D1_QUERIES_PER_INVOCATION);
  });

  it('keeps a cached hit, a miss and a write with both purges within the Workers Free D1 limit', async () => {
    const db = instrumented();
    const h = await setup(ON, {}, { wrapDb: db.wrapDb });
    await allowWrite(h);
    const measure = async (run: () => Promise<CallResult>) => {
      const before = db.calls();
      const result = await run();
      return { result, queries: db.calls() - before };
    };
    // Warm the per-isolate state (profile, discovery) once, then measure.
    await h.call('echo', { text: 'warm' });
    const uncached = await measure(() => h.call('echo', { text: 'plain' }));
    await h.enable('echo');
    const miss = await measure(() => h.call('echo', { text: 'a' }));
    expect(cacheMeta(miss.result)).toMatchObject({ source: 'upstream', stored: true });
    const hit = await measure(() => h.call('echo', { text: 'a' }));
    expect(cacheMeta(hit.result)?.source).toBe('cache');
    const write = await measure(() => h.call('hop_meta', { text: 'w' }));
    expect(write.result.isError).toBeFalsy();
    for (const { queries } of [uncached, miss, hit, write]) {
      expect(queries).toBeLessThanOrEqual(FREE_D1_QUERIES_PER_INVOCATION);
    }
    // A hit costs no more than a call without any rule; a miss adds the probe, the store and its count.
    expect(hit.queries).toBeLessThanOrEqual(uncached.queries);
    expect(miss.queries).toBeLessThanOrEqual(uncached.queries + 3);
  });
});

describe('gateway response cache: purge failures and races', () => {
  it('refuses a write whose first purge fails without using up its approval', async () => {
    const db = instrumented();
    const h = await setup(ON, {}, { wrapDb: db.wrapDb });
    await allowWrite(h, 'approve');
    await h.enable('echo');
    const requested = JSON.parse(text(await h.call('hop_meta', { text: 'w' })) ?? '{}');
    expect(requested.status).toBe('approval_required');
    await onlyAgentSends(h);
    const decided = await h.api('POST', `/approvals/${requested.approvalId}/decision`, h.manager, {
      decision: 'approved',
    });
    expect(decided.status).toBe(200);
    const before = h.upstreamCalls();
    db.fail.pattern = /writes = writes \+ 1/;
    const refused = await h.call('hop_meta', { text: 'w' }, { approvalId: requested.approvalId });
    expect(refused.isError).toBe(true);
    expect(errorOf(refused)).toMatchObject({ code: 'unavailable', retryable: true });
    expect(errorOf(refused)?.remediation).toContain('the approval was not used');
    expect(h.upstreamCalls()).toBe(before);
    expect((await auditRows(h, 'gateway.tool.invoke')).at(-1)?.detail.code).toBe('cache_unavailable');
    expect(await auditRows(h, 'gateway.approval.consume')).toHaveLength(0);
    // Once the database answers again, the same approval still runs the call.
    db.fail.pattern = null;
    const repeated = await h.call('hop_meta', { text: 'w' }, { approvalId: requested.approvalId });
    expect(repeated.isError).toBeFalsy();
    expect(h.upstreamCalls()).toBe(before + 1);
    expect((await auditRows(h, 'gateway.approval.consume')).map((row) => row.outcome)).toEqual(['success']);
  });

  it('refuses to store a read that was in flight across a write', async () => {
    const hold = gate('echo');
    const h = await setup(ON, {}, { intercept: hold.intercept });
    await allowWrite(h);
    await h.enable('echo');
    // The read plans and reaches the upstream, then a write runs to completion meanwhile.
    hold.arm();
    const read = h.call('echo', { text: 'before' });
    await hold.entered();
    expect((await h.call('hop_meta', { text: 'w' })).isError).toBeFalsy();
    hold.release();
    expect(cacheMeta(await read)).toMatchObject({ source: 'upstream', stored: false });
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM gateway_response_cache')).toBe(0);
    expect(cacheMeta(await h.call('echo', { text: 'before' }))).toMatchObject({ source: 'upstream', stored: true });
  });

  it('never stores a read planned during a write, also when the purge after the write fails', async () => {
    const hold = gate('hop_meta');
    const db = instrumented();
    const h = await setup(ON, {}, { intercept: hold.intercept, wrapDb: db.wrapDb });
    await allowWrite(h);
    await h.enable('echo');
    await h.call('echo', { text: 'a' });
    expect(cacheMeta(await h.call('echo', { text: 'a' }))?.source).toBe('cache');
    // The write's first purge drops the entry; its purge after the call fails.
    hold.arm();
    db.fail.pattern = /MAX\(writes - 1, 0\)/;
    const write = h.call('hop_meta', { text: 'w' });
    await hold.entered();
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM gateway_response_cache')).toBe(0);
    // A read while the write is in flight goes upstream and is not stored: it may predate the write.
    const during = await h.call('echo', { text: 'a' });
    expect(cacheMeta(during)).toBeUndefined();
    hold.release();
    expect((await write).isError).toBeFalsy();
    db.fail.pattern = null;
    // The failed purge did not report the write's end, so reads keep bypassing until its window ends.
    const before = h.upstreamCalls();
    expect(cacheMeta(await h.call('echo', { text: 'a' }))).toBeUndefined();
    expect(h.upstreamCalls()).toBe(before + 1);
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM gateway_response_cache')).toBe(0);
    h.clock.now += CACHE_WRITE_WINDOW_MS;
    expect(cacheMeta(await h.call('echo', { text: 'a' }))).toMatchObject({ source: 'upstream', stored: true });
    expect(cacheMeta(await h.call('echo', { text: 'a' }))?.source).toBe('cache');
  });

  it('resumes caching right after a write whose purges both succeeded', async () => {
    const h = await setup();
    await allowWrite(h);
    await h.enable('echo');
    expect((await h.call('hop_meta', { text: 'w' })).isError).toBeFalsy();
    const mark = await h.db.prepare('SELECT writes, generation FROM gateway_cache_marks').first<Payload>();
    // The rule, the write's start and its end each raised the generation.
    expect(mark).toMatchObject({ writes: 0, generation: 3 });
    await h.call('echo', { text: 'a' });
    expect(cacheMeta(await h.call('echo', { text: 'a' }))?.source).toBe('cache');
  });

  it('answers a management change unchanged when its purge fails', async () => {
    const db = instrumented();
    const h = await setup(ON, {}, { wrapDb: db.wrapDb });
    await h.enable('echo');
    await h.call('echo', { text: 'a' });
    db.fail.pattern = /^INSERT INTO gateway_cache_marks/;
    const res = await h.api('POST', '/policies', h.manager, {
      level: 'tool',
      target: `${h.connectionId}/search_pull_requests`,
      action: 'invoke',
      effect: 'deny',
    });
    expect(res.status).toBe(201);
    db.fail.pattern = null;
    // The entry stayed, and a hit still passes every live check first.
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM gateway_response_cache')).toBe(1);
  });

  it('deletes rules, entries and the mark with the connection, even when the purge hook would fail', async () => {
    const db = instrumented();
    const h = await setup(ON, {}, { wrapDb: db.wrapDb });
    await allowWrite(h);
    await h.enable('echo');
    await h.call('echo', { text: 'a' });
    await h.call('hop_meta', { text: 'w' });
    await h.call('echo', { text: 'a' });
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM gateway_cache_marks')).toBe(1);
    db.fail.pattern = /^INSERT INTO gateway_cache_marks/;
    expect((await h.api('DELETE', `/connections/${h.connectionId}`, h.manager)).status).toBe(204);
    db.fail.pattern = null;
    for (const table of ['gateway_cache_rules', 'gateway_response_cache', 'gateway_cache_marks']) {
      expect(await countRows(h, `SELECT COUNT(*) AS n FROM ${table}`)).toBe(0);
    }
    expect((await h.api('GET', '/cache', h.manager)).json.rules).toEqual([]);
  });
});

describe('gateway response cache: bounded metadata', () => {
  it('writes no purge mark or counter for an owner without rules', async () => {
    const h = await setup();
    await allowWrite(h);
    expect((await h.call('hop_meta', { text: 'w' })).isError).toBeFalsy();
    await h.call('echo', { text: 'a' });
    expect((await h.api('DELETE', '/cache', h.manager)).status).toBe(200);
    expect((await h.api('PATCH', `/connections/${h.connectionId}`, h.manager, { credential: CREDENTIAL })).status).toBe(
      200,
    );
    for (const table of ['gateway_cache_marks', 'gateway_cache_stats', 'gateway_response_cache']) {
      expect(await countRows(h, `SELECT COUNT(*) AS n FROM ${table}`)).toBe(0);
    }
  });

  it('prunes marks nothing needs and stale counters of owners without rules in scheduled retention', async () => {
    const h = await setup();
    await allowWrite(h);
    await h.enable('echo', 10);
    await h.call('echo', { text: 'a' });
    await h.call('hop_meta', { text: 'w' });
    await h.api('DELETE', '/cache', h.manager);
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM gateway_cache_marks')).toBe(2);
    // A rule keeps its marks and counters.
    expect(await purgeExpiredEntries(h.db, h.clock.now + CACHE_STATS_RETENTION_MS)).toEqual({
      entries: 0,
      marks: 0,
      stats: 0,
    });
    expect((await h.api('DELETE', `/connections/${h.connectionId}/tools/echo/cache`, h.manager)).status).toBe(204);
    // Without a rule or entry the marks go; the counters stay until they are a month old.
    expect(await purgeExpiredEntries(h.db, h.clock.now)).toEqual({ entries: 0, marks: 2, stats: 0 });
    expect(await purgeExpiredEntries(h.db, h.clock.now + CACHE_STATS_RETENTION_MS)).toEqual({
      entries: 0,
      marks: 0,
      stats: 1,
    });
    for (const table of ['gateway_cache_marks', 'gateway_cache_stats']) {
      expect(await countRows(h, `SELECT COUNT(*) AS n FROM ${table}`)).toBe(0);
    }
  });

  it('keeps the mark of a write still in flight', async () => {
    const h = await setup();
    await h.enable('echo');
    await h.call('echo', { text: 'a' });
    const until = h.clock.now + CACHE_WRITE_WINDOW_MS;
    await h.db
      .prepare("UPDATE gateway_cache_marks SET writes = 1, writes_until = ? WHERE owner = 'user-1'")
      .bind(until)
      .run();
    await h.db.prepare('DELETE FROM gateway_cache_rules').run();
    await h.db.prepare('DELETE FROM gateway_response_cache').run();
    expect((await purgeExpiredEntries(h.db, h.clock.now)).marks).toBe(0);
    expect((await purgeExpiredEntries(h.db, until)).marks).toBe(1);
  });
});

describe('gateway response cache: scheduled retention', () => {
  const services = (db: SqlDatabase, flags: Record<string, string>): ModuleServices => ({
    config: parseConfig(
      {
        MCP_RESOURCE_URL: 'https://gw.test/mcp',
        OAUTH_ISSUER: 'https://as.test',
        AUTH_MODE: 'required',
        MODULES: 'gateway',
        DATA_ENCRYPTION_KEYS: KEYRING,
        ...flags,
      },
      { version: '0.0.0-test' },
    ),
    db,
    audit: sqlAuditSink(db),
    authenticate: async () => new Response(null, { status: 401 }),
  });

  it('runs with the flag on and is deferred when the run budget no longer fits it', async () => {
    const h = await setup();
    await h.enable('echo', 10);
    await h.call('echo', { text: 'a' });
    const module = createGatewayModule({ resolver: stubResolver });
    const now = h.clock.now + 10_000;
    const budget = { queries: 10_000, fetches: 10_000 };
    const full = await module.runScheduled(services(h.db, ON), { now, runBudget: budget });
    expect(full.responseCachePurged).toEqual({ entries: 1, marks: 0, stats: 0 });
    expect(full.failed).toEqual([]);
    const charged = {
      queries: budget.queries - full.budgetRemaining.queries,
      fetches: budget.fetches - full.budgetRemaining.fetches,
    };
    // One query short: every earlier step still fits, the cache step is left for the next run.
    const short = await module.runScheduled(services(h.db, ON), {
      now,
      runBudget: { queries: charged.queries - 1, fetches: charged.fetches },
    });
    expect(short.deferred).toContain('response_cache_retention');
    expect(short.responseCachePurged).toBeUndefined();
  });

  it('deletes every entry, expired or not, once the flag is off, and costs one query when there is none', async () => {
    const h = await setup();
    await h.enable('echo', 3600);
    await h.call('echo', { text: 'a' });
    await h.call('echo', { text: 'b' });
    const module = createGatewayModule({ resolver: stubResolver });
    const off = await module.runScheduled(services(h.db, {}), { now: h.clock.now, runBudget: UNBOUNDED_RUN_BUDGET });
    expect(off.responseCachePurged).toEqual({ entries: 2, marks: 0, stats: 0 });
    expect(off.deferred).not.toContain('response_cache_retention');
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM gateway_response_cache')).toBe(0);
    // The rule stays for when the cache is turned on again.
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM gateway_cache_rules')).toBe(1);
    const { db, counter } = countingDatabase(h.db);
    const empty = await module.runScheduled(services(db, {}), { now: h.clock.now, runBudget: UNBOUNDED_RUN_BUDGET });
    expect(empty.responseCachePurged).toBeUndefined();
    expect(counter.statements.filter((sql) => sql.includes('gateway_response_cache'))).toHaveLength(1);
  });
});

describe('gateway response cache: credential filter and forged annotations', () => {
  const textResult = (t: string) => ({ content: [{ type: 'text' as const, text: t }] });

  it('stores paginated and metered results but not credentials', () => {
    for (const key of [
      'nextPageToken',
      'pageToken',
      'next_page_token',
      'continuationToken',
      'nextToken',
      'syncToken',
      'cursor',
      'tokens_used',
      'max_tokens',
      'input_tokens',
      'total_tokens',
      'token_count',
      'token_type',
    ]) {
      expect(isCredentialKey(key), key).toBe(false);
      expect(
        cacheable({ ...textResult('ok'), structuredContent: { items: [], [key]: 'abc' } }, 10_000, []).ok,
        key,
      ).toBe(true);
    }
    for (const key of [
      'token',
      'access_token',
      'refresh_token',
      'id_token',
      'accessToken',
      'idToken',
      'accesstoken',
      'sessionToken',
      'api_key',
      'apiKey',
      'x-api-key',
      'client_secret',
      'secret',
      'password',
      'passwd',
      'Authorization',
      'Set-Cookie',
      'credentials',
      'private_key',
    ]) {
      expect(isCredentialKey(key), key).toBe(true);
      expect(cacheable({ ...textResult('ok'), structuredContent: { [key]: 'abc' } }, 10_000, [])).toEqual({
        ok: false,
        reason: 'sensitive',
      });
    }
  });

  it('keeps URLs with userinfo or credential-like query parameters out, and ordinary query URLs in', () => {
    expect(cacheable(textResult('see https://example.com/doc?id=3&page=2'), 10_000, []).ok).toBe(true);
    for (const url of [
      'https://example.com/file?token=abc',
      'https://bucket.example.com/o?X-Amz-Signature=abc&X-Amz-Credential=def',
      'https://example.com/cb?code=abc',
      'https://user:pass@example.com/',
    ]) {
      expect(cacheable(textResult(`download ${url}`), 10_000, []), url).toEqual({ ok: false, reason: 'sensitive' });
    }
  });

  it('strips an upstream-forged cache annotation while the cache is on, keeping other keys', async () => {
    const h = await setup();
    const plain = await h.call('cache_claim');
    expect(cacheMeta(plain)).toBeUndefined();
    expect(plain._meta?.['com.example/kept']).toBe('vendor value');
    await h.enable('cache_claim');
    expect(cacheMeta(await h.call('cache_claim'))).toMatchObject({ source: 'upstream', stored: true });
    expect(cacheMeta(await h.call('cache_claim'))).toMatchObject({ source: 'cache', ageSeconds: 0 });
    const unchanged = { content: [{ type: 'text' as const, text: 'x' }] };
    expect(withoutCacheMeta(unchanged)).toBe(unchanged);
  });

  it('passes the key through untouched with the flag off', async () => {
    const h = await setup({});
    expect(cacheMeta(await h.call('cache_claim'))).toEqual({ source: 'cache', ageSeconds: 1 });
  });
});
