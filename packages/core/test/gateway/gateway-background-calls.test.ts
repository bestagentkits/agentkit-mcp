import { afterEach, describe, expect, it, vi } from 'vitest';
import { sqlAuditSink } from '../../src/audit/audit.js';
import { parseConfig } from '../../src/config.js';
import { keyDigest } from '../../src/modules/gateway/call-keys.js';
import {
  createGatewayModule,
  type GatewayModuleOptions,
  UNBOUNDED_RUN_BUDGET,
} from '../../src/modules/gateway/index.js';
import { BACKGROUND_CALL_TIMEOUT_MS, MAX_BACKGROUND_CALLS } from '../../src/modules/gateway/limits.js';
import type { ModuleServices } from '../../src/modules/module.js';
import { argsDigest } from '../../src/policy/approvals.js';
import type { SqlDatabase, SqlStatement } from '../../src/store/sql.js';
import { modern } from '../tasks/modern-request.js';
import { UPSTREAM_URL } from '../upstream/fake-upstream.js';
import {
  auditRows,
  countingDatabase,
  countRows,
  createGatewayHarness,
  defaultTools,
  FREE_D1_QUERIES_PER_INVOCATION,
  KEYRING,
  onlyAgentSends,
  type Payload,
  payload,
  stubResolver,
} from './gateway-harness.js';

const MANAGE = 'mcp:manage';
const AGENT = 'mcp:discover mcp:invoke';
const OBJECT = { type: 'object' as const, properties: { text: { type: 'string' } } };
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

interface Gate {
  wait: Promise<void> | null;
  open: () => void;
}

/** A database whose next statement matching `next.sql` runs, and then loses its answer. */
function losingDatabase() {
  const next: { sql: RegExp | null } = { sql: null };
  const wrap = (db: SqlDatabase): SqlDatabase => {
    type Wrapped = SqlStatement & { inner: SqlStatement };
    const lose = <T>(sql: string, value: T): T => {
      if (!next.sql?.test(sql)) return value;
      next.sql = null;
      throw new Error('D1 connection lost');
    };
    const statement = (sql: string, inner: SqlStatement): Wrapped => ({
      inner,
      bind: (...values) => statement(sql, inner.bind(...values)),
      first: async <T>() => lose(sql, await inner.first<T>()),
      all: async <T>() => lose(sql, await inner.all<T>()),
      run: async () => lose(sql, await inner.run()),
    });
    return {
      prepare: (sql) => statement(sql, db.prepare(sql)),
      batch: (statements) => db.batch((statements as Wrapped[]).map(({ inner }) => inner)),
    };
  };
  return { next, wrap };
}

const INVOCATION = '00000000-0000-4000-8000-000000000288';

/** A place that hears of every call and runs none. */
function idlePlace(starts: string[] = []): NonNullable<Exclude<GatewayModuleOptions['callBackground'], 'in-process'>> {
  return {
    start: async (jobId) => void starts.push(jobId),
    watch: async (_id, { waitMs, seen }) => {
      await new Promise((resolve) => setTimeout(resolve, waitMs));
      return { ended: false, seen };
    },
    cancel: async () => undefined,
  };
}

