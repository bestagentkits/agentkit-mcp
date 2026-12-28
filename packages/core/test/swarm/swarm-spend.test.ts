import { type RunSnapshot, swarmError } from '@agentkit-mcp/swarm';
import type { ScriptStep } from '@agentkit-mcp/swarm/testing';
import { describe, expect, it } from 'vitest';
import { createRunBudget, UNBOUNDED_RUN_BUDGET } from '../../src/modules/gateway/run-budget.js';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import { ensureSchema } from '../../src/store/sql.js';
import { SimulatedLedger } from '../../src/swarm/ledger.js';
import { SWARM_LIMITS } from '../../src/swarm/limits.js';
import { NO_OPERATOR_LIMITS } from '../../src/swarm/spend-limits.js';
import { createSwarmStore } from '../../src/swarm/store.js';
import { APPROVED_PRESET, agent, code, createSwarmHarness, FINISH, owner, T0, task, value } from './swarm-harness.js';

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
  await h.asking(principal);
  const asked = value(await h.service.start(principal, input, 'mcp'));
  if (asked.status !== 'approval_required') throw new Error('Expected an approval request');
  return asked.approval.approvalId;
}

const within = { startedAt: T0, operator: NO_OPERATOR_LIMITS };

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

  it('lets no agent token approve, raise a cap, lift a stop or allow an app', async () => {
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
      expect(code(await h.service.allowClient(principal, 'agent-client'))).toBe(expected);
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
    expect(code(await raise(SWARM_LIMITS.largestLimitMicros + 1))).toBe('invalid_request');
    expect(value(await raise(200_000)).spend.capMicros).toBe(200_000);
    value(await raise(200_000));
    await h.later();
    expect(value(await h.service.status(agent(), run.runId)).state).toBe('completed');
    expect(await h.ledger(run.runId)).toEqual({ hold: 200_000, settle: 90_000, release: 110_000, unknown: 0, open: 0 });
  });

  it('treats an amount the same way whether the caller, the limits or the person name it', async () => {
    const USD = 1_000_000;
    const step: ScriptStep = { do: 'model', worstMicros: 55 * USD, actualMicros: 1 };
    const h = await createSwarmHarness([step, ...FINISH]);
    value(await h.service.lowerLimits(owner(), { perRunMicros: 50 * USD }));
    const named = await h.started(agent(), task('named', { capMicros: 30 * USD }));
    expect(named.spend.capMicros).toBe(30 * USD);
    value(await h.service.control(agent(), named.runId, { action: 'cancel' }));
    await h.later();
    await h.service.status(agent(), named.runId);

    const { runId, spend } = await h.started(agent(), task('unnamed', { capMicros: undefined }));
    expect(spend.capMicros).toBe(50 * USD);
    await h.later();
    // Without a limit of the operator, only the general range bounds a raise.
    expect(value(await h.service.status(owner(), runId))).toMatchObject({
      state: 'waiting_budget',
      raisableToMicros: SWARM_LIMITS.largestLimitMicros,
    });
    expect(value(await h.service.status(agent(), runId))).not.toHaveProperty('raisableToMicros');
    const lower = await h.service.decide(owner(), runId, { action: 'raise_cap', capMicros: 40 * USD });
    expect(lower.ok ? '' : lower.error.message).toBe('The new limit must be from 50.00 USD to 1000000.00 USD');
    value(await h.service.decide(owner(), runId, { action: 'raise_cap', capMicros: 60 * USD }));
    await h.later();
    expect(value(await h.service.status(owner(), runId))).toMatchObject({
      state: 'completed',
      spend: { capMicros: 60 * USD },
    });
  });

  it('says how far the operator lets the person raise a run', async () => {
    const h = await createSwarmHarness([{ do: 'model', worstMicros: 9_000_000, actualMicros: 1 }, ...FINISH]);
    const { runId } = await h.started();
    await h.later();
    const operator = { perOwnerDayMicros: 7_000_000, perDayMicros: null };
    const limited = h.serviceOver(h.db, APPROVED_PRESET, undefined, operator);
    expect(value(await limited.status(owner(), runId)).raisableToMicros).toBe(7_000_000);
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
    expect(raise.ok ? '' : raise.error.message).toContain('0.15 USD');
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
    expect(code(await h.service.start(agent(), task('key-2', { goal: 'Later' }), 'mcp'))).toBe('app_stopped');
    value(await h.service.allowClient(owner(), 'agent-client'));
    expect(code(await h.service.start(agent(), task('key-2', { goal: 'Later' }), 'mcp'))).toBe('approval_denied');
    expect(await ask(h, task(), other)).toBe(kept);
  });
});

