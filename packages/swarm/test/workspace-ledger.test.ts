import { describe, expect, it } from 'vitest';
import type { AttemptRef, RunAccess, RunRequest, SyncSql, WorkspaceMeter } from '../src/index.js';
import {
  DEEPSEEK_PRICE_VERSION,
  RunSnapshotSchema,
  WORKSPACE_PRICE_VERSION,
  WORKSPACE_SLICE_MS,
  workspaceSliceId,
  workspaceSliceMicros,
  workspaceStartMicros,
  workspaceVersion,
} from '../src/index.js';
import { openNodeSyncSql } from '../src/node-sqlite.js';
import { createFakeRuntime, exampleAssignment, exampleRun, type ScriptStep } from '../src/testing.js';

const START = 1_800_000_000_000;
const RUN_ID = 'swr_0123456789abcdef';
const OWNER: RunAccess = { as: 'owner', owner: 'owner-1' };
const LIMITS = exampleRun({ createdAt: START }).limits;
const HANG: ScriptStep = { do: 'hang' };
const MINUTE = 60_000;
/** What one slice of 5 minutes costs. */
const SLICE = 6_168;

/** Agents that do nothing on their own, so that a test makes each call itself. */
function setup(sql: SyncSql = openNodeSyncSql()) {
  const clock = { now: START };
  let ids = 0;
  const fake = createFakeRuntime({ sql, script: () => [HANG], now: () => clock.now, newId: () => String(++ids) });
  const { runtime, executor, settle } = fake;
  return {
    sql,
    clock,
    runtime,
    executor,
    settle,
    async start(priceVersion: string, capMicros: number | null, overrides: Partial<RunRequest> = {}) {
      const budget = { capMicros, priceVersion, approvalId: null };
      const result = await runtime.submit(exampleRun({ createdAt: START, budget, ...overrides }));
      if (!result.ok) throw new Error(result.error.message);
      await settle();
    },
    async run() {
      const result = await runtime.inspect(OWNER, RUN_ID);
      if (!result.ok) throw new Error(result.error.code);
      return result.run;
    },
    ref(index = 0): AttemptRef {
      const dispatch = executor.dispatched[index];
      if (!dispatch) throw new Error(`No agent ${index}`);
      return { attemptId: dispatch.attemptId, fence: dispatch.fence };
    },
  };
}
const agents = (count: number): Partial<RunRequest> => ({
  assignments: Array.from({ length: count }, (_, index) => exampleAssignment(`issue-${index}`)),
  limits: { ...LIMITS, maxConcurrent: count },
});

const code = (result: { ok: true } | { ok: false; error: { code: string } }) => (result.ok ? 'ok' : result.error.code);

/** What the sandbox says about the time of a workspace. */
const meter = (minutes: number, rest: Partial<WorkspaceMeter> = {}): WorkspaceMeter => ({
  usedMs: minutes * MINUTE,
  platformMs: 0,
  final: false,
  complete: true,
  ...rest,
});
const final = (minutes: number, rest: Partial<WorkspaceMeter> = {}) => meter(minutes, { final: true, ...rest });
const buy = (t: ReturnType<typeof setup>, ref: AttemptRef, n: number, worstMicros = SLICE, ended = false) =>
  t.runtime.beginCall(ref, { callId: workspaceSliceId(ref.attemptId, n), kind: 'compute', worstMicros, ended });
const model = (callId: string, worstMicros: number) => ({ callId, kind: 'model' as const, worstMicros });
/** State and cost of each slice, in the order they were bought. */
const slices = (t: ReturnType<typeof setup>) =>
  t.sql
    .all<{ state: string; actual: number }>(
      `SELECT state, actual FROM swarm_call WHERE kind = 'compute' ORDER BY rowid`,
    )
    .map(({ state, actual }) => (state === 'settled' ? actual : state));
async function metered(capMicros: number | null, count = 1, overrides: Partial<RunRequest> = {}) {
  const t = setup();
  await t.start(WORKSPACE_PRICE_VERSION, capMicros, { ...agents(count), ...overrides });
  return t;
}
const typesOf = async (t: ReturnType<typeof setup>, type: string) => {
  const result = await t.runtime.events(OWNER, RUN_ID, { after: 0, limit: 200 });
  return result.ok ? result.events.filter((event) => event.type === type) : [];
};

describe('the price of a workspace', () => {
  it('is the list price of 5 minutes at full CPU, and part of the newer price list only', () => {
    // standard-1: 4 GiB, half a vCPU and 8 GB of disk, each in micro-USD for a second.
    const perSecond = 4 * 2.5 + 0.5 * 20 + 8 * 0.07;
    expect(workspaceSliceMicros(WORKSPACE_PRICE_VERSION)).toBe(Math.ceil((perSecond * WORKSPACE_SLICE_MS) / 1_000));
    expect(workspaceSliceMicros(WORKSPACE_PRICE_VERSION)).toBe(SLICE);
    for (const version of [DEEPSEEK_PRICE_VERSION, 'other', 'constructor']) {
      expect(workspaceSliceMicros(version)).toBeNull();
      expect(workspaceStartMicros(version)).toBe(0);
    }
    expect(workspaceStartMicros(WORKSPACE_PRICE_VERSION)).toBe(2 * SLICE);
  });
});

