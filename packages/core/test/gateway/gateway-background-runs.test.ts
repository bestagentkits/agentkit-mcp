import { afterEach, describe, expect, it, vi } from 'vitest';
import { RUN_ATTEMPT_QUERIES, RUN_STEP_QUERIES } from '../../src/modules/gateway/background-runs.js';
import { MAX_BACKGROUND_CALLS } from '../../src/modules/gateway/limits.js';
import { WORKERS_FREE_RUN_BUDGET } from '../../src/modules/gateway/run-budget.js';
import { MAX_RESUME_STATE_BYTES } from '../../src/modules/gateway/workflow-limits.js';
import { endRunsStatements, purgeWorkflowRuns } from '../../src/modules/gateway/workflow-store.js';
import { JOB_HEARTBEAT_MS } from '../../src/tasks/job-runner.js';
import {
  AGENT,
  idlePlace,
  interruptedDatabase,
  losingDatabase,
  MANAGE,
  MINUTE,
  setup as setupCalls,
} from './background-harness.js';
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
async function setup(
  steps: unknown[],
  options: Options[1] = {},
  extra: Options[2] = {},
  approval = false,
  env: Options[0] = {},
) {
  const h = await setupCalls(
    { GATEWAY_WORKFLOWS_ENABLED: 'true', PERMISSION_PRESET: 'review', ...env },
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
      .prepare('SELECT status, error_code, resume_state, attempt_live FROM gateway_workflow_runs WHERE id = ?')
      .bind(runId)
      .first<{ status: string; error_code: string | null; resume_state: string | null; attempt_live: number }>();
  return { ...h, workflowId: id, revision, runRaw, run, resume, result, history, row };
}

/** The statement that stores where a run stands. */
const CHECKPOINT = /SET next_entry = \?, resume_state/;
/** The statement that stores how a run ended. */
const ENDING = /SET status = \?, error_code/;
/** The statement that lets a blocked run go on. */
const RESUMING = /SET status = 'running', resume_expires_at/;
/** The statement that stores the end of a job. */
const SETTLING = /UPDATE jobs SET status = \?/;
const STARTING = /INSERT INTO gateway_workflow_runs/;

const runs = (h: Parameters<typeof countRows>[0], where = '1 = 1') =>
  countRows(h, `SELECT COUNT(*) AS n FROM gateway_workflow_runs WHERE ${where}`);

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
    const { json } = await h.api(
      'GET',
      `/jobs/${running.callId}`,
      await h.token(`${AGENT} ${MANAGE}`, 'user-1', 'agent'),
    );
    expect(json.job).toMatchObject({ kind: 'workflow_run', status: 'working', connectionId: null });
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
      attempt_live: 0,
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
    drive(h, callId).catch(() => undefined);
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
      expect((await h.row(runId))?.attempt_live).toBe(0);
    }
    // Whatever a step may cost at most, a plain one costs half of it.
    expect(spent).toHaveLength(7);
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
    expect(before.steps.map((step: Payload) => step.stepId)).toEqual(['one', 'two', 'three']);
    // The first attempt was only slow: what it stores now changes nothing, and it goes no further.
    h.gate.open();
    await dead;
    expect(h.sent).toHaveLength(4);
    expect(await h.history(runId)).toEqual(before);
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
    const before = await h.history(runId);
    h.gate.open();
    await dead;
    expect(h.sent).toHaveLength(2);
    expect(await h.history(runId)).toEqual(before);
    expect(before.run).toMatchObject({ status: 'failed', errorCode: 'interrupted' });
    expect(before.steps[1]).toMatchObject({ status: 'failed', outcomeUnknown: true });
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

  it('loses nothing to a failed query before its first step', async () => {
    const lossy = losingDatabase();
    const h = await setup([write('one'), write('two')], { callBackground: idlePlace() }, { wrapDb: lossy.wrap });
    const { callId } = await h.run();
    for (const sql of [/resume_state, next_entry/, /SET attempt = \?/, /FROM gateway_workflow_run_steps/]) {
      lossy.next.sql = sql;
      expect(await h.runJob(callId)).toEqual({ again: true });
      expect(lossy.next.sql).toBeNull();
      expect(h.sent).toHaveLength(0);
    }
    await drive(h, callId);
    expect(await h.result(callId)).toMatchObject({ status: 'completed' });
    expect(h.sent).toHaveLength(2);
  });

  it('still knows about an interrupted write after a failed query', async () => {
    const lossy = losingDatabase();
    const h = await setup([write('one')], { callBackground: idlePlace() }, { wrapDb: lossy.wrap });
    h.gate.at = 1;
    const { callId } = await h.run();
    await runUntilHeld(h, callId);
    lossy.next.sql = /FROM gateway_workflow_run_steps/;
    expect(await h.runJob(callId, { takeover: true })).toEqual({ again: true });
    await drive(h, callId);
    expect(await h.result(callId)).toMatchObject({ errorCode: 'interrupted', outcomeUnknown: true });
    expect(h.sent).toHaveLength(1);
    h.gate.open();
  });

  it('ends when it was interrupted again and again', async () => {
    const h = await setup([read('one')], { callBackground: idlePlace() });
    const { callId, runId } = await h.run();
    await h.db.prepare('UPDATE jobs SET attempts = 40 WHERE id = ?').bind(callId).run();
    await h.runJob(callId);
    expect((await h.result(callId)).error.code).toBe('outcome_unknown');
    expect(await h.row(runId)).toMatchObject({ status: 'failed', error_code: 'internal_error', resume_state: null });
    expect(h.sent).toHaveLength(0);
  });

  it('repeats nothing when an attempt that seemed gone gets further while the next one takes over', async () => {
    const cut = interruptedDatabase();
    const h = await setup([read('one'), write('two')], { callBackground: idlePlace() }, { wrapDb: cut.wrap }, false, {
      SCHEDULED_RUN_BUDGET: 'paid',
    });
    h.hold();
    const { callId, runId } = await h.run();
    const slow = h.runJob(callId);
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    // Between what the next attempt reads of the run and taking it, the first one goes on to the write.
    cut.next.sql = /SET attempt = \?/;
    cut.next.run = async () => {
      const answerFirst = h.gate.open;
      h.hold();
      answerFirst();
      await vi.waitFor(() => expect(h.sent).toHaveLength(2));
    };
    expect(await h.runJob(callId, { takeover: true })).toEqual({ again: true });
    expect(h.sent).toHaveLength(2);
    await h.runJob(callId, { takeover: true });
    expect(await h.result(callId)).toMatchObject({ errorCode: 'interrupted', failedStep: 'two', outcomeUnknown: true });
    const before = await h.history(runId);
    h.gate.open();
    await slow;
    expect(await h.history(runId)).toEqual(before);
    expect(h.sent).toHaveLength(2);
  });

  it.each(
    [
      { what: 'its checkpoint', sql: CHECKPOINT },
      { what: 'how it ended', sql: ENDING },
      { what: 'its answer', sql: SETTLING },
    ].flatMap((one) => [
      { ...one, early: false, times: 1 },
      { ...one, early: true, times: 1 },
      ...(one.sql === CHECKPOINT ? [] : [{ ...one, early: true, times: 2 }]),
    ]),
  )('goes on when the database does not store $what (early: $early, times: $times)', async ({ sql, early, times }) => {
    const lossy = losingDatabase();
    const h = await setup([write('one'), write('two')], { callBackground: idlePlace() }, { wrapDb: lossy.wrap });
    const { callId, runId } = await h.run();
    Object.assign(lossy.next, { sql, early, times });
    await drive(h, callId);
    expect(lossy.next.sql).toBeNull();
    const done = await h.result(callId);
    expect(done).toMatchObject({ status: 'completed' });
    expect(statuses(done)).toEqual({ one: 'completed', two: 'completed' });
    expect((await h.row(runId))?.status).toBe('completed');
    expect(h.sent).toHaveLength(2);
  });

  it.each([false, true])('leaves the run alone once another runner has its job (failing: %s)', async (failing) => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const lossy = losingDatabase();
    const h = await setup([read('one')], { callBackground: idlePlace() }, { wrapDb: lossy.wrap });
    const { callId, runId } = await h.run();
    h.hold();
    const attempt = h.runJob(callId);
    await vi.waitFor(() => expect(h.sent).toHaveLength(1));
    await h.db.prepare("UPDATE jobs SET lease_id = 'another' WHERE id = ?").bind(callId).run();
    if (failing) Object.assign(lossy.next, { sql: CHECKPOINT, times: 2 });
    await vi.advanceTimersByTimeAsync(JOB_HEARTBEAT_MS);
    h.gate.open();
    expect(await attempt).toEqual({ again: false });
    expect(await h.row(runId)).toMatchObject({ status: 'running', attempt_live: 1 });
  });

  it('keeps what is known of its steps when its end could not be stored', async () => {
    const lossy = losingDatabase();
    const failing = async (request: Request) =>
      request.method === 'POST' && (await request.clone().text()).includes('"name":"echo"')
        ? new Response(null, { status: 500 })
        : undefined;
    const h = await setup(
      [{ parallel: [write('one'), read('two')] }],
      { callBackground: idlePlace() },
      {
        wrapDb: lossy.wrap,
        intercept: failing,
      },
    );
    const { callId, runId } = await h.run();
    Object.assign(lossy.next, { sql: ENDING, early: true, times: 3 });
    expect(await h.runJob(callId)).toEqual({ again: true });
    await drive(h, callId);
    const done = await h.result(callId);
    expect(done).toMatchObject({ status: 'failed', failedStep: 'two', outcomeUnknown: false });
    expect(done.errorCode).not.toBe('interrupted');
    expect(Object.keys(done.outputs)).toEqual(['one']);
    expect(statuses(done)).toEqual({ one: 'completed', two: 'failed' });
    expect((await h.history(runId)).steps[0]).toMatchObject({ status: 'completed', outcomeUnknown: false });
    expect(h.sent).toHaveLength(2);
  });

  it('says that a write it could not record may have happened', async () => {
    const lossy = losingDatabase();
    const h = await setup([write('one'), write('two')], { callBackground: idlePlace() }, { wrapDb: lossy.wrap });
    const { callId, runId } = await h.run();
    Object.assign(lossy.next, { sql: CHECKPOINT, times: 2 });
    await drive(h, callId);
    expect((await h.history(runId)).run).toMatchObject({
      status: 'failed',
      errorCode: 'internal_error',
      failedStep: 'one',
      outcomeUnknown: true,
    });
    expect((await h.result(callId)).error).toMatchObject({ code: 'outcome_unknown' });
    expect(h.sent).toHaveLength(1);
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

  it('ends it when the cancellation comes while it pauses', async () => {
    const cut = interruptedDatabase();
    const h = await setup([read('one'), read('two')], { callBackground: idlePlace() }, { wrapDb: cut.wrap });
    const { callId, runId } = await h.run();
    cut.next.sql = CHECKPOINT;
    cut.next.run = () => h.result(callId, { cancel: true });
    expect(await h.runJob(callId)).toEqual({ again: false });
    expect((await h.result(callId)).error.code).toBe('cancelled');
    expect(await h.row(runId)).toMatchObject({ status: 'failed', error_code: 'cancelled', resume_state: null });
    expect(h.sent).toHaveLength(1);
  });

  it.each(['a new run', 'a resumed run'])('starts nothing when it comes while %s is handed over', async (which) => {
    const cut = interruptedDatabase();
    const starts: string[] = [];
    const h = await setup([write('one')], { callBackground: idlePlace(starts) }, { wrapDb: cut.wrap }, true);
    const blocked = which === 'a new run' ? null : await blockedRun(h);
    starts.length = 0;
    cut.next.sql = blocked ? RESUMING : STARTING;
    cut.next.run = () => h.api('POST', '/permissions/stop', h.manager, {});
    const refused = blocked ? await h.resume(blocked.runId, blocked.approvalId) : await h.run();
    expect(cut.next.sql).toBeNull();
    expect(refused.error.code).toBe('cancelled');
    expect(starts).toEqual([]);
    expect(await runs(h, "status = 'running'")).toBe(0);
    if (!blocked) return;
    // It still waits for its approval, and goes on once agents may work again.
    expect((await h.api('POST', '/permissions/resume', h.manager, {})).status).toBe(200);
    const resumed = await h.resume(blocked.runId, blocked.approvalId);
    await drive(h, resumed.callId);
    expect(await h.result(resumed.callId)).toMatchObject({ status: 'completed' });
    expect(h.sent).toHaveLength(1);
  });

  it('ends the run also when the end of its job was not confirmed', async () => {
    const lossy = losingDatabase();
    const h = await setup([read('one'), read('two')], { callBackground: idlePlace() }, { wrapDb: lossy.wrap });
    const { callId, runId } = await h.run();
    await h.db.prepare('UPDATE jobs SET attempts = 40 WHERE id = ?').bind(callId).run();
    lossy.next.sql = SETTLING;
    await h.runJob(callId);
    expect(lossy.next.sql).toBeNull();
    expect(await h.row(runId)).toMatchObject({ status: 'failed', error_code: 'internal_error', resume_state: null });
  });

  it('ends any number of runs with as many statements as they need', async () => {
    const h = await setup([read('one')]);
    const many = Array.from({ length: 95 }, (_, at) => ({ owner: 'user-1', id: `run-${at}` }));
    expect(endRunsStatements(h.db, many, 1)).toHaveLength(6);
    await h.db.batch(endRunsStatements(h.db, many, 1));
  });

  it('ends more waiting runs than it records one by one', async () => {
    const h = await setup([write('gate')], { callBackground: idlePlace() }, {}, true);
    for (let made = 0; made < 7; made++) await h.run();
    expect((await h.api('POST', '/permissions/stop', h.manager, {})).status).toBe(200);
    expect(await countRows(h, "SELECT COUNT(*) AS n FROM gateway_workflow_runs WHERE error_code = 'cancelled'")).toBe(
      7,
    );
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

  it('finds the run after its client signed in again', async () => {
    const h = await setup([write('one')]);
    const signIn = async (grant_id: string) => h.mcp(await h.token(AGENT, 'user-1', 'agent', { grant_id }));
    const [before, after] = [await signIn('one'), await signIn('two')];
    h.hold();
    await h.run({ idempotencyKey: 'k' }, before);
    const waiting = await h.run({ idempotencyKey: 'k' }, after);
    expect(waiting).toMatchObject({ status: 'running', workflow: 'job' });
    expect(waiting.callId).toBeUndefined();
    await h.release();
    expect(await h.run({ idempotencyKey: 'k' }, after)).toMatchObject({ status: 'completed' });
    await Promise.all([before, after].map((client) => h.run({ idempotencyKey: 'both' }, client)));
    await h.release();
    expect(h.sent).toHaveLength(2);
    expect(await runs(h)).toBe(2);
  });

  it('starts anew after a run that was cancelled before it started', async () => {
    const h = await setup([write('one')], { callBackground: idlePlace() });
    const { callId } = await h.run({ idempotencyKey: 'k' });
    expect((await h.result(callId, { cancel: true })).error.code).toBe('cancelled');
    const again = await h.run({ idempotencyKey: 'k' });
    expect(again.callId).not.toBe(callId);
    await drive(h, again.callId);
    expect(await h.run({ idempotencyKey: 'k' })).toMatchObject({ status: 'completed' });
    expect(h.sent).toHaveLength(1);
  });

  it('finds the run also when a new one could not start', async () => {
    const h = await setup([write('one')]);
    const first = await h.run({ idempotencyKey: 'k' });
    await Promise.all(h.work);
    const off = await h.api('PATCH', `/connections/${h.connectionId}`, h.manager, { enabled: false });
    expect(off.status).toBe(200);
    expect(await h.run({ idempotencyKey: 'k' })).toMatchObject({ runId: first.runId, status: 'completed' });
    expect((await h.run({ idempotencyKey: 'other' })).status).not.toBe('completed');
    await h.api('POST', '/permissions/stop', h.manager, {});
    expect(await h.run({ idempotencyKey: 'k' })).toMatchObject({ runId: first.runId, status: 'completed' });
    expect(h.sent).toHaveLength(1);
  });

  it('starts the run anew when storing it was not confirmed', async () => {
    const lossy = losingDatabase();
    const h = await setup([write('one')], { callBackground: idlePlace() }, { wrapDb: lossy.wrap });
    lossy.next.sql = STARTING;
    expect((await h.run({ idempotencyKey: 'k' })).error.code).toBe('internal_error');
    expect(await runs(h)).toBe(0);
    const { callId } = await h.run({ idempotencyKey: 'k' });
    await drive(h, callId);
    expect(await h.run({ idempotencyKey: 'k' })).toMatchObject({ status: 'completed' });
    expect(h.sent).toHaveLength(1);
    expect(await runs(h)).toBe(1);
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

/** A run of one step that needs an approval, which a person gave. */
async function blockedRun(h: Awaited<ReturnType<typeof setup>>, more: Record<string, unknown> = {}) {
  const { callId } = await h.run(more);
  await drive(h, callId);
  const blocked = await h.result(callId);
  expect(blocked.status).toBe('blocked');
  await onlyAgentSends(h);
  await h.api('POST', `/approvals/${blocked.approvalId}/decision`, h.manager, { decision: 'approved' });
  return blocked as { runId: string; approvalId: string };
}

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
    // A client whose request got lost asks again, and gets the same run.
    expect(await h.resume(blocked.runId, blocked.approvalId)).toMatchObject({ callId: resumed.callId });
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

  it('is not driven any more by an attempt from before the approval', async () => {
    const h = await setup(
      [read('one'), write('two'), write('three', { independent: true, arguments: { text: 'free' } })],
      { callBackground: idlePlace() },
      {},
      true,
    );
    const rule = { level: 'tool', target: `${h.connectionId}/progress`, action: 'invoke', effect: 'allow' };
    expect((await h.api('POST', '/policies', h.manager, rule)).status).toBe(201);
    h.gate.at = 1;
    const { callId, runId } = await h.run({ idempotencyKey: 'k' });
    const { dead } = await runUntilHeld(h, callId);
    await h.runJob(callId, { takeover: true });
    await drive(h, callId);
    const blocked = await h.result(callId);
    expect(blocked).toMatchObject({ status: 'blocked', blockedStep: 'two' });
    await onlyAgentSends(h);
    await h.api('POST', `/approvals/${blocked.approvalId}/decision`, h.manager, { decision: 'approved' });
    const resumed = await h.resume(runId, blocked.approvalId);
    const release = h.gate.open;
    h.hold();
    const sent = h.sent.length;
    const going = h.runJob(resumed.callId);
    await vi.waitFor(() => expect(h.sent).toHaveLength(sent + 1));
    const during = await h.db.prepare('SELECT * FROM gateway_workflow_runs WHERE id = ?').bind(runId).first();
    // Both first attempts of their jobs: only the job tells them apart.
    release();
    await dead;
    expect(await h.db.prepare('SELECT * FROM gateway_workflow_runs WHERE id = ?').bind(runId).first()).toEqual(during);
    expect(h.sent).toHaveLength(sent + 1);
    expect(await h.runJob(callId, { takeover: true })).toEqual({ again: false });
    h.gate.open();
    await going;
    // The key leads to the run as it is now.
    const after = await h.run({ idempotencyKey: 'k' });
    expect(after.callId ?? resumed.callId).toBe(resumed.callId);
    await drive(h, resumed.callId).catch(() => undefined);
    expect((await h.run({ idempotencyKey: 'k' })).runId).toBe(runId);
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

  it('does not repeat a write sent without the approval that had expired', async () => {
    const h = await setup([write('one')], { callBackground: idlePlace() }, {}, true);
    const { runId, approvalId } = await blockedRun(h);
    h.clock.at += 61 * MINUTE;
    const rule = { level: 'tool', target: `${h.connectionId}/hop_meta`, action: 'invoke', effect: 'allow' };
    expect((await h.api('POST', '/policies', h.manager, rule)).status).toBe(201);
    const { callId } = await h.resume(runId, approvalId);
    h.gate.at = 1;
    await runUntilHeld(h, callId);
    await h.runJob(callId, { takeover: true });
    expect(await h.result(callId)).toMatchObject({ errorCode: 'interrupted', outcomeUnknown: true });
    expect(h.sent).toHaveLength(1);
    h.gate.open();
  });

  it('does not know how a write went whose approval an earlier attempt used just before', async () => {
    const cut = interruptedDatabase();
    const h = await setup([write('one')], { callBackground: idlePlace() }, { wrapDb: cut.wrap }, true);
    const { runId, approvalId } = await blockedRun(h);
    const { callId } = await h.resume(runId, approvalId);
    cut.next.sql = /SET status = 'consumed'/;
    cut.next.run = () =>
      h.db.prepare("UPDATE approvals SET status = 'consumed', consumed_at = 1 WHERE id = ?").bind(approvalId).run();
    await drive(h, callId);
    expect(cut.next.sql).toBeNull();
    expect(await h.result(callId)).toMatchObject({ status: 'failed', errorCode: 'interrupted', outcomeUnknown: true });
    expect(h.sent).toHaveLength(0);
  });

  it('can be resumed again when the first time was not confirmed', async () => {
    const lossy = losingDatabase();
    const h = await setup([write('one')], { callBackground: idlePlace() }, { wrapDb: lossy.wrap }, true);
    const { runId, approvalId } = await blockedRun(h);
    lossy.next.sql = RESUMING;
    expect((await h.resume(runId, approvalId)).error.code).toBe('internal_error');
    expect(await h.row(runId)).toMatchObject({ status: 'blocked' });
    const { callId } = await h.resume(runId, approvalId);
    await drive(h, callId);
    expect(await h.result(callId)).toMatchObject({ status: 'completed' });
    expect(h.sent).toHaveLength(1);
  });

  it.each([
    { stored: true, times: 1 },
    { stored: false, times: 1 },
    { stored: true, times: 3 },
    { stored: false, times: 3 },
  ])('asks for nothing any more once it failed (stored: $stored, times: $times)', async ({ stored, times }) => {
    const lossy = losingDatabase();
    const h = await setup(
      [write('gate'), read('free', { independent: true })],
      { callBackground: idlePlace() },
      {
        wrapDb: lossy.wrap,
        intercept: async (request) =>
          request.method === 'POST' && (await request.clone().text()).includes('"method":"tools/call"')
            ? new Response(null, { status: 500 })
            : undefined,
      },
      true,
    );
    const { callId, runId } = await h.run();
    Object.assign(lossy.next, { sql: ENDING, early: !stored, times });
    await drive(h, callId);
    expect(lossy.next.sql).toBeNull();
    expect(await h.result(callId)).toMatchObject({ status: 'failed', failedStep: 'free' });
    expect((await h.row(runId))?.status).toBe('failed');
    const open = `SELECT COUNT(*) AS n FROM approvals WHERE status = 'pending' AND expires_at > ${h.clock.at}`;
    expect(await countRows(h, open)).toBe(0);
    // An end that was stored three times without an answer is not known to have been.
    expect(await auditRows(h, 'gateway.workflow.run')).toHaveLength(stored && times > 1 ? 0 : 1);
  });

  it('can be resumed again when its job was taken back unconfirmed', async () => {
    const lossy = losingDatabase();
    const place = idlePlace();
    let broken = false;
    const start = async (jobId: string) => {
      if (!broken) return place.start(jobId);
      lossy.next.sql = /Cancelled before it started/;
      throw new Error('no object');
    };
    const h = await setup([write('one')], { callBackground: { ...place, start } }, { wrapDb: lossy.wrap }, true);
    const { runId, approvalId } = await blockedRun(h);
    broken = true;
    expect(await h.resume(runId, approvalId)).toMatchObject({ status: 'completed' });
    expect(lossy.next.sql).toBeNull();
    expect(h.sent).toHaveLength(1);
  });

  it('gives the answer it got in the request that resumed it', async () => {
    const place = idlePlace();
    let broken = false;
    const start = async (jobId: string) => {
      if (broken) throw new Error('no object');
      await place.start(jobId);
    };
    const h = await setup([write('one')], { callBackground: { ...place, start } }, {}, true);
    const { runId, approvalId } = await blockedRun(h, { idempotencyKey: 'k' });
    broken = true;
    expect(await h.resume(runId, approvalId)).toMatchObject({ status: 'completed' });
    expect((await h.resume(runId, approvalId)).error.code).toBe('run_not_blocked');
    const again = await h.run({ idempotencyKey: 'k' });
    expect(again).toMatchObject({ runId, status: 'completed' });
    expect(statuses(again)).toEqual({ one: 'completed' });
    expect(h.sent).toHaveLength(1);
  });

  it('asks for no approval any more once it ended', async () => {
    const h = await setup([write('one')], { callBackground: idlePlace() }, {}, true);
    const { runId, approvalId } = await blockedRun(h, { idempotencyKey: 'k' });
    h.clock.at += 25 * 60 * MINUTE;
    expect((await h.resume(runId, approvalId)).error.code).toBe('resume_expired');
    expect((await h.resume(runId, approvalId)).error).toMatchObject({ code: 'run_not_blocked' });
  });
});