describe('the final cost of a run with a cap', () => {
  const CAP = 1_000_000;
  type Spend = Partial<RunSnapshot['spend']>;
  async function capped(script: ScriptStep[] = [{ do: 'model', worstMicros: 50_000, actualMicros: 30_000 }]) {
    const h = await createSwarmHarness([...script, ...FINISH]);
    const { inspect } = h.link.runtime;
    const reports = (spend: Spend) => {
      h.link.runtime.inspect = async (access, runId) => {
        const answer = await inspect(access, runId);
        return answer.ok ? { ok: true, run: { ...answer.run, spend: { ...answer.run.spend, ...spend } } } : answer;
      };
    };
    const answers = (error: Parameters<typeof swarmError>[0]) => {
      h.link.runtime.inspect = async () => ({ ok: false, error: swarmError(error, 'It is gone') });
    };
    const input = task('key-1', { capMicros: CAP });
    /** A read follows a finished run with an open amount too; this closes it while nobody looks. */
    const maintain = async () => {
      await h.later(SWARM_LIMITS.reconcileAfterMs);
      expect((await h.service.maintain(createRunBudget(UNBOUNDED_RUN_BUDGET))).reconciled).toBe(1);
    };
    const result = async (runId: string) => {
      value(await h.service.status(agent(), runId));
      return value(await h.service.result(agent(), runId));
    };
    return { ...h, input, reports, answers, maintain, result };
  }

  it.each(['heldMicros', 'unknownMicros'] as const)('is not final while %s is left, and then is', async (open) => {
    const h = await capped();
    const { runId } = await h.started(agent(), h.input);
    h.reports({ actualMicros: 30_000, [open]: 6_168 });
    await h.later();
    expect(await h.result(runId)).toMatchObject({ state: 'completed', spendSettled: false, spend: { [open]: 6_168 } });
    expect(await h.ledger(runId)).toMatchObject({ settle: 30_000, unknown: 6_168, open: 0 });
    h.reports({ actualMicros: 34_000, heldMicros: 0, unknownMicros: 0 });
    await h.maintain();
    expect(await h.result(runId)).toMatchObject({ spendSettled: true, spend: { chargedMicros: 34_000 } });
    expect(await h.ledger(runId)).toMatchObject({ settle: 34_000, open: 0 });
  });

  it('closes an open amount at the next read, without the scheduled pass', async () => {
    const h = await capped();
    const { runId } = await h.started(agent(), h.input);
    h.reports({ actualMicros: 30_000, heldMicros: 6_168 });
    await h.later();
    expect(await h.result(runId)).toMatchObject({ spendSettled: false });
    h.reports({ actualMicros: 34_000, heldMicros: 0, unknownMicros: 0 });
    await h.later();
    expect(await h.result(runId)).toMatchObject({ spendSettled: true, spend: { chargedMicros: 34_000 } });
    expect(await h.ledger(runId)).toMatchObject({ settle: 34_000, unknown: 0, open: 0 });
  });

  it('asks the runtime about a cancelled run with an open amount once a moment, not at every read', async () => {
    const h = await capped([{ do: 'hang' }]);
    const { runId } = await h.started(agent(), h.input);
    h.reports({ heldMicros: 6_168 });
    await h.later();
    value(await h.service.control(agent(), runId, { action: 'cancel' }));
    await h.later();
    expect(await h.result(runId)).toMatchObject({ state: 'cancelled', spendSettled: false });
    let asked = 0;
    const { inspect } = h.link.runtime;
    h.link.runtime.inspect = (access, id) => {
      asked += 1;
      return inspect(access, id);
    };
    await h.result(runId);
    expect(asked).toBe(0);
    await h.later();
    await h.result(runId);
    expect(asked).toBe(1);
  });

  it('follows an open amount also when the whole cap is charged already', async () => {
    const h = await capped();
    const { runId } = await h.started(agent(), h.input);
    h.reports({ actualMicros: CAP + 5, unknownMicros: 6_168, remainingMicros: 0 });
    await h.later();
    expect(await h.result(runId)).toMatchObject({ spendSettled: false, spend: { chargedMicros: CAP } });
    h.reports({ actualMicros: CAP + 900, unknownMicros: 0, remainingMicros: 0 });
    await h.maintain();
    expect(await h.result(runId)).toMatchObject({ spendSettled: true, spend: { chargedMicros: CAP } });
    expect(await h.ledger(runId)).toMatchObject({ hold: CAP, settle: CAP, open: 0 });
  });

  it('keeps what was reported when the runtime deleted the run, and never calls it final', async () => {
    const h = await capped();
    const { runId } = await h.started(agent(), h.input);
    h.reports({ actualMicros: 30_000, heldMicros: 6_168 });
    await h.later();
    await h.result(runId);
    h.answers('expired');
    const known = { state: 'completed', spendSettled: false, spend: { chargedMicros: 30_000, heldMicros: 6_168 } };
    await h.maintain();
    expect(await h.result(runId)).toMatchObject(known);
    const [row] = await h.rows<{ expires_at: number }>('SELECT expires_at FROM swarm_runs');
    h.clock.now = row?.expires_at ?? 0;
    await h.maintain();
    expect(await h.rows('SELECT phase FROM swarm_runs')).toEqual([{ phase: 'ended' }]);
    // Nobody can clear it up any more. It stays open rather than becoming nothing.
    expect(await h.result(runId)).toMatchObject(known);
    expect(await h.ledger(runId)).toMatchObject({ settle: 30_000, unknown: 6_168, open: 0 });
  });

  it.each(['not_found', 'expired'] as const)('counts the rest of a lost run as unknown: %s', async (error) => {
    const h = await capped([{ do: 'model', worstMicros: 50_000, actualMicros: 30_000 }, { do: 'hang' }]);
    const { runId } = await h.started(agent(), h.input);
    await h.later();
    value(await h.service.status(agent(), runId));
    h.answers(error);
    await h.later();
    expect(await h.result(runId)).toMatchObject({
      state: 'failed',
      spendSettled: false,
      spend: { actualMicros: 30_000, heldMicros: 0, unknownMicros: CAP - 30_000, remainingMicros: 0 },
    });
    expect(await h.ledger(runId)).toMatchObject({ settle: 30_000, unknown: CAP - 30_000, open: 0 });
  });

  it('does not call a run free that existed and never reported anything', async () => {
    const h = await capped();
    h.link.runtime.submit = async () => ({ ok: false, error: swarmError('expired', 'This run has expired') });
    h.answers('expired');
    const { runId } = await h.started(agent(), h.input);
    const lost = { state: 'failed', spendSettled: false, spend: { actualMicros: 0, unknownMicros: CAP } };
    expect(await h.result(runId)).toMatchObject(lost);
    // A later check may fail for its own reasons, and the runtime may not even remember that the run expired.
    for (const error of ['unauthenticated', 'not_found', 'unauthenticated'] as const) {
      h.answers(error);
      await h.maintain();
      expect(await h.result(runId), error).toMatchObject(lost);
    }
    const [row] = await h.rows<{ expires_at: number }>('SELECT expires_at FROM swarm_runs');
    h.clock.now = row?.expires_at ?? 0;
    await h.maintain();
    expect(await h.rows('SELECT phase FROM swarm_runs')).toEqual([{ phase: 'ended' }]);
    expect(await h.result(runId)).toMatchObject(lost);
    expect(await h.ledger(runId)).toMatchObject({ unknown: CAP, open: 0 });
  });

  it('says what to do when the runtime does not know the prices yet, and spends nothing', async () => {
    const h = await capped();
    h.link.runtime.submit = async () => ({
      ok: false,
      error: swarmError('invalid_request', 'budget.priceVersion: this runtime charges by 2026-12-22'),
    });
    const answer = value(await h.service.start(agent(), h.input, 'mcp'));
    if (answer.status !== 'started') throw new Error('Expected a run');
    expect(answer.message).toContain('Nothing ran and nothing was spent');
    expect(answer.message).toContain('has to update that service first');
    const { runId } = answer.run;
    expect(await h.result(runId)).toMatchObject({
      state: 'failed',
      reason: { code: 'invalid_request', retryable: false },
      spendSettled: true,
      spend: { chargedMicros: 0, unknownMicros: 0, remainingMicros: CAP },
    });
    expect(await h.ledger(runId)).toMatchObject({ settle: 0, unknown: 0, release: CAP, open: 0 });
  });

  it('shows what the model and the workspace cost apart', async () => {
    const h = await capped();
    const { runId } = await h.started(agent(), h.input);
    const { inspect } = h.link.runtime;
    h.link.runtime.inspect = async (access, id) => {
      const answer = await inspect(access, id);
      if (!answer.ok) return answer;
      const usage = answer.run.usage?.map((each) => ({
        ...each,
        workspace: { usedMs: 240_000, platformMs: 0, actualMicros: 4_935, isComplete: true },
      }));
      return { ok: true, run: { ...answer.run, usage } };
    };
    await h.later();
    const { spend } = await h.result(runId);
    expect(spend).toMatchObject({ modelMicros: spend.actualMicros, workspaceMicros: 4_935 });
    expect(spend.modelMicros).toBeGreaterThan(0);
  });
});