describe('buying workspace time', () => {
  it('reserves each slice once, in order and at its price, and tells the agent the price list', async () => {
    const t = await metered(1_000_000);
    expect(t.executor.dispatched[0]).toMatchObject({ priceVersion: WORKSPACE_PRICE_VERSION });
    expect(code(buy(t, t.ref(), 2))).toBe('invalid_request');
    expect(code(buy(t, t.ref(), 1, SLICE - 1))).toBe('invalid_request');
    expect(code(t.runtime.beginCall(t.ref(), { callId: 'c', kind: 'compute', worstMicros: SLICE }))).toBe(
      'invalid_request',
    );
    expect(code(buy(t, t.ref(), 1))).toBe('ok');
    expect(code(buy(t, t.ref(), 1))).toBe('state_conflict');
    expect(code(buy(t, t.ref(), 2))).toBe('ok');
    expect((await t.run()).spend).toMatchObject({ actualMicros: 0, heldMicros: 2 * SLICE });
    expect((await t.run()).assignments[0]).toMatchObject({ actualMicros: 0 });
  });

  it('is refused under a price list that does not count it, without a trace', async () => {
    const t = setup();
    await t.start(DEEPSEEK_PRICE_VERSION, 1_000_000);
    expect(code(buy(t, t.ref(), 1))).toBe('invalid_request');
    expect(slices(t)).toEqual([]);
  });

  it('is settled by the meter alone', async () => {
    const t = await metered(1_000_000);
    buy(t, t.ref(), 1);
    const id = workspaceSliceId(t.ref().attemptId, 1);
    for (const outcome of [
      { status: 'settled', actualMicros: 1 },
      { status: 'unsent' },
      { status: 'unknown' },
    ] as const) {
      expect(code(t.runtime.settleCall(t.ref(), id, outcome))).toBe('invalid_request');
    }
    expect(slices(t)).toEqual(['held']);
  });

  it('gives the money for one slice to one of ten agents', async () => {
    const t = await metered(SLICE, 10);
    const answers = Array.from({ length: 10 }, (_, index) => code(buy(t, t.ref(index), 1)));
    expect(answers).toEqual(['ok', ...Array(9).fill('budget_exhausted')]);
    expect((await t.run()).spend).toMatchObject({ heldMicros: SLICE, remainingMicros: 0 });
    for (let index = 1; index < 10; index += 1) {
      t.runtime.park(t.ref(index), { for: 'budget', needMicros: SLICE });
    }
    // The one that got it never started its workspace, so the money goes to the one that waited longest.
    t.runtime.finish(t.ref(0), { status: 'succeeded', summary: 'Done' });
    t.runtime.settleWorkspace(t.ref(0), final(0));
    await t.settle();
    const working = (await t.run()).assignments.filter(({ state }) => state === 'running');
    expect(working.map(({ id }) => id)).toEqual(['issue-1']);
    expect(code(buy(t, t.ref(1), 1))).toBe('ok');
    expect((await t.run()).spend).toMatchObject({ actualMicros: 0, heldMicros: SLICE, remainingMicros: 0 });
  });

  it('leaves the money of the closing review alone', async () => {
    const closing = { assignmentId: 'issue-1', reserveMicros: SLICE, reserveMs: 45 * MINUTE };
    const t = await metered(3 * SLICE, 2, { closing });
    expect([1, 2, 3].map((n) => code(buy(t, t.ref(), n)))).toEqual(['ok', 'ok', 'budget_exhausted']);
    t.runtime.finish(t.ref(), { status: 'succeeded', summary: 'Done' });
    await t.settle();
    expect(t.executor.dispatched[1]?.assignment.id).toBe('issue-1');
  });

  it('sells time in the review time only to save work that has ended, until the review starts at the latest', async () => {
    const closing = { assignmentId: 'issue-1', reserveMicros: SLICE, reserveMs: 45 * MINUTE };
    const t = await metered(3 * SLICE, 2, { closing, authorityUntil: START + 120 * MINUTE });
    const reviewStarts = (await t.run()).deadlineAt - closing.reserveMs;
    const workUntil = (at: number) => {
      while (t.clock.now < at) {
        t.runtime.heartbeat(t.ref());
        t.clock.now = Math.min(t.clock.now + LIMITS.attemptLeaseMs / 2, at);
      }
    };
    workUntil(reviewStarts);
    expect(code(buy(t, t.ref(), 1))).toBe('deadline_exceeded');
    expect(code(t.runtime.beginCall(t.ref(), { ...model('m', 1), ended: true }))).toBe('deadline_exceeded');
    expect([1, 2, 3].map((n) => code(buy(t, t.ref(), n, SLICE, true)))).toEqual(['ok', 'ok', 'budget_exhausted']);
    workUntil(reviewStarts + 10 * MINUTE);
    expect(code(buy(t, t.ref(), 3, SLICE, true))).toBe('deadline_exceeded');
    expect(slices(t)).toEqual(['held', 'held']);
  });

  it('does not use up the money that an agent was woken for', async () => {
    const t = await metered(3 * SLICE, 2);
    t.runtime.beginCall(t.ref(1), model('b', 3 * SLICE));
    t.runtime.park(t.ref(0), { for: 'budget', needMicros: SLICE });
    t.runtime.settleCall(t.ref(1), 'b', { status: 'settled', actualMicros: 0 });
    await t.settle();
    expect(code(buy(t, t.ref(0), 1))).toBe('ok');
    // One slice is held and one is still kept for the model call of the woken agent.
    expect(code(t.runtime.beginCall(t.ref(1), model('b2', SLICE + 1)))).toBe('limit_reached');
    expect(code(t.runtime.beginCall(t.ref(0), model('a', SLICE)))).toBe('ok');
  });

  it('does not hold a waiting agent back for bought time that nobody gives back', async () => {
    const t = await metered(4 * SLICE, 2);
    for (const n of [1, 2]) buy(t, t.ref(0), n);
    t.runtime.park(t.ref(0), { for: 'budget', needMicros: 3 * SLICE });
    t.clock.now += 1;
    t.runtime.park(t.ref(1), { for: 'budget', needMicros: SLICE });
    await t.settle();
    expect((await t.run()).assignments.map(({ state }) => state)).toEqual(['waiting_budget', 'running']);
  });

  it.each(['pause', 'cancel', 'revoke'] as const)('stops with a %s', async (kind) => {
    const t = await metered(1_000_000);
    buy(t, t.ref(), 1);
    t.executor.cooperative = false;
    await t.runtime.command(OWNER, RUN_ID, { commandId: 'c', kind });
    expect(code(buy(t, t.ref(), 2))).not.toBe('ok');
    expect(slices(t)).toEqual(['held']);
  });
});

