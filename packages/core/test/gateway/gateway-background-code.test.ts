import { afterEach, describe, expect, it, vi } from 'vitest';
import { CODE_ATTEMPT_QUERIES } from '../../src/modules/gateway/background-code.js';
import { CODE_CALL_QUERIES } from '../../src/modules/gateway/code-mode-broker.js';
import { MAX_BACKGROUND_CALLS, MAX_BACKGROUND_CODE_MS } from '../../src/modules/gateway/limits.js';
import { requestBudget } from '../../src/modules/gateway/upstream-ops.js';
import { modern } from '../tasks/modern-request.js';
import { AGENT, idlePlace, losingDatabase, MANAGE, MINUTE, setup as setupCalls } from './background-harness.js';
import { auditRows, countingDatabase, countRows, type Payload, payload } from './gateway-harness.js';

type Options = Parameters<typeof setupCalls>;

const ON = {
  GATEWAY_CODE_MODE_ENABLED: 'true',
  GATEWAY_FUNCTIONS_ENABLED: 'true',
  SCHEDULED_RUN_BUDGET: 'paid',
  PERMISSION_PRESET: 'automatic',
};
const LONG = 5 * MINUTE;

const write = (text: string) => `await tools.upstream.hop_meta({ text: '${text}' });`;
const read = (text: string) => `await tools.upstream.echo({ text: '${text}' });`;

const DEFINITION = {
  name: 'job',
  description: 'A long job',
  inputSchema: { type: 'object', properties: {} },
  outputSchema: { type: 'object', properties: { said: { type: 'string' } } },
  tools: [
    { server: 'upstream', tool: 'hop_meta' },
    { server: 'upstream', tool: 'echo' },
  ],
  timeoutMs: LONG,
};

async function setup(env: Options[0] = {}, options: Options[1] = {}, extra: Options[2] = {}, approval = false) {
  const h = await setupCalls({ ...ON, ...env }, options, extra, approval);
  gateways.push(h);
  const tool = async (name: string, args: Record<string, unknown>, client = h.agent) =>
    payload(await client.callTool({ name, arguments: args }));
  const run = (code: string, more: Record<string, unknown> = {}, client = h.agent) =>
    tool('mcp_run_code', { code, timeoutMs: LONG, ...more }, client);
  const callFunction = (more: Record<string, unknown> = {}) => tool('mcp_call_function', { name: 'job', ...more });
  const result = async (callId: string, more: Record<string, unknown> = {}) => payload(await h.resultRaw(callId, more));
  /** Save a version of the function `job`, which runs at once. */
  const save = async (body: string) => {
    const source = `async function main(input, tools) { ${body} }`;
    const saved = await tool('mcp_propose_function', { ...DEFINITION, source });
    expect(saved.status).toBe('active');
    return saved;
  };
  const jobs = () => countRows(h, 'SELECT COUNT(*) AS n FROM jobs');
  return { ...h, tool, run, callFunction, result, save, jobs };
}

/** Runs the job until its `at`-th call is held, and lets its runtime die there. */
async function cutOffAt(h: Awaited<ReturnType<typeof setup>>, callId: string, at: number) {
  h.gate.at = at;
  h.work.push(h.runJob(callId).catch(() => undefined));
  await vi.waitFor(() => expect(h.sent).toHaveLength(at));
  h.abandon();
}

/** Every run ends with its test, one whose runtime died too: here it still holds a sandbox of this process. */
const gateways: Awaited<ReturnType<typeof setupCalls>>[] = [];
afterEach(async () => {
  for (const { gate, work } of gateways.splice(0)) {
    gate.open();
    gate.wait = null;
    await Promise.allSettled(work);
  }
});