/** A gateway that keeps long calls going in its process; `gate.wait` holds the upstream's answers. */
async function setup(
  env: Record<string, string> = {},
  options: GatewayModuleOptions = {},
  extra: Parameters<typeof createGatewayHarness>[2] = {},
  approval = false,
) {
  const clock = { at: Date.now() };
  const sent: Request[] = [];
  const gate: Gate = { wait: null, open: () => undefined };
  const work: Promise<unknown>[] = [];
  const intercept = async (request: Request): Promise<Response | undefined> => {
    if (request.method === 'POST' && (await request.clone().text()).includes('"method":"tools/call"')) {
      sent.push(request);
      await gate.wait;
    }
    return extra.intercept?.(request);
  };
  const h = await createGatewayHarness(
    { UPSTREAM_REQUIRE_TOOL_APPROVAL: 'false', ...env },
    {
      now: () => clock.at,
      approvalWaitMs: 0,
      callBackground: 'in-process',
      callBackgroundWaitMs: 50,
      background: (promise) => void work.push(promise),
      ...options,
    },
    {
      ...extra,
      intercept,
    },
  );
  const outbound = async (input: string | URL | Request, init?: RequestInit) =>
    (await intercept(new Request(input, init))) ?? h.upstream.fetch(input, init);
  h.tools.current = [
    ...defaultTools(),
    { name: 'hop_meta', description: 'A write tool', inputSchema: OBJECT },
    { name: 'echo', description: 'A read tool', inputSchema: OBJECT, annotations: { readOnlyHint: true } },
  ];
  const manager = await h.token(MANAGE, 'user-1', 'console');
  const added = await h.addConnection(manager);
  expect(added.status).toBe(201);
  const connectionId = added.json.connection.id as string;
  // Tools that write need approval unless a rule allows them.
  for (const tool of approval ? [] : ['hop_meta', 'hang', 'progress']) {
    const rule = { level: 'tool', target: `${connectionId}/${tool}`, action: 'invoke', effect: 'allow' };
    expect((await h.api('POST', '/policies', manager, rule)).status).toBe(201);
  }
  const agent = await h.mcp(await h.token(AGENT, 'user-1', 'agent'));
  type Client = typeof agent;
  const callRaw = (tool = 'hop_meta', more: Record<string, unknown> = {}, client: Client = agent) =>
    client.callTool({
      name: 'mcp_call_tool',
      arguments: { server: 'upstream', tool, arguments: { text: 'go' }, ...more },
    });
  const call = async (...args: Parameters<typeof callRaw>) => payload(await callRaw(...args));
  const resultRaw = (callId: string, more: Record<string, unknown> = {}, client: Client = agent) =>
    client.callTool({ name: 'mcp_get_call_result', arguments: { callId, ...more } });
  /** Mark every tool as one that answered before, quickly. */
  const answeredBefore = () => h.db.prepare('UPDATE catalog_tools SET last_used_at = ?').bind(clock.at).run();
  /** One attempt of the job, as the runtime that was handed it runs it. */
  const runJob = (jobId: string) =>
    createGatewayModule({ fetch: outbound, resolver: stubResolver, now: () => clock.at }).runJob(services(), jobId);
  /** The first scheduled run of a process that started after another one died. */
  const restart = async () => {
    const taken: Promise<unknown>[] = [];
    const background = (promise: Promise<unknown>) => void taken.push(promise);
    const now = () => clock.at;
    const fresh = createGatewayModule({
      fetch: outbound,
      resolver: stubResolver,
      now,
      callBackground: 'in-process',
      background,
    });
    const run = await fresh.runScheduled(services(), { runBudget: UNBOUNDED_RUN_BUDGET });
    expect(run.failed).toEqual([]);
    await Promise.all(taken);
  };
  const services = (): ModuleServices => ({
    config: parseConfig(
      {
        MCP_RESOURCE_URL: 'https://gw.test/mcp',
        OAUTH_ISSUER: 'https://as.test',
        AUTH_MODE: 'required',
        MODULES: 'gateway',
        DATA_ENCRYPTION_KEYS: KEYRING,
        UPSTREAM_REQUIRE_TOOL_APPROVAL: 'false',
      },
      { version: '0.0.0-test' },
    ),
    db: extra.wrapDb?.(h.db) ?? h.db,
    audit: sqlAuditSink(h.db),
    authenticate: async () => new Response(null, { status: 401 }),
  });
  const hold = () => {
    gate.wait = new Promise<void>((resolve) => (gate.open = resolve));
  };
  /** Let the upstream answer and wait until the background is done. */
  const release = async () => {
    gate.open();
    gate.wait = null;
    await Promise.all(work);
  };
  return {
    ...h,
    clock,
    sent,
    manager,
    connectionId,
    agent,
    callRaw,
    call,
    resultRaw,
    answeredBefore,
    hold,
    release,
    runJob,
    restart,
    work,
  };
}

const text = (result: unknown) => (result as { content: { text: string }[] }).content[0]?.text;
const jobs = (h: Parameters<typeof countRows>[0]) =>
  countRows(h, "SELECT COUNT(*) AS n FROM jobs WHERE kind = 'tool_call'");

afterEach(() => {
  vi.useRealTimers();
});