describe('settling workspace time', () => {
  it('settles used slices as time passes and the last one only when the container is gone', async () => {
    const t = await metered(1_000_000);
    for (const n of [1, 2, 3]) buy(t, t.ref(), n);
    t.runtime.settleWorkspace(t.ref(), meter(4));
    expect(slices(t)).toEqual(['held', 'held', 'held']);
    t.runtime.settleWorkspace(t.ref(), meter(7));
    expect(slices(t)).toEqual([SLICE, 'held', 'held']);
    // Even when it is used up: it may still get the time after the paid end.
    t.runtime.settleWorkspace(t.ref(), meter(15));
    expect(slices(t)).toEqual([SLICE, SLICE, 'held']);
    t.runtime.settleWorkspace(t.ref(), final(15));
    expect(slices(t)).toEqual([SLICE, SLICE, SLICE]);
  });

  it('rounds a part of a slice up and gives the rest and unused slices back', async () => {
    const t = await metered(1_000_000);
    for (const n of [1, 2, 3]) buy(t, t.ref(), n);
    t.runtime.settleWorkspace(t.ref(), final(5, { usedMs: 5 * MINUTE + 1 }));
    expect(slices(t)).toEqual([SLICE, 1, 'released']);
    expect((await t.run()).spend).toMatchObject({ actualMicros: SLICE + 1, heldMicros: 0, unknownMicros: 0 });
  });

  it('comes to the same with meters repeated and in any order', async () => {
    const all = [meter(6), meter(11), final(12)];
    for (const order of [
      [0, 0, 1, 1, 2, 2],
      [1, 0, 2, 1, 0],
      [2, 1, 0, 2],
    ]) {
      const t = await metered(1_000_000);
      for (const n of [1, 2, 3]) buy(t, t.ref(), n);
      for (const index of order)
        expect(code(t.runtime.settleWorkspace(t.ref(), all[index] as WorkspaceMeter))).toBe('ok');
      expect(slices(t)).toEqual([SLICE, SLICE, Math.ceil((SLICE * 2) / 5)]);
      const before = await t.run();
      expect(before.usage?.[0]?.workspace).toMatchObject({ usedMs: 12 * MINUTE, isComplete: true });
      for (const each of all) t.runtime.settleWorkspace(t.ref(), each);
      expect(await t.run()).toEqual(before);
    }
  });

  it('keeps more than nine slices in order', async () => {
    const t = await metered(1_000_000);
    for (let n = 1; n <= 12; n += 1) expect(code(buy(t, t.ref(), n))).toBe('ok');
    t.runtime.settleWorkspace(t.ref(), final(52));
    expect(slices(t)).toEqual([...Array(10).fill(SLICE), Math.ceil((SLICE * 2) / 5), 'released']);
  });

  it('records time after the paid end as an overrun, once, and grants nothing more', async () => {
    const t = await metered(2 * SLICE);
    for (const n of [1, 2]) buy(t, t.ref(), n);
    for (let times = 0; times < 2; times += 1) {
      t.runtime.settleWorkspace(t.ref(), final(15, { platformMs: 5 * MINUTE }));
    }
    expect(slices(t)).toEqual([SLICE, 2 * SLICE]);
    expect((await t.run()).spend).toMatchObject({ actualMicros: 3 * SLICE, remainingMicros: 0 });
    expect((await typesOf(t, 'budget.overrun')).map(({ data }) => data)).toEqual([
      {
        callId: workspaceSliceId(t.ref().attemptId, 2),
        kind: 'compute',
        reservedMicros: SLICE,
        actualMicros: 2 * SLICE,
      },
    ]);
    expect(code(t.runtime.beginCall(t.ref(), model('c', 1)))).toBe('budget_exhausted');
  });

  it('announces each threshold once when only the workspace costs anything', async () => {
    const t = await metered(20 * SLICE);
    for (let n = 1; n <= 20; n += 1) {
      buy(t, t.ref(), n);
      for (let times = 0; times < 2; times += 1) t.runtime.settleWorkspace(t.ref(), meter(5 * (n - 1)));
    }
    t.runtime.settleWorkspace(t.ref(), final(100));
    expect((await typesOf(t, 'budget.threshold')).map(({ data }) => data.percent)).toEqual([50, 80, 95]);
  });

  it('keeps open slices held while the agent waits, and uses them after it goes on', async () => {
    const t = await metered(1_000_000);
    for (const n of [1, 2]) buy(t, t.ref(), n);
    t.runtime.beginCall(t.ref(), model('c', 10));
    await t.runtime.command(OWNER, RUN_ID, { commandId: 'p', kind: 'pause' });
    await t.settle();
    expect((await t.run()).state).toBe('paused');
    expect((await t.run()).spend).toMatchObject({ heldMicros: 2 * SLICE, unknownMicros: 10 });
    await t.runtime.command(OWNER, RUN_ID, { commandId: 'r', kind: 'resume' });
    await t.settle();
    expect(code(buy(t, t.ref(), 2))).toBe('state_conflict');
    t.runtime.settleWorkspace(t.ref(), meter(6));
    expect(slices(t)).toEqual([SLICE, 'held']);
  });

  it.each(['finish', 'cancel', 'loss'] as const)('is open after a %s until the final meter', async (end) => {
    const t = await metered(1_000_000);
    for (const n of [1, 2]) buy(t, t.ref(), n);
    if (end === 'finish') {
      t.runtime.finish(t.ref(), { status: 'succeeded', summary: 'Done' });
    } else if (end === 'cancel') await t.runtime.command(OWNER, RUN_ID, { commandId: 'c', kind: 'cancel' });
    else t.clock.now += LIMITS.attemptLeaseMs;
    await t.settle();
    expect((await t.run()).state).toBe({ finish: 'completed', cancel: 'cancelled', loss: 'active' }[end]);
    expect((await t.run()).spend).toMatchObject({ actualMicros: 0, heldMicros: 2 * SLICE, unknownMicros: 0 });
    const { revision } = await t.run();
    expect(code(t.runtime.settleWorkspace(t.ref(), final(5)))).toBe('ok');
    const run = await t.run();
    expect(run.spend).toMatchObject({ actualMicros: SLICE, heldMicros: 0, unknownMicros: 0 });
    expect(run.revision).toBeGreaterThan(revision);
  });

  it('requires the same pinned tariff even with a zero-use receipt or after purge', async () => {
    const t = setup();
    const signed = workspaceVersion(WORKSPACE_PRICE_VERSION, 'standard-1', 'sha256:' + 'a'.repeat(64));
    const other = workspaceVersion(WORKSPACE_PRICE_VERSION, 'standard-1', 'sha256:' + 'b'.repeat(64));
    await t.start(signed, 1000000);
    const ref = t.ref();
    expect(code(buy(t, ref, 1))).toBe('ok');
    expect(code(t.runtime.settleWorkspace(ref, final(0, { priceVersion: other })))).toBe('state_conflict');
    expect(slices(t)).toEqual(['held']);
    expect(code(t.runtime.settleWorkspace(ref, final(1, { complete: false, priceVersion: signed })))).toBe('ok');
    expect(code(t.runtime.settleWorkspace(ref, final(0)))).toBe('state_conflict');
    expect(code(t.runtime.settleWorkspace(ref, final(0, { priceVersion: signed })))).toBe('state_conflict');
    expect(slices(t)).toEqual(['unknown']);
    t.runtime.finish(ref, { status: 'succeeded', summary: 'Done' });
    expect(code(t.runtime.forget(OWNER, RUN_ID))).toBe('ok');
    expect(code(t.runtime.settleWorkspace(ref, final(4, { priceVersion: signed, complete: false })))).toBe('ok');
    expect(code(t.runtime.settleWorkspace(ref, final(2, { priceVersion: signed })))).toBe('state_conflict');
    expect(code(t.runtime.settleWorkspace(ref, final(5, { priceVersion: other })))).toBe('state_conflict');
    expect(code(t.runtime.settleWorkspace(ref, final(5)))).toBe('state_conflict');
    expect(slices(t)).toEqual(['unknown']);
    expect(code(t.runtime.settleWorkspace(ref, final(5, { priceVersion: signed })))).toBe('ok');
    expect(slices(t)).toEqual([SLICE]);
  });

  it('requires a matching final meter after a pinned workspace reported uncertain zero usage', async () => {
    const t = setup();
    const priceVersion = workspaceVersion(WORKSPACE_PRICE_VERSION, 'standard-1', `sha256:${'c'.repeat(64)}`);
    await t.start(priceVersion, 1_000_000);
    const ref = t.ref();
    expect(code(buy(t, ref, 1))).toBe('ok');
    expect(code(t.runtime.settleWorkspace(ref, final(0, { priceVersion, complete: false })))).toBe('ok');
    const resumed = setup(t.sql).runtime;
    expect(code(resumed.settleWorkspace(ref, final(0)))).toBe('state_conflict');
    expect(slices(t)).toEqual(['unknown']);
    expect(code(resumed.settleWorkspace(ref, final(0, { priceVersion })))).toBe('ok');
    expect(slices(t)).toEqual(['released']);
  });

  it.each(['baseline', 'pinned'])('retains partial %s usage across restart, purge and stale receipts', async (rate) => {
    const t = setup();
    const pinned = workspaceVersion(WORKSPACE_PRICE_VERSION, 'standard-1', `sha256:${'c'.repeat(64)}`);
    const binding = rate === 'pinned' ? { priceVersion: pinned } : {};
    await t.start(binding.priceVersion ?? WORKSPACE_PRICE_VERSION, 1_000_000);
    const ref = t.ref();
    expect(code(buy(t, ref, 1))).toBe('ok');
    expect(code(t.runtime.settleWorkspace(ref, meter(3, binding)))).toBe('ok');
    const resumed = setup(t.sql).runtime;
    expect(code(resumed.settleWorkspace(ref, meter(1, binding)))).toBe('ok');
    expect(code(resumed.settleWorkspace(ref, final(0)))).toBe('state_conflict');
    expect(code(resumed.settleWorkspace(ref, final(2, binding)))).toBe('state_conflict');
    expect(slices(t)).toEqual(['held']);
    expect(code(resumed.settleWorkspace(ref, final(0, { ...binding, complete: false })))).toBe('ok');
    expect(slices(t)).toEqual(['unknown']);
    resumed.finish(ref, { status: 'succeeded', summary: 'Done' });
    expect(code(resumed.forget(OWNER, RUN_ID))).toBe('ok');
    const afterPurge = setup(t.sql).runtime;
    expect(code(afterPurge.settleWorkspace(ref, final(2, binding)))).toBe('state_conflict');
    expect(code(afterPurge.settleWorkspace(ref, final(4, { ...binding, complete: false })))).toBe('ok');
    expect(code(afterPurge.settleWorkspace(ref, final(3, binding)))).toBe('state_conflict');
    expect(slices(t)).toEqual(['unknown']);
    expect(code(afterPurge.settleWorkspace(ref, final(4, binding)))).toBe('ok');
    expect(slices(t)).toEqual([Math.ceil((SLICE * 4) / 5)]);
  });

  it('settles after the content of the run was deleted, and writes no content back', async () => {
    const t = await metered(1_000_000);
    for (const n of [1, 2]) buy(t, t.ref(), n);
    t.runtime.finish(t.ref(), { status: 'succeeded', summary: 'Done' });
    expect(code(t.runtime.forget(OWNER, RUN_ID))).toBe('ok');
    expect(slices(t)).toEqual(['unknown', 'unknown']);
    for (let times = 0; times < 2; times += 1) {
      expect(code(t.runtime.settleWorkspace(t.ref(), final(15)))).toBe('ok');
    }
    expect(slices(t)).toEqual([SLICE, 2 * SLICE]);
    expect(t.sql.all('SELECT * FROM swarm_event')).toEqual([]);
  });

  it.each([
    ['used up and more', final(10), [2 * SLICE]],
    ['given back', final(0), ['released']],
    ['not counted', final(0, { complete: false }), ['unknown']],
  ] as const)(
    'sells nothing after the final meter, so that repeating it changes nothing: %s',
    async (_name, last, rows) => {
      const t = await metered(1_000_000);
      buy(t, t.ref(), 1);
      t.runtime.settleWorkspace(t.ref(), last);
      // Not `state_conflict`, which would say that this slice is already bought.
      expect(code(buy(t, t.ref(), 2))).toBe('invalid_request');
      t.runtime.settleWorkspace(t.ref(), last);
      expect(slices(t)).toEqual(rows);
    },
  );

  it('refuses a foreign writer and a meter that makes no sense, and accepts one without a purchase', async () => {
    const t = await metered(1_000_000);
    expect(code(t.runtime.settleWorkspace(t.ref(), final(1)))).toBe('ok');
    buy(t, t.ref(), 1);
    const { attemptId, fence } = t.ref();
    expect(code(t.runtime.settleWorkspace({ attemptId, fence: fence + 1 }, final(1)))).toBe('not_found');
    for (const usedMs of [-1, 0.5, Number.NaN]) {
      expect(code(t.runtime.settleWorkspace(t.ref(), final(1, { usedMs })))).toBe('invalid_request');
    }
    expect(slices(t)).toEqual(['held']);
  });

  describe('when a container may have run without being counted', () => {
    const uncounted = { complete: false };

    it.each(['baseline', 'pinned'])('reconciles a full and partial %s slice from the final count', async (rate) => {
      const t = setup();
      const pinned = workspaceVersion(WORKSPACE_PRICE_VERSION, 'standard-1', `sha256:${'d'.repeat(64)}`);
      const binding = rate === 'pinned' ? { priceVersion: pinned } : {};
      await t.start(binding.priceVersion ?? WORKSPACE_PRICE_VERSION, 1_000_000, {
        ...agents(1),
        github: { installationId: 1, userId: 1 },
      });
      const ref = t.ref();
      for (const n of [1, 2]) expect(code(buy(t, ref, n))).toBe('ok');
      const partial = final(6, { ...binding, complete: false });
      expect(code(t.runtime.settleWorkspace(ref, partial))).toBe('ok');
      const resumed = setup(t.sql).runtime;
      const wrong = rate === 'pinned' ? {} : { priceVersion: pinned };
      expect(code(resumed.settleWorkspace(ref, final(6, wrong)))).toBe('state_conflict');
      expect(code(resumed.settleWorkspace(ref, final(0, { ...binding, usedMs: 74_000 })))).toBe('state_conflict');
      expect(slices(t)).toEqual([SLICE, 'unknown']);
      expect((await t.run()).usage?.[0]).toMatchObject({
        workspace: { usedMs: 360_000, isComplete: false },
        openMicros: SLICE,
      });
      expect(resumed.publishTerms(ref)).toMatchObject({ isCostKnown: false });
      const receipt = final(0, { ...binding, usedMs: 362_000 });
      expect(code(resumed.settleWorkspace(ref, receipt))).toBe('ok');
      const last = Math.ceil((SLICE * 62_000) / WORKSPACE_SLICE_MS);
      const actualMicros = SLICE + last;
      expect(slices(t)).toEqual([SLICE, last]);
      const reconciled = await t.run();
      expect(reconciled.spend).toMatchObject({ actualMicros, heldMicros: 0, unknownMicros: 0 });
      expect(reconciled.usage?.[0]).toMatchObject({
        workspace: { usedMs: 362_000, isComplete: true, actualMicros },
        openMicros: 0,
      });
      expect(resumed.publishTerms(ref)).toMatchObject({ isCostKnown: true, actualMicros });
      for (const replay of [partial, receipt]) expect(code(resumed.settleWorkspace(ref, replay))).toBe('ok');
      expect(await t.run()).toEqual(reconciled);
    });

    it('can confirm an already charged full slice only with a matching final count', async () => {
      const t = await metered(1_000_000);
      const ref = t.ref();
      buy(t, ref, 1);
      t.runtime.settleWorkspace(ref, final(5, uncounted));
      for (const mismatch of [meter(5), final(4), final(6)]) {
        t.runtime.settleWorkspace(ref, mismatch);
        expect((await t.run()).usage?.[0]?.workspace).toMatchObject({ usedMs: 5 * MINUTE, isComplete: false });
      }
      expect(code(t.runtime.settleWorkspace(ref, final(5)))).toBe('ok');
      expect(slices(t)).toEqual([SLICE]);
      expect((await t.run()).usage?.[0]?.workspace).toMatchObject({ usedMs: 5 * MINUTE, isComplete: true });
    });

    it.each([
      ['nothing was counted', 0, ['unknown', 'unknown', 'unknown'], 0],
      ['a part was counted', 7, [SLICE, 'unknown', 'unknown'], SLICE],
      ['all of it was counted', 15, [SLICE, SLICE, SLICE], 3 * SLICE],
    ] as const)('charges full counted slices and calls the rest unknown: %s', async (_name, minutes, rows, cost) => {
      const t = await metered(1_000_000);
      for (const n of [1, 2, 3]) buy(t, t.ref(), n);
      t.runtime.settleWorkspace(t.ref(), meter(minutes, uncounted));
      expect(slices(t).at(-1)).toBe('held');
      for (let times = 0; times < 2; times += 1) t.runtime.settleWorkspace(t.ref(), final(minutes, uncounted));
      expect(slices(t)).toEqual(rows);
      const { spend, usage } = await t.run();
      expect(spend).toMatchObject({ actualMicros: cost, heldMicros: 0, unknownMicros: 3 * SLICE - cost });
      expect(usage?.[0]).toMatchObject({ workspace: { isComplete: false }, openMicros: 3 * SLICE - cost });
    });

    it('still charges what an earlier meter counted before the record was lost, in both orders', async () => {
      for (const order of [
        [meter(7), final(0, uncounted)],
        [final(0, uncounted), meter(7)],
      ]) {
        const t = await metered(1_000_000);
        for (const n of [1, 2]) buy(t, t.ref(), n);
        for (const each of order) t.runtime.settleWorkspace(t.ref(), each);
        expect(slices(t)).toEqual([SLICE, 'unknown']);
        expect((await t.run()).usage?.[0]?.workspace).toMatchObject({ usedMs: 7 * MINUTE, isComplete: false });
      }
    });
  });
});

