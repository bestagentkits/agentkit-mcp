import { describe, expect, it } from 'vitest';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import { ensureSchema } from '../../src/store/sql.js';
import { SWARM_LIMITS } from '../../src/swarm/limits.js';
import type { LimitsInput } from '../../src/swarm/service.js';
import { NO_OPERATOR_LIMITS, type OperatorLimits } from '../../src/swarm/spend-limits.js';
import { stillRunnable } from '../../src/swarm/terms.js';
import { limitRaces } from './limit-races.js';
import {
  APPROVED_PRESET,
  agent,
  code,
  createSwarmHarness,
  FINISH,
  interrupting,
  owner,
  task,
  value,
} from './swarm-harness.js';

const USD = 1_000_000;
type Harness = Awaited<ReturnType<typeof createSwarmHarness>>;

const lower = async (h: Harness, input: LimitsInput, principal = agent()) => h.service.lowerLimits(principal, input);
const limited = (h: Harness, limits: Partial<OperatorLimits>) =>
  h.serviceOver(h.db, undefined, undefined, { ...NO_OPERATOR_LIMITS, ...limits });
const nextDay = (h: Harness) => {
  h.clock.now = Date.parse('2026-12-21T00:00:00Z');
};
/** Start, work to the end and settle: FINISH costs 30000. */
async function finished(h: Harness, key: string, principal = agent()) {
  const run = await h.started(principal, task(key));
  await h.later();
  await h.service.status(principal, run.runId);
  await h.later();
  await h.service.status(principal, run.runId);
  return run.runId;
}
const left = async (h: Harness) => value(await h.service.limits(agent())).leftTodayMicros;