describe('a call that takes long', () => {
  it('returns its answer to a client that left, after ten minutes, without a second call', async () => {
    const h = await setup();
    h.hold();
    const leaving = await h.mcp(await h.token(AGENT, 'user-1', 'agent'));
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
      shouldAdvanceTime: true,
    });
    const running = await h.call('hop_meta', {}, leaving);
    expect(running).toMatchObject({ status: 'running', tool: 'hop_meta', retryAfterSeconds: 5 });
    await leaving.close();
    for (let minute = 0; minute < 10; minute += 1) {
      h.clock.at += MINUTE;
      await vi.advanceTimersByTimeAsync(MINUTE);
    }
    // Another connection of the same client, which knows only the callId.
    const back = await h.mcp(await h.token(AGENT, 'user-1', 'agent'));
    expect(payload(await h.resultRaw(running.callId, {}, back))).toMatchObject({ status: 'running' });
    await h.release();
    expect(text(await h.resultRaw(running.callId, {}, back))).toBe('meta');
    // Kept for a day, for as many reads as it takes.
    h.clock.at += DAY - 11 * MINUTE;
    expect(text(await h.resultRaw(running.callId, {}, back))).toBe('meta');
    h.clock.at += 2 * MINUTE;
    expect(payload(await h.resultRaw(running.callId, {}, back)).error.code).toBe('not_found');
    expect(h.sent).toHaveLength(1);
    const runs = await auditRows(h, 'gateway.tool.invoke');
    expect(runs).toMatchObject([{ outcome: 'success', detail: { background: 'true' } }]);
  });

  it('gives up at its own deadline, and says that the outcome is unknown', async () => {
    const h = await setup();
    h.hold();
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
      shouldAdvanceTime: true,
    });
    const running = await h.call();
    for (let at = 0; at < BACKGROUND_CALL_TIMEOUT_MS; at += MINUTE) {
      h.clock.at += MINUTE;
      await vi.advanceTimersByTimeAsync(MINUTE);
    }
    await Promise.all(h.work);
    const { error } = payload(await h.resultRaw(running.callId));
    expect(error).toMatchObject({ outcome: 'unknown', retryable: false });
    expect(await auditRows(h, 'gateway.tool.invoke')).toMatchObject([
      { outcome: 'error', detail: { outcomeUnknown: true } },
    ]);
    await h.release();
  });

  it('answers in the same request when the call ends in time', async () => {
    const h = await setup({}, { callBackgroundWaitMs: 5_000 });
    expect(text(await h.callRaw())).toBe('meta');
    expect(await jobs(h)).toBe(1);
    // The tool answered quickly, so its next call stays in the request.
    expect(text(await h.callRaw())).toBe('meta');
    expect(await jobs(h)).toBe(1);
  });

  it('goes to the background when the caller asks for it, or when the tool was slow lately', async () => {
    const h = await setup();
    await h.answeredBefore();
    await h.callRaw('hop_meta', { background: true });
    expect(await jobs(h)).toBe(1);
    await h.callRaw();
    expect(await jobs(h)).toBe(1);
    await h.db.prepare('UPDATE catalog_tools SET slow_at = ?').bind(h.clock.at).run();
    h.hold();
    expect(await h.call()).toMatchObject({ status: 'running' });
    await h.release();
    h.clock.at += 31 * DAY;
    await h.callRaw();
    expect(await jobs(h)).toBe(2);
  });

  it('relays the progress of the upstream while the request waits', async () => {
    const h = await setup({}, { callBackgroundWaitMs: 5_000 });
    h.tools.current = [...h.tools.current, { name: 'progress', description: 'Reports', inputSchema: OBJECT }];
    await h.api('POST', `/connections/${h.connectionId}/refresh`, h.manager);
    const seen: number[] = [];
    const answer = await h.agent.callTool(
      { name: 'mcp_call_tool', arguments: { server: 'upstream', tool: 'progress', arguments: {}, background: true } },
      { onprogress: ({ progress }) => void seen.push(progress) },
    );
    expect(text(answer)).toBe('progressed');
    expect(seen.length).toBeGreaterThan(0);
    expect(seen).toEqual([...seen].sort((a, b) => a - b));
  });

  it('answers a client that declares Tasks with a task', async () => {
    const h = await setup({ MCP_TASKS_ENABLED: 'true' });
    h.hold();
    const token = await h.token(AGENT, 'user-1', 'agent');
    const args = { server: 'upstream', tool: 'hop_meta', arguments: {}, background: true };
    const made = await modern(h.fetchApp, token, 'tools/call', { name: 'mcp_call_tool', arguments: args });
    expect(made.body.result).toMatchObject({ resultType: 'task', status: 'working' });
    const { taskId } = made.body.result;
    const got = () => modern(h.fetchApp, token, 'tasks/get', { taskId });
    expect((await got()).body.result).toMatchObject({ status: 'working' });
    await h.release();
    expect((await got()).body.result).toMatchObject({
      status: 'completed',
      result: { content: [{ type: 'text', text: 'meta' }] },
    });
    // A client without Tasks gets the plain handle.
    h.hold();
    expect(await h.call('hop_meta', { background: true })).toMatchObject({ status: 'running' });
    await h.release();
  });
});

