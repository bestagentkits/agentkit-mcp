import { describe, expect, it, vi } from 'vitest';
import { sqlAuditSink } from '../../src/audit/audit.js';
import { parseConfig } from '../../src/config.js';
import { JOB_MAINTENANCE_COST, REFRESH_COOLDOWN_MS } from '../../src/modules/gateway/catalog-refresh-jobs.js';
import { createGatewayModule, type GatewayModuleOptions } from '../../src/modules/gateway/index.js';
import { UNBOUNDED_RUN_BUDGET } from '../../src/modules/gateway/run-budget.js';
import { SCHEDULED_REFRESH_DEFAULTS } from '../../src/modules/gateway/scheduled-refresh.js';
import { BUDGET_EXCEEDED } from '../../src/modules/gateway/upstream-ops.js';
import {
  JOB_LEASE_MS,
  JOB_MAINTENANCE_LIMIT,
  JOB_PAID_PURGE_LIMIT,
  JOB_PURGE_GRACE_MS,
  JOB_START_GRACE_MS,
} from '../../src/tasks/job-runner.js';
import { claimJob, createJob, type Job, requestCancel } from '../../src/tasks/job-store.js';
import {
  countingDatabase,
  createGatewayHarness,
  FREE_D1_QUERIES_PER_INVOCATION,
  KEYRING,
  stubResolver,
} from '../gateway/gateway-harness.js';
import { createTestApp, RESOURCE, rpc } from '../helpers.js';

const TASKS_ID = 'io.modelcontextprotocol/tasks';
const DECLARES = { extensions: { [TASKS_ID]: {} } };
const DISCOVER = 'mcp:discover';
const MANAGE = 'mcp:manage';
const TOOL = 'mcp_refresh_catalog';

type Fetcher = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
// biome-ignore lint/suspicious/noExplicitAny: test helper reading arbitrary JSON-RPC payloads.
type Json = Record<string, any>;

/** A raw 2026-07-28 JSON-RPC request; `capabilities` is the per-request client capabilities. */
async function modern(
  fetchApp: Fetcher,
  token: string,
  method: string,
  params: Record<string, unknown>,
  capabilities: Record<string, unknown> = DECLARES,
): Promise<{ status: number; body: Json }> {
  const request = rpc(method, {
    ...params,
    _meta: {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientCapabilities': capabilities,
    },
  });
  const name = method === 'tools/call' ? params.name : method.startsWith('tasks/') ? params.taskId : undefined;
  const res = await fetchApp(RESOURCE, {
    ...request,
    headers: {
      ...request.headers,
      authorization: `Bearer ${token}`,
      'mcp-protocol-version': '2026-07-28',
      'mcp-method': method,
      ...(typeof name === 'string' ? { 'mcp-name': name } : {}),
    },
  });
  const text = await res.text();
  const json = res.headers.get('content-type')?.includes('text/event-stream')
    ? text
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5))
        .at(-1)
    : text;
  return { status: res.status, body: JSON.parse(json ?? '{}') as Json };
}

/** Holds upstream catalog reads while `held` is set, until the request aborts. */
function holdableFetch() {
  const state = { held: false, upstream: undefined as typeof fetch | undefined, started: () => {} };
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const body = request.method === 'POST' ? await request.clone().text() : '';
    if (state.held && body.includes('"tools/list"')) {
      state.started();
      await new Promise<void>((_resolve, reject) => {
        const fail = () => reject(new DOMException('aborted', 'AbortError'));
        if (request.signal.aborted) fail();
        request.signal.addEventListener('abort', fail, { once: true });
      });
    }
    if (!state.upstream) throw new TypeError('no upstream');
    return state.upstream(request);
  }) as typeof fetch;
  return { state, fetchImpl };
}