describe('the limits an owner sets', () => {
  it('has none until one is set, and then says what is left of the day', async () => {
    const h = await createSwarmHarness();
    expect(value(await h.service.limits(agent()))).toEqual({
      perRunMicros: null,
      perDayMicros: null,
      perMonthMicros: null,
      gatewayPerDayMicros: null,
      leftTodayMicros: null,
      leftThisMonthMicros: null,
      dayEndsAt: Date.parse('2026-12-21T00:00:00Z'),
      monthEndsAt: Date.parse('2027-01-01T00:00:00Z'),
      clientId: 'agent-client',
      apps: [],
      version: 0,
      settingsUrl: null,
      simulated: true,
    });
    await finished(h, 'key-1');
    expect(value(await lower(h, { perDayMicros: 8 * USD }))).toMatchObject({
      perRunMicros: null,
      perDayMicros: 8 * USD,
      leftTodayMicros: 8 * USD - 30_000,
      workingRuns: [],
    });
    nextDay(h);
    expect(await left(h)).toBe(8 * USD);
  });

  it('only ever gets smaller, for the person as for an agent', async () => {
    const h = await createSwarmHarness();
    value(await lower(h, { perRunMicros: 3 * USD, perDayMicros: 9 * USD }));
    const before = value(await h.service.limits(agent()));
    for (const input of [
      { perRunMicros: 3 * USD + 1 },
      { perDayMicros: null },
      // One that is smaller does not carry the other one along.
      { perRunMicros: 2 * USD, perDayMicros: 10 * USD },
    ]) {
      const answer = await lower(h, input);
      expect(code(answer)).toBe('limit_not_lowered');
      if (!answer.ok) expect(answer.error.remediation).toMatch(/smaller|lower/i);
    }
    expect(value(await h.service.limits(agent()))).toEqual(before);
    value(await lower(h, { perRunMicros: 2 * USD }));
    // The same again changes nothing and leaves no second trace.
    value(await lower(h, { perRunMicros: 2 * USD }));
    expect(value(await h.service.limits(agent()))).toMatchObject({ perRunMicros: 2 * USD, perDayMicros: 9 * USD });
    const audited = await h.rows<{ detail: string }>(
      "SELECT detail FROM audit_events WHERE action = 'swarm.limits.lower' AND outcome = 'success' ORDER BY rowid",
    );
    expect(audited.map(({ detail }) => JSON.parse(detail))).toEqual([
      { fromPerRunMicros: null, fromPerDayMicros: null, perRunMicros: 3 * USD, perDayMicros: 9 * USD },
      { fromPerRunMicros: 3 * USD, fromPerDayMicros: 9 * USD, perRunMicros: 2 * USD, perDayMicros: 9 * USD },
    ]);
  });

  it('takes the right to start runs to lower one, and touches one owner only', async () => {
    const h = await createSwarmHarness();
    expect(code(await lower(h, { perRunMicros: USD }, agent({ scopes: ['swarm:read'] })))).toBe('insufficient_scope');
    expect(code(await h.service.limits(agent({ scopes: [] })))).toBe('insufficient_scope');
    expect(code(await h.service.limits(undefined))).not.toBe('ok');
    value(await lower(h, { perRunMicros: USD }, agent({ subject: 'user-2' })));
    // The person can do it from the console, too.
    value(await lower(h, { perDayMicros: USD }, owner({ subject: 'user-2' })));
    expect(value(await h.service.limits(agent())).perRunMicros).toBeNull();
  });

  it('asks about an amount above a limit, and gives a run without one what the limit allows', async () => {
    const h = await createSwarmHarness();
    value(await lower(h, { perRunMicros: 2 * USD }));
    const input = task('key-1', { capMicros: 3 * USD });
    expect(value(await h.service.preview(agent(), input))).toMatchObject({ approvalRequired: true });
    expect(await h.rows('SELECT id FROM swarm_approvals')).toEqual([]);
    expect(value(await h.service.start(agent(), input, 'mcp')).status).toBe('approval_required');
    const unnamed = task('key-2', { capMicros: undefined });
    expect(value(await h.service.preview(agent(), unnamed))).toMatchObject({
      approvalRequired: false,
      terms: { capMicros: 2 * USD },
    });
    expect((await h.started(agent(), unnamed)).spend.capMicros).toBe(2 * USD);
  });

  it('asks once little of the day is left, and starts at once again on the next', async () => {
    const h = await createSwarmHarness();
    await finished(h, 'key-1');
    value(await lower(h, { perDayMicros: 5 * USD }));
    const next = task('key-2', { capMicros: undefined });
    expect(value(await h.service.start(agent(), next, 'mcp')).status).toBe('approval_required');
    nextDay(h);
    expect((await h.started(agent(), next)).spend.capMicros).toBe(5 * USD);
  });

  it('no longer counts an approval from before a limit was lowered', async () => {
    const h = await createSwarmHarness();
    await h.approved(agent(), task('approved'));
    const asked = value(await h.service.start(agent(), task('pending'), 'mcp'));
    if (asked.status !== 'approval_required') throw new Error('Expected an approval request');
    value(await lower(h, { perRunMicros: 10 * USD }));
    // Also when the approved amount would still fit.
    for (const key of ['approved', 'pending']) {
      expect(code(await h.service.start(agent(), task(key), 'mcp')), key).toBe('approval_expired');
    }
    const { approvalId } = asked.approval;
    expect(value(await h.service.approvals(owner(), { limit: 10, offset: 0 })).approvals).toEqual([]);
    expect(code(await h.service.decideApproval(owner(), approvalId, 'approved'))).toBe('approval_expired');
    expect(value(await h.service.decideApproval(owner(), approvalId, 'denied')).state).toBe('denied');
    expect(await h.rows('SELECT id FROM swarm_runs')).toEqual([]);
    expect(value(await h.service.start(agent(), task('again'), 'mcp')).status).toBe('approval_required');
  });

  it('makes room for new requests when a limit was lowered', async () => {
    const h = await createSwarmHarness();
    await h.asking();
    const clients = Array.from({ length: SWARM_LIMITS.openApprovalsPerOwner / SWARM_LIMITS.openApprovalsPerClient });
    const ask = async (client: number, key: string) =>
      h.service.start(agent({ clientId: `client-${client}` }), task(key), 'mcp');
    const askAll = async (round: string) => {
      for (const client of clients.keys()) {
        for (let index = 0; index < SWARM_LIMITS.openApprovalsPerClient; index += 1) {
          expect(value(await ask(client, `${round}-${index}`)).status).toBe('approval_required');
        }
        expect(code(await ask(client, `${round}-more`))).toBe('too_many_approvals');
      }
      // Also not from a client that has none waiting.
      expect(code(await ask(clients.length, `${round}-other`))).toBe('too_many_approvals');
    };
    await askAll('before');
    value(await lower(h, { perRunMicros: 10 * USD }));
    // Nobody can decide the earlier requests any more, so they do not count either.
    expect(value(await h.service.approvals(owner(), { limit: 50, offset: 0 })).approvals).toEqual([]);
    await askAll('after');
  });

  it('stores only so many requests however often a limit is lowered', async () => {
    const h = await createSwarmHarness();
    await h.asking();
    const { openApprovalsPerClient, openApprovalsPerOwner, supersededApprovalsFactor } = SWARM_LIMITS;
    const perClient = openApprovalsPerClient * supersededApprovalsFactor;
    const perOwner = openApprovalsPerOwner * supersededApprovalsFactor;
    let limit = 10 * USD;
    const ask = async (client: number, key: string) => {
      limit -= 1;
      const principal = agent({ clientId: `client-${client}` });
      value(await lower(h, { perRunMicros: limit }, principal));
      return h.service.start(principal, task(key), 'mcp');
    };
    const refused = async (client: number) => {
      const answer = await ask(client, 'one-more');
      expect(code(answer)).toBe('too_many_approvals');
      // Nobody can decide the earlier ones any more, so the answer says that waiting helps.
      if (!answer.ok) expect(answer.error.remediation).toMatch(/30 minutes/);
    };
    for (let client = 0; client < perOwner / perClient; client += 1) {
      for (let n = 0; n < perClient; n += 1) {
        expect(value(await ask(client, `key-${n}`)).status).toBe('approval_required');
      }
      await refused(client);
    }
    // Also not from a client that has none waiting.
    await refused(perOwner / perClient);
    expect(await h.rows('SELECT COUNT(*) AS stored FROM swarm_approvals')).toEqual([{ stored: perOwner }]);
    h.clock.now += SWARM_LIMITS.approvalTtlMs;
    expect(value(await ask(0, 'later')).status).toBe('approval_required');
  });

  it('starts nothing when a limit is lowered right before the run is stored', async () => {
    const h = await createSwarmHarness();
    await h.approved();
    const { db, state } = interrupting(
      h.db,
      (sql) => sql.includes('INSERT INTO swarm_runs'),
      async () => void value(await lower(h, { perRunMicros: USD })),
    );
    await ensureSchema(db);
    expect(code(await h.serviceOver(db).start(agent(), task(), 'mcp'))).toBe('approval_expired');
    expect(state.fired).toBe(true);
    expect(await h.rows('SELECT id FROM swarm_runs')).toEqual([]);
    expect(await h.rows('SELECT run_id FROM swarm_ledger')).toEqual([]);
  });

  it('leaves a run that already works alone, names it, and says how to end it', async () => {
    const h = await createSwarmHarness([{ do: 'hang' }]);
    const run = await h.started();
    const lowered = value(await lower(h, { perRunMicros: USD, perDayMicros: 2 * USD }));
    expect(lowered.workingRuns).toEqual([{ runId: run.runId, goal: run.goal, state: run.state }]);
    expect(lowered.message).toContain(run.runId);
    expect(lowered.message).toMatch(/Cancel it/);
    expect(lowered.leftTodayMicros).toBe(0);
    expect(value(await h.service.status(agent(), run.runId)).spend.capMicros).toBe(5 * USD);
    // Another app learns that a run is working, not which.
    const other = value(await lower(h, { perRunMicros: USD }, agent({ clientId: 'other-client' })));
    expect(other.workingRuns).toEqual([]);
    expect(JSON.stringify(other)).not.toContain(run.runId);
    expect(other.message).toMatch(/another app/);
  });
});

