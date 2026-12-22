import { describe, expect, it } from 'vitest';
import type { AttemptDispatch, AttemptRef, RunAccess, RunCommand, RunRequest, SyncSql } from '../src/index.js';
import { RunSnapshotSchema, SwarmEventSchema } from '../src/index.js';
import { openNodeSyncSql } from '../src/node-sqlite.js';
import { createFakeRuntime, exampleAssignment, exampleRun, type ScriptStep } from '../src/testing.js';

const START = 1_800_000_000_000;
const RUN_ID = 'swr_0123456789abcdef';
const OWNER: RunAccess = { as: 'owner', owner: 'owner-1' };
const CLIENT: RunAccess = { as: 'client', principal: exampleRun({ createdAt: START }).principal };
const DONE: ScriptStep = { do: 'finish', summary: 'Done' };
const HANG: ScriptStep = { do: 'hang' };

/** A command without its id, which each test call gets on its own. */
type NewCommand = RunCommand extends infer C ? (C extends RunCommand ? Omit<C, 'commandId'> : never) : never;

function setup(
  script: readonly ScriptStep[] | ((attempt: AttemptDispatch) => readonly ScriptStep[]),
  sql: SyncSql = openNodeSyncSql(),
) {
  const clock = { now: START };
  let ids = 0;
  const fake = createFakeRuntime({
    sql,
    script: typeof script === 'function' ? script : () => script,
    now: () => clock.now,
    newId: () => String(++ids),
  });
  const { runtime, executor, settle } = fake;
  let commands = 0;
  return {
    clock,
    runtime,
    executor,
    settle,
    async start(overrides: Partial<RunRequest> = {}) {
      const result = await runtime.submit(exampleRun({ createdAt: START, ...overrides }));
      await settle();
      return result;
    },
    async command(command: NewCommand, access = OWNER) {
      const result = await runtime.command(access, RUN_ID, { commandId: `c${++commands}`, ...command } as RunCommand);
      await settle();
      return result;
    },
    async run() {
      const result = await runtime.inspect(OWNER, RUN_ID);
      if (!result.ok) throw new Error(result.error.code);
      return RunSnapshotSchema.parse(result.run);
    },
    async events(after = 0) {
      const result = await runtime.events(OWNER, RUN_ID, { after, limit: 200 });
      if (!result.ok) throw new Error(result.error.code);
      return result.events.map((event) => SwarmEventSchema.parse(event));
    },
    async pass(ms: number) {
      clock.now += ms;
      await settle();
    },
    ref(index = 0): AttemptRef {
      const { attemptId, fence } = executor.dispatched[index] as AttemptDispatch;
      return { attemptId, fence };
    },
  };
}
const code = (result: { ok: true } | { ok: false; error: { code: string } }) => (result.ok ? 'ok' : result.error.code);

describe('submitting a run', () => {
  it('stores the run before it answers and works through it', async () => {
    const t = setup([{ do: 'model', worstMicros: 100, actualMicros: 40 }, DONE]);
    const result = await t.runtime.submit(exampleRun({ createdAt: START }));
    expect(result).toMatchObject({ ok: true, created: true, run: { runId: RUN_ID } });
    expect(t.executor.dispatched).toHaveLength(0);
    await t.settle();
    const run = await t.run();
    expect(run).toMatchObject({ state: 'completed', reason: null, spend: { actualMicros: 40, heldMicros: 0 } });
    expect(run.assignments[0]).toMatchObject({ state: 'succeeded', summary: 'Done', attempts: 1 });
  });

  it('answers a replay with the same run and does no work twice', async () => {
    const t = setup([{ do: 'model', worstMicros: 100, actualMicros: 40 }, DONE]);
    await t.start();
    expect(await t.start()).toMatchObject({ ok: true, created: false, run: { state: 'completed' } });
    expect(t.executor.sent).toHaveLength(1);
  });

  it('refuses the same run id with another request or another principal', async () => {
    const t = setup([DONE]);
    await t.start();
    expect(code(await t.start({ goal: 'Something else' }))).toBe('idempotency_conflict');
    const principal = { owner: 'owner-2', clientId: 'client-1', grantId: 'grant-1' };
    const other = await t.start({ principal });
    expect(code(other)).toBe('idempotency_conflict');
    expect(JSON.stringify(other)).not.toContain('owner-1');
  });

  it.each<[string, Partial<RunRequest>]>([
    ['a shell for research', { profile: 'research', assignments: [{ ...exampleAssignment('a'), target: null }] }],
    ['a dependency cycle', { assignments: [exampleAssignment('a', ['b']), exampleAssignment('b', ['a'])] }],
    ['an unknown dependency', { assignments: [exampleAssignment('a', ['z'])] }],
    ['a duplicate assignment', { assignments: [exampleAssignment('a'), exampleAssignment('a')] }],
    ['a run longer than the limit', { deadlineAt: START + 73 * 3_600_000, expiresAt: START + 99 * 3_600_000 }],
    ['fractional money', { budget: { capMicros: 0.5, priceVersion: 'p', approvalId: null } }],
    ['an extra field', { token: 'x' } as never],
  ])('refuses %s', async (_name, overrides) => {
    const t = setup([DONE]);
    expect(code(await t.start(overrides))).toBe('invalid_request');
  });
});

