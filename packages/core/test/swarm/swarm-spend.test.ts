import { describe, expect, it } from 'vitest';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import { ensureSchema } from '../../src/store/sql.js';
import { SimulatedLedger } from '../../src/swarm/ledger.js';
import { SWARM_LIMITS } from '../../src/swarm/limits.js';
import { agent, code, createSwarmHarness, FINISH, owner, T0, task, value } from './swarm-harness.js';

const REPOSITORY = {
  provider: 'github',
  repositoryId: 7,
  repository: 'example/fixture',
  issue: 1,
  baseBranch: 'main',
  baseSha: 'a'.repeat(40),
};
type Harness = Awaited<ReturnType<typeof createSwarmHarness>>;

async function ask(h: Harness, input = task(), principal = agent()): Promise<string> {
  const asked = value(await h.service.start(principal, input, 'mcp'));
  if (asked.status !== 'approval_required') throw new Error('Expected an approval request');
  return asked.approval.approvalId;
}

describe('Swarm spend authority', () => {
  it('spends nothing before a person approved', async () => {
    const h = await createSwarmHarness();
    const id = await ask(h);
    // Repeating the call only shows the same request again.
    expect(await ask(h)).toBe(id);
    expect(await h.rows('SELECT run_id FROM swarm_ledger')).toEqual([]);
    expect(h.link.state.submitted).toEqual([]);
    const { approvals } = value(await h.service.approvals(owner(), { limit: 10, offset: 0 }));
    expect(approvals.map((approval) => approval.approvalId)).toEqual([id]);
    value(await h.service.decideApproval(owner(), id, 'denied'));
    expect(code(await h.service.start(agent(), task(), 'mcp'))).toBe('approval_denied');
    expect(code(await h.service.decideApproval(owner(), id, 'approved'))).toBe('already_decided');
  });

  it('lists an approval until an agent used it, after the requests still to decide', async () => {
    const h = await createSwarmHarness();
    const listed = async () =>
      value(await h.service.approvals(owner(), { limit: 10, offset: 0 })).approvals.map(({ approvalId, state }) => [
        approvalId,
        state,
      ]);
    const first = await h.approved();
    h.clock.now += 1;
    const second = await ask(h, task('key-2'));
    expect(await listed()).toEqual([
      [second, 'pending'],
      [first, 'approved'],
    ]);
    value(await h.service.start(agent(), task(), 'mcp'));
    expect(await listed()).toEqual([[second, 'pending']]);
    await h.approved(agent(), task('key-3'));
    h.clock.now += SWARM_LIMITS.approvalTtlMs;
    expect(await listed()).toEqual([]);
  });

  it('lets no agent token approve, raise a cap or lift a stop', async () => {
    const h = await createSwarmHarness([{ do: 'hang' }]);
    const run = await h.started();
    const pending = await ask(h, task('key-2', { goal: 'More' }));
    const refused: [ReturnType<typeof agent>, string][] = [
      [agent(), 'insufficient_scope'],
      // The scope alone is not enough: the client must be the console, on a token that runs nothing.
      [agent({ scopes: ['swarm:read', 'swarm:manage'] }), 'separation_of_duties'],
      [owner({ scopes: ['swarm:manage', 'swarm:run'] }), 'separation_of_duties'],
      [owner({ scopes: ['swarm:manage', 'mcp:invoke'] }), 'separation_of_duties'],
      [owner({ kind: 'delegated', actors: ['agent-client'] }), 'principal_not_allowed'],
      [owner({ kind: 'service' }), 'principal_not_allowed'],
    ];
    for (const [principal, expected] of refused) {
      expect(code(await h.service.decideApproval(principal, pending, 'approved'))).toBe(expected);
      expect(code(await h.service.decide(principal, run.runId, { action: 'raise_cap', capMicros: 6_000_000 }))).toBe(
        expected,
      );
      expect(code(await h.service.stopAll(principal))).toBe(expected);
      expect(code(await h.service.liftStop(principal))).toBe(expected);
      expect(code(await h.service.revokeClient(principal, 'agent-client'))).toBe(expected);
    }
    expect((await h.ledger(run.runId)).hold).toBe(5_000_000);
    expect(await h.rows('SELECT state FROM swarm_approvals WHERE id = ?', pending)).toEqual([{ state: 'pending' }]);
  });

  it('refuses an approval by the client that asked', async () => {
    const h = await createSwarmHarness();
    // The same client id once with a running token and once with a deciding one.
    const id = await ask(h, task(), agent({ clientId: 'console' }));
    expect(code(await h.service.decideApproval(owner(), id, 'approved'))).toBe('self_approval');
  });

  it('shows another owner no approval to decide', async () => {
    const h = await createSwarmHarness();
    const id = await ask(h);
    expect(code(await h.service.decideApproval(owner({ subject: 'user-2' }), id, 'approved'))).toBe('not_found');
  });

  it('refuses an approval for other terms', async () => {
    const h = await createSwarmHarness();
    const input = { profile: 'coding', repository: REPOSITORY };
    await h.approved(agent(), task('key-1', input));
    for (const changed of [
      { ...input, goal: 'Something else' },
      { ...input, instructions: 'Do more' },
      { ...input, capMicros: 6_000_000 },
      { ...input, repository: { ...REPOSITORY, repositoryId: 8 } },
      { ...input, repository: { ...REPOSITORY, baseBranch: 'release' } },
    ]) {
      expect(code(await h.service.start(agent(), task('key-1', changed), 'mcp'))).toBe('approval_mismatch');
    }
    expect(h.link.state.submitted).toEqual([]);
    expect(value(await h.service.start(agent(), task('key-1', input), 'mcp')).status).toBe('started');
  });

  it('refuses an expired request and an expired approval', async () => {
    const h = await createSwarmHarness();
    const id = await ask(h);
    h.clock.now += SWARM_LIMITS.approvalTtlMs;
    expect(code(await h.service.decideApproval(owner(), id, 'approved'))).toBe('approval_expired');
    expect(code(await h.service.start(agent(), task(), 'mcp'))).toBe('approval_expired');
    await h.approved(agent(), task('key-2'));
    h.clock.now += SWARM_LIMITS.approvalTtlMs;
    expect(code(await h.service.start(agent(), task('key-2'), 'mcp'))).toBe('approval_expired');
    expect(await h.rows('SELECT id FROM swarm_runs')).toEqual([]);
  });

  it('bounds how many requests may wait for a decision', async () => {
    const h = await createSwarmHarness();
    for (let n = 0; n < SWARM_LIMITS.openApprovalsPerClient; n += 1) await ask(h, task(`key-${n}`));
    expect(code(await h.service.start(agent(), task('one-more'), 'mcp'))).toBe('too_many_approvals');
  });

  it('records each budget notice once', async () => {
    const h = await createSwarmHarness([
      { do: 'model', worstMicros: 60_000, actualMicros: 60_000 },
      { do: 'hang' },
      { do: 'model', worstMicros: 36_000, actualMicros: 36_000 },
      { do: 'hang' },
    ]);
    const run = await h.started(agent(), task('key-1', { capMicros: 100_000 }));
    const notices = async () =>
      (
        await h.rows<{ detail: string }>("SELECT detail FROM audit_events WHERE action = 'swarm.run.budget_notice'")
      ).map((row) => JSON.parse(row.detail).percent);
    await h.later();
    await h.service.status(agent(), run.runId);
    await h.later();
    expect(value(await h.service.status(agent(), run.runId)).spend.noticePercent).toBe(50);
    expect(await notices()).toEqual([50]);
    h.fake.executor.resume();
    await h.later();
    expect(value(await h.service.status(agent(), run.runId)).spend.noticePercent).toBe(95);
    expect(await notices()).toEqual([50, 95]);
  });

  it('raises a cap for the owner only up to the limit, and holds the difference', async () => {
    const h = await createSwarmHarness([{ do: 'model', worstMicros: 60_000, actualMicros: 60_000 }, ...FINISH]);
    const run = await h.started(agent(), task('key-1', { capMicros: 70_000 }));
    await h.later();
    const raise = (capMicros: number) => h.service.decide(owner(), run.runId, { action: 'raise_cap', capMicros });
    expect(code(await raise(60_000))).toBe('invalid_request');
    expect(code(await raise(SWARM_LIMITS.maxCapMicros + 1))).toBe('invalid_request');
    expect(value(await raise(200_000)).spend.capMicros).toBe(200_000);
    value(await raise(200_000));
    await h.later();
    expect(value(await h.service.status(agent(), run.runId)).state).toBe('completed');
    expect(await h.ledger(run.runId)).toEqual({ hold: 200_000, settle: 90_000, release: 110_000, unknown: 0, open: 0 });
  });

  it('charges the cap when a provider charged more, says so, and refuses a raise that changes nothing', async () => {
    const h = await createSwarmHarness([{ do: 'model', worstMicros: 50_000, actualMicros: 150_000 }, ...FINISH]);
    const run = await h.started(agent(), task('key-1', { capMicros: 100_000 }));
    await h.later();
    const status = async () => value(await h.service.status(agent(), run.runId));
    expect(await status()).toMatchObject({
      state: 'waiting_budget',
      spend: { capMicros: 100_000, actualMicros: 150_000, chargedMicros: 100_000, remainingMicros: 0 },
    });
    const raise = await h.service.decide(owner(), run.runId, { action: 'raise_cap', capMicros: 120_000 });
    expect(raise).toMatchObject({ ok: false, error: { code: 'invalid_request' } });
    expect(raise.ok ? '' : raise.error.message).toContain('150000');
    expect((await h.ledger(run.runId)).hold).toBe(100_000);
    value(await h.service.control(agent(), run.runId, { action: 'cancel' }));
    await h.later();
    await status();
    expect(value(await h.service.result(agent(), run.runId))).toMatchObject({
      spend: { actualMicros: 150_000, chargedMicros: 100_000 },
      spendSettled: true,
    });
    expect(await h.ledger(run.runId)).toEqual({ hold: 100_000, settle: 100_000, release: 0, unknown: 0, open: 0 });
  });

  it('charges no more than the cap the run ended with when a raise never reached the runtime', async () => {
    const h = await createSwarmHarness([{ do: 'model', worstMicros: 50_000, actualMicros: 150_000 }, ...FINISH]);
    const run = await h.started(agent(), task('key-1', { capMicros: 100_000 }));
    await h.later();
    value(await h.service.status(agent(), run.runId));
    h.link.state.down = 'before';
    await h.service.decide(owner(), run.runId, { action: 'raise_cap', capMicros: 400_000 });
    h.link.state.down = null;
    value(await h.service.control(agent(), run.runId, { action: 'cancel' }));
    await h.later();
    value(await h.service.status(agent(), run.runId));
    expect(await h.ledger(run.runId)).toMatchObject({ hold: 400_000, settle: 100_000, release: 300_000, open: 0 });
  });

  it('keeps nothing open for unclear usage the final cap could never charge', async () => {
    const h = await createSwarmHarness([{ do: 'model', worstMicros: 50_000, actualMicros: 150_000 }, ...FINISH]);
    const run = await h.started(agent(), task('key-1', { capMicros: 100_000 }));
    await h.later();
    value(await h.service.status(agent(), run.runId));
    h.link.state.down = 'before';
    await h.service.decide(owner(), run.runId, { action: 'raise_cap', capMicros: 400_000 });
    h.link.state.down = null;
    const { inspect } = h.link.runtime;
    h.link.runtime.inspect = async (access, runId) => {
      const answer = await inspect(access, runId);
      return answer.ok
        ? { ...answer, run: { ...answer.run, spend: { ...answer.run.spend, unknownMicros: 20_000 } } }
        : answer;
    };
    value(await h.service.control(agent(), run.runId, { action: 'cancel' }));
    await h.later();
    value(await h.service.status(agent(), run.runId));
    expect(await h.ledger(run.runId)).toMatchObject({ settle: 100_000, release: 300_000, unknown: 0, open: 0 });
  });

  it('names the amount already held when a raise the runtime missed is followed by a smaller one', async () => {
    const h = await createSwarmHarness([{ do: 'hang' }]);
    const run = await h.started();
    const raise = (capMicros: number) => h.service.decide(owner(), run.runId, { action: 'raise_cap', capMicros });
    h.link.state.down = 'before';
    expect(code(await raise(20_000_000))).toBe('runtime_unavailable');
    h.link.state.down = null;
    const smaller = await raise(10_000_000);
    expect(smaller).toMatchObject({ ok: false, error: { code: 'invalid_request' } });
    expect(smaller.ok ? '' : smaller.error.message).toContain('20000000');
    expect(value(await raise(20_000_000)).spend.capMicros).toBe(20_000_000);
    expect((await h.ledger(run.runId)).hold).toBe(20_000_000);
  });

  it('has the owner answer what a run asks for', async () => {
    const h = await createSwarmHarness([{ do: 'approval', requestId: 'publish-1', action: 'Open a draft' }, ...FINISH]);
    const run = await h.started();
    await h.later();
    expect(value(await h.service.status(agent(), run.runId)).state).toBe('waiting_approval');
    const answer = { action: 'resolve_approval' as const, requestId: 'publish-1', decision: 'approved' as const };
    expect(code(await h.service.decide(agent(), run.runId, answer))).toBe('insufficient_scope');
    value(await h.service.decide(owner(), run.runId, answer));
    await h.later();
    expect(value(await h.service.status(agent(), run.runId)).state).toBe('completed');
  });

  it('ends everything on an emergency stop and blocks starts until it is lifted', async () => {
    const h = await createSwarmHarness([{ do: 'hang' }]);
    const run = await h.started();
    await h.fake.settle();
    await h.approved(agent(), task('key-2', { goal: 'Approved before the stop' }));
    expect(value(await h.service.stopAll(owner()))).toMatchObject({ runs: 1, stoppedAt: h.clock.now });
    await h.later(60_000);
    expect(value(await h.service.status(agent(), run.runId))).toMatchObject({ finished: true, state: 'cancelled' });
    expect((await h.ledger(run.runId)).open).toBe(0);
    const next = task('key-2', { goal: 'Approved before the stop' });
    expect(code(await h.service.start(agent(), next, 'mcp'))).toBe('emergency_stopped');
    value(await h.service.liftStop(owner()));
    // The stop also voided the approval given before it.
    expect(code(await h.service.start(agent(), next, 'mcp'))).toBe('approval_denied');
    expect(value(await h.service.start(agent(), task('key-3'), 'mcp')).status).toBe('approval_required');
  });

  it('stops a run even when the runtime does not answer at that moment', async () => {
    const h = await createSwarmHarness([{ do: 'hang' }]);
    const run = await h.started();
    await h.fake.settle();
    h.link.state.down = 'before';
    value(await h.service.stopAll(owner()));
    expect(value(await h.service.status(agent(), run.runId))).toMatchObject({ cancelRequested: true, stale: true });
    h.link.state.down = null;
    await h.later(60_000);
    await h.service.maintain({ canAfford: () => true, charge: () => undefined } as never);
    await h.later(60_000);
    expect(value(await h.service.status(agent(), run.runId)).state).toBe('cancelled');
  });

  it('ends the runs and approvals of one revoked client only', async () => {
    const h = await createSwarmHarness([{ do: 'hang' }]);
    const run = await h.started();
    await h.fake.settle();
    await h.approved(agent(), task('key-2', { goal: 'Later' }));
    const other = agent({ clientId: 'other-client' });
    const kept = await ask(h, task(), other);
    expect(value(await h.service.revokeClient(owner(), 'agent-client')).runs).toBe(1);
    await h.later(60_000);
    expect(value(await h.service.status(owner(), run.runId)).state).toBe('cancelled');
    expect(code(await h.service.start(agent(), task('key-2', { goal: 'Later' }), 'mcp'))).toBe('approval_denied');
    expect(await ask(h, task(), other)).toBe(kept);
  });
});

