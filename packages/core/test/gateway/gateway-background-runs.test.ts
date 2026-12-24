import { afterEach, describe, expect, it, vi } from 'vitest';
import { RUN_ATTEMPT_QUERIES, RUN_STEP_QUERIES } from '../../src/modules/gateway/background-runs.js';
import { MAX_BACKGROUND_CALLS } from '../../src/modules/gateway/limits.js';
import { WORKERS_FREE_RUN_BUDGET } from '../../src/modules/gateway/run-budget.js';
import { MAX_RESUME_STATE_BYTES } from '../../src/modules/gateway/workflow-limits.js';
import { purgeWorkflowRuns } from '../../src/modules/gateway/workflow-store.js';
import { AGENT, idlePlace, MINUTE, setup as setupCalls } from './background-harness.js';
import { auditRows, countingDatabase, countRows, onlyAgentSends, type Payload, payload } from './gateway-harness.js';

type Options = Parameters<typeof setupCalls>;

const read = (id: string, more: Record<string, unknown> = {}) => ({
  id,
  server: 'upstream',
  tool: 'echo',
  arguments: { text: id },
  ...more,
});
const write = (id: string, more: Record<string, unknown> = {}) => read(id, { tool: 'hop_meta', ...more });

/** A gateway with one saved workflow of these steps, whose runs go on in the background. */
async function setup(steps: unknown[], options: Options[1] = {}, extra: Options[2] = {}, approval = false) {
  const h = await setupCalls(
    { GATEWAY_WORKFLOWS_ENABLED: 'true', PERMISSION_PRESET: 'review' },
    options,
    extra,
    approval,
  );
  const saved = await h.api('POST', '/workflows', h.manager, { name: 'job', steps });
  expect(saved.status).toBe(201);
  const { id, revision } = saved.json.workflow as { id: string; revision: number };
  const runRaw = (more: Record<string, unknown> = {}, client = h.agent) =>
    client.callTool({ name: 'mcp_run_workflow', arguments: { workflow: 'job', ...more } });
  const run = async (...args: Parameters<typeof runRaw>) => payload(await runRaw(...args));
  const resume = async (runId: string, approvalId: string) =>
    payload(await h.agent.callTool({ name: 'mcp_run_workflow', arguments: { runId, approvalId } }));
  const result = async (callId: string, more: Record<string, unknown> = {}) => payload(await h.resultRaw(callId, more));
  const history = async (runId: string) => (await h.api('GET', `/workflows/${id}/runs/${runId}`, h.manager)).json;
  const row = (runId: string) =>
    h.db
      .prepare('SELECT status, error_code, resume_state, attempt FROM gateway_workflow_runs WHERE id = ?')
      .bind(runId)
      .first<{ status: string; error_code: string | null; resume_state: string | null; attempt: number | null }>();
  return { ...h, workflowId: id, revision, runRaw, run, resume, result, history, row };
}

const statuses = (result: Payload) =>
  Object.fromEntries((result.steps as { id: string; status: string }[]).map((step) => [step.id, step.status]));

/** Runs the job as an object of its own would: attempt after attempt. */
async function drive(h: { runJob: (id: string) => Promise<{ again: boolean }> }, callId: string) {
  for (let attempts = 1; attempts < 50; attempts++) if (!(await h.runJob(callId)).again) return attempts;
  throw new Error('the run never ends');
}

/** Runs the job until the call that `gate.at` holds, which its runtime does not live to see answered. */
async function runUntilHeld(h: Awaited<ReturnType<typeof setup>>, callId: string) {
  const dead = drive(h, callId);
  await vi.waitFor(() => expect(h.sent).toHaveLength(h.gate.at ?? 1));
  h.abandon();
  return { dead };
}

afterEach(() => vi.useRealTimers());