describe('reading a run', () => {
  it('lets a reader reconnect from its last event without a gap or a repeat', async () => {
    const t = setup([{ do: 'say', text: 'one' }, HANG, { do: 'say', text: 'two' }, DONE]);
    await t.start();
    const first = await t.events();
    t.executor.resume();
    const rest = await t.events(first.at(-1)?.seq);
    const all = [...first, ...rest];
    expect(all.map((event) => event.seq)).toEqual(all.map((_, index) => index + 1));
    expect(all.filter((event) => event.type === 'activity').map((event) => event.text)).toEqual(['one', 'two']);
    expect((await t.run()).lastSeq).toBe(all.length);
  });

  it('hides a run from another owner, client or grant', async () => {
    const t = setup([DONE]);
    await t.start();
    const principal = { owner: 'owner-1', clientId: 'client-1', grantId: 'grant-1' };
    const strangers: RunAccess[] = [
      { as: 'owner', owner: 'owner-2' },
      { as: 'client', principal: { ...principal, owner: 'owner-2' } },
      { as: 'client', principal: { ...principal, clientId: 'client-2' } },
      { as: 'client', principal: { ...principal, grantId: null } },
    ];
    for (const access of strangers) {
      expect(code(await t.runtime.inspect(access, RUN_ID))).toBe('not_found');
      expect(code(await t.runtime.events(access, RUN_ID, { after: 0, limit: 10 }))).toBe('not_found');
      expect(code(await t.runtime.command(access, RUN_ID, { commandId: 'x', kind: 'cancel' }))).toBe('not_found');
    }
    expect(code(await t.runtime.inspect(CLIENT, RUN_ID))).toBe('ok');
  });

  it('deletes an expired run and never lets its id start work again', async () => {
    const t = setup([{ do: 'say', text: 'private detail' }, DONE]);
    await t.start();
    await t.pass(86_400_000);
    expect(code(await t.runtime.inspect(OWNER, RUN_ID))).toBe('expired');
    expect(code(await t.start())).toBe('expired');
    expect(t.executor.dispatched).toHaveLength(1);
    expect(t.runtime.nextWakeAt()).toBeNull();
  });
});