describe('what a run says about its use', () => {
  it('lists it for each agent, also of one that was replaced, and adds up to the spending', async () => {
    const t = await metered(1_000_000);
    expect((await t.run()).usage).toEqual([]);
    const first = t.ref();
    for (const n of [1, 2]) buy(t, first, n);
    for (const [index, inputUnits] of [100, 20].entries()) {
      const usage = { inputUnits, cachedInputUnits: 10, outputUnits: 5, resolvedModel: null };
      t.runtime.beginCall(first, model(`c${index}`, 50));
      t.runtime.settleCall(first, `c${index}`, { status: 'settled', actualMicros: 30, usage });
    }
    t.runtime.beginCall(first, model('unsent', 50));
    t.runtime.settleCall(first, 'unsent', { status: 'unsent' });
    t.runtime.beginCall(first, model('lost', 50));
    t.runtime.beginCall(first, { callId: 'tool', kind: 'tool', worstMicros: 9 });
    t.runtime.settleCall(first, 'tool', { status: 'settled', actualMicros: 7 });
    t.clock.now += LIMITS.attemptLeaseMs;
    await t.settle();
    t.runtime.settleWorkspace(first, final(6, { platformMs: MINUTE }));
    const second = t.ref(1);
    buy(t, second, 1);
    const run = await t.run();
    expect(run.usage).toEqual([
      {
        assignmentId: 'issue-0',
        attemptId: first.attemptId,
        model: { calls: 3, inputUnits: 120, cachedInputUnits: 20, outputUnits: 10, actualMicros: 60 },
        workspace: {
          usedMs: 6 * MINUTE,
          platformMs: MINUTE,
          actualMicros: SLICE + Math.ceil(SLICE / 5),
          isComplete: true,
        },
        toolMicros: 7,
        openMicros: 50,
      },
      {
        assignmentId: 'issue-0',
        attemptId: second.attemptId,
        model: { calls: 0, inputUnits: 0, cachedInputUnits: 0, outputUnits: 0, actualMicros: 0 },
        workspace: { usedMs: 0, platformMs: 0, actualMicros: 0, isComplete: true },
        toolMicros: 0,
        openMicros: SLICE,
      },
    ]);
    const { actualMicros, heldMicros, unknownMicros } = run.spend;
    const sum = (pick: (use: NonNullable<typeof run.usage>[number]) => number) =>
      (run.usage ?? []).reduce((total, use) => total + pick(use), 0);
    expect(sum((use) => use.model.actualMicros + use.workspace.actualMicros + use.toolMicros)).toBe(actualMicros);
    expect(sum((use) => use.openMicros)).toBe(heldMicros + unknownMicros);
    expect(RunSnapshotSchema.parse(run)).toEqual(run);
  });

  it('does not call the cost of a change known while its workspace is still being settled', async () => {
    const t = await metered(1_000_000, 1, { github: { installationId: 1, userId: 1 } });
    buy(t, t.ref(), 1);
    expect(t.runtime.publishTerms(t.ref())).toMatchObject({ isCostKnown: false });
    t.runtime.settleWorkspace(t.ref(), final(5));
    expect(t.runtime.publishTerms(t.ref())).toMatchObject({ isCostKnown: true, actualMicros: SLICE });
  });

  it('does not call the cost of a change known when a workspace of its work may have run uncounted', async () => {
    const t = await metered(1_000_000, 1, { github: { installationId: 1, userId: 1 } });
    buy(t, t.ref(), 1);
    t.clock.now += LIMITS.attemptLeaseMs;
    await t.settle();
    t.runtime.settleWorkspace(t.ref(), final(5, { complete: false }));
    expect((await t.run()).spend).toMatchObject({ actualMicros: SLICE, heldMicros: 0, unknownMicros: 0 });
    expect(t.runtime.publishTerms(t.ref(1))).toMatchObject({ isCostKnown: false, actualMicros: SLICE });
  });
});