describe('a run without a cap', () => {
  async function uncapped(script: Parameters<typeof createSwarmHarness>[0]) {
    const h = await createSwarmHarness(script);
    const id = await h.abandoned(task('key-1', { capMicros: undefined }));
    const status = async () => value(await h.service.status(agent(), id));
    const result = async () => value(await h.service.result(agent(), id));
    return { ...h, id, status, result };
  }
  const notices = (h: Harness) => h.rows("SELECT detail FROM audit_events WHERE action = 'swarm.run.budget_notice'");

  it('works to the end, is charged all it cost and gives no notice', async () => {
    const h = await uncapped([{ do: 'model', worstMicros: 50_000, actualMicros: 30_000_000 }, ...FINISH]);
    expect((await h.status()).spend).toMatchObject({ capMicros: null, remainingMicros: null, chargedMicros: 0 });
    expect(await h.ledger(h.id)).toMatchObject({ hold: 0, open: 0 });
    await h.later();
    expect(await h.status()).toMatchObject({
      state: 'completed',
      spend: { capMicros: null, actualMicros: 30_030_000, chargedMicros: 30_030_000, noticePercent: 0 },
    });
    expect(await h.result()).toMatchObject({ spendSettled: true, spend: { capMicros: null } });
    expect(JSON.parse((await h.job(h.id))?.result ?? '')).toMatchObject({ chargedMicros: 30_030_000 });
    expect(await h.ledger(h.id)).toEqual({ hold: 30_030_000, settle: 30_030_000, release: 0, unknown: 0, open: 0 });
    expect(await notices(h)).toEqual([]);
  });

  it('has no limit to raise', async () => {
    const h = await uncapped([{ do: 'hang' }]);
    await h.status();
    const raised = await h.service.decide(owner(), h.id, { action: 'raise_cap', capMicros: 6_000_000 });
    expect(code(raised)).toBe('invalid_request');
    expect((await h.status()).spend.capMicros).toBeNull();
  });

  it('settles what was last known of a lost run and never calls that the final cost', async () => {
    const h = await uncapped([{ do: 'model', worstMicros: 50_000, actualMicros: 30_000 }, { do: 'hang' }]);
    await h.status();
    await h.later();
    expect((await h.status()).spend.actualMicros).toBe(30_000);
    h.link.runtime.inspect = async () => ({ ok: false, error: swarmError('not_found', 'No such run') });
    await h.later();
    expect(await h.status()).toMatchObject({ state: 'failed', finished: true, spend: { chargedMicros: 30_000 } });
    expect((await h.result()).spendSettled).toBe(false);
    expect(await h.ledger(h.id)).toMatchObject({ hold: 30_000, settle: 30_000, open: 0 });
  });

  it('keeps what was still reserved for a lost run as unknown', async () => {
    const h = await uncapped([{ do: 'model', worstMicros: 50_000, actualMicros: 30_000 }, { do: 'hang' }]);
    await h.status();
    const { inspect } = h.link.runtime;
    h.link.runtime.inspect = async (access, runId) => {
      const answer = await inspect(access, runId);
      if (!answer.ok) return answer;
      return {
        ok: true,
        run: { ...answer.run, spend: { ...answer.run.spend, heldMicros: 40_000, unknownMicros: 5_000 } },
      };
    };
    await h.later();
    expect((await h.status()).spend).toMatchObject({ actualMicros: 30_000, heldMicros: 40_000, unknownMicros: 5_000 });
    h.link.runtime.inspect = async () => ({ ok: false, error: swarmError('not_found', 'No such run') });
    await h.later();
    expect(await h.status()).toMatchObject({ state: 'failed', finished: true });
    expect(await h.ledger(h.id)).toEqual({ hold: 75_000, settle: 30_000, release: 0, unknown: 45_000, open: 0 });
  });

  it('does not call a run free that existed and never reported anything', async () => {
    const h = await uncapped([{ do: 'hang' }]);
    h.link.runtime.submit = async () => ({ ok: false, error: swarmError('expired', 'This run has expired') });
    h.link.runtime.inspect = async () => ({ ok: false, error: swarmError('expired', 'This run has expired') });
    expect(await h.status()).toMatchObject({ state: 'failed', finished: true });
    expect((await h.result()).spendSettled).toBe(false);
    expect(value(await h.service.limits(owner())).usedTodayMicros).toBeNull();
  });

  it('costs nothing, also of the day, when the runtime refused it', async () => {
    const h = await uncapped([{ do: 'hang' }]);
    h.link.runtime.submit = async () => ({
      ok: false,
      error: swarmError('invalid_request', 'budget.priceVersion: this runtime charges by 2026-12-22'),
    });
    expect(await h.status()).toMatchObject({ state: 'failed', finished: true, spend: { chargedMicros: 0 } });
    expect((await h.result()).spendSettled).toBe(true);
    expect(value(await h.service.limits(owner())).usedTodayMicros).toBe(0);
  });

  it('stays unknown when it was sent and no check of it ever succeeded', async () => {
    const h = await uncapped([{ do: 'hang' }]);
    const denied = async () => ({ ok: false as const, error: swarmError('unauthenticated', 'Wrong secret') });
    h.link.runtime.submit = denied;
    h.link.runtime.inspect = denied;
    await h.status();
    const [row] = await h.rows<{ expires_at: number }>('SELECT expires_at FROM swarm_runs');
    h.clock.now = row?.expires_at ?? 0;
    expect(await h.status()).toMatchObject({ state: 'failed', finished: true });
    expect((await h.result()).spendSettled).toBe(false);
    // The sum of its own day, which is over by now.
    h.clock.now = T0;
    expect(value(await h.service.limits(owner())).usedTodayMicros).toBeNull();
  });

  it('settles at nothing when it ended before it was sent', async () => {
    const h = await uncapped([{ do: 'hang' }]);
    await h.db.prepare("UPDATE swarm_runs SET ending = 'cancel'").run();
    expect(await h.status()).toMatchObject({ state: 'cancelled', finished: true });
    expect((await h.result()).spendSettled).toBe(true);
    expect(await h.ledger(h.id)).toEqual({ hold: 0, settle: 0, release: 0, unknown: 0, open: 0 });
    expect(await new SimulatedLedger(h.db, () => T0).lookup(h.id)).toMatchObject({ state: 'settled', capMicros: null });
  });

  it('is never made of a stored cap that is missing or 0', async () => {
    const h = await createSwarmHarness([{ do: 'hang' }]);
    const run = await h.started();
    for (const change of [
      "cap_micros = 0, snapshot = NULL, request = json_remove(request, '$.budget.capMicros')",
      "request = json_remove(request, '$.budget')",
    ]) {
      await h.db.prepare(`UPDATE swarm_runs SET ${change}`).run();
      expect((await createSwarmStore(h.db).run({ owner: 'user-1' }, run.runId))?.capMicros, change).toBe(0);
    }
  });

  it('keeps the cap when only the runtime says that there is none', async () => {
    const h = await createSwarmHarness([
      { do: 'model', worstMicros: 50_000, actualMicros: 30_000 },
      { do: 'sleep', ms: 5_000 },
      { do: 'model', worstMicros: 50_000, actualMicros: 120_000 },
      ...FINISH,
    ]);
    const { inspect } = h.link.runtime;
    h.link.runtime.inspect = async (access, runId) => {
      const answer = await inspect(access, runId);
      if (!answer.ok) return answer;
      const spend = { ...answer.run.spend, capMicros: null, remainingMicros: null };
      return { ...answer, run: { ...answer.run, spend } };
    };
    const run = await h.started(agent(), task('key-1', { capMicros: 100_000 }));
    const spend = async () => value(await h.service.status(agent(), run.runId)).spend;
    await h.later();
    expect(await spend()).toMatchObject({ actualMicros: 30_000, capMicros: 100_000, remainingMicros: 70_000 });
    await h.later(6_000);
    await spend();
    value(await h.service.control(agent(), run.runId, { action: 'cancel' }));
    await h.later();
    expect(await spend()).toMatchObject({ capMicros: 100_000, remainingMicros: 0, chargedMicros: 100_000 });
    expect(await h.ledger(run.runId)).toMatchObject({ hold: 100_000, settle: 100_000, open: 0 });
  });
});

