import { describe, expect, it } from 'vitest';
import { LISTEN_INVOCATION_QUERY_BUDGET } from '../../src/listen.js';
import { readCatalogRevision } from '../../src/modules/gateway/change-feed.js';
import type { GatewayModuleOptions } from '../../src/modules/gateway/context.js';
import { ensureSchema, type SqlDatabase } from '../../src/store/sql.js';
import { rpc } from '../helpers.js';
import { countingDatabase, createGatewayHarness, stoppedClock } from './gateway-harness.js';

const MANAGE = 'mcp:manage';
const AGENT = 'mcp:discover mcp:invoke';
const MODERN = '2026-07-28';
const ALL_LISTS = { toolsListChanged: true, promptsListChanged: true, resourcesListChanged: true };

type Harness = Awaited<ReturnType<typeof createGatewayHarness>>;
type Message = { id?: unknown; method?: string; params?: Record<string, unknown>; result?: Record<string, unknown> };

function modernRequest(token: string, method: string, params: Record<string, unknown> = {}, id = 1) {
  const request = rpc(
    method,
    {
      ...params,
      _meta: { 'io.modelcontextprotocol/protocolVersion': MODERN, 'io.modelcontextprotocol/clientCapabilities': {} },
    },
    id,
  );
  return {
    ...request,
    headers: {
      ...request.headers,
      authorization: `Bearer ${token}`,
      'mcp-protocol-version': MODERN,
      'mcp-method': method,
    },
  };
}

/** Reads SSE messages off a listen stream one at a time. */
function sseReader(response: Response) {
  const body = response.body;
  if (!body) throw new Error('no body');
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  return {
    async next(): Promise<Message | undefined> {
      for (;;) {
        const end = buffer.indexOf('\n\n');
        if (end >= 0) {
          const frame = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const data = frame
            .split('\n')
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5).trim())
            .join('');
          if (data) return JSON.parse(data) as Message;
          continue;
        }
        const chunk = await reader.read();
        if (chunk.done) return undefined;
        buffer += decoder.decode(chunk.value, { stream: true });
      }
    },
    cancel: () => reader.cancel(),
  };
}

async function setup(
  listen: { intervalMs?: number; maxPolls?: number; revalidateEvery?: number } = { intervalMs: 10 },
  moduleOptions: GatewayModuleOptions = {},
) {
  const h = await createGatewayHarness({}, moduleOptions, { listen });
  const manager = await h.token(MANAGE);
  const added = await h.addConnection(manager);
  expect(added.status).toBe(201);
  return { h, manager, connectionId: added.json.connection.id as string, agent: await h.token(AGENT) };
}

async function listen(h: Harness, token: string, notifications: Record<string, unknown> = ALL_LISTS, id = 9) {
  const response = await h.fetchApp(
    'https://gw.test/mcp',
    modernRequest(token, 'subscriptions/listen', { notifications }, id),
  );
  let reader: ReturnType<typeof sseReader> | undefined;
  const opened = () => {
    reader ??= sseReader(response);
    return reader;
  };
  return { response, stream: { next: () => opened().next(), cancel: () => opened().cancel() } };
}