describe('code that runs long', () => {
  it('goes on without its caller, who gets the answer later', async () => {
    const h = await setup();
    h.hold();
    const running = await h.run(`${read('one')} ${write('two')} return { done: true };`);
    expect(running).toMatchObject({ status: 'running', tool: 'mcp_run_code' });
    expect(running.message).toContain('Do not start it again');
    const both = await h.token(`${AGENT} ${MANAGE}`, 'user-1', 'agent');
    expect((await h.api('GET', `/jobs/${running.callId}`, both)).json.job).toMatchObject({
      kind: 'code_run',
      status: 'working',
      connectionId: null,
    });
    await h.release();
    const done = await h.result(running.callId);
    expect(done).toMatchObject({ result: { done: true }, usage: { calls: 2 } });
    expect(h.sent).toHaveLength(2);
    const [record] = await auditRows(h, 'gateway.code.run');
    expect(record).toMatchObject({ outcome: 'success', target: done.runId, detail: { background: 'true', calls: 2 } });
    const calls = await auditRows(h, 'gateway.tool.invoke');
    expect(calls.map(({ detail }) => [detail.codeRun, detail.background])).toEqual([
      [done.runId, 'true'],
      [done.runId, 'true'],
    ]);
  });

  it('answers at once when it ends while its caller waits', async () => {
    const h = await setup({}, { callBackgroundWaitMs: 5_000 });
    const done = await h.run(`${read('one')} return 7;`);
    expect(done).toMatchObject({ result: 7 });
    expect(done.callId).toBeUndefined();
    expect(await h.jobs()).toBe(1);
  });

  it('stays in its request when it asks for no more time than that has', async () => {
    const h = await setup();
    expect(await h.run('return 1;', { timeoutMs: 30_000 })).toMatchObject({ result: 1 });
    expect(await h.jobs()).toBe(0);
  });

  it('says how to get more time when a request was too short', async () => {
    const h = await setup();
    h.hold();
    const short = await h.run(read('one'), { timeoutMs: 200 });
    expect(short.error).toMatchObject({ code: 'timeout' });
    expect(short.error.remediation).toContain(`timeoutMs, up to ${MAX_BACKGROUND_CODE_MS}`);
    h.gate.open();
  });

  it('keeps the code sealed, and its answer for its client alone', async () => {
    const h = await setup();
    h.hold();
    const { callId } = await h.run(`${read('one')} return 'very private';`);
    await h.release();
    const row = await h.db.prepare('SELECT * FROM jobs WHERE id = ?').bind(callId).first();
    expect(JSON.stringify(row)).not.toContain('very private');
    const other = await h.mcp(await h.token(AGENT, 'user-1', 'other-agent'));
    expect(payload(await h.resultRaw(callId, {}, other)).error.code).toBe('not_found');
    expect(await h.result(callId)).toMatchObject({ result: 'very private' });
  });

  it('ends with the approval a call needs, as in a request', async () => {
    const h = await setup({ PERMISSION_PRESET: 'review' }, { callBackgroundWaitMs: 5_000 }, {}, true);
    const { error } = await h.run(`${read('one')} ${write('two')} ${write('three')}`);
    expect(error).toMatchObject({ code: 'approval_required', details: { tool: 'hop_meta', callIndex: 1 } });
    expect(h.sent).toHaveLength(1);
  });
});