describe('simulated ledger', () => {
  it.each([null, 1000])('accepts exactly one price version for competing holds with cap %s', async (capMicros) => {
    const db = openNodeSqlite();
    await ensureSchema(db);
    const ledger = new SimulatedLedger(db, () => T0);
    const runId = 'swr_versions';
    const hold = (priceVersion: string) => ledger.hold({ runId, owner: 'user-1', capMicros, priceVersion });
    const versions = ['tariff-a', 'tariff-b'];
    const replies = await Promise.all(versions.map(hold));
    expect(replies.filter((result) => result.ok)).toHaveLength(1);
    expect(replies.find((result) => !result.ok)).toMatchObject({ error: { code: 'idempotency_conflict' } });
    const winner = replies[0]?.ok ? 'tariff-a' : 'tariff-b';
    const other = winner === 'tariff-a' ? 'tariff-b' : 'tariff-a';
    if (capMicros !== null) expect((await ledger.raise({ runId, capMicros: 1500, within })).ok).toBe(true);
    expect((await ledger.settle({ runId, actualMicros: 400, unknownMicros: 0 })).ok).toBe(true);
    const entries = () =>
      db
        .prepare('SELECT price_version, kind, amount_micros FROM swarm_ledger ORDER BY seq')
        .all<{ price_version: string }>();
    const before = (await entries()).results;
    expect(before.every((row) => row.price_version === winner)).toBe(true);
    expect((await hold(winner)).ok).toBe(true);
    expect(await hold(other)).toMatchObject({ ok: false, error: { code: 'idempotency_conflict' } });
    expect((await entries()).results).toEqual(before);
  });

  it('holds no amount for a run without a cap and keeps the books balanced as its cost becomes known', async () => {
    const db = openNodeSqlite();
    await ensureSchema(db);
    const ledger = new SimulatedLedger(db, () => T0);
    const input = { runId: 'swr_1', owner: 'user-1', capMicros: null, priceVersion: 'simulated-1' };
    for (const missing of [undefined, Number.NaN, 0, -1, '5' as never]) {
      expect((await ledger.hold({ ...input, capMicros: missing as never })).ok).toBe(false);
    }
    expect(await ledger.lookup('swr_1')).toBeNull();
    await Promise.all([ledger.hold(input), ledger.hold(input)]);
    const held = { runId: 'swr_1', state: 'held', capMicros: null, chargedMicros: 0, returnedMicros: 0 };
    expect(await ledger.hold(input)).toEqual({ ok: true, hold: held });
    expect((await ledger.hold({ ...input, capMicros: 1_000 })).ok).toBe(false);
    expect((await ledger.raise({ runId: 'swr_1', capMicros: 1_000, within })).ok).toBe(false);
    const steps = [
      { actualMicros: 0, unknownMicros: 300, state: 'reconciling', returned: 0 },
      { actualMicros: 200, unknownMicros: 50, state: 'reconciling', returned: 50 },
      // The last call cost more than was reserved for it.
      { actualMicros: 700, unknownMicros: 0, state: 'settled', returned: 0 },
      { actualMicros: 700, unknownMicros: 0, state: 'settled', returned: 0 },
    ];
    for (const { state, returned, ...amounts } of steps) {
      expect(await ledger.settle({ runId: 'swr_1', ...amounts })).toMatchObject({
        ok: true,
        hold: { state, capMicros: null, chargedMicros: amounts.actualMicros, returnedMicros: returned },
      });
      const { results } = await db
        .prepare(
          `SELECT SUM(CASE kind WHEN 'hold' THEN amount_micros ELSE -amount_micros END) AS open FROM swarm_ledger`,
        )
        .all();
      expect(results).toEqual([{ open: 0 }]);
    }
    expect((await ledger.settle({ runId: 'swr_1', actualMicros: 701, unknownMicros: 0 })).ok).toBe(false);
    // A run held with a cap cannot be held without one.
    await ledger.hold({ ...input, runId: 'swr_2', capMicros: 1_000 });
    expect((await ledger.hold({ ...input, runId: 'swr_2' })).ok).toBe(false);
  });

  it('balances whatever order its operations come in', async () => {
    const db = openNodeSqlite();
    await ensureSchema(db);
    const ledger = new SimulatedLedger(db, () => T0);
    const input = { runId: 'swr_1', owner: 'user-1', capMicros: 1_000, priceVersion: 'simulated-1' };
    const holds = await Promise.all([ledger.hold(input), ledger.hold(input), ledger.hold(input)]);
    expect(holds.every((answer) => answer.ok)).toBe(true);
    expect((await ledger.hold({ ...input, capMicros: 2_000 })).ok).toBe(false);
    expect((await ledger.hold({ ...input, owner: 'user-2' })).ok).toBe(false);
    expect((await ledger.raise({ runId: 'swr_1', capMicros: 1_500, within })).ok).toBe(true);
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
    expect((await ledger.raise({ runId: 'swr_1', capMicros: 9_000, within })).ok).toBe(false);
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