async function setup(env: Record<string, string> = {}, moduleOptions: GatewayModuleOptions = {}) {
  const clock = { now: Date.now() };
  const hold = holdableFetch();
  const h = await createGatewayHarness(
    { MCP_TASKS_ENABLED: 'true', ...env },
    { fetch: hold.fetchImpl, now: () => clock.now, ...moduleOptions },
  );
  hold.state.upstream = h.upstream.fetch;
  const manager = await h.token(MANAGE, 'user-1', 'console');
  const added = await h.addConnection(manager);
  expect(added.status).toBe(201);
  const connectionId: string = added.json.connection.id;
  // Adding the connection refreshed it; start past the refresh cooldown.
  clock.now += REFRESH_COOLDOWN_MS;
  const agent = await h.token(DISCOVER, 'user-1', 'client-1', { grant_id: 'grant-1' });
  const call = (token: string, args: Record<string, unknown>, capabilities?: Record<string, unknown>) =>
    modern(h.fetchApp, token, 'tools/call', { name: TOOL, arguments: args }, capabilities);
  const get = (token: string, taskId: string, capabilities?: Record<string, unknown>) =>
    modern(h.fetchApp, token, 'tasks/get', { taskId }, capabilities);
  const cancel = (token: string, taskId: string) => modern(h.fetchApp, token, 'tasks/cancel', { taskId });
  async function settled(token: string, taskId: string): Promise<Json> {
    let last: Json = {};
    await vi.waitFor(
      async () => {
        last = (await get(token, taskId)).body;
        expect(last.result?.status).not.toBe('working');
      },
      { timeout: 3000, interval: 20 },
    );
    return last.result;
  }
  /** A job stored for the agent principal without starting it (a runtime that stopped at once). */
  async function storedJob(at = clock.now, target = connectionId): Promise<Job> {
    const created = await createJob(
      h.db,
      {
        principal: { owner: 'user-1', clientId: 'client-1', grantId: 'grant-1' },
        requiredScope: DISCOVER,
        kind: 'catalog_refresh',
        target,
        params: {},
        origin: 'mcp',
        ttlMs: 60 * 60_000,
        pollIntervalMs: 2_000,
        maxActivePerOwner: 5,
      },
      at,
    );
    if (!created.ok) throw new Error(created.reason);
    return created.job;
  }
  const status = async (id: string) =>
    (await h.db.prepare('SELECT status FROM jobs WHERE id = ?').bind(id).first<{ status: string }>())?.status;
  return { ...h, clock, hold: hold.state, manager, agent, connectionId, call, get, cancel, settled, storedJob, status };
}

