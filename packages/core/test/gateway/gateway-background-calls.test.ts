import { afterEach, describe, expect, it, vi } from 'vitest';
import { sqlAuditSink } from '../../src/audit/audit.js';
import { parseConfig } from '../../src/config.js';
import { createGatewayModule, type GatewayModuleOptions } from '../../src/modules/gateway/index.js';
import { BACKGROUND_CALL_TIMEOUT_MS, MAX_BACKGROUND_CALLS } from '../../src/modules/gateway/limits.js';
import { modern } from '../tasks/modern-request.js';
import {
  auditRows,
  countingDatabase,
  countRows,
  createGatewayHarness,
  defaultTools,
  FREE_D1_QUERIES_PER_INVOCATION,
  KEYRING,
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
  const intercept = async (request: Request): Promise<undefined> => {
    if (request.method !== 'POST' || !(await request.clone().text()).includes('"method":"tools/call"')) return;
    sent.push(request);
    await gate.wait;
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
    createGatewayModule({ fetch: outbound, resolver: stubResolver, now: () => clock.at }).runJob(
      {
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
        db: h.db,
        audit: sqlAuditSink(h.db),
        authenticate: async () => new Response(null, { status: 401 }),
      },
      jobId,
    );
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
  async function interrupted(tool: string) {
    const starts: string[] = [];
    const h = await setup(
      {},
      {
        callBackground: {
          start: async (jobId) => void starts.push(jobId),
          watch: async (_id, { waitMs, seen }) => {
            await new Promise((resolve) => setTimeout(resolve, waitMs));
            return { ended: false, seen };
          },
          cancel: async () => undefined,
        },
      },
    );
    const { callId } = await h.call(tool);
    expect(starts).toEqual([callId]);
    await h.db
      .prepare("UPDATE jobs SET attempts = 1, lease_id = 'gone', lease_until = ? WHERE id = ?")
      .bind(h.clock.at, callId)
      .run();
    return { ...h, callId, starts };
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

  it('does not send a call nobody started in time', async () => {
    const h = await interrupted('echo');
    h.clock.at += 16 * MINUTE;
    await h.runJob(h.callId);
    expect(payload(await h.resultRaw(h.callId)).error).toMatchObject({ code: 'unavailable', retryable: true });
    expect(h.sent).toHaveLength(0);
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
});