describe('catalog change counters', () => {
  it('move on connection, policy and profile writes, per owner only', async () => {
    const { h, manager, connectionId: id } = await setup();
    const before = await readCatalogRevision(h.db, 'user-1');
    expect(before.tools).toBeGreaterThan(0);
    expect(await readCatalogRevision(h.db, 'user-2')).toEqual({ tools: 0, prompts: 0, resources: 0 });
    await h.api('POST', '/policies', manager, { level: 'connection', target: id, action: 'invoke', effect: 'deny' });
    const afterPolicy = await readCatalogRevision(h.db, 'user-1');
    expect(afterPolicy.tools).toBe(before.tools + 1);
    expect(afterPolicy.prompts).toBe(before.prompts + 1);
    expect(afterPolicy.resources).toBe(before.resources + 1);
    expect((await h.api('POST', '/profiles', manager, { name: 'p', isDefault: true, mode: 'direct' })).status).toBe(
      201,
    );
    expect((await readCatalogRevision(h.db, 'user-1')).tools).toBe(afterPolicy.tools + 1);
  });

  it('move both content lists when an item changes kind', async () => {
    const { h, connectionId } = await setup();
    await h.db
      .prepare(
        `INSERT INTO catalog_items (connection_id, owner, kind, item_key, definition, fingerprint, discovered_at)
         VALUES (?, 'user-1', 'resource', 'doc', '{}', 'f1', 1)`,
      )
      .bind(connectionId)
      .run();
    const before = await readCatalogRevision(h.db, 'user-1');
    for (const [from, to] of [
      ['resource', 'prompt'],
      ['prompt', 'resource'],
    ] as const) {
      const start = await readCatalogRevision(h.db, 'user-1');
      await h.db
        .prepare("UPDATE catalog_items SET kind = ? WHERE connection_id = ? AND kind = ? AND item_key = 'doc'")
        .bind(to, connectionId, from)
        .run();
      const moved = await readCatalogRevision(h.db, 'user-1');
      expect(moved.prompts).toBeGreaterThan(start.prompts);
      expect(moved.resources).toBeGreaterThan(start.resources);
      expect(moved.tools).toBe(before.tools);
    }
  });

  it('ignore writes that cannot change a list (a later use, a status refresh)', async () => {
    const { h } = await setup();
    await h.db.prepare("UPDATE catalog_tools SET use_count = 1 WHERE owner = 'user-1'").run();
    const used = await readCatalogRevision(h.db, 'user-1');
    await h.db.prepare("UPDATE catalog_tools SET use_count = 5, last_used_at = 1 WHERE owner = 'user-1'").run();
    await h.db.prepare("UPDATE upstream_connections SET status = 'ok', updated_at = 2 WHERE owner = 'user-1'").run();
    expect(await readCatalogRevision(h.db, 'user-1')).toEqual(used);
  });
});

describe('subscriptions/listen', () => {
  it('advertises listChanged only on the 2026 era, and only to a caller whose lists can change', async () => {
    const { h, agent } = await setup();
    const discover = async (token: string) => {
      const response = await h.fetchApp('https://gw.test/mcp', modernRequest(token, 'server/discover'));
      return ((await response.json()) as { result: { capabilities: Record<string, { listChanged?: boolean }> } }).result
        .capabilities;
    };
    const modern = await discover(agent);
    expect([modern.tools?.listChanged, modern.prompts?.listChanged, modern.resources?.listChanged]).toEqual([
      true,
      true,
      true,
    ]);
    expect((await discover(await h.token('skills:read'))).tools?.listChanged).toBe(false);
    const legacy = await h.mcp(agent);
    expect(legacy.getServerCapabilities()?.tools?.listChanged).toBe(false);
    await legacy.close();
  });

  it('acknowledges the honored subset, then notifies a change with the subscription id', async () => {
    const { h, manager, agent, connectionId: id } = await setup();
    const { response, stream } = await listen(h, agent, { ...ALL_LISTS, resourceSubscriptions: ['skill://x'] });
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    const ack = await stream.next();
    expect(ack?.method).toBe('notifications/subscriptions/acknowledged');
    // Per-resource subscriptions are not offered, so they are left out of the honored subset.
    expect(ack?.params?.notifications).toEqual(ALL_LISTS);
    expect((await h.api('PATCH', `/connections/${id}`, manager, { enabled: false })).status).toBe(200);
    const seen = new Set<string>();
    while (seen.size < 3) {
      const message = await stream.next();
      expect(message?.params?._meta).toMatchObject({ 'io.modelcontextprotocol/subscriptionId': 9 });
      if (message?.method) seen.add(message.method);
    }
    expect([...seen].sort()).toEqual([
      'notifications/prompts/list_changed',
      'notifications/resources/list_changed',
      'notifications/tools/list_changed',
    ]);
    await stream.cancel();
  });

  it('never tells one owner about another owner’s change', async () => {
    const { h, agent } = await setup();
    const other = await h.token(MANAGE, 'user-2');
    const { stream } = await listen(h, agent);
    await stream.next();
    expect((await h.addConnection(other, 'theirs')).status).toBe(201);
    const next = await Promise.race([
      stream.next(),
      new Promise<'quiet'>((resolve) => setTimeout(() => resolve('quiet'), 100)),
    ]);
    expect(next).toBe('quiet');
    await stream.cancel();
  });

  it('completes gracefully after its last poll, so the client re-listens', async () => {
    const { h, agent } = await setup({ intervalMs: 5, maxPolls: 2 });
    const { stream } = await listen(h, agent);
    expect((await stream.next())?.method).toBe('notifications/subscriptions/acknowledged');
    const done = await stream.next();
    expect(done).toMatchObject({ id: 9, result: { resultType: 'complete' } });
    expect(await stream.next()).toBeUndefined();
  });

  it('acknowledges an empty subset and completes for a caller without a change feed', async () => {
    const { h } = await setup();
    const { stream } = await listen(h, await h.token('skills:read'));
    const ack = await stream.next();
    expect(ack?.params?.notifications).toEqual({});
    expect(await stream.next()).toMatchObject({ result: { resultType: 'complete' } });
  });

  it('refuses a stream over the per-owner limit and frees the slot when one ends', async () => {
    const { h, agent } = await setup({ intervalMs: 1_000 });
    const open = [];
    for (let i = 0; i < 4; i += 1) {
      const opened = await listen(h, agent, ALL_LISTS, 10 + i);
      await opened.stream.next();
      open.push(opened.stream);
    }
    const refused = await listen(h, agent, ALL_LISTS, 20);
    expect(await refused.response.json()).toMatchObject({ id: 20, error: { code: -32603 } });
    await open[0]?.cancel();
    const again = await listen(h, agent, ALL_LISTS, 21);
    expect((await again.stream.next())?.method).toBe('notifications/subscriptions/acknowledged');
    for (const stream of [...open.slice(1), again.stream]) await stream.cancel();
  });
});