describe('MCP Tasks: catalog refresh as a task', () => {
  it('answers a declaring client with a task it can poll to the refresh result', async () => {
    const h = await setup();
    const discover = await modern(h.fetchApp, h.agent, 'server/discover', {});
    expect(discover.body.result.capabilities.extensions).toHaveProperty([TASKS_ID]);
    const registry = await (await h.fetchApp('https://gw.test/api/v1/capabilities')).json();
    expect(registry.extensions).toContainEqual(
      expect.objectContaining({
        id: TASKS_ID,
        enabled: true,
        compatibilityTools: [],
        protocolVersions: ['2026-07-28'],
      }),
    );
    // The extension is not defined on the 2025 era, so a legacy client is never told of it.
    const legacy = await h.mcp(h.agent);
    expect(legacy.getServerCapabilities()?.extensions ?? {}).not.toHaveProperty([TASKS_ID]);
    await legacy.close();

    const created = await h.call(h.agent, { server: 'upstream' });
    expect(created.status).toBe(200);
    const task = created.body.result;
    expect(task).toMatchObject({ resultType: 'task', status: 'working', ttlMs: 3_600_000, pollIntervalMs: 2_000 });
    expect(task.taskId).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Date.parse(task.createdAt)).not.toBeNaN();

    const done = await h.settled(h.agent, task.taskId);
    expect(done.status).toBe('completed');
    expect(done.pollIntervalMs).toBeUndefined();
    expect(done.result.resultType).toBe('complete');
    expect(done.result.structuredContent).toMatchObject({ server: 'upstream', catalog: { total: 3 } });
  });

  it('records an upstream failure as a completed task whose result is a tool error', async () => {
    const h = await setup();
    h.tools.current = [];
    h.hold.upstream = async () => new Response('nope', { status: 500 });
    const task = (await h.call(h.agent, { server: 'upstream' })).body.result;
    const done = await h.settled(h.agent, task.taskId);
    expect(done.status).toBe('completed');
    expect(done.result.isError).toBe(true);
  });

  it('answers a client that did not declare the extension synchronously and refuses it tasks/*', async () => {
    const h = await setup();
    const sync = await h.call(h.agent, { server: 'upstream' }, {});
    expect(sync.body.result.resultType).not.toBe('task');
    expect(sync.body.result.structuredContent).toMatchObject({ server: 'upstream' });
    expect((await h.db.prepare('SELECT COUNT(*) AS n FROM jobs').first<{ n: number }>())?.n).toBe(0);

    const task = (await h.call(h.agent, { server: 'upstream' })).body.result;
    const refused = await h.get(h.agent, task.taskId, {});
    expect(refused.body.error).toMatchObject({
      code: -32021,
      data: { requiredCapabilities: { extensions: { [TASKS_ID]: {} } } },
    });
    // A 2025-era client has no per-request capabilities: it gets the plain synchronous tool.
    const legacy = await h.mcp(h.agent);
    const result = await legacy.callTool({ name: TOOL, arguments: { server: 'upstream' } });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ server: 'upstream' });
  });

  it('neither advertises the extension nor registers the tool when MCP_TASKS_ENABLED is off', async () => {
    const h = await setup({ MCP_TASKS_ENABLED: 'false' });
    const discover = await modern(h.fetchApp, h.agent, 'server/discover', {});
    expect(discover.body.result.capabilities.extensions ?? {}).not.toHaveProperty([TASKS_ID]);
    const registry = await (await h.fetchApp('https://gw.test/api/v1/capabilities')).json();
    // The registry still lists it, as known and not served on this instance.
    expect(registry.extensions).toContainEqual(
      expect.objectContaining({ id: TASKS_ID, enabled: false, protocolVersions: [] }),
    );
    const listed = await modern(h.fetchApp, h.agent, 'tools/list', {});
    expect(listed.body.result.tools.map((tool: Json) => tool.name)).not.toContain(TOOL);
    expect((await h.get(h.agent, 'anything')).body.error.code).toBe(-32601);
  });

  it('returns the first task for a reused idempotency key, also on concurrent duplicate delivery', async () => {
    const h = await setup();
    const args = { server: 'upstream', idempotencyKey: 'refresh-1' };
    const [a, b] = await Promise.all([h.call(h.agent, args), h.call(h.agent, args)]);
    expect(a.body.result.taskId).toBe(b.body.result.taskId);
    await h.settled(h.agent, a.body.result.taskId);
    const replay = await h.call(h.agent, args);
    expect(replay.body.result).toMatchObject({ taskId: a.body.result.taskId, status: 'completed' });
    const { results } = await h.db.prepare('SELECT id FROM jobs').all();
    expect(results).toHaveLength(1);

    const manager = await h.token(MANAGE, 'user-1', 'console');
    await h.addConnection(manager, 'second', 'https://second.test/mcp');
    const conflict = await h.call(h.agent, { server: 'second', idempotencyKey: 'refresh-1' });
    expect(conflict.body.result.isError).toBe(true);
    expect(conflict.body.result.structuredContent?.error?.code ?? conflict.body.result.content[0].text).toContain(
      'idempotency_conflict',
    );
  });

  it('spends its own refresh budget before either answer mode, and audits the first refusal', async () => {
    // A synchronous and a task refresh use the refresh budget; adding the connection used one change.
    const h = await setup(
      {},
      {
        rateLimits: {
          catalog_refresh: [{ windowMs: 60_000, limit: 2 }],
          api_mutation: [{ windowMs: 60_000, limit: 3 }],
        },
      },
    );
    expect((await h.call(h.agent, { server: 'upstream' }, {})).body.result.isError).toBeFalsy();
    const task = (await h.call(h.agent, { server: 'upstream' })).body.result;
    expect(task.resultType).toBe('task');
    await h.settled(h.agent, task.taskId);
    const reads = h.upstream.requests.length;

    for (const capabilities of [{}, DECLARES]) {
      const refused = (await h.call(h.agent, { server: 'upstream' }, capabilities)).body.result;
      expect(refused.isError).toBe(true);
      const { error } = JSON.parse(refused.content[0].text);
      expect(error).toMatchObject({ code: 'rate_limited' });
      expect(error.retryAfter).toBeGreaterThan(0);
    }
    // Neither refusal reached the upstream or stored a job.
    expect(h.upstream.requests.length).toBe(reads);
    expect((await h.db.prepare('SELECT COUNT(*) AS n FROM jobs').first<{ n: number }>())?.n).toBe(1);
    const { results } = await h.db
      .prepare(
        "SELECT target, detail FROM audit_events WHERE action = 'gateway.connection.refresh' AND outcome = 'denied'",
      )
      .all<{ target: string; detail: string }>();
    expect(results).toHaveLength(1);
    expect(results[0]?.target).toBe('upstream');
    expect(JSON.parse(results[0]?.detail ?? '{}')).toMatchObject({ reason: 'rate_limited', bucket: 'catalog_refresh' });

    // The agent's exhausted refreshes never lock the person out of the management API: they can
    // still refresh from REST and disable the connection, on the change budget the agent cannot spend.
    expect((await h.api('POST', `/connections/${h.connectionId}/refresh`, h.manager)).status).toBe(200);
    const disabled = await h.api('PATCH', `/connections/${h.connectionId}`, h.manager, { enabled: false });
    expect(disabled.status).toBe(200);
    expect(disabled.json.connection.enabled).toBe(false);
  });

  it('returns the pending refresh task of the same connection instead of starting another', async () => {
    const h = await setup();
    const started = new Promise<void>((resolve) => {
      h.hold.started = resolve;
    });
    h.hold.held = true;
    const first = (await h.call(h.agent, { server: 'upstream' })).body.result;
    await started;
    const reads = h.upstream.requests.length;
    const again = (await h.call(h.agent, { server: 'upstream' })).body.result;
    expect(again).toMatchObject({ resultType: 'task', taskId: first.taskId, status: 'working' });
    expect((await h.db.prepare('SELECT COUNT(*) AS n FROM jobs').first<{ n: number }>())?.n).toBe(1);
    expect(h.upstream.requests.length).toBe(reads);
    // Another connection is a different request and gets its own task.
    h.hold.held = false;
    await h.addConnection(h.manager, 'second', 'https://second.test/mcp');
    h.clock.now += REFRESH_COOLDOWN_MS;
    const other = (await h.call(h.agent, { server: 'second' })).body.result;
    expect(other.taskId).not.toBe(first.taskId);
    await h.cancel(h.agent, first.taskId);
  });

  it('answers a refresh within the cooldown from the last one, in both modes, without the upstream', async () => {
    const h = await setup();
    const sync = await h.call(h.agent, { server: 'upstream' }, {});
    expect(sync.body.result.structuredContent).toMatchObject({ server: 'upstream', catalog: { total: 3 } });
    const reads = h.upstream.requests.length;

    h.clock.now += REFRESH_COOLDOWN_MS - 10_000;
    const recent = (await h.call(h.agent, { server: 'upstream' }, {})).body.result;
    expect(recent.isError).toBeFalsy();
    expect(recent.structuredContent).toMatchObject({ server: 'upstream', catalog: null, refreshedRecently: true });
    expect(recent.structuredContent.retryAfter).toBe(10);
    // A task asked now completes with the same answer.
    const task = (await h.call(h.agent, { server: 'upstream' })).body.result;
    const done = await h.settled(h.agent, task.taskId);
    expect(done.status).toBe('completed');
    expect(done.result.structuredContent).toMatchObject({ refreshedRecently: true });
    expect(h.upstream.requests.length).toBe(reads);

    // Past the cooldown it re-reads the upstream.
    h.clock.now += 10_000;
    const fresh = (await h.call(h.agent, { server: 'upstream' }, {})).body.result;
    expect(fresh.structuredContent).toMatchObject({ catalog: { total: 3 } });
    expect(fresh.structuredContent.refreshedRecently).toBeUndefined();
    expect(h.upstream.requests.length).toBeGreaterThan(reads);
  });

  it('re-reads the upstream within the cooldown once the connection changed after the last refresh', async () => {
    const h = await setup();
    await h.call(h.agent, { server: 'upstream' }, {});
    const reads = h.upstream.requests.length;
    h.clock.now += 5_000;
    // A change recorded after the refresh, such as a new credential, moves updated_at past it.
    await h.db
      .prepare("UPDATE upstream_connections SET updated_at = ? WHERE name = 'upstream'")
      .bind(h.clock.now)
      .run();
    const again = (await h.call(h.agent, { server: 'upstream' }, {})).body.result;
    expect(again.structuredContent).toMatchObject({ catalog: { total: 3 } });
    expect(again.structuredContent.refreshedRecently).toBeUndefined();
    expect(h.upstream.requests.length).toBeGreaterThan(reads);
  });

  it('refuses a creation past the per-owner quota of running tasks', async () => {
    const h = await setup();
    for (let i = 0; i < 5; i++) await h.storedJob(h.clock.now, `other-${i}`);
    const refused = await h.call(h.agent, { server: 'upstream' });
    expect(refused.body.result.isError).toBe(true);
    expect(JSON.stringify(refused.body.result)).toContain('limit_reached');
  });
});