describe('coming back for a call', () => {
  it('shows a call only to the client that made it', async () => {
    const h = await setup();
    h.hold();
    const { callId } = await h.call();
    const other = await h.mcp(await h.token(AGENT, 'user-1', 'another-agent'));
    const stranger = await h.mcp(await h.token(AGENT, 'user-2', 'agent'));
    for (const client of [other, stranger]) {
      expect(payload(await h.resultRaw(callId, {}, client)).error.code).toBe('not_found');
      expect(payload(await h.resultRaw(callId, { cancel: true }, client)).error.code).toBe('not_found');
    }
    await h.release();
    expect(text(await h.resultRaw(callId))).toBe('meta');
  });

  it('keeps the arguments and the answer sealed, and out of the task API', async () => {
    const h = await setup();
    h.hold();
    const { callId } = await h.call('echo', { arguments: { text: 'very private words' } });
    await h.release();
    expect(text(await h.resultRaw(callId))).toBe('very private words');
    const row = await h.db.prepare('SELECT * FROM jobs WHERE id = ?').bind(callId).first();
    expect(JSON.stringify(row)).not.toContain('private words');
    const shown = await h.api('GET', `/jobs/${callId}`, await h.token(`${AGENT} ${MANAGE}`, 'user-1', 'agent'));
    expect(shown.status).toBe(200);
    expect(JSON.stringify(shown.json)).not.toContain('private words');
    expect(JSON.stringify(shown.json)).not.toContain('sealed');
  });

  it('forgets the answer once its connection is deleted', async () => {
    const h = await setup();
    h.hold();
    const { callId } = await h.call();
    await h.release();
    expect((await h.api('DELETE', `/connections/${h.connectionId}`, h.manager)).status).toBeLessThan(300);
    expect(payload(await h.resultRaw(callId)).error.code).toBe('not_found');
  });

  it.each(['the agent', 'the stop of every agent'])(
    'records a call once when %s ends it after its runtime could not renew its lease',
    async (by) => {
      let started: () => void = () => undefined;
      const upstream = new Promise<void>((resolve) => (started = resolve));
      const h = await setup({}, {}, { onHangStarted: () => started() });
      h.tools.current = [...h.tools.current, { name: 'hang', description: 'Hangs', inputSchema: OBJECT }];
      await h.api('POST', `/connections/${h.connectionId}/refresh`, h.manager);
      const { callId } = await h.call('hang');
      await upstream;
      h.clock.at += 5 * MINUTE;
      if (by === 'the agent') await h.resultRaw(callId, { cancel: true });
      else await h.api('POST', '/permissions/stop', h.manager);
      await Promise.all(h.work);
      expect(await auditRows(h, 'gateway.tool.invoke')).toHaveLength(1);
    },
  );

  it('stops the call when asked, at the upstream too', async () => {
    let aborted = 0;
    let started: () => void = () => undefined;
    const upstream = new Promise<void>((resolve) => (started = resolve));
    const h = await setup({}, {}, { onHangAborted: () => (aborted += 1), onHangStarted: () => started() });
    h.tools.current = [...h.tools.current, { name: 'hang', description: 'Hangs', inputSchema: OBJECT }];
    await h.api('POST', `/connections/${h.connectionId}/refresh`, h.manager);
    const { callId } = await h.call('hang');
    await upstream;
    const { error } = payload(await h.resultRaw(callId, { cancel: true }));
    expect(error).toMatchObject({ code: 'cancelled', outcome: 'unknown', retryable: false });
    await Promise.all(h.work);
    expect(aborted).toBe(1);
    expect(await auditRows(h, 'gateway.job.cancel')).toHaveLength(1);
    // Asked again, it says the same.
    expect(payload(await h.resultRaw(callId, { cancel: true })).error.code).toBe('cancelled');
  });

  it('stops with every agent when the owner stops them', async () => {
    const h = await setup();
    h.hold();
    const { callId } = await h.call();
    const stopped = await h.api('POST', '/permissions/stop', h.manager, {});
    expect(stopped.status).toBe(200);
    await h.release();
    const status = await h.db.prepare('SELECT status FROM jobs WHERE id = ?').bind(callId).first<Payload>();
    expect(status?.status).toBe('cancelled');
  });
});