describe('subscriptions/listen budgets', () => {
  const HOUR = 60 * 60_000;

  it("charges every open to the owner's rate limit, so streams stay bounded across instances", async () => {
    const { h, agent } = await setup(
      { intervalMs: 1_000 },
      { now: stoppedClock(), rateLimits: { listen: [{ windowMs: HOUR, limit: 2 }] } },
    );
    for (const id of [50, 51]) {
      const opened = await listen(h, agent, ALL_LISTS, id);
      expect((await opened.stream.next())?.method).toBe('notifications/subscriptions/acknowledged');
      // Closed at once, so the per-instance concurrency cap never fills.
      await opened.stream.cancel();
    }
    const refused = await listen(h, agent, ALL_LISTS, 52);
    const body = (await refused.response.json()) as {
      id: number;
      error: { code: number; data: { retryAfter: number } };
    };
    expect(body).toMatchObject({ id: 52, error: { code: -32603 } });
    expect(body.error.data.retryAfter).toBeGreaterThan(0);
    const counted = await h.db
      .prepare("SELECT owner, count FROM rate_limit_counters WHERE bucket = 'listen'")
      .all<{ owner: string; count: number }>();
    expect(counted.results).toEqual([{ owner: 'user-1', count: 2 }]);
    expect(
      (
        await h.db
          .prepare("SELECT COUNT(*) AS n FROM audit_events WHERE action = 'gateway.listen'")
          .first<{ n: number }>()
      )?.n,
    ).toBe(1);
    // Another owner keeps its own budget.
    const other = await listen(h, await h.token(AGENT, 'user-2'), ALL_LISTS, 53);
    expect((await other.stream.next())?.method).toBe('notifications/subscriptions/acknowledged');
    await other.stream.cancel();
  });

  it('keeps a listen invocation on a cold instance after a deploy within the query budget', async () => {
    let counter: ReturnType<typeof countingDatabase>['counter'] | undefined;
    const h = await createGatewayHarness(
      {},
      {},
      {
        listen: { intervalMs: 1 },
        wrapDb: (db: SqlDatabase) => {
          const counting = countingDatabase(db);
          counter = counting.counter;
          return counting.db;
        },
      },
    );
    // The database is migrated except for the newest migration, as on the first request after a
    // deploy that adds one; the app's own handle has not run any migration yet.
    await ensureSchema(h.db);
    await h.db.prepare("DELETE FROM schema_migrations WHERE id = '0011_catalog_revisions'").run();
    const { stream } = await listen(h, await h.token(AGENT));
    expect((await stream.next())?.method).toBe('notifications/subscriptions/acknowledged');
    expect(await stream.next()).toMatchObject({ id: 9, result: { resultType: 'complete' } });
    const migrated = counter?.batches.find((batch) => batch.some((sql) => sql.includes('catalog_revisions')));
    expect(migrated?.length).toBeGreaterThan(10);
    expect(counter?.executed).toBe(LISTEN_INVOCATION_QUERY_BUDGET);
  });

  it('keeps streaming while the token still verifies and gets the feed', async () => {
    const { h, manager, agent, connectionId: id } = await setup({ intervalMs: 5, revalidateEvery: 1 });
    const { stream } = await listen(h, agent);
    await stream.next();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect((await h.api('PATCH', `/connections/${id}`, manager, { enabled: false })).status).toBe(200);
    expect((await stream.next())?.method).toMatch(/list_changed$/);
    await stream.cancel();
  });
});