describe('a long run that is cut off or stopped', () => {
  it('is never run again, and names the calls it had made', async () => {
    const h = await setup({}, { callBackground: idlePlace() });
    const { callId } = await h.run(`${read('one')} ${write('two')} ${write('three')}`);
    await cutOffAt(h, callId, 3);
    await h.runJob(callId, { takeover: true });
    expect(h.sent).toHaveLength(3);
    const { error } = await h.result(callId);
    expect(error).toMatchObject({ code: 'outcome_unknown', outcome: 'unknown', retryable: false });
    expect(error.calls).toHaveLength(2);
    expect(error.calls).toMatchObject([
      { tool: 'echo', effect: 'read', outcome: 'success' },
      { tool: 'hop_meta', outcome: 'success' },
    ]);
    const [record] = await auditRows(h, 'gateway.code.run');
    expect(record).toMatchObject({ outcome: 'error', target: error.runId, detail: { code: 'outcome_unknown' } });
  });

  it('stops when its caller cancels it, and says what it had done', async () => {
    const h = await setup();
    h.gate.at = 2;
    const { callId } = await h.run(`${write('one')} ${write('two')} ${write('three')}`);
    await vi.waitFor(() => expect(h.sent).toHaveLength(2));
    const { error } = await h.result(callId, { cancel: true });
    expect(error).toMatchObject({ code: 'cancelled', outcome: 'unknown' });
    expect(error.calls[0]).toMatchObject({ tool: 'hop_meta', outcome: 'success' });
    await h.release();
    expect(h.sent).toHaveLength(2);
    expect((await h.result(callId)).error.code).toBe('cancelled');
  });

  const AT_ONCE = `await Promise.all(['a', 'b', 'c'].map((text) => tools.upstream.hop_meta({ text })));`;

  it('says how many calls may have been on their way when it was cut off', async () => {
    const h = await setup({}, { callBackground: idlePlace() });
    const { callId } = await h.run(AT_ONCE);
    h.gate.at = 1;
    h.work.push(h.runJob(callId).catch(() => undefined));
    await vi.waitFor(() => expect(h.sent).toHaveLength(3));
    h.abandon();
    await h.runJob(callId, { takeover: true });
    const { error } = await h.result(callId);
    expect(error).toMatchObject({ code: 'outcome_unknown', calls: [] });
    expect(error.remediation).toContain('up to 4 more');
  });

  it('names the calls that were on their way when it was cancelled', async () => {
    const h = await setup();
    h.gate.at = 1;
    const { callId } = await h.run(`${read('first')} ${AT_ONCE}`);
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    h.gate.at = 2;
    h.gate.open();
    await vi.waitFor(() => expect(h.sent).toHaveLength(4));
    await h.result(callId, { cancel: true });
    await h.release();
    const { error } = await h.result(callId);
    expect(error.calls.map((call: Payload) => call.outcome).sort()).toEqual([
      'success',
      'unknown',
      'unknown',
      'unknown',
    ]);
    expect(error.calls.find((call: Payload) => call.outcome === 'success').code).toBeNull();
    expect(error.remediation).not.toContain('more');
  });

  it('says that nothing was sent when it was cancelled while it waited for a sandbox', async () => {
    const h = await setup();
    h.hold();
    await h.run(read('one'));
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    const second = await h.run(write('two'), { idempotencyKey: 'k' });
    await h.result(second.callId, { cancel: true });
    await vi.waitFor(async () => {
      const [record] = await auditRows(h, 'gateway.code.run');
      expect(record).toMatchObject({ outcome: 'denied', detail: { reason: 'cancelled', calls: 0 } });
    });
    expect((await h.result(second.callId)).error).toMatchObject({
      code: 'cancelled',
      remediation: 'Nothing was sent.',
    });
    await h.release();
    expect(h.sent).toHaveLength(1);
    // Its key is free: the repeat is the run.
    const again = await h.run(write('two'), { idempotencyKey: 'k' });
    expect(again.callId).not.toBe(second.callId);
    await h.release();
    expect(h.sent).toHaveLength(2);
  }, 15_000);

  it('tells an MCP Tasks client what it had done', async () => {
    const h = await setup({ MCP_TASKS_ENABLED: 'true' }, { callBackground: idlePlace() });
    const token = await h.token(AGENT, 'user-1', 'agent');
    const start = async () =>
      (
        await modern(h.fetchApp, token, 'tools/call', {
          name: 'mcp_run_code',
          arguments: { code: `${write('one')} ${write('two')}`, timeoutMs: LONG },
        })
      ).body.result.taskId as string;
    const got = async (taskId: string) => (await modern(h.fetchApp, token, 'tasks/get', { taskId })).body.result;
    const cut = await start();
    await cutOffAt(h, cut, 2);
    await h.runJob(cut, { takeover: true });
    const failed = await got(cut);
    expect(failed).toMatchObject({
      status: 'failed',
      error: { data: { reason: 'outcome_unknown', calls: [{ tool: 'hop_meta', outcome: 'success' }] } },
    });
    expect(failed.error.message).toContain('may have taken effect');
    const stopped = await start();
    await h.result(stopped, { cancel: true });
    expect(await got(stopped)).toMatchObject({
      status: 'cancelled',
      statusMessage: 'The run was cancelled before it started. Nothing ran.',
    });
  });

  it('tells an MCP Tasks client that cancelled it which calls it had made', async () => {
    const h = await setup({ MCP_TASKS_ENABLED: 'true' });
    h.gate.at = 2;
    const { callId } = await h.run(`${write('one')} ${write('two')}`);
    await vi.waitFor(() => expect(h.sent).toHaveLength(2));
    const token = await h.token(AGENT, 'user-1', 'agent');
    await modern(h.fetchApp, token, 'tasks/cancel', { taskId: callId });
    await h.release();
    const { status, statusMessage } = (await modern(h.fetchApp, token, 'tasks/get', { taskId: callId })).body.result;
    expect(status).toBe('cancelled');
    expect(statusMessage).toMatch(/Calls: hop_meta \(success\), hop_meta \(unknown\)\.$/);
  });

  it('says that nothing ran when it was cancelled before it started', async () => {
    const h = await setup({}, { callBackground: idlePlace() });
    const { callId } = await h.run(write('one'));
    const { error } = await h.result(callId, { cancel: true });
    expect(error).toMatchObject({ code: 'cancelled', remediation: 'Nothing ran.' });
    await h.runJob(callId);
    expect(h.sent).toHaveLength(0);
  });

  it("ends with the owner's stop", async () => {
    const h = await setup();
    h.gate.at = 2;
    const { callId } = await h.run(`${write('one')} ${write('two')} ${write('three')}`);
    await vi.waitFor(() => expect(h.sent).toHaveLength(2));
    expect((await h.api('POST', '/permissions/stop', h.manager)).status).toBe(200);
    await h.release();
    expect(h.sent).toHaveLength(2);
    expect((await h.result(callId)).error.code).toBe('cancelled');
  });

  it("records a run whose runtime had died before the owner's stop", async () => {
    const h = await setup({}, { callBackground: idlePlace() });
    const { callId } = await h.run(`${write('one')} ${write('two')}`);
    await h.db
      .prepare('UPDATE jobs SET attempts = 1, lease_id = ?, lease_until = ? WHERE id = ?')
      .bind('gone', h.clock.at - 1, callId)
      .run();
    expect((await h.api('POST', '/permissions/stop', h.manager)).status).toBe(200);
    expect(await auditRows(h, 'gateway.code.run')).toMatchObject([{ detail: { code: 'outcome_unknown' } }]);
    expect((await h.result(callId)).error).toMatchObject({ code: 'cancelled', outcome: 'unknown', calls: [] });
  });
});