describe('the limits of the operator', () => {
  it('counts each owner alone, and everyone together', async () => {
    const h = await createSwarmHarness([{ do: 'hang' }]);
    const first = agent();
    const second = agent({ subject: 'user-2' });
    await h.started(first);
    const perOwner = limited(h, { perOwnerDayMicros: 5 * USD });
    expect(value(await perOwner.limits(first))).toMatchObject({ gatewayPerDayMicros: 5 * USD, leftTodayMicros: 0 });
    expect(value(await perOwner.limits(second)).leftTodayMicros).toBe(5 * USD);
    expect(code(await perOwner.start(first, task('key-2'), 'mcp'))).toBe('gateway_limit');
    expect(value(await perOwner.start(second, task(), 'mcp')).status).toBe('started');
    const all = limited(h, { perDayMicros: 5 * USD });
    expect(code(await all.start(second, task('key-2'), 'mcp'))).toBe('gateway_limit');
    // What others used is told to nobody.
    expect(value(await all.limits(second)).leftTodayMicros).toBeNull();
    const refused = await limited(h, { perDayMicros: 12 * USD }).preview(second, task('key-2', { capMicros: 9 * USD }));
    expect(refused).toMatchObject({ ok: false, error: { code: 'gateway_limit' } });
    // Only the amount the caller asked for.
    expect(refused.ok ? [] : refused.error.message.match(/\d+\.\d+/g)).toEqual(['9.00']);
  });

  it('refuses a raise above it, but lets a person pass their own', async () => {
    const h = await createSwarmHarness([{ do: 'hang' }]);
    const run = await h.started();
    await h.fake.settle();
    value(await lower(h, { perRunMicros: USD, perDayMicros: USD }));
    const service = limited(h, { perOwnerDayMicros: 8 * USD });
    const raise = (capMicros: number) => service.decide(owner(), run.runId, { action: 'raise_cap', capMicros });
    expect(code(await raise(9 * USD))).toBe('gateway_limit');
    expect(await h.ledger(run.runId)).toMatchObject({ hold: 5 * USD });
    expect(value(await raise(8 * USD)).spend.capMicros).toBe(8 * USD);
    expect(await h.ledger(run.runId)).toMatchObject({ hold: 8 * USD });
  });

  it('says how far a cap can go on the day its run started, also after midnight', async () => {
    const h = await createSwarmHarness([{ do: 'hang' }]);
    h.clock.now = Date.parse('2026-12-20T23:30:00Z');
    const run = await h.started();
    await h.fake.settle();
    const raise = (limits: Partial<OperatorLimits>) =>
      limited(h, limits).decide(owner(), run.runId, { action: 'raise_cap', capMicros: 10 * USD });
    nextDay(h);
    const own = await raise({ perOwnerDayMicros: 8 * USD });
    const everyone = await raise({ perDayMicros: 8 * USD });
    for (const answer of [own, everyone]) {
      if (answer.ok) throw new Error('Expected a refusal');
      expect(answer.error.code).toBe('gateway_limit');
      expect(answer.error.message).toMatch(/counts toward the day it started/);
      expect(answer.error.message).not.toMatch(/today/i);
      // Another day never helps a run that counts toward its first.
      expect(answer.error.remediation).not.toMatch(/00:00/);
    }
    expect(own.ok ? '' : own.error.message).toContain('at most 8.00 USD');
    expect(everyone.ok ? '' : everyone.error.message).not.toMatch(/\d/);
    const none = await raise({ perOwnerDayMicros: 4 * USD });
    expect(none.ok ? '' : none.error.message).toContain('cannot be raised');
  });

  it('counts what a provider charged above the cap of a run, which the owner does not pay', async () => {
    const h = await createSwarmHarness([{ do: 'model', worstMicros: 50_000, actualMicros: 18 * USD }, { do: 'hang' }]);
    const run = await h.started();
    value(await lower(h, { perDayMicros: 30 * USD }));
    const perOwner = limited(h, { perOwnerDayMicros: 20 * USD });
    const all = limited(h, { perDayMicros: 20 * USD });
    const counted = async (what: string) => {
      expect(value(await h.service.limits(agent())).leftTodayMicros, what).toBe(25 * USD);
      expect(value(await perOwner.limits(agent())).leftTodayMicros, what).toBe(2 * USD);
      const input = task('key-2', { capMicros: 3 * USD });
      expect(code(await perOwner.preview(agent(), input)), what).toBe('gateway_limit');
      expect(code(await all.preview(agent({ subject: 'user-2' }), input)), what).toBe('gateway_limit');
    };
    await h.later();
    await h.service.status(agent(), run.runId);
    await counted('while it works');
    const raise = (service: typeof all, capMicros: number) =>
      service.decide(owner(), run.runId, { action: 'raise_cap', capMicros });
    // Its cost is within the new cap, so it does not count next to it.
    expect(value(await raise(perOwner, 19 * USD)).spend.capMicros).toBe(19 * USD);
    expect(value(await perOwner.limits(agent())).leftTodayMicros).toBe(USD);
  });

  it('keeps counting that cost once the run ended, also in the step that starts another', async () => {
    const h = await createSwarmHarness([{ do: 'model', worstMicros: 50_000, actualMicros: 18 * USD }, ...FINISH]);
    const run = await h.started();
    const other = agent({ subject: 'user-2' });
    const input = task('key-2', { capMicros: 3 * USD });
    await h.approved(other, input);
    const { db, state } = interrupting(
      h.db,
      (sql) => sql.includes('INSERT INTO swarm_runs'),
      async () => {
        // The cost becomes known between the check of the other start and its write.
        await h.later();
        await h.service.status(agent(), run.runId);
        value(await h.service.control(agent(), run.runId, { action: 'cancel' }));
        await h.later();
        await h.service.status(agent(), run.runId);
      },
    );
    await ensureSchema(db);
    const service = h.serviceOver(db, undefined, undefined, { ...NO_OPERATOR_LIMITS, perDayMicros: 20 * USD });
    expect(code(await service.start(other, input, 'mcp'))).toBe('gateway_limit');
    expect(state.fired).toBe(true);
    expect(await h.ledger(run.runId)).toMatchObject({ settle: 5 * USD, open: 0 });
    expect(await h.rows('SELECT id FROM swarm_runs')).toHaveLength(1);
  });
});