describe('controls', () => {
  it('cancels at a safe point and keeps what was done', async () => {
    const t = setup((attempt) => (attempt.assignment.id === 'a' ? [DONE] : [HANG]));
    await t.start({ assignments: ['a', 'b', 'c'].map((id) => exampleAssignment(id)) });
    await t.command({ kind: 'cancel' });
    const run = await t.run();
    expect(run).toMatchObject({ state: 'cancelled', cancelRequested: true, reason: { code: 'cancelled' } });
    expect(run.assignments.map((a) => a.state)).toEqual(['succeeded', 'cancelled', 'cancelled']);
    expect(t.executor.dispatched).toHaveLength(2);
  });

  it('destroys an agent that ignores the stop', async () => {
    const t = setup([HANG]);
    t.executor.cooperative = false;
    await t.start();
    await t.command({ kind: 'cancel' });
    expect((await t.run()).state).toBe('active');
    expect(code(t.runtime.authorize(t.ref(), 'sandbox.exec'))).toBe('cancelled');
    await t.pass(10_000);
    expect((await t.run()).state).toBe('cancelled');
    expect(t.executor.terminated).toEqual([t.ref().attemptId]);
    expect(code(t.runtime.activity(t.ref(), 'late'))).toBe('stale_writer');
  });

  it('revokes at once, without waiting for the agent', async () => {
    const t = setup([HANG]);
    t.executor.cooperative = false;
    await t.start();
    await t.command({ kind: 'revoke' });
    expect(await t.run()).toMatchObject({ state: 'cancelled', reason: { code: 'access_revoked' } });
    expect(code(t.runtime.heartbeat(t.ref()))).toBe('stale_writer');
  });

  it('pauses and continues the same attempt', async () => {
    const t = setup([HANG, DONE]);
    await t.start();
    await t.command({ kind: 'pause' });
    expect((await t.run()).state).toBe('paused');
    await t.command({ kind: 'resume' });
    expect(t.executor.dispatched.map((d) => [d.attemptId, d.wake])).toEqual([
      [t.ref().attemptId, null],
      [t.ref().attemptId, 'resumed'],
    ]);
    t.executor.resume();
    expect((await t.run()).state).toBe('completed');
  });

  it('applies a repeated command once and refuses a changed one', async () => {
    const t = setup([HANG]);
    await t.start();
    const steer: RunCommand = { commandId: 's', kind: 'steer', assignmentId: 'issue-1', text: 'Use the helper' };
    expect(code(await t.runtime.command(CLIENT, RUN_ID, steer))).toBe('ok');
    expect(code(await t.runtime.command(CLIENT, RUN_ID, steer))).toBe('ok');
    expect(code(await t.runtime.command(CLIENT, RUN_ID, { ...steer, text: 'Other' }))).toBe('idempotency_conflict');
    await t.settle();
    expect(t.executor.steered.map((s) => s.text)).toEqual(['Use the helper']);
  });

  it('keeps every decision that widens a run away from clients', async () => {
    const t = setup([{ do: 'approval', requestId: 'r', action: 'Open the pull request' }, DONE]);
    await t.start();
    const widening: NewCommand[] = [
      { kind: 'raise_cap', capMicros: 5_000_000, approvalId: 'a' },
      { kind: 'resolve_approval', requestId: 'r', decision: 'approved' },
      { kind: 'renew_authority', until: START + 50_000_000 },
    ];
    for (const command of widening) expect(code(await t.command(command, CLIENT))).toBe('capability_denied');
    expect(await t.run()).toMatchObject({ state: 'waiting_approval', spend: { capMicros: 1_000_000 } });
  });
});

describe('time limits and authority', () => {
  it('ends at the deadline and keeps finished work', async () => {
    const t = setup((attempt) => (attempt.assignment.id === 'a' ? [DONE] : [HANG]));
    await t.start({ assignments: [exampleAssignment('a'), exampleAssignment('b')], authorityUntil: START + 9e7 });
    for (let i = 0; i < 180; i++) {
      t.clock.now += 40_000;
      t.runtime.heartbeat(t.ref(1));
    }
    await t.settle();
    expect(await t.run()).toMatchObject({ state: 'partial', reason: { code: 'deadline_exceeded' } });
  });

  it('stops dispatching when authority lapses and continues once the owner renews it', async () => {
    const t = setup([HANG, { do: 'model', worstMicros: 1, actualMicros: 1 }, DONE]);
    await t.start({ authorityUntil: START + 30_000 });
    await t.pass(30_000);
    expect(await t.run()).toMatchObject({ state: 'paused', reason: { code: 'authority_lapsed' } });
    await t.command({ kind: 'renew_authority', until: START + 3_000_000 });
    t.executor.resume();
    expect((await t.run()).state).toBe('completed');
  });
});