describe('a long run that is started again', () => {
  it('is found by its idempotencyKey, running or ended', async () => {
    const h = await setup();
    h.hold();
    const code = `${write('one')} return 1;`;
    const first = await h.run(code, { idempotencyKey: 'k' });
    expect(await h.run(code, { idempotencyKey: 'k' })).toMatchObject({ status: 'running', callId: first.callId });
    await h.release();
    expect(await h.run(code, { idempotencyKey: 'k' })).toMatchObject({ result: 1 });
    expect(h.sent).toHaveLength(1);
    expect((await h.run('return 2;', { idempotencyKey: 'k' })).error.code).toBe('idempotency_conflict');
    expect((await h.callFunction({ idempotencyKey: 'k' })).error.code).toBe('idempotency_conflict');
  });

  it('runs once when the same key comes in twice at once', async () => {
    const h = await setup({}, { callBackgroundWaitMs: 5_000 });
    const code = `${write('one')} return 1;`;
    const both = await Promise.all([h.run(code, { idempotencyKey: 'k' }), h.run(code, { idempotencyKey: 'k' })]);
    expect(both).toMatchObject([{ result: 1 }, { result: 1 }]);
    expect(h.sent).toHaveLength(1);
  });

  it('is found by its key after its client signed in again', async () => {
    const h = await setup();
    const signIn = async (grant_id: string) => h.mcp(await h.token(AGENT, 'user-1', 'agent', { grant_id }));
    const [before, after] = [await signIn('one'), await signIn('two')];
    const code = `${write('one')} return 1;`;
    h.hold();
    const first = await h.run(code, { idempotencyKey: 'k' }, before);
    const waiting = await h.run(code, { idempotencyKey: 'k' }, after);
    expect(waiting).toMatchObject({ status: 'running', tool: 'mcp_run_code' });
    // Only the sign-in that made the call can use its callId.
    expect(waiting.callId).toBeUndefined();
    expect(waiting.message).toContain('same idempotencyKey');
    expect(payload(await h.resultRaw(first.callId, {}, after)).error.code).toBe('not_found');
    await h.release();
    expect(await h.run(code, { idempotencyKey: 'k' }, after)).toMatchObject({ result: 1 });
    expect((await h.run('return 2;', { idempotencyKey: 'k' }, after)).error.code).toBe('idempotency_conflict');
    expect(h.sent).toHaveLength(1);
    await Promise.all([before, after].map((client) => h.run(code, { idempotencyKey: 'both' }, client)));
    await h.release();
    expect(h.sent).toHaveLength(2);
    // Another client has keys of its own.
    const other = await h.mcp(await h.token(AGENT, 'user-1', 'another-agent'));
    await h.run('return 3;', { idempotencyKey: 'k' }, other);
    await Promise.all(h.work);
    expect(await h.run('return 3;', { idempotencyKey: 'k' }, other)).toMatchObject({ result: 3 });
  });

  it('starts anew under the same key when nothing had run', async () => {
    const h = await setup({}, { callBackground: idlePlace() });
    const code = `${write('one')} return 1;`;
    const late = await h.run(code, { idempotencyKey: 'k' });
    h.clock.at += 16 * MINUTE;
    await h.runJob(late.callId);
    expect((await h.result(late.callId)).error).toMatchObject({ code: 'unavailable', retryable: true });
    const cancelled = await h.run(code, { idempotencyKey: 'k' });
    expect(cancelled.callId).not.toBe(late.callId);
    await h.result(cancelled.callId, { cancel: true });
    const last = await h.run(code, { idempotencyKey: 'k' });
    expect(last.callId).not.toBe(cancelled.callId);
    await h.runJob(last.callId);
    expect(await h.run(code, { idempotencyKey: 'k' })).toMatchObject({ result: 1 });
    expect(h.sent).toHaveLength(1);
  });

  it('is not offered a key that would protect nothing', async () => {
    const h = await setup({ GATEWAY_BACKGROUND_CALLS_ENABLED: 'false' });
    const { tools } = await h.agent.listTools();
    for (const name of ['mcp_run_code', 'mcp_call_function']) {
      const tool = tools.find((entry) => entry.name === name) as Payload;
      expect(Object.keys(tool.inputSchema.properties)).not.toContain('idempotencyKey');
      const args = name === 'mcp_run_code' ? { code: 'return 1;' } : { name: 'job' };
      const refused = await h.agent.callTool({ name, arguments: { ...args, idempotencyKey: 'k' } });
      expect(refused.isError).toBe(true);
    }
  });
});