describe('MCP Tasks: handle binding and authority', () => {
  it('reads another tenant, client or grant handle as not found, and never cancels it', async () => {
    const h = await setup();
    const task = (await h.call(h.agent, { server: 'upstream' })).body.result;
    await h.settled(h.agent, task.taskId);
    const pending = await h.storedJob();
    const others = [
      await h.token(DISCOVER, 'user-2', 'client-1', { grant_id: 'grant-1' }),
      await h.token(DISCOVER, 'user-1', 'client-2', { grant_id: 'grant-1' }),
      await h.token(DISCOVER, 'user-1', 'client-1', { grant_id: 'grant-2' }),
      await h.token(DISCOVER, 'user-1', 'client-1'),
    ];
    for (const other of others) {
      for (const id of [task.taskId, pending.id]) {
        const read = await h.get(other, id);
        expect(read.body.error).toEqual({ code: -32602, message: 'Failed to retrieve task: Task not found' });
        const cancelled = await h.cancel(other, id);
        expect(cancelled.body.error).toEqual({ code: -32602, message: 'Failed to cancel task: Task not found' });
      }
    }
    expect(await h.status(pending.id)).toBe('working');
    // An unknown handle answers exactly like a foreign one.
    expect((await h.get(h.agent, 'not-a-task')).body.error.message).toBe('Failed to retrieve task: Task not found');
  });

  it('hides a task once its token lost the scope that created it', async () => {
    const h = await setup();
    const task = (await h.call(h.agent, { server: 'upstream' })).body.result;
    await h.settled(h.agent, task.taskId);
    const narrowed = await h.token('mcp:invoke', 'user-1', 'client-1', { grant_id: 'grant-1' });
    expect((await h.get(narrowed, task.taskId)).body.error.code).toBe(-32602);
    expect((await h.cancel(narrowed, task.taskId)).body.error.code).toBe(-32602);
  });

  it('makes a result inaccessible once the connection it came from is deleted', async () => {
    const h = await setup();
    const task = (await h.call(h.agent, { server: 'upstream' })).body.result;
    await h.settled(h.agent, task.taskId);
    expect((await h.api('DELETE', `/connections/${h.connectionId}`, h.manager)).status).toBe(204);
    expect((await h.get(h.agent, task.taskId)).body.error.message).toBe('Failed to retrieve task: Task not found');
  });

  it('cancels only the job: no upstream call, no catalog change', async () => {
    const h = await setup();
    const job = await h.storedJob();
    const before = h.upstream.requests.length;
    const connection = (await h.api('GET', `/connections/${h.connectionId}`, h.manager)).json.connection;
    const ack = (await h.cancel(h.agent, job.id)).body;
    expect(ack.error).toBeUndefined();
    expect(ack.result).toBeDefined();
    const read = (await h.get(h.agent, job.id)).body.result;
    expect(read).toMatchObject({ status: 'cancelled', statusMessage: 'Cancelled before it started' });
    expect(h.upstream.requests.length).toBe(before);
    expect((await h.api('GET', `/connections/${h.connectionId}`, h.manager)).json.connection).toEqual(connection);
    // A cancelled job is never started by a later poll or recovery.
    h.clock.now += JOB_START_GRACE_MS;
    expect((await h.get(h.agent, job.id)).body.result.status).toBe('cancelled');
  });

  it('stops a running refresh on cancellation', async () => {
    const h = await setup();
    const started = new Promise<void>((resolve) => {
      h.hold.started = resolve;
    });
    h.hold.held = true;
    const task = (await h.call(h.agent, { server: 'upstream' })).body.result;
    await started;
    expect((await h.cancel(h.agent, task.taskId)).body.error).toBeUndefined();
    const done = await h.settled(h.agent, task.taskId);
    expect(done).toMatchObject({ status: 'cancelled', statusMessage: 'Cancelled while running' });
    expect(done.result).toBeUndefined();
  });

  it('stops a running refresh when the owner stops every agent', async () => {
    const h = await setup();
    const started = new Promise<void>((resolve) => {
      h.hold.started = resolve;
    });
    h.hold.held = true;
    const task = (await h.call(h.agent, { server: 'upstream' })).body.result;
    await started;
    expect((await h.api('POST', '/permissions/stop', h.manager, {})).json).toMatchObject({ tasks: 1 });
    expect(await h.settled(h.agent, task.taskId)).toMatchObject({ status: 'cancelled' });
  });

  it('reads an expired task as expired for its owner', async () => {
    const h = await setup();
    const task = (await h.call(h.agent, { server: 'upstream' })).body.result;
    await h.settled(h.agent, task.taskId);
    h.clock.now += 60 * 60_000;
    expect((await h.get(h.agent, task.taskId)).body.error).toEqual({
      code: -32602,
      message: 'Failed to retrieve task: Task has expired',
    });
    const stranger = await h.token(DISCOVER, 'user-2', 'client-1', { grant_id: 'grant-1' });
    expect((await h.get(stranger, task.taskId)).body.error.message).toBe('Failed to retrieve task: Task not found');
  });
});