describe('a workflow run that takes long', () => {
  it('answers at once when it ends while its caller waits', async () => {
    const h = await setup([read('one'), write('two')], { callBackgroundWaitMs: 5_000 });
    const done = await h.run();
    expect(done).toMatchObject({ workflow: 'job', status: 'completed' });
    expect(Object.keys(done.outputs)).toEqual(['one', 'two']);
    expect(done.callId).toBeUndefined();
  });

  it('goes on without its caller, who gets the whole answer later', async () => {
    const h = await setup([read('one'), write('two'), read('three')]);
    h.hold();
    const running = await h.run();
    expect(running).toMatchObject({ status: 'running', workflow: 'job' });
    expect(running.message).toContain('Do not start it again');
    expect((await h.history(running.runId)).run.status).toBe('running');
    h.clock.at += 25 * MINUTE;
    await h.release();
    const done = await h.result(running.callId);
    expect(done).toMatchObject({ runId: running.runId, status: 'completed' });
    expect(Object.keys(done.outputs)).toEqual(['one', 'two', 'three']);
    expect(h.sent).toHaveLength(3);
    expect(await h.row(running.runId)).toEqual({
      status: 'completed',
      error_code: null,
      resume_state: null,
      attempt: null,
    });
  });

  it('is only told to the client that started it', async () => {
    const h = await setup([read('one')]);
    h.hold();
    const { callId } = await h.run();
    const other = await h.mcp(await h.token(AGENT, 'user-1', 'other-agent'));
    expect(payload(await h.resultRaw(callId, {}, other)).error.code).toBe('not_found');
    await h.release();
  });

  it('keeps inputs and outputs sealed while it runs', async () => {
    const h = await setup([read('one', { arguments: { text: 'very private' } }), read('two')], {
      callBackground: idlePlace(),
    });
    h.gate.at = 2;
    const { callId, runId } = await h.run();
    void drive(h, callId);
    await vi.waitFor(() => expect(h.sent).toHaveLength(2));
    const { resume_state: state } = (await h.row(runId)) ?? {};
    expect(state).toBeTruthy();
    const job = await h.db.prepare('SELECT params FROM jobs WHERE id = ?').bind(callId).first<{ params: string }>();
    for (const stored of [state, job?.params]) {
      expect(stored).not.toContain('private');
      expect(stored).not.toContain('user-1');
    }
    await h.release();
  });

  it('works in as many attempts as the queries of a Workers Free invocation ask for', async () => {
    // Every runtime opens the database for itself.
    const counters: { calls: number }[] = [];
    const queries = () => counters.reduce((sum, { calls }) => sum + calls, 0);
    const steps = Array.from({ length: 7 }, (_, at) => (at % 2 ? write(`s${at}`) : read(`s${at}`)));
    const h = await setup(
      steps,
      { callBackground: idlePlace() },
      {
        wrapDb: (db) => {
          const counting = countingDatabase(db);
          counters.push(counting.counter);
          return counting.db;
        },
      },
    );
    const { callId, runId } = await h.run();
    const spent: { queries: number; steps: number }[] = [];
    for (let again = true; again; ) {
      const before = { queries: queries(), steps: h.sent.length };
      ({ again } = await h.runJob(callId));
      spent.push({ queries: queries() - before.queries, steps: h.sent.length - before.steps });
      expect((await h.row(runId))?.attempt).toBeNull();
    }
    expect(spent.length).toBeGreaterThan(2);
    for (const { queries: made, steps: did } of spent) {
      expect(did).toBeGreaterThan(0);
      expect(made).toBeLessThanOrEqual(WORKERS_FREE_RUN_BUDGET.queries);
      expect(made).toBeLessThanOrEqual(RUN_ATTEMPT_QUERIES + did * RUN_STEP_QUERIES);
    }
    const done = await h.result(callId);
    expect(done.status).toBe('completed');
    // What no later step reads is still part of the answer.
    expect(Object.keys(done.outputs)).toEqual(steps.map(({ id }) => id));
    expect(h.sent).toHaveLength(7);
  });

  it('starts no step that could outlast the attempt', async () => {
    const slow = { timeoutMs: 10 * MINUTE };
    const h = await setup([read('one', slow), read('two', slow)], { callBackground: idlePlace() });
    const { callId } = await h.run();
    h.hold();
    const base = Date.now();
    const first = h.runJob(callId);
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    const late = vi.spyOn(Date, 'now').mockImplementation(() => base + 4 * MINUTE);
    await h.release();
    expect(await first).toEqual({ again: true });
    expect(h.sent).toHaveLength(1);
    late.mockRestore();
    expect(await h.runJob(callId)).toEqual({ again: false });
    expect(await h.result(callId)).toMatchObject({ status: 'completed' });
  });

  it('ends at its deadline', async () => {
    const h = await setup([read('one'), read('two')], { callBackground: idlePlace() });
    const { callId } = await h.run();
    h.clock.at += 31 * MINUTE;
    await drive(h, callId);
    expect(await h.result(callId)).toMatchObject({ status: 'failed', errorCode: 'timeout', failedStep: 'one' });
    expect(h.sent).toHaveLength(0);
  });

  it('runs in the request when the background has no room for it', async () => {
    const h = await setup([read('one')]);
    h.hold();
    for (let made = 0; made < MAX_BACKGROUND_CALLS; made++) await h.call();
    const refused = await h.run({ idempotencyKey: 'k' });
    expect(refused.error).toMatchObject({ code: 'too_many_calls', retryable: true });
    const there = h.run();
    await vi.waitFor(() => expect(h.sent).toHaveLength(MAX_BACKGROUND_CALLS + 1));
    await h.release();
    expect(await there).toMatchObject({ status: 'completed' });
  });
});