describe('where there is no room in the background', () => {
  it('runs nothing instead of cutting the run off in its request', async () => {
    const h = await setup();
    h.hold();
    for (let made = 0; made < MAX_BACKGROUND_CALLS; made++) await h.callRaw('hop_meta', { background: true });
    const sent = h.sent.length;
    const { error } = await h.run(write('one'));
    expect(error).toMatchObject({ code: 'unavailable', retryable: true });
    expect(error.remediation).toContain('Nothing ran');
    await h.release();
    expect(h.sent).toHaveLength(sent);
  }, 60_000);

  it('runs nothing when the run could not be stored', async () => {
    const lossy = losingDatabase();
    const h = await setup({}, { callBackgroundWaitMs: 5_000 }, { wrapDb: lossy.wrap });
    lossy.next.sql = /INSERT INTO jobs/;
    expect((await h.run(write('one'), { idempotencyKey: 'k' })).error.code).toBe('unavailable');
    expect(h.sent).toHaveLength(0);
    // The key is free again.
    expect(await h.run('return 1;', { idempotencyKey: 'k' })).toMatchObject({ result: 1 });
  });

  it('asks for no more time than a request has on Workers Free', async () => {
    const h = await setup({ SCHEDULED_RUN_BUDGET: 'free' }, { callBackground: idlePlace() });
    const { tools } = await h.agent.listTools();
    const tool = tools.find(({ name }) => name === 'mcp_run_code') as Payload;
    expect(tool.inputSchema.properties.timeoutMs.description).toContain('up to 30000');
    expect((await h.agent.callTool({ name: 'mcp_run_code', arguments: { code: '1', timeoutMs: LONG } })).isError).toBe(
      true,
    );
    expect(tool.description).not.toContain('mcp_get_call_result');
  });

  it('takes turns with another long run of its owner in the same process', async () => {
    const h = await setup();
    h.hold();
    const first = await h.run(`${read('one')} return 1;`);
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    const second = await h.run(`${read('two')} return 2;`);
    // A short one does not wait for either.
    expect(await h.run('return 3;', { timeoutMs: 1_000 })).toMatchObject({ result: 3 });
    expect(h.sent).toHaveLength(1);
    await h.release();
    expect(await h.result(first.callId)).toMatchObject({ result: 1 });
    expect(await h.result(second.callId)).toMatchObject({ result: 2 });
  }, 15_000);
});