describe('service principals', () => {
  const SERVICE_OWNER = 'user-svc-owner';
  const FIRST = 'aksvc_LLLLLLLLLLLLLLLLLLLLLL';
  const SECOND = 'aksvc_MMMMMMMMMMMMMMMMMMMMMM';
  /** A client credentials token as the AgentKit authorization server issues it for this gateway. */
  const serviceToken = (h: Harness, scope: string, client = FIRST) =>
    h.issuer.sign(
      {
        sub: client,
        client_id: client,
        principal_type: 'service',
        owner_type: 'user',
        owner_id: SERVICE_OWNER,
        scope,
      },
      { expiresIn: '60s' },
    );

  it("hears its own tenant's changes, never its owner's", async () => {
    const { h } = await setup();
    const own = await serviceToken(h, MANAGE);
    const { stream } = await listen(h, await serviceToken(h, AGENT));
    expect((await stream.next())?.params?.notifications).toEqual(ALL_LISTS);
    expect((await h.addConnection(await h.token(MANAGE, SERVICE_OWNER), 'owners')).status).toBe(201);
    const quiet = await Promise.race([
      stream.next(),
      new Promise<'quiet'>((resolve) => setTimeout(() => resolve('quiet'), 100)),
    ]);
    expect(quiet).toBe('quiet');
    expect((await h.addConnection(own, 'own')).status).toBe(201);
    expect((await stream.next())?.method).toMatch(/^notifications\/(tools|prompts|resources)\/list_changed$/);
    await stream.cancel();
  });

  it("shares one stream cap across every client of a service owner, apart from the owner's own", async () => {
    const { h, agent } = await setup({ intervalMs: 1_000 });
    const first = await serviceToken(h, AGENT, FIRST);
    const second = await serviceToken(h, AGENT, SECOND);
    const open = [];
    for (let i = 0; i < 4; i += 1) {
      const opened = await listen(h, i % 2 === 0 ? first : second, ALL_LISTS, 30 + i);
      await opened.stream.next();
      open.push(opened.stream);
    }
    const refused = await listen(h, second, ALL_LISTS, 40);
    expect(await refused.response.json()).toMatchObject({ id: 40, error: { code: -32603 } });
    // A person's own streams are budgeted separately from the service clients they own.
    const person = await listen(h, await h.token(AGENT, SERVICE_OWNER), ALL_LISTS, 41);
    expect((await person.stream.next())?.method).toBe('notifications/subscriptions/acknowledged');
    const otherPerson = await listen(h, agent, ALL_LISTS, 42);
    expect((await otherPerson.stream.next())?.method).toBe('notifications/subscriptions/acknowledged');
    for (const stream of [...open, person.stream, otherPerson.stream]) await stream.cancel();
  });

  it('gets routing headers checked against the body on both eras', async () => {
    const { h } = await setup();
    const token = await serviceToken(h, AGENT);
    const modern = modernRequest(token, 'tools/list');
    const modernMismatch = await h.fetchApp('https://gw.test/mcp', {
      ...modern,
      headers: { ...modern.headers, 'mcp-method': 'prompts/list' },
    });
    expect(modernMismatch.status).toBe(400);
    expect(await modernMismatch.json()).toMatchObject({ error: { code: -32020 } });

    const legacy = rpc('tools/list');
    const legacyMismatch = await h.fetchApp('https://gw.test/mcp', {
      ...legacy,
      headers: { ...legacy.headers, authorization: `Bearer ${token}`, 'mcp-method': 'prompts/list' },
    });
    expect(legacyMismatch.status).toBe(400);
    expect(await legacyMismatch.json()).toMatchObject({ error: { code: -32020 } });
  });
});