describe('a run whose price list does not count the workspace', () => {
  it('preserves the calls, ledger and snapshot, and reports model usage while waiting', async () => {
    const t = setup();
    await t.start(DEEPSEEK_PRICE_VERSION, 1_000, agents(2));
    const call = (callId: string) => ({ callId, kind: 'model' as const, worstMicros: 100 });
    const usage = { inputUnits: 9, cachedInputUnits: 4, outputUnits: 2, resolvedModel: 'deepseek-flash' };
    t.runtime.beginCall(t.ref(0), call('a1'));
    t.runtime.settleCall(t.ref(0), 'a1', { status: 'settled', actualMicros: 40, usage });
    t.runtime.beginCall(t.ref(0), call('a2'));
    t.runtime.park(t.ref(0), { for: 'budget', needMicros: 900 });
    t.runtime.beginCall(t.ref(1), call('b1'));
    await t.settle();
    const events = await t.runtime.events(OWNER, RUN_ID, { after: 0, limit: 200 });
    const text = (value: unknown) => JSON.stringify(value);
    expect(text(t.executor.dispatched[0])).toMatchInlineSnapshot(
      `"{"attemptId":"swa_1","fence":1,"dispatchId":"2","runId":"swr_0123456789abcdef","goal":"Fix the reported issue","profile":"coding","capabilities":["sandbox.exec","repo.read","repo.publish_draft"],"model":{"provider":"deepseek","model":"deepseek-flash"},"privacy":"standard","maxTurns":50,"deadlineAt":1800007200000,"assignment":{"id":"issue-0","title":"Assignment issue-0","instructions":"Make the failing test pass","target":{"provider":"github","repositoryId":1,"repository":"example/fixture","issue":1,"baseBranch":"main","baseSha":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"},"dependsOn":[],"checkpoint":null},"owner":"owner-1","installationId":null,"inputs":[],"checkpoint":null,"wake":null,"fromOwner":[]}"`,
    );
    expect(text(t.sql.all('SELECT * FROM swarm_call'))).toMatchInlineSnapshot(
      `"[{"run_id":"swr_0123456789abcdef","call_id":"a1","attempt_id":"swa_1","assignment_id":"issue-0","kind":"model","state":"settled","reserved":100,"actual":40,"usage":"{\\"inputUnits\\":9,\\"cachedInputUnits\\":4,\\"outputUnits\\":2,\\"resolvedModel\\":\\"deepseek-flash\\"}","at":1800000000000},{"run_id":"swr_0123456789abcdef","call_id":"a2","attempt_id":"swa_1","assignment_id":"issue-0","kind":"model","state":"unknown","reserved":100,"actual":0,"usage":null,"at":1800000000000},{"run_id":"swr_0123456789abcdef","call_id":"b1","attempt_id":"swa_3","assignment_id":"issue-1","kind":"model","state":"held","reserved":100,"actual":0,"usage":null,"at":1800000000000}]"`,
    );
    expect(text(events)).toMatchInlineSnapshot(
      `"{"ok":true,"events":[{"seq":1,"at":1800000000000,"type":"run.state","assignmentId":null,"attemptId":null,"text":null,"data":{"state":"planning","reason":null}},{"seq":2,"at":1800000000000,"type":"attempt.started","assignmentId":"issue-0","attemptId":"swa_1","text":null,"data":{}},{"seq":3,"at":1800000000000,"type":"assignment.state","assignmentId":"issue-0","attemptId":null,"text":null,"data":{"state":"running","reason":null}},{"seq":4,"at":1800000000000,"type":"attempt.started","assignmentId":"issue-1","attemptId":"swa_3","text":null,"data":{}},{"seq":5,"at":1800000000000,"type":"assignment.state","assignmentId":"issue-1","attemptId":null,"text":null,"data":{"state":"running","reason":null}},{"seq":6,"at":1800000000000,"type":"run.state","assignmentId":null,"attemptId":null,"text":null,"data":{"state":"active","reason":null}},{"seq":7,"at":1800000000000,"type":"assignment.state","assignmentId":"issue-0","attemptId":"swa_1","text":null,"data":{"state":"waiting_budget","reason":"budget_exhausted","wait":"budget","actualMicros":40,"openMicros":100,"inputUnits":9,"cachedInputUnits":4,"outputUnits":2}}],"lastSeq":7}"`,
    );
    expect(text(await t.run())).toMatchInlineSnapshot(
      `"{"runId":"swr_0123456789abcdef","state":"active","revision":11,"lastSeq":7,"cancelRequested":false,"reason":null,"spend":{"capMicros":1000,"actualMicros":40,"heldMicros":100,"unknownMicros":100,"remainingMicros":760},"assignments":[{"id":"issue-0","title":"Assignment issue-0","state":"waiting_budget","attempts":1,"dependsOn":[],"reason":{"code":"budget_exhausted","message":"The rest of the budget does not cover the next step","retryable":false},"summary":null,"artifacts":[],"effects":[],"checkpoint":null,"actualMicros":40,"updatedAt":1800000000000},{"id":"issue-1","title":"Assignment issue-1","state":"running","attempts":1,"dependsOn":[],"reason":null,"summary":null,"artifacts":[],"effects":[],"checkpoint":null,"actualMicros":0,"updatedAt":1800000000000}],"createdAt":1800000000000,"updatedAt":1800000000000,"deadlineAt":1800007200000,"expiresAt":1800086400000,"authorityUntil":1800003600000}"`,
    );
  });
});