describe('a function that runs long', () => {
  it('goes on without its caller', async () => {
    const h = await setup();
    await h.save("await tools.call('upstream', 'hop_meta', { text: 'a' }); return { said: 'done' };");
    h.hold();
    const running = await h.callFunction();
    expect(running).toMatchObject({ status: 'running', tool: 'mcp_call_function', function: 'job' });
    await h.release();
    expect(await h.result(running.callId)).toMatchObject({
      status: 'completed',
      function: 'job',
      version: 1,
      output: { said: 'done' },
      calls: [{ tool: 'hop_meta', status: 'ok' }],
    });
    const [record] = await auditRows(h, 'gateway.function.call');
    expect(record).toMatchObject({ outcome: 'success', detail: { background: 'true', version: 1 } });
  });

  it('runs the version it was called with, unless that was withdrawn', async () => {
    const h = await setup({}, { callBackground: idlePlace() });
    await h.save("return { said: 'first' };");
    const one = await h.callFunction();
    await h.save("return { said: 'second' };");
    const two = await h.callFunction();
    await h.runJob(one.callId);
    expect(await h.result(one.callId)).toMatchObject({ version: 1, output: { said: 'first' } });
    expect((await h.tool('mcp_rollback_function', { name: 'job' })).status).toBe('rolled_back');
    await h.runJob(two.callId);
    expect((await h.result(two.callId)).error.code).toBe('version_not_found');
  });

  it('goes on after an approval without sending again what it had done', async () => {
    const h = await setup({ PERMISSION_PRESET: 'review' }, { callBackgroundWaitMs: 5_000 }, {}, true);
    const source = `async function main(input, tools) {
      await tools.call('upstream', 'echo', { text: 'a' });
      const r = await tools.call('upstream', 'hop_meta', { text: 'b' });
      return { said: r.ok ? 'done' : r.error.code };
    }`;
    const saved = await h.api('POST', '/functions', h.manager, { ...DEFINITION, source });
    const { functionId, version, digest } = saved.json.version;
    const reviewer = await h.token(MANAGE, 'user-1', 'console-review');
    const path = `/functions/${functionId}/versions/${version}/approve`;
    expect((await h.api('POST', path, reviewer, { digest })).status).toBe(200);
    const held = await h.callFunction();
    expect(held).toMatchObject({ status: 'approval_required' });
    expect(held.message).toContain('a new idempotencyKey');
    const [approval] = held.approvals as { approvalId: string }[];
    const approved = await h.api('POST', `/approvals/${approval?.approvalId}/decision`, h.manager, {
      decision: 'approved',
    });
    expect(approved.status).toBe(200);
    const done = await h.callFunction({ approvals: [approval?.approvalId], continuation: held.continuation });
    expect(done).toMatchObject({ status: 'completed', output: { said: 'done' } });
    expect(done.calls.map((call: Payload) => call.status)).toEqual(['replayed', 'ok']);
    expect(h.sent).toHaveLength(2);
  });

  it('keeps its key when it was cancelled during a call that ended late', async () => {
    // The records of the call are stored later than the sandbox waits for the call to end.
    let slow = false;
    const wrapDb: NonNullable<NonNullable<Options[2]>['wrapDb']> = (inner) => ({
      prepare: (sql) => inner.prepare(sql),
      batch: async (statements) => {
        if (slow) await new Promise((resolve) => setTimeout(resolve, 1_600));
        return inner.batch(statements);
      },
    });
    const h = await setup({}, {}, { wrapDb });
    await h.save("await tools.call('upstream', 'hop_meta', { text: 'a' }); return { said: 'done' };");
    h.hold();
    const { callId } = await h.callFunction({ idempotencyKey: 'k' });
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    slow = true;
    await h.result(callId, { cancel: true });
    await h.release();
    slow = false;
    const { error } = await h.callFunction({ idempotencyKey: 'k' });
    expect(error).toMatchObject({ code: 'cancelled', outcome: 'unknown' });
    expect(h.sent).toHaveLength(1);
  }, 15_000);

  it('names its calls when it was cut off', async () => {
    const h = await setup({}, { callBackground: idlePlace() });
    const call = "await tools.call('upstream', 'hop_meta', { text: 'a' });";
    await h.save(`${call} ${call} return {};`);
    const { callId } = await h.callFunction();
    await cutOffAt(h, callId, 2);
    await h.runJob(callId, { takeover: true });
    const { error } = await h.result(callId);
    expect(error).toMatchObject({ code: 'outcome_unknown', calls: [{ tool: 'hop_meta', outcome: 'success' }] });
    expect(await auditRows(h, 'gateway.function.call')).toMatchObject([
      { outcome: 'error', detail: { code: 'outcome_unknown', name: 'job' } },
    ]);
  });
});