describe('a workflow run whose runtime stopped', () => {
  it('goes on after the last finished step, and reads again what it was reading', async () => {
    const h = await setup(
      [write('one'), read('two'), write('three', { arguments: { text: { $ref: 'steps.two.content[0].text' } } })],
      {
        callBackground: idlePlace(),
      },
    );
    h.gate.at = 2;
    const { callId, runId } = await h.run();
    const { dead } = await runUntilHeld(h, callId);
    while ((await h.runJob(callId, { takeover: true })).again);
    const done = await h.result(callId);
    expect(done).toMatchObject({ status: 'completed', runId });
    expect(statuses(done)).toEqual({ one: 'completed', two: 'completed', three: 'completed' });
    // One write, the read twice, the other write.
    expect(h.sent).toHaveLength(4);
    const before = await h.history(runId);
    // The first attempt was only slow: what it stores now changes nothing, and it goes no further.
    h.gate.open();
    await dead;
    expect(h.sent).toHaveLength(4);
    expect((await h.history(runId)).run).toEqual(before.run);
    expect(await h.result(callId)).toEqual(done);
  });

  it('never repeats the write it was at, and says what is unknown', async () => {
    const h = await setup([read('one'), write('two'), write('three')], { callBackground: idlePlace() });
    h.gate.at = 2;
    const { callId, runId } = await h.run();
    const { dead } = await runUntilHeld(h, callId);
    expect(await h.runJob(callId, { takeover: true })).toEqual({ again: false });
    const stopped = await h.result(callId);
    expect(stopped).toMatchObject({
      status: 'failed',
      errorCode: 'interrupted',
      failedStep: 'two',
      outcomeUnknown: true,
    });
    expect(Object.keys(stopped.outputs)).toEqual(['one']);
    expect(statuses(stopped)).toEqual({ one: 'completed', two: 'failed' });
    h.gate.open();
    await dead;
    expect(h.sent).toHaveLength(2);
    expect((await h.history(runId)).run).toMatchObject({ status: 'failed', errorCode: 'interrupted' });
  });

  it('goes on when a condition had left the write out', async () => {
    const h = await setup(
      [
        read('one'),
        { parallel: [write('never', { when: { op: 'exists', ref: 'steps.one.structuredContent.no' } }), read('two')] },
      ],
      { callBackground: idlePlace() },
    );
    h.gate.at = 2;
    const { callId } = await h.run();
    await runUntilHeld(h, callId);
    await h.runJob(callId, { takeover: true });
    const done = await h.result(callId);
    expect(statuses(done)).toEqual({ one: 'completed', never: 'skipped', two: 'completed' });
    h.gate.open();
  });

  it('is taken up again by a process that starts later', async () => {
    const h = await setup([read('one'), read('two')], { callBackground: idlePlace() });
    h.gate.at = 2;
    const { callId } = await h.run();
    await runUntilHeld(h, callId);
    h.clock.at += 5 * MINUTE;
    await h.restart();
    expect(await h.result(callId)).toMatchObject({ status: 'completed' });
    h.gate.open();
  });

  it('still answers when it had ended before its answer was stored', async () => {
    const h = await setup([read('one'), write('two')], { callBackground: idlePlace() });
    const { callId, runId } = await h.run();
    await drive(h, callId);
    await h.db.prepare("UPDATE jobs SET status = 'working', result = NULL WHERE id = ?").bind(callId).run();
    await h.runJob(callId, { takeover: true });
    expect(await h.result(callId)).toMatchObject({
      runId,
      status: 'completed',
      steps: [{ id: 'one' }, { id: 'two' }],
      omittedOutputs: ['one', 'two'],
    });
    expect(h.sent).toHaveLength(2);
  });

  it('stops when its workflow changed meanwhile', async () => {
    const h = await setup([read('one'), read('two')], { callBackground: idlePlace() });
    const { callId } = await h.run();
    const changed = { name: 'job', steps: [write('one')], revision: h.revision };
    expect((await h.api('PUT', `/workflows/${h.workflowId}`, h.manager, changed)).status).toBe(200);
    await drive(h, callId);
    expect(await h.result(callId)).toMatchObject({ status: 'failed', errorCode: 'workflow_changed' });
    expect(h.sent).toHaveLength(0);
  });

  it('stays in its request when its inputs are too large to store', async () => {
    const big = 'x'.repeat(MAX_RESUME_STATE_BYTES / 2);
    const h = await setup([read('one')], { callBackground: idlePlace() });
    // Inputs over what is kept: the run stays in its request.
    const there = await h.run({ inputs: { a: big, b: big } });
    expect(there.status).toBe('completed');
    expect((await h.run({ inputs: { a: big, b: big }, idempotencyKey: 'k' })).error.code).toBe(
      'idempotency_unavailable',
    );
  });

  it('is left alone by the purge until well after its deadline', async () => {
    const h = await setup([read('one')], { callBackground: idlePlace() });
    const { runId } = await h.run();
    await purgeWorkflowRuns(h.db, h.clock.at + 50 * MINUTE);
    expect((await h.row(runId))?.status).toBe('running');
    await purgeWorkflowRuns(h.db, h.clock.at + 61 * MINUTE);
    expect(await h.row(runId)).toMatchObject({ status: 'failed', error_code: 'interrupted', resume_state: null });
  });
});