describe('lost agents', () => {
  const checkpoint = {
    id: 'cp-1',
    baseSha: 'a'.repeat(40),
    imageDigest: null,
    patch: null,
    snapshotId: null,
    summary: 'Tests pass locally',
    createdAt: START,
  };

  it('starts again from the last checkpoint and shuts the old agent out', async () => {
    const t = setup((attempt) => (attempt.checkpoint ? [DONE] : [{ do: 'checkpoint', checkpoint }, HANG]));
    await t.start();
    await t.pass(60_000);
    expect(t.executor.dispatched[1]?.checkpoint).toEqual(checkpoint);
    expect(t.executor.terminated[0]).toBe(t.ref(0).attemptId);
    expect(t.ref(1).fence).toBeGreaterThan(t.ref(0).fence);
    expect(code(t.runtime.saveCheckpoint(t.ref(0), checkpoint))).toBe('stale_writer');
    expect(code(t.runtime.finish(t.ref(0), { status: 'succeeded', summary: 'Late' }))).toBe('stale_writer');
    expect(await t.run()).toMatchObject({ state: 'completed', assignments: [{ attempts: 2, summary: 'Done' }] });
  });

  it('gives up after the allowed attempts and keeps the checkpoint', async () => {
    const t = setup([{ do: 'checkpoint', checkpoint }, HANG]);
    await t.start();
    await t.pass(60_000);
    await t.pass(60_000);
    expect(await t.run()).toMatchObject({
      state: 'failed',
      assignments: [{ attempts: 2, reason: { code: 'attempt_lost' }, checkpoint: { id: 'cp-1' } }],
    });
  });

  it('does not retry a failure that is not lost infrastructure', async () => {
    const t = setup([{ do: 'fail', code: 'provider_quota', message: 'The provider quota is used up' }]);
    await t.start();
    expect(await t.run()).toMatchObject({ state: 'failed', assignments: [{ attempts: 1 }] });
    expect((await t.run()).assignments[0]?.reason?.code).toBe('provider_quota');
  });

  it('stays alive while it reports', async () => {
    const t = setup([HANG, DONE]);
    await t.start();
    for (let i = 0; i < 5; i++) {
      t.clock.now += 40_000;
      expect(t.runtime.heartbeat(t.ref())).toEqual({ ok: true, stop: false });
      await t.settle();
    }
    expect((await t.run()).assignments[0]?.attempts).toBe(1);
  });

  it('continues after the coordinator itself restarts', async () => {
    const sql = openNodeSyncSql();
    const before = setup([HANG], sql);
    // The run is acknowledged, then the process dies before anything is delivered.
    expect(code(await before.runtime.submit(exampleRun({ createdAt: START })))).toBe('ok');
    const after = setup([DONE], sql);
    await after.settle();
    expect((await after.run()).state).toBe('completed');
    expect(before.executor.dispatched).toHaveLength(0);
  });

  it('delivers work again when the executor fails to accept it', async () => {
    const t = setup([DONE]);
    const accept = t.executor.dispatch.bind(t.executor);
    let failures = 1;
    t.executor.dispatch = async (attempt) => {
      if (failures-- > 0) throw new Error('unreachable');
      return accept(attempt);
    };
    await t.start();
    expect(t.runtime.nextWakeAt()).toBe(START + 1_000);
    await t.pass(1_000);
    expect(await t.run()).toMatchObject({ state: 'completed', assignments: [{ attempts: 1 }] });
  });
});