describe('the stream resumes of a long run', () => {
  it('are shared by its calls', async () => {
    const sharedResumes = { left: 3 };
    const call = () => requestBudget(1, { maxResumes: 2, sharedResumes }).wrap(async () => new Response());
    const resume = { headers: { 'last-event-id': '1' } };
    const [one, two] = [call(), call()];
    await one('https://upstream.example', resume);
    await one('https://upstream.example', resume);
    await two('https://upstream.example', resume);
    expect(sharedResumes.left).toBe(0);
    // Past that a resume is one of the requests the call itself may make.
    await two('https://upstream.example', resume);
    await expect(two('https://upstream.example', resume)).rejects.toThrow('budget');
  });
});

describe('the database queries of a long run', () => {
  it('stay within what its upkeep and its calls are counted with', async () => {
    const counters: { calls: number }[] = [];
    const queries = () => counters.reduce((sum, { calls }) => sum + calls, 0);
    const wrapDb: NonNullable<NonNullable<Options[2]>['wrapDb']> = (inner) => {
      const counting = countingDatabase(inner);
      counters.push(counting.counter);
      return counting.db;
    };
    const h = await setup({}, { callBackground: idlePlace() }, { wrapDb });
    const cost = async (code: string) => {
      const { callId } = await h.run(code);
      const before = queries();
      await h.runJob(callId);
      const spent = queries() - before;
      expect(await h.result(callId)).toMatchObject({ result: 1 });
      return spent;
    };
    const upkeep = await cost('return 1;');
    expect(upkeep).toBeGreaterThan(0);
    expect(upkeep).toBeLessThanOrEqual(CODE_ATTEMPT_QUERIES);
    const three = await cost(`${write('a')} ${write('b')} ${read('c')} return 1;`);
    expect(three - upkeep).toBeLessThanOrEqual(3 * CODE_CALL_QUERIES);
  });
});