describe('stopping a workflow run in the background', () => {
  it('ends the step it is at when its agent asks', async () => {
    const h = await setup([read('one'), read('two')]);
    h.hold();
    const { callId, runId } = await h.run();
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    expect((await h.result(callId, { cancel: true })).error).toMatchObject({ code: 'cancelled' });
    await h.release();
    expect(h.sent).toHaveLength(1);
    expect(await h.row(runId)).toMatchObject({ status: 'failed', error_code: 'cancelled', resume_state: null });
  });

  it.each(['the agent', 'the stop of every agent'])('ends it between two attempts when %s says so', async (who) => {
    const steps = Array.from({ length: 6 }, (_, at) => read(`s${at}`));
    const h = await setup(steps, { callBackground: idlePlace() });
    const { callId, runId } = await h.run();
    expect(await h.runJob(callId)).toEqual({ again: true });
    const made = h.sent.length;
    if (who === 'the agent') expect((await h.result(callId, { cancel: true })).error.code).toBe('cancelled');
    else expect((await h.api('POST', '/permissions/stop', h.manager, {})).status).toBe(200);
    expect(await h.runJob(callId)).toEqual({ again: false });
    expect(h.sent).toHaveLength(made);
    expect(await h.row(runId)).toMatchObject({ status: 'failed', error_code: 'cancelled', resume_state: null });
    const audited = (await auditRows(h, 'gateway.workflow.run')).filter(({ detail }) => detail.runId === runId);
    expect(audited).toHaveLength(1);
    expect(audited[0]?.detail).toMatchObject({ status: 'failed', code: 'cancelled' });
  });

  it('starts none while the owner stopped every agent', async () => {
    const h = await setup([read('one')]);
    expect((await h.api('POST', '/permissions/stop', h.manager, {})).status).toBe(200);
    expect((await h.run()).error.code).toBe('stopped_by_owner');
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM jobs')).toBe(0);
  });
});

describe('the idempotencyKey of a workflow run', () => {
  it('finds the run again, running or done', async () => {
    const h = await setup([write('one')]);
    h.hold();
    const [first, second] = await Promise.all([h.run({ idempotencyKey: 'k' }), h.run({ idempotencyKey: 'k' })]);
    expect(second.callId).toBe(first.callId);
    expect((await h.run({ idempotencyKey: 'k', inputs: { a: 1 } })).error.code).toBe('idempotency_conflict');
    await h.release();
    expect(await h.run({ idempotencyKey: 'k' })).toMatchObject({ status: 'completed', runId: first.runId });
    expect(h.sent).toHaveLength(1);
    expect(await countRows(h, 'SELECT COUNT(*) AS n FROM gateway_workflow_runs')).toBe(1);
    expect((await h.run({ idempotencyKey: 'other', inputs: { a: 1 } })).runId).not.toBe(first.runId);
  });

  it('can be used again when nothing ran', async () => {
    let broken = true;
    const starts: string[] = [];
    const place = idlePlace(starts);
    const start = async (jobId: string) => {
      if (broken) throw new Error('no object');
      await place.start(jobId);
    };
    const h = await setup([write('one')], { callBackground: { ...place, start } });
    const refused = await h.run({ idempotencyKey: 'k' });
    expect(refused.error).toMatchObject({ code: 'unavailable', retryable: true });
    expect(await countRows(h, "SELECT COUNT(*) AS n FROM gateway_workflow_runs WHERE status = 'running'")).toBe(0);
    // Without a key the request carries the run itself.
    expect(await h.run()).toMatchObject({ status: 'completed' });
    broken = false;
    const { callId } = await h.run({ idempotencyKey: 'k' });
    expect(starts).toEqual([callId]);
    await drive(h, callId);
    expect(await h.result(callId)).toMatchObject({ status: 'completed' });
    expect(h.sent).toHaveLength(2);
  });
});