describe('MCP Tasks: crash recovery', () => {
  it('resumes a job a stopped runtime abandoned when another runtime is polled for it', async () => {
    const h = await setup();
    const job = await h.storedJob();
    await claimJob(h.db, job.id, { id: 'dead', until: h.clock.now + JOB_LEASE_MS }, h.clock.now);
    h.clock.now += JOB_LEASE_MS;
    // A second runtime over the same database, as after a restart.
    const restarted = await createTestApp(
      { MODULES: 'gateway', DATA_ENCRYPTION_KEYS: KEYRING, MCP_TASKS_ENABLED: 'true' },
      {
        db: h.db,
        modules: [createGatewayModule({ fetch: h.upstream.fetch, resolver: stubResolver, now: () => h.clock.now })],
      },
    );
    const agent = await restarted.issuer.sign({
      scope: DISCOVER,
      sub: 'user-1',
      client_id: 'client-1',
      grant_id: 'grant-1',
    });
    const first = await modern(restarted.fetchApp, agent, 'tasks/get', { taskId: job.id });
    expect(first.body.result.status).toBe('working');
    let done: Json = {};
    await vi.waitFor(
      async () => {
        done = (await modern(restarted.fetchApp, agent, 'tasks/get', { taskId: job.id })).body.result;
        expect(done.status).toBe('completed');
      },
      { timeout: 3000, interval: 20 },
    );
    expect(done.result.structuredContent).toMatchObject({ server: 'upstream' });
    const row = await h.db.prepare('SELECT attempts FROM jobs WHERE id = ?').bind(job.id).first<{ attempts: number }>();
    expect(row?.attempts).toBe(2);
  });

  it('settles a cancellation an abandoned attempt never honoured when the task is polled', async () => {
    const h = await setup();
    const job = await h.storedJob();
    await claimJob(h.db, job.id, { id: 'dead', until: h.clock.now + JOB_LEASE_MS }, h.clock.now);
    expect(await requestCancel(h.db, job.id, h.clock.now)).toMatchObject({ status: 'working' });
    expect((await h.get(h.agent, job.id)).body.result.status).toBe('working');

    h.clock.now += JOB_LEASE_MS;
    const reads = h.upstream.requests.length;
    expect((await h.get(h.agent, job.id)).body.result.status).toBe('cancelled');
    expect(await h.status(job.id)).toBe('cancelled');
    // Settling never resumes the attempt.
    expect(h.upstream.requests.length).toBe(reads);
  });

  it('starts a never-started job and settles stale ones from the scheduled run', async () => {
    const h = await setup();
    const job = await h.storedJob(h.clock.now - JOB_START_GRACE_MS);
    const module = createGatewayModule({ fetch: h.upstream.fetch, resolver: stubResolver, now: () => h.clock.now });
    const counted = countingDatabase(h.db);
    const services = {
      config: parseConfig(
        {
          MCP_RESOURCE_URL: RESOURCE,
          OAUTH_ISSUER: 'https://as.test',
          MODULES: 'gateway',
          DATA_ENCRYPTION_KEYS: KEYRING,
          SCHEDULED_REFRESH_LIMIT: '1',
        },
        { version: '0.0.0-test' },
      ),
      db: counted.db,
      audit: sqlAuditSink(counted.db),
      authenticate: async () => new Response(null, { status: 401 }),
    };
    const result = await module.runScheduled(services, { now: h.clock.now });
    expect(result.failed).toEqual([]);
    expect(result.refresh).toMatchObject({ selected: 0 });
    expect(result.jobs).toMatchObject({ recovered: 1, expired: 0, cancelled: 0, purged: 0 });
    expect(await h.status(job.id)).toBe('completed');
    // The run's own 12 queries plus at most the 17 of a worst-case connection refresh for the resumed
    // job; scheduled-refresh-budget.test.ts covers it next to the default refresh.
    expect(counted.counter.calls).toBeLessThanOrEqual(12 + 17);
    expect(12 + 17).toBeLessThanOrEqual(FREE_D1_QUERIES_PER_INVOCATION);
  });

  it('pauses a bounded attempt at once when the budget refuses the resume of its own list stream', async () => {
    const h = await setup();
    const job = await h.storedJob(h.clock.now - JOB_START_GRACE_MS);
    const stream = { headers: { 'content-type': 'text/event-stream' } };
    let resumes = 0;
    // tools/list is answered with an event stream that breaks before the result, so the SDK
    // resumes it with a GET carrying the stream's last event id: one request past the budget.
    const broken = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const request = new Request(input, init);
      if (request.method === 'GET' && request.headers.get('last-event-id') === 'list-1') {
        resumes += 1;
        return new Response('id: list-2\nretry: 10\ndata: \n\n', stream);
      }
      if (request.method === 'POST' && (await request.clone().text()).includes('"tools/list"')) {
        return new Response('id: list-1\nretry: 10\ndata: \n\n', stream);
      }
      return h.upstream.fetch(request);
    };
    const module = createGatewayModule({ fetch: broken, resolver: stubResolver, now: () => h.clock.now });
    const services = {
      config: parseConfig(
        {
          MCP_RESOURCE_URL: RESOURCE,
          OAUTH_ISSUER: 'https://as.test',
          MODULES: 'gateway',
          DATA_ENCRYPTION_KEYS: KEYRING,
          SCHEDULED_REFRESH_LIMIT: '1',
        },
        { version: '0.0.0-test' },
      ),
      db: h.db,
      audit: sqlAuditSink(h.db),
      authenticate: async () => new Response(null, { status: 401 }),
    };

    const startedAt = Date.now();
    const result = await module.runScheduled(services, { now: h.clock.now });
    // Paused after the SDK's reconnect delay, not after the attempt's 30 s upstream deadline.
    expect(Date.now() - startedAt).toBeLessThan(SCHEDULED_REFRESH_DEFAULTS.timeoutMs / 4);
    // The resume was refused before it was sent.
    expect(resumes).toBe(0);
    expect(result.jobs).toMatchObject({ recovered: 0, deferred: 1 });
    // Given back for the next status poll, which resumes it without the scheduled limits.
    expect(await h.status(job.id)).toBe('working');
    const connection = (await h.api('GET', `/connections/${h.connectionId}`, h.manager)).json.connection;
    expect(connection).toMatchObject({ status: 'connected', lastError: BUDGET_EXCEEDED.message });
  }, 15_000);

  it.each([
    ['free', JOB_MAINTENANCE_LIMIT],
    ['paid', JOB_PAID_PURGE_LIMIT],
    ['unbounded', JOB_PAID_PURGE_LIMIT],
  ] as const)(
    'purges up to its per-run limit of expired job rows on the %s budget, in one statement',
    async (plan, limit) => {
      const h = await setup();
      // More expired rows, all past the retention grace, than even the paid limit deletes in one run.
      const old = h.clock.now - 2 * JOB_PURGE_GRACE_MS;
      const insert = h.db.prepare(
        `INSERT INTO jobs (id, owner, client_id, required_scope, kind, params, request_digest, origin, status,
         poll_interval_ms, created_at, updated_at, expires_at)
       VALUES (?, 'user-1', 'client-1', 'mcp:discover', 'catalog_refresh', '{}', 'd', 'mcp', 'completed', 1000, ?, ?, ?)`,
      );
      await h.db.batch(
        Array.from({ length: JOB_PAID_PURGE_LIMIT + 50 }, (_, i) => insert.bind(`old-${i}`, old, old, old)),
      );
      const module = createGatewayModule({ fetch: h.upstream.fetch, resolver: stubResolver, now: () => h.clock.now });
      const counted = countingDatabase(h.db);
      const config = parseConfig(
        {
          MCP_RESOURCE_URL: RESOURCE,
          OAUTH_ISSUER: 'https://as.test',
          MODULES: 'gateway',
          DATA_ENCRYPTION_KEYS: KEYRING,
          ...(plan === 'unbounded' ? {} : { SCHEDULED_RUN_BUDGET: plan }),
        },
        { version: '0.0.0-test' },
      );
      const services = {
        config,
        db: counted.db,
        audit: sqlAuditSink(counted.db),
        authenticate: async () => new Response(null, { status: 401 }),
      };
      // Node passes the unbounded budget; Workers derive theirs from SCHEDULED_RUN_BUDGET.
      const result = await module.runScheduled(services, {
        now: h.clock.now,
        ...(plan === 'unbounded' ? { runBudget: UNBOUNDED_RUN_BUDGET } : {}),
      });
      expect(result.failed).toEqual([]);
      expect(result.jobs).toMatchObject({ purged: limit });
      const left = await h.db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE id LIKE 'old-%'").first<{ n: number }>();
      expect(left?.n).toBe(JOB_PAID_PURGE_LIMIT + 50 - limit);
      // Either way the upkeep is the one three-statement batch the budget charges.
      expect(JOB_MAINTENANCE_COST).toEqual({ queries: 3, fetches: 0 });
      // A Free cron every 15 minutes purges at most about 19,200 rows a day.
      expect(JOB_MAINTENANCE_LIMIT * 4 * 24).toBe(19_200);
    },
  );
});