describe('budget', () => {
  const call = (callId: string, worstMicros: number) => ({ callId, kind: 'model' as const, worstMicros });

  it('never lets concurrent agents reserve more than the cap', async () => {
    const t = setup([HANG]);
    await t.start({
      assignments: ['a', 'b', 'c'].map((id) => exampleAssignment(id)),
      limits: { ...exampleRun({ createdAt: START }).limits, maxConcurrent: 3 },
      budget: { capMicros: 100, priceVersion: 'p', approvalId: null },
    });
    expect(code(t.runtime.beginCall(t.ref(0), call('0', 60)))).toBe('ok');
    expect(code(t.runtime.beginCall(t.ref(1), call('1', 60)))).toBe('limit_reached');
    expect(code(t.runtime.beginCall(t.ref(2), call('2', 40)))).toBe('ok');
    expect((await t.run()).spend).toMatchObject({ heldMicros: 100, remainingMicros: 0 });
    expect(code(t.runtime.beginCall(t.ref(1), call('3', 101)))).toBe('budget_exhausted');
  });

  it('sends one call once and settles it once', async () => {
    const t = setup([HANG]);
    await t.start();
    const ref = t.ref();
    t.runtime.beginCall(ref, call('c', 100));
    expect(code(t.runtime.beginCall(ref, call('c', 100)))).toBe('state_conflict');
    const settled = { status: 'settled', actualMicros: 70 } as const;
    expect(code(t.runtime.settleCall(ref, 'c', settled))).toBe('ok');
    expect(code(t.runtime.settleCall(ref, 'c', settled))).toBe('ok');
    expect(code(t.runtime.settleCall(ref, 'c', { status: 'settled', actualMicros: 71 }))).toBe('state_conflict');
    expect((await t.run()).spend).toMatchObject({ actualMicros: 70, heldMicros: 0 });
  });

  it('keeps an unknown cost reserved until it is reconciled, even by a replaced agent', async () => {
    const t = setup([HANG]);
    await t.start();
    t.runtime.beginCall(t.ref(), call('c', 100));
    await t.pass(60_000);
    expect((await t.run()).spend).toMatchObject({ actualMicros: 0, heldMicros: 0, unknownMicros: 100 });
    expect(code(t.runtime.settleCall(t.ref(0), 'c', { status: 'settled', actualMicros: 30 }))).toBe('ok');
    expect((await t.run()).spend).toMatchObject({ actualMicros: 30, unknownMicros: 0 });
    expect(code(t.runtime.beginCall(t.ref(0), call('d', 1)))).toBe('stale_writer');
  });

  it('waits when the budget runs out and continues when the owner raises the cap', async () => {
    const t = setup([
      { do: 'model', worstMicros: 100, actualMicros: 90 },
      { do: 'model', worstMicros: 100, actualMicros: 90 },
      DONE,
    ]);
    await t.start({ budget: { capMicros: 100, priceVersion: 'p', approvalId: null } });
    expect(await t.run()).toMatchObject({ state: 'waiting_budget', spend: { actualMicros: 90 } });
    expect(t.executor.sent).toHaveLength(1);
    await t.command({ kind: 'raise_cap', capMicros: 200, approvalId: 'approval-1' });
    expect(await t.run()).toMatchObject({ state: 'completed', spend: { actualMicros: 180, capMicros: 200 } });
  });

  it('announces each threshold once', async () => {
    const model: ScriptStep = { do: 'model', worstMicros: 10, actualMicros: 10 };
    const t = setup([...Array<ScriptStep>(10).fill(model), DONE]);
    await t.start({ budget: { capMicros: 100, priceVersion: 'p', approvalId: null } });
    const notices = (await t.events()).filter((event) => event.type === 'budget.threshold');
    expect(notices.map((event) => event.data.percent)).toEqual([50, 80, 95]);
  });

  it('spends nothing without a budget', async () => {
    const t = setup([{ do: 'model', worstMicros: 1, actualMicros: 1 }, DONE]);
    await t.start({ budget: { capMicros: 0, priceVersion: 'p', approvalId: null } });
    expect((await t.run()).state).toBe('waiting_budget');
    expect(t.executor.sent).toHaveLength(0);
  });

  it('stops an assignment that uses all its turns', async () => {
    const t = setup(Array<ScriptStep>(4).fill({ do: 'model', worstMicros: 1, actualMicros: 1 }));
    await t.start({ limits: { ...exampleRun({ createdAt: START }).limits, maxTurns: 3 } });
    expect((await t.run()).assignments[0]?.reason?.code).toBe('no_progress');
    expect(t.executor.sent).toHaveLength(3);
  });
});