describe('a workflow run that waits for an approval', () => {
  it('says so to its caller, and goes on in the background once approved', async () => {
    const h = await setup([read('one'), write('two'), read('three')], {}, {}, true);
    h.hold();
    const running = await h.run();
    await h.release();
    const blocked = await h.result(running.callId);
    expect(blocked).toMatchObject({ status: 'blocked', blockedStep: 'two', runId: running.runId });
    await onlyAgentSends(h);
    await h.api('POST', `/approvals/${blocked.approvalId}/decision`, h.manager, { decision: 'approved' });
    h.hold();
    const resumed = await h.resume(blocked.runId, blocked.approvalId);
    expect(resumed).toMatchObject({ status: 'running', runId: running.runId });
    expect(resumed.callId).not.toBe(running.callId);
    expect((await h.resume(blocked.runId, blocked.approvalId)).error.code).toBe('run_not_blocked');
    await h.release();
    const done = await h.result(resumed.callId);
    expect(done).toMatchObject({ status: 'completed', omittedOutputs: ['one'] });
    expect(Object.keys(done.outputs)).toEqual(['two', 'three']);
    expect(h.sent).toHaveLength(3);
  });

  it('runs independent steps in later attempts, and waits then', async () => {
    const later = Array.from({ length: 5 }, (_, at) => read(`s${at}`, { independent: true }));
    const h = await setup([write('gate'), ...later, read('after')], { callBackground: idlePlace() }, {}, true);
    const { callId } = await h.run();
    expect(await drive(h, callId)).toBeGreaterThan(1);
    const blocked = await h.result(callId);
    expect(blocked).toMatchObject({ status: 'blocked', blockedStep: 'gate' });
    expect(statuses(blocked)).toEqual({
      gate: 'blocked',
      ...Object.fromEntries(later.map(({ id }) => [id, 'completed'])),
    });
    await onlyAgentSends(h);
    await h.api('POST', `/approvals/${blocked.approvalId}/decision`, h.manager, { decision: 'approved' });
    const resumed = await h.resume(blocked.runId, blocked.approvalId);
    await drive(h, resumed.callId);
    const done = await h.result(resumed.callId);
    expect(done.status).toBe('completed');
    expect(h.sent).toHaveLength(7);
  });

  it('withdraws what it asked for when it is cancelled between two attempts', async () => {
    const later = Array.from({ length: 5 }, (_, at) => read(`s${at}`, { independent: true }));
    const h = await setup([write('gate'), ...later], { callBackground: idlePlace() }, {}, true);
    const open = () =>
      countRows(h, `SELECT COUNT(*) AS n FROM approvals WHERE status = 'pending' AND expires_at > ${h.clock.at}`);
    const { callId, runId } = await h.run();
    expect(await h.runJob(callId)).toEqual({ again: true });
    expect(await open()).toBe(1);
    await h.result(callId, { cancel: true });
    expect(await open()).toBe(0);
    expect((await h.row(runId))?.status).toBe('failed');
  });

  it('does not repeat an approved write that was sent when its runtime stopped', async () => {
    const h = await setup([write('one')], { callBackground: idlePlace() }, {}, true);
    const { callId } = await h.run();
    await drive(h, callId);
    const blocked = await h.result(callId);
    await onlyAgentSends(h);
    await h.api('POST', `/approvals/${blocked.approvalId}/decision`, h.manager, { decision: 'approved' });
    const resumed = await h.resume(blocked.runId, blocked.approvalId);
    h.hold();
    void h.runJob(resumed.callId);
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    h.abandon();
    await h.runJob(resumed.callId, { takeover: true });
    expect(await h.result(resumed.callId)).toMatchObject({ errorCode: 'interrupted', outcomeUnknown: true });
    expect(h.sent).toHaveLength(1);
    h.gate.open();
  });
});