describe('a call whose runtime stopped', () => {
  /** A call claimed by a runtime that died: its lease ran out and nothing settled it. */
  async function interrupted(
    tool: string,
    more: Record<string, unknown> = {},
    extra: Parameters<typeof setup>[2] = {},
  ) {
    const starts: string[] = [];
    const starting: { current?: Promise<void> } = {};
    const place = {
      ...idlePlace(),
      start: async (jobId: string) => {
        starts.push(jobId);
        await starting.current;
      },
    };
    const h = await setup({}, { callBackground: place, sleep: async () => undefined }, extra);
    // The call's own id is sealed in its job, so the test picks it.
    const ids = vi.spyOn(crypto, 'randomUUID').mockReturnValue(INVOCATION);
    const { callId } = await h.call(tool, more);
    ids.mockRestore();
    expect(starts).toEqual([callId]);
    await h.db
      .prepare("UPDATE jobs SET attempts = 1, lease_id = 'gone', lease_until = ? WHERE id = ?")
      .bind(h.clock.at, callId)
      .run();
    return { ...h, callId, starts, starting };
  }

  it('never sends a write again, and records that its outcome is unknown', async () => {
    const h = await interrupted('hop_meta');
    h.clock.at += MINUTE;
    // Coming back for it starts the runtime again.
    expect(payload(await h.resultRaw(h.callId))).toMatchObject({ status: 'running' });
    expect(h.starts).toEqual([h.callId, h.callId]);
    await h.runJob(h.callId);
    expect(payload(await h.resultRaw(h.callId)).error).toMatchObject({ code: 'outcome_unknown', outcome: 'unknown' });
    expect(h.sent).toHaveLength(0);
    expect(await auditRows(h, 'gateway.tool.invoke')).toMatchObject([
      { outcome: 'error', detail: { code: 'outcome_unknown', outcomeUnknown: true, tool: 'hop_meta' } },
    ]);
  });

  it('makes a read again', async () => {
    const h = await interrupted('echo');
    h.clock.at += MINUTE;
    await h.runJob(h.callId);
    expect(text(await h.resultRaw(h.callId))).toBe('go');
    expect(h.sent).toHaveLength(1);
  });

  it('settles a write nobody asks about when the process starts again, and frees its place', async () => {
    const h = await interrupted('hop_meta');
    h.clock.at += MINUTE;
    await h.restart();
    expect(h.sent).toHaveLength(0);
    expect(await auditRows(h, 'gateway.tool.invoke')).toMatchObject([
      { outcome: 'error', detail: { outcomeUnknown: true } },
    ]);
    expect(payload(await h.resultRaw(h.callId)).error.code).toBe('outcome_unknown');
  });

  it.each([
    ['itself', 'unknown'],
    ['a repeat that took the key since', 'sent'],
  ])('settles the key of an interrupted write only when it was sent for %s', async (by, state) => {
    const h = await interrupted('hop_meta', { idempotencyKey: 'order-1' });
    // What the attempt did before its runtime stopped.
    await h.db
      .prepare(
        `INSERT INTO call_keys (owner, client_id, key_digest, connection_id, tool_name, args_digest, destination, state,
           sent_at, expires_at, invocation_id) VALUES ('user-1', 'agent', ?, ?, 'hop_meta', ?, ?, 'sent', ?, ?, ?)`,
      )
      .bind(
        await keyDigest('order-1'),
        h.connectionId,
        await argsDigest({ text: 'go' }),
        UPSTREAM_URL,
        h.clock.at,
        h.clock.at + DAY,
        by === 'itself' ? INVOCATION : 'another-call',
      )
      .run();
    h.clock.at += MINUTE;
    await h.runJob(h.callId);
    expect(await h.db.prepare('SELECT state FROM call_keys').first()).toEqual({ state });
    const { error } = await h.call('hop_meta', { idempotencyKey: 'order-1' });
    if (by === 'itself') expect(error).toMatchObject({ outcome: 'unknown' });
    else expect(error).toMatchObject({ code: 'call_in_progress' });
    expect(h.sent).toHaveLength(0);
  });

  it.each(['the agent', 'the stop of every agent'])(
    'records a write whose runtime stopped when %s ends it',
    async (by) => {
      const h = await interrupted('hop_meta');
      h.clock.at += MINUTE;
      if (by === 'the agent') {
        expect(payload(await h.resultRaw(h.callId, { cancel: true })).error).toMatchObject({ outcome: 'unknown' });
      } else {
        expect((await h.api('POST', '/permissions/stop', h.manager)).status).toBe(200);
      }
      expect(await auditRows(h, 'gateway.tool.invoke')).toMatchObject([
        { outcome: 'error', detail: { outcomeUnknown: true, tool: 'hop_meta' } },
      ]);
    },
  );

  it('finds the interrupted write among interrupted reads when every agent is stopped', async () => {
    const h = await interrupted('hop_meta');
    await h.db
      .prepare(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 25)
         INSERT INTO jobs (id, owner, client_id, required_scope, kind, target, params, request_digest, origin, status,
           attempts, lease_id, lease_until, poll_interval_ms, created_at, updated_at, expires_at)
         SELECT '0-' || i, owner, client_id, required_scope, kind, target, '{"read":true}', request_digest, origin,
           'working', 1, 'other', lease_until, poll_interval_ms, created_at, updated_at, expires_at FROM jobs, n`,
      )
      .run();
    // The write comes after them all.
    await h.db.prepare('UPDATE jobs SET rowid = 1000 WHERE id = ?').bind(h.callId).run();
    h.clock.at += MINUTE;
    await h.api('POST', '/permissions/stop', h.manager);
    expect(await auditRows(h, 'gateway.tool.invoke')).toMatchObject([{ detail: { tool: 'hop_meta' } }]);
  });

  it('settles a cancelled write in the next run when this one could not', async () => {
    const lossy = losingDatabase();
    const h = await interrupted('hop_meta', {}, { wrapDb: lossy.wrap });
    await h.db.prepare('UPDATE jobs SET cancel_requested_at = ?').bind(h.clock.at).run();
    h.clock.at += MINUTE;
    lossy.next.sql = /lease_id = \?, lease_until = \?, attempts = attempts \+ 1/;
    await h.restart();
    expect(lossy.next.sql).toBeNull();
    expect(await auditRows(h, 'gateway.tool.invoke')).toEqual([]);
    await h.restart();
    expect(await auditRows(h, 'gateway.tool.invoke')).toMatchObject([{ detail: { outcomeUnknown: true } }]);
  });

  it('ends a write whose runtime stopped while it was being cancelled', async () => {
    const h = await interrupted('hop_meta');
    await h.db.prepare('UPDATE jobs SET cancel_requested_at = ?').bind(h.clock.at).run();
    h.clock.at += MINUTE;
    await h.restart();
    expect(await h.db.prepare('SELECT status FROM jobs').first()).toEqual({ status: 'cancelled' });
    expect(await auditRows(h, 'gateway.tool.invoke')).toMatchObject([{ detail: { outcomeUnknown: true } }]);
  });

  it('does not count the calls of a dead runtime against the owner', async () => {
    const h = await interrupted('echo', { background: true });
    await h.db
      .prepare(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${MAX_BACKGROUND_CALLS})
         INSERT INTO jobs (id, owner, client_id, required_scope, kind, target, params, request_digest, origin, status,
           attempts, lease_id, lease_until, poll_interval_ms, created_at, updated_at, expires_at)
         SELECT 'dead-' || i, owner, client_id, required_scope, kind, target, '{}', request_digest, origin, 'working',
           1, 'other', lease_until, poll_interval_ms, created_at, updated_at, expires_at FROM jobs, n`,
      )
      .run();
    h.clock.at += MINUTE;
    const before = (await jobs(h)) ?? 0;
    expect(await h.call('hop_meta', { background: true })).toMatchObject({ status: 'running' });
    expect(await jobs(h)).toBe(before + 1);
  });

  it('keeps the runtime alive while the call starts again', async () => {
    let started: () => void = () => undefined;
    const h = await interrupted('hop_meta');
    h.starting.current = new Promise<void>((resolve) => {
      started = resolve;
    });
    h.clock.at += MINUTE;
    await h.resultRaw(h.callId);
    let idle = false;
    const all = Promise.all(h.work).then(() => {
      idle = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(idle).toBe(false);
    started();
    await all;
  });

  it('says of an interrupted read it cannot make in time that it may be made again', async () => {
    const h = await interrupted('echo');
    h.clock.at += 16 * MINUTE;
    await h.runJob(h.callId);
    const { error } = payload(await h.resultRaw(h.callId));
    expect(error).toMatchObject({ code: 'unavailable', retryable: true });
    expect(JSON.stringify(error)).not.toContain('Nothing was sent');
    expect(h.sent).toHaveLength(0);
  });

  it('does not send a call nobody started in time', async () => {
    const h = await interrupted('echo');
    h.clock.at += 16 * MINUTE;
    await h.runJob(h.callId);
    expect(payload(await h.resultRaw(h.callId)).error).toMatchObject({ code: 'unavailable', retryable: true });
    expect(h.sent).toHaveLength(0);
  });
});

describe('a call at the moment it is handed over', () => {
  it('is sent once when the answer to storing it is lost, whoever looks at it later', async () => {
    const lossy = losingDatabase();
    const h = await setup({}, {}, { wrapDb: lossy.wrap });
    lossy.next.sql = /INSERT INTO jobs/;
    expect(text(await h.callRaw())).toBe('meta');
    expect(lossy.next.sql).toBeNull();
    expect(h.sent).toHaveLength(1);
    const { id } = (await h.db.prepare('SELECT id FROM jobs').first<{ id: string }>()) ?? { id: '' };
    h.clock.at += MINUTE;
    expect((await h.api('GET', `/jobs/${id}`, h.manager)).json.job).toMatchObject({ status: 'cancelled' });
    await Promise.all(h.work);
    expect(h.sent).toHaveLength(1);
  });

  it('is not started by its owner looking at it', async () => {
    const starts: string[] = [];
    const h = await setup({}, { callBackground: idlePlace(starts) });
    const { callId } = await h.call();
    h.clock.at += MINUTE;
    expect((await h.api('GET', `/jobs/${callId}`, h.manager)).status).toBe(200);
    expect(starts).toEqual([callId]);
  });

  it('keeps its handle when the database fails while the agent waits', async () => {
    const lossy = losingDatabase();
    const h = await setup({}, {}, { wrapDb: lossy.wrap });
    h.hold();
    lossy.next.sql = /^\s*SELECT \* FROM jobs WHERE id = \?/;
    const running = await h.call();
    expect(lossy.next.sql).toBeNull();
    expect(running).toMatchObject({ status: 'running', tool: 'hop_meta' });
    await h.release();
    expect(text(await h.resultRaw(running.callId))).toBe('meta');
    expect(h.sent).toHaveLength(1);
  });

  it('goes on when it started although the place did not say so', async () => {
    const runs: Promise<void>[] = [];
    let run: (jobId: string) => Promise<void> = async () => undefined;
    const h = await setup(
      {},
      {
        callBackground: {
          ...idlePlace(),
          start: async (jobId) => {
            runs.push(run(jobId));
            await vi.waitFor(() => expect(h.sent).toHaveLength(1));
            throw new Error('the answer of the object was lost');
          },
        },
      },
    );
    run = h.runJob;
    h.hold();
    const running = await h.call();
    expect(running).toMatchObject({ status: 'running' });
    await h.release();
    await Promise.all(runs);
    expect(text(await h.resultRaw(running.callId))).toBe('meta');
    expect(h.sent).toHaveLength(1);
  });

  it('is found again under its key by an agent that left before it had the callId', async () => {
    const h = await setup({}, { sleep: async () => undefined });
    h.hold();
    for (const tool of ['echo', 'hop_meta']) {
      const first = await h.call(tool, { idempotencyKey: tool });
      expect(await h.call(tool, { idempotencyKey: tool })).toMatchObject({ status: 'running', callId: first.callId });
      expect((await h.call(tool, { idempotencyKey: `${tool}-2` })).callId).not.toBe(first.callId);
    }
    // Without a key it is another call: a write may be meant twice, a read may look for what changed since.
    expect((await h.call('echo')).callId).not.toBe((await h.call('echo')).callId);
    expect((await h.call()).callId).not.toBe((await h.call()).callId);
    await h.release();
    expect(h.sent).toHaveLength(8);
  });

  it('is made anew when a read is repeated after its cancellation', async () => {
    const h = await setup();
    h.hold();
    const first = await h.call('echo', { idempotencyKey: 'look' });
    await h.db.prepare('UPDATE jobs SET cancel_requested_at = 1 WHERE id = ?').bind(first.callId).run();
    const again = await h.call('echo', { idempotencyKey: 'look' });
    expect(again).toMatchObject({ status: 'running' });
    expect(again.callId).not.toBe(first.callId);
    await h.release();
  });

  it('is made when a running one cannot be looked for', async () => {
    const lossy = losingDatabase();
    const h = await setup({}, {}, { wrapDb: lossy.wrap });
    lossy.next.sql = /\$\.key/;
    expect(text(await h.callRaw('echo', { idempotencyKey: 'look' }))).toBe('go');
    expect(lossy.next.sql).toBeNull();
  });

  it('keeps its handle when nobody can tell whether it started', async () => {
    const lossy = losingDatabase();
    const place = {
      ...idlePlace(),
      start: async () => {
        lossy.next.sql = /attempts = 0/;
        throw new Error('no answer');
      },
    };
    const h = await setup({}, { callBackground: place }, { wrapDb: lossy.wrap });
    expect(await h.call()).toMatchObject({ status: 'running', tool: 'hop_meta' });
    expect(h.sent).toHaveLength(0);
  });

  it('is cancelled at once when it never started', async () => {
    const h = await setup({}, { callBackground: idlePlace(), callBackgroundWaitMs: 2_000 });
    const { callId } = await h.call('hop_meta', { background: true });
    const before = Date.now();
    const { error } = payload(await h.resultRaw(callId, { cancel: true }));
    expect(error).toMatchObject({ code: 'cancelled', message: 'The call was cancelled' });
    expect(Date.now() - before).toBeLessThan(1_000);
  });
});

describe('the upstream of a long call', () => {
  it('may break the stream again and again, and is asked for the rest', async () => {
    const SSE = { status: 200, headers: { 'content-type': 'text/event-stream' } };
    let requestId: unknown;
    let resumes = 0;
    const h = await setup(
      {},
      { callBackgroundWaitMs: 5_000 },
      {
        intercept: async (request) => {
          if (request.method === 'POST') {
            const body = await request.clone().text();
            if (!body.includes('"method":"tools/call"')) return undefined;
            requestId = (JSON.parse(body) as { id: unknown }).id;
            return new Response('id: call-0\nretry: 1\ndata: \n\n', SSE);
          }
          if (!request.headers.get('last-event-id')?.startsWith('call-')) return undefined;
          resumes += 1;
          if (resumes < 8) return new Response(`id: call-${resumes}\nretry: 1\ndata: \n\n`, SSE);
          const answer = { jsonrpc: '2.0', id: requestId, result: { content: [{ type: 'text', text: 'at last' }] } };
          return new Response(`id: call-end\ndata: ${JSON.stringify(answer)}\n\n`, SSE);
        },
      },
    );
    expect(text(await h.callRaw())).toBe('at last');
    expect(resumes).toBe(8);
    expect(h.sent).toHaveLength(1);
  });

  it('may answer more than is kept, for as long as the agent waits', async () => {
    const h = await setup({}, { callBackgroundWaitMs: 4_000 });
    h.tools.current = [
      ...h.tools.current,
      { name: 'big', description: 'Large', inputSchema: OBJECT, annotations: { readOnlyHint: true } },
    ];
    await h.api('POST', `/connections/${h.connectionId}/refresh`, h.manager);
    const large = { arguments: { bytes: 1_200_000 } };
    expect(text(await h.callRaw('big', large))).toHaveLength(1_200_000);
    expect(await jobs(h)).toBe(1);
    // Collected later, it says that the call ran.
    const { id } = (await h.db.prepare('SELECT id FROM jobs').first<{ id: string }>()) ?? { id: '' };
    expect(payload(await h.resultRaw(id)).error.code).toBe('result_too_large');
  });
});

describe('what a call in the background may do', () => {
  it('gives a repeat under the same idempotency key the running call', async () => {
    const h = await setup({}, { sleep: async () => undefined });
    h.hold();
    const first = await h.call('hop_meta', { idempotencyKey: 'order-1' });
    expect(await h.call('hop_meta', { idempotencyKey: 'order-1' })).toMatchObject({
      status: 'running',
      callId: first.callId,
    });
    await h.release();
    expect(text(await h.callRaw('hop_meta', { idempotencyKey: 'order-1' }))).toBe('meta');
    expect(h.sent).toHaveLength(1);
  });

  it('is checked again before it is sent', async () => {
    const starts: string[] = [];
    const h = await setup(
      {},
      {
        callBackground: {
          start: async (jobId) => void starts.push(jobId),
          watch: async (_id, { seen }) => ({ ended: true, seen }),
          cancel: async () => undefined,
        },
      },
    );
    const { callId } = await h.call();
    const rule = { level: 'tool', target: `${h.connectionId}/hop_meta`, action: 'invoke', effect: 'deny' };
    expect((await h.api('POST', '/policies', h.manager, rule)).status).toBe(201);
    await h.runJob(callId);
    expect(payload(await h.resultRaw(callId)).error.code).toBe('policy_denied');
    expect(h.sent).toHaveLength(0);
  });

  it('stays in the request when too many run already, or when the background cannot be reached', async () => {
    const h = await setup();
    await h.callRaw('echo', { background: true });
    await h.db
      .prepare(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${MAX_BACKGROUND_CALLS})
         INSERT INTO jobs (id, owner, client_id, required_scope, kind, target, params, request_digest, origin, status,
           attempts, lease_id, lease_until, poll_interval_ms, created_at, updated_at, expires_at)
         SELECT 'full-' || i, owner, client_id, required_scope, kind, target, params, request_digest, origin, 'working',
           1, 'other', ?, poll_interval_ms, created_at, updated_at, expires_at FROM jobs, n`,
      )
      .bind(h.clock.at + MINUTE)
      .run();
    const before = await jobs(h);
    expect(text(await h.callRaw('hop_meta', { background: true }))).toBe('meta');
    expect(await jobs(h)).toBe(before);

    const broken = await setup(
      {},
      {
        callBackground: {
          start: () => Promise.reject(new Error('no such object')),
          watch: async (_id, { seen }) => ({ ended: false, seen }),
          cancel: async () => undefined,
        },
      },
    );
    expect(text(await broken.callRaw())).toBe('meta');
    expect(broken.sent).toHaveLength(1);
  });

  it('is off with its switch: no tool, no option, no job', async () => {
    const h = await setup({ GATEWAY_BACKGROUND_CALLS_ENABLED: 'false' });
    const { tools } = await h.agent.listTools();
    expect(tools.map(({ name }) => name)).not.toContain('mcp_get_call_result');
    expect(JSON.stringify(tools.find(({ name }) => name === 'mcp_call_tool')?.inputSchema)).not.toContain('background');
    expect(text(await h.callRaw())).toBe('meta');
    expect(await jobs(h)).toBe(0);
  });

  it('keeps within the queries one Worker invocation may make', async () => {
    let counter: ReturnType<typeof countingDatabase>['counter'] | undefined;
    const h = await setup(
      {},
      {},
      {
        wrapDb: (db) => {
          const counting = countingDatabase(db);
          counter = counting.counter;
          return counting.db;
        },
      },
    );
    if (!counter) throw new Error('the database was not wrapped');
    counter.calls = 0;
    h.hold();
    const { callId } = await h.call('hop_meta', { idempotencyKey: 'k-1' });
    // The request and the attempt together; on Workers each has the allowance to itself.
    await h.release();
    expect(counter.calls).toBeLessThan(FREE_D1_QUERIES_PER_INVOCATION);
    counter.calls = 0;
    await h.resultRaw(callId);
    expect(counter.calls).toBeLessThan(15);
  });
});

describe('an approved call', () => {
  it('gets the time of a long call too', async () => {
    const h = await setup({}, {}, {}, true);
    const held = await h.call();
    expect(held).toMatchObject({ status: 'approval_required' });
    const decided = await h.api('POST', `/approvals/${held.approvalId}/decision`, h.manager, { decision: 'approved' });
    expect(decided.json.approval).toMatchObject({ status: 'consumed', continuation: { status: 'success' } });
    expect(await countRows(h, "SELECT COUNT(*) AS n FROM jobs WHERE kind = 'approved_call'")).toBe(1);
    expect(text(await h.callRaw('hop_meta', { approvalId: held.approvalId }))).toBe('meta');
    expect(h.sent).toHaveLength(1);
  });

  it('needs no job when only the agent can send it', async () => {
    const h = await setup({}, {}, {}, true);
    const held = await h.call();
    await onlyAgentSends(h);
    await h.api('POST', `/approvals/${held.approvalId}/decision`, h.manager, { decision: 'approved' });
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM jobs')).toBe(0);
  });
});