describe('external effects', () => {
  const effect = {
    key: 'issue-1:draft-pr',
    capability: 'repo.publish_draft' as const,
    kind: 'pull_request',
    target: 'example/fixture#1',
  };

  it('is not repeated by an agent that replaces a lost one', async () => {
    const step: ScriptStep = { do: 'effect', ...effect, receipt: 'pull/7' };
    const t = setup((attempt) => (attempt.fence === 1 ? [step, HANG] : [step, DONE]));
    await t.start();
    await t.pass(60_000);
    expect(t.executor.performed).toHaveLength(1);
    expect((await t.run()).assignments[0]?.effects).toEqual([
      { kind: 'pull_request', target: 'example/fixture#1', receipt: 'pull/7' },
    ]);
  });

  it('must be looked up when its result is unknown', async () => {
    const t = setup([HANG]);
    await t.start();
    const request = { ...effect, digest: 'd1' };
    expect(t.runtime.beginEffect(t.ref(0), request)).toMatchObject({ effect: 'proceed' });
    await t.pass(60_000);
    expect((await t.events()).some((event) => event.type === 'effect.unknown')).toBe(true);
    expect(t.runtime.beginEffect(t.ref(1), request)).toMatchObject({ effect: 'unknown' });
    // The replaced agent may report that it did happen, but cannot reopen it.
    expect(code(t.runtime.settleEffect(t.ref(0), effect.key, { status: 'absent' }))).toBe('stale_writer');
    expect(code(t.runtime.settleEffect(t.ref(1), effect.key, { status: 'absent' }))).toBe('ok');
    expect(t.runtime.beginEffect(t.ref(1), request)).toMatchObject({ effect: 'proceed' });
    t.runtime.settleEffect(t.ref(1), effect.key, { status: 'applied', receipt: 'pull/8' });
    expect(t.runtime.beginEffect(t.ref(1), request)).toMatchObject({ effect: 'applied', receipt: 'pull/8' });
    expect(code(t.runtime.beginEffect(t.ref(1), { ...request, digest: 'd2' }))).toBe('idempotency_conflict');
  });

  it('is refused without the capability', async () => {
    const t = setup([{ do: 'effect', ...effect, receipt: 'pull/7' }, DONE]);
    await t.start({ capabilities: ['sandbox.exec'] });
    expect((await t.run()).assignments[0]?.reason?.code).toBe('capability_denied');
    expect(t.executor.performed).toHaveLength(0);
  });
});

describe('waiting', () => {
  it.each([
    ['approved', 'completed'],
    ['denied', 'failed'],
  ] as const)('continues when the owner answers %s', async (decision, state) => {
    const t = setup([{ do: 'approval', requestId: 'r', action: 'Open the pull request' }, DONE]);
    await t.start();
    expect((await t.run()).state).toBe('waiting_approval');
    const asked = (await t.events()).find((event) => event.type === 'approval.requested');
    expect(asked).toMatchObject({ text: 'Open the pull request', data: { requestId: 'r' } });
    await t.command({ kind: 'resolve_approval', requestId: 'r', decision });
    expect((await t.run()).state).toBe(state);
  });

  it('sleeps without an agent lease and wakes on time', async () => {
    const t = setup([{ do: 'sleep', ms: 600_000 }, DONE]);
    await t.start();
    expect((await t.run()).state).toBe('sleeping');
    expect(t.runtime.nextWakeAt()).toBe(START + 600_000);
    await t.pass(599_999);
    expect((await t.run()).state).toBe('sleeping');
    await t.pass(1);
    expect((await t.run()).state).toBe('completed');
  });
});

describe('several assignments', () => {
  it('runs dependencies in order and within the concurrency limit', async () => {
    const t = setup([HANG, DONE]);
    await t.start({
      assignments: [
        exampleAssignment('a'),
        exampleAssignment('b'),
        exampleAssignment('c', ['a', 'b']),
        exampleAssignment('d'),
      ],
      limits: { ...exampleRun({ createdAt: START }).limits, maxConcurrent: 2 },
    });
    const started = () => t.executor.dispatched.map((d) => d.assignment.id);
    expect(started()).toEqual(['a', 'b']);
    t.executor.resume();
    await t.settle();
    // While `c` still waited for `b`, the free slot went to `d`.
    expect(started()).toEqual(['a', 'b', 'd', 'c']);
    t.executor.resume();
    expect((await t.run()).state).toBe('completed');
  });

  it('reports a partial result and blocks what depended on a failure', async () => {
    const t = setup((attempt) =>
      attempt.assignment.id === 'bad' ? [{ do: 'fail', code: 'no_progress', message: 'Stuck' }] : [DONE],
    );
    await t.start({
      assignments: [
        exampleAssignment('bad'),
        exampleAssignment('next', ['bad']),
        exampleAssignment('last', ['next']),
        exampleAssignment('good'),
      ],
    });
    const run = await t.run();
    expect(run.state).toBe('partial');
    expect(run.assignments.map((a) => a.state)).toEqual(['failed', 'blocked', 'blocked', 'succeeded']);
    expect(run.assignments[1]?.reason?.code).toBe('dependency_failed');
  });
});