describe('simulated ledger', () => {
  it('balances whatever order its operations come in', async () => {
    const db = openNodeSqlite();
    await ensureSchema(db);
    const ledger = new SimulatedLedger(db, () => T0);
    const input = { runId: 'swr_1', owner: 'user-1', capMicros: 1_000, priceVersion: 'simulated-1' };
    const holds = await Promise.all([ledger.hold(input), ledger.hold(input), ledger.hold(input)]);
    expect(holds.every((answer) => answer.ok)).toBe(true);
    expect((await ledger.hold({ ...input, capMicros: 2_000 })).ok).toBe(false);
    expect((await ledger.hold({ ...input, owner: 'user-2' })).ok).toBe(false);
    expect((await ledger.raise({ runId: 'swr_1', capMicros: 1_500 })).ok).toBe(true);
    // The first hold again, from a caller that does not know about the raise.
    expect(await ledger.hold(input)).toMatchObject({ ok: true, hold: { capMicros: 1_500 } });
    const steps = [
      { actualMicros: 400, unknownMicros: 300, state: 'reconciling', returned: 800 },
      // The unknown part turned out to be half a charge.
      { actualMicros: 550, unknownMicros: 0, state: 'settled', returned: 950 },
      { actualMicros: 550, unknownMicros: 0, state: 'settled', returned: 950 },
    ];
    for (const { state, returned, ...amounts } of steps) {
      const answer = await ledger.settle({ runId: 'swr_1', ...amounts });
      expect(answer).toMatchObject({
        ok: true,
        hold: { state, capMicros: 1_500, chargedMicros: amounts.actualMicros, returnedMicros: returned },
      });
    }
    expect((await ledger.settle({ runId: 'swr_1', actualMicros: 1, unknownMicros: 0 })).ok).toBe(false);
    expect((await ledger.raise({ runId: 'swr_1', capMicros: 9_000 })).ok).toBe(false);
    const { results } = await db
      .prepare('SELECT kind, SUM(amount_micros) AS total FROM swarm_ledger GROUP BY kind ORDER BY kind')
      .all();
    expect(results).toEqual([
      { kind: 'hold', total: 1_500 },
      { kind: 'release', total: 950 },
      { kind: 'settle', total: 550 },
      { kind: 'unknown', total: 0 },
    ]);
  });

  it('charges at most the approved cap when providers charged more, and still settles', async () => {
    const db = openNodeSqlite();
    await ensureSchema(db);
    const ledger = new SimulatedLedger(db, () => T0);
    await ledger.hold({ runId: 'swr_1', owner: 'user-1', capMicros: 1_000, priceVersion: 'simulated-1' });
    const steps = [
      { actualMicros: 900, unknownMicros: 300, charged: 900, state: 'reconciling' },
      { actualMicros: 1_200, unknownMicros: 0, charged: 1_000, state: 'settled' },
      { actualMicros: 1_200, unknownMicros: 0, charged: 1_000, state: 'settled' },
    ];
    for (const { charged, state, ...amounts } of steps) {
      expect(await ledger.settle({ runId: 'swr_1', ...amounts })).toMatchObject({
        ok: true,
        hold: { state, capMicros: 1_000, chargedMicros: charged, returnedMicros: 0 },
      });
    }
    expect((await ledger.settle({ runId: 'swr_1', actualMicros: -1, unknownMicros: 0 })).ok).toBe(false);
  });
});