describe('what a day has cost', () => {
  const DAY_LIMIT = 9 * USD;

  it('holds the cap in the same step that creates the run', async () => {
    const h = await createSwarmHarness();
    const id = await h.abandoned();
    expect(await h.ledger(id)).toEqual({ hold: 5 * USD, settle: 0, release: 0, unknown: 0, open: 5 * USD });
    value(await lower(h, { perDayMicros: DAY_LIMIT }));
    expect(await left(h)).toBe(4 * USD);
  });

  it('never reads a run without a cap as costing nothing', async () => {
    const h = await createSwarmHarness();
    const id = await h.abandoned(task('key-1', { capMicros: undefined }));
    value(await lower(h, { perDayMicros: DAY_LIMIT }));
    const everyone = limited(h, { perDayMicros: 50 * USD });
    const refused = async (what: string) => {
      expect(await left(h), what).toBe(0);
      expect(value(await h.service.preview(agent(), task('key-2'))).approvalRequired, what).toBe(true);
      expect(code(await everyone.start(agent({ subject: 'user-2' }), task(), 'mcp')), what).toBe('gateway_limit');
    };
    await refused('waiting');
    await h.service.status(agent(), id);
    await refused('working');
    // Its end was never reported.
    await h.rows("UPDATE swarm_runs SET phase = 'ended', state = 'failed', snapshot = NULL");
    await refused('lost');
    await h.rows(
      'UPDATE swarm_runs SET snapshot = ?',
      JSON.stringify({ state: 'running', spend: { actualMicros: 1, heldMicros: 0, unknownMicros: 0 } }),
    );
    await refused('lost while working');
    // Reported by the runtime as over: what it says counts.
    await h.rows(
      'UPDATE swarm_runs SET snapshot = ?',
      JSON.stringify({ state: 'completed', spend: { actualMicros: 2 * USD, heldMicros: 0, unknownMicros: USD } }),
    );
    expect(await left(h)).toBe(6 * USD);
    await h.rows('UPDATE swarm_runs SET snapshot = NULL, submitted_at = NULL');
    expect(await left(h)).toBe(9 * USD);
  });

  it('counts the whole cap of a run that has one and was lost', async () => {
    const h = await createSwarmHarness();
    await h.started();
    value(await lower(h, { perDayMicros: DAY_LIMIT }));
    await h.rows("UPDATE swarm_runs SET phase = 'ended', state = 'failed', snapshot = NULL");
    expect(await left(h)).toBe(4 * USD);
    await h.rows('DELETE FROM swarm_ledger');
    expect(await left(h)).toBe(4 * USD);
  });

  it('counts a run toward the day it started', async () => {
    const h = await createSwarmHarness([{ do: 'hang' }]);
    h.clock.now = Date.parse('2026-12-20T23:59:59.999Z');
    await h.started();
    value(await lower(h, { perDayMicros: DAY_LIMIT }));
    expect(await left(h)).toBe(4 * USD);
    nextDay(h);
    expect(await left(h)).toBe(DAY_LIMIT);
  });
});

describe('terms without a cap', () => {
  it('do not run on', async () => {
    const h = await createSwarmHarness();
    const { terms } = value(await h.service.preview(agent(), task()));
    expect(stillRunnable(terms, APPROVED_PRESET, 1)).toBe(true);
    expect(stillRunnable({ ...terms, capMicros: null }, APPROVED_PRESET, 1)).toBe(false);
  });
});

describe('starts at the same moment', () => {
  const races = limitRaces(openNodeSqlite);
  it('never pass a limit with caps the callers named', races.namedCaps);
  it('never pass a limit with caps the gateway offers', races.offeredCaps);
  it('hold once for the same call', races.sameCall);
  it('are named or refused when a limit is lowered', races.startAndLower);
  it('need a decision when a limit is lowered first', races.lowerAndStart);
  it('never pass a limit when caps are raised', races.raises);
  it('keep the limits of a month and of an app', races.monthAndApp);
  it('never make a limit larger when two callers lower it', races.lowerings);
});
