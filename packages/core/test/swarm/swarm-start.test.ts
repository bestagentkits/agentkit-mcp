import { describe, expect, it } from 'vitest';
import { sqlAuditSink } from '../../src/audit/audit.js';
import { SWARM_LIMITS } from '../../src/swarm/limits.js';
import { createSwarmService, type StartView, type SwarmService } from '../../src/swarm/service.js';
import type { OperatorLimits } from '../../src/swarm/spend-limits.js';
import type { WorkStart } from '../../src/swarm/terms.js';
import {
  ACCOUNT_PAGE,
  APPROVED_PRESET,
  agent,
  CONSOLE,
  code,
  createSwarmHarness,
  interrupting,
  owner,
  T0,
  task,
  value,
} from './swarm-harness.js';

const USD = 1_000_000;
const HANG = [{ do: 'hang' }] as const;
/** The account page: the person, signed in directly, with a token that can manage and nothing else. */
const accountPage = (overrides = {}) =>
  agent({ clientId: ACCOUNT_PAGE, grantId: 'page', scopes: ['mcp:manage'], ...overrides });
const unnamed = (key = 'key-1') => task(key, { capMicros: undefined });

it('lets only the named person start runs where the operator says so', async () => {
  const h = await createSwarmHarness(HANG);
  const { runId } = (await begin(h.service)).run;
  const only = (person?: string) => h.serviceOver(h.db, APPROVED_PRESET, undefined, undefined, undefined, person, true);
  for (const closed of [only('somebody-else'), only()]) {
    expect(await closed.preview(agent(), task('key-2'))).toMatchObject({
      error: { code: 'principal_not_allowed', message: expect.stringContaining('Nothing was started') },
    });
    expect(code(await closed.start(agent(), unnamed('key-2'), 'mcp'))).toBe('principal_not_allowed');
    // A run from before stays readable, also through the same start call, and can be stopped.
    expect(await begin(closed)).toMatchObject({ run: { runId } });
    expect(value(await closed.status(agent(), runId)).runId).toBe(runId);
  }
  const mine = only(agent().subject);
  expect(value(await mine.preview(agent(), task('key-2'))).simulated).toBe(true);
  // Past the gate: only the run that still works is in the way.
  expect(code(await mine.start(agent(), unnamed('key-2'), 'mcp'))).toBe('run_limit');
  expect(value(await only().control(agent(), runId, { action: 'cancel', requestId: 'stop-1' })).runId).toBe(runId);
});

type Harness = Awaited<ReturnType<typeof createSwarmHarness>>;
const lower = async (h: Harness, limits: { perRunMicros?: number; perDayMicros?: number }) =>
  value(await h.service.lowerLimits(owner(), limits));
/** What the account page does: read the limits, then set both. */
async function choose(h: Harness, limits: { perRunMicros: number | null; perDayMicros: number | null }) {
  const { version } = value(await h.service.limits(accountPage()));
  return value(await h.service.setLimits(accountPage(), { ...limits, version }));
}
async function begin(service: SwarmService, input: WorkStart = unnamed()) {
  const answer = value(await service.start(agent(), input, 'mcp'));
  if (answer.status !== 'started') throw new Error(`Expected a run: ${answer.message}`);
  return answer;
}
async function ask(service: SwarmService, input: WorkStart = unnamed()) {
  const answer = value(await service.start(agent(), input, 'mcp'));
  if (answer.status !== 'approval_required') throw new Error('Expected a question to the person');
  return answer;
}
const approve = async (h: Harness, answer: Extract<StartView, { status: 'approval_required' }>) =>
  value(await h.service.decideApproval(owner(), answer.approval.approvalId, 'approved'));

describe('starting within the limits', () => {
  it('starts at once and says what started, that nothing limits it, and how to end it', async () => {
    const h = await createSwarmHarness();
    expect(value(await h.service.preview(agent(), unnamed()))).toMatchObject({
      approvalRequired: false,
      terms: { capMicros: null },
    });
    const first = await begin(h.service);
    expect(first.run.spend.capMicros).toBeNull();
    expect(first.message).toMatch(/Started.*Compare three sources.*no spending limit.*end it/s);
    expect(h.link.state.submitted[0]?.budget).toMatchObject({ capMicros: null, approvalId: null });
    expect(await h.rows('SELECT id FROM swarm_approvals')).toEqual([]);
    expect(await begin(h.service)).toMatchObject({ replayed: true, run: { runId: first.run.runId } });
  });

  it.each([
    ['the limit for each run', { perRunMicros: 7 * USD }, 7 * USD],
    ['what is left of the day', { perDayMicros: 9 * USD }, 9 * USD],
    ['the smaller of the two', { perRunMicros: 7 * USD, perDayMicros: 6 * USD }, 6 * USD],
  ])('caps a run without an amount at %s', async (_what, limits, cap) => {
    const h = await createSwarmHarness();
    await lower(h, limits);
    const { run, message } = await begin(h.service);
    expect(run.spend.capMicros).toBe(cap);
    expect(message).toContain(`${cap / USD}.00 USD`);
  });

  it.each([
    ['the amount passes the limit for each run', { perRunMicros: 2 * USD }, 3 * USD, 3 * USD],
    ['the amount passes what is left of the day', { perDayMicros: 6 * USD }, 7 * USD, 7 * USD],
    ['less than 5 USD of the day is left', { perDayMicros: 4 * USD }, undefined, 5 * USD],
    ['less than one run of the day is left', { perRunMicros: 3 * USD, perDayMicros: 2 * USD }, undefined, 3 * USD],
  ])('asks the person first when %s', async (_when, limits, capMicros, asked) => {
    const h = await createSwarmHarness();
    await lower(h, limits);
    const input = task('key-1', { capMicros });
    expect(value(await h.service.preview(agent(), input)).approvalRequired).toBe(true);
    const answer = await ask(h.service, input);
    expect(answer.approval.terms.capMicros).toBe(asked);
    expect(answer.message).toMatch(/Nothing has started/);
    expect(await h.rows('SELECT id FROM swarm_runs')).toEqual([]);
    await approve(h, answer);
    expect((await begin(h.service, input)).run.spend.capMicros).toBe(asked);
    // One approval is one run.
    await h.later();
    await h.service.list(agent(), { limit: 1, offset: 0 });
    expect(await h.rows("SELECT id FROM swarm_approvals WHERE state = 'used'")).toHaveLength(1);
  });

  it('starts without an approval once the person made room, raising or removing the limit', async () => {
    const h = await createSwarmHarness();
    await lower(h, { perRunMicros: 2 * USD });
    const input = task('key-1', { capMicros: 3 * USD });
    await ask(h.service, input);
    await choose(h, { perRunMicros: 3 * USD, perDayMicros: null });
    expect((await begin(h.service, input)).run.spend.capMicros).toBe(3 * USD);
    expect(await h.rows('SELECT state, decided_by FROM swarm_approvals')).toEqual([
      { state: 'used', decided_by: null },
    ]);
  });

  it('keeps an approval when a limit is raised and voids it when one is lowered', async () => {
    const h = await createSwarmHarness([...HANG]);
    await lower(h, { perRunMicros: USD });
    const input = task('key-1', { capMicros: 3 * USD });
    await approve(h, await ask(h.service, input));
    await choose(h, { perRunMicros: 2 * USD, perDayMicros: null });
    await lower(h, { perRunMicros: 1.5 * USD });
    expect(code(await h.service.start(agent(), input, 'mcp'))).toBe('approval_expired');
    const again = task('key-2', { capMicros: 3 * USD });
    await approve(h, await ask(h.service, again));
    await choose(h, { perRunMicros: 2 * USD, perDayMicros: null });
    expect((await begin(h.service, again)).run.spend.capMicros).toBe(3 * USD);
  });

  it('counts one raised and one lowered limit as lower', async () => {
    const h = await createSwarmHarness();
    await lower(h, { perRunMicros: USD });
    const input = task('key-1', { capMicros: 3 * USD });
    await approve(h, await ask(h.service, input));
    await choose(h, { perRunMicros: 2 * USD, perDayMicros: 50 * USD });
    expect(code(await h.service.start(agent(), input, 'mcp'))).toBe('approval_expired');
  });

  it('does not start under the same key once the person said no, also when it would fit now', async () => {
    const h = await createSwarmHarness();
    await lower(h, { perRunMicros: USD });
    const input = task('key-1', { capMicros: 3 * USD });
    const { approval } = await ask(h.service, input);
    value(await h.service.decideApproval(owner(), approval.approvalId, 'denied'));
    await choose(h, { perRunMicros: null, perDayMicros: null });
    expect(code(await h.service.start(agent(), input, 'mcp'))).toBe('approval_denied');
  });

  it('refuses a start that was denied while it was on its way', async () => {
    const h = await createSwarmHarness();
    await lower(h, { perRunMicros: USD });
    const input = task('key-1', { capMicros: 3 * USD });
    const { approval } = await ask(h.service, input);
    await choose(h, { perRunMicros: null, perDayMicros: null });
    const slow = interrupting(
      h.db,
      (sql) => sql.includes('INSERT INTO swarm_runs'),
      async () => {
        value(await h.service.decideApproval(owner(), approval.approvalId, 'denied'));
      },
    );
    expect(code(await h.serviceOver(slow.db).start(agent(), input, 'mcp'))).toBe('approval_denied');
    expect(await h.rows('SELECT id FROM swarm_runs')).toEqual([]);
  });

  it('never passes a limit of the operator, with or without an approval', async () => {
    const h = await createSwarmHarness();
    const operator: OperatorLimits = { perOwnerDayMicros: 4 * USD, perDayMicros: null };
    const service = h.serviceOver(h.db, APPROVED_PRESET, undefined, operator);
    expect(code(await service.start(agent(), task('key-1', { capMicros: 5 * USD }), 'mcp'))).toBe('gateway_limit');
    await lower(h, { perRunMicros: USD });
    const input = task('key-2', { capMicros: 3 * USD });
    await approve(h, await ask(service, input));
    const tighter = h.serviceOver(h.db, APPROVED_PRESET, undefined, { ...operator, perOwnerDayMicros: 2 * USD });
    expect(code(await tighter.start(agent(), input, 'mcp'))).toBe('gateway_limit');
    // Without an amount, the run gets what is left.
    await choose(h, { perRunMicros: null, perDayMicros: null });
    expect((await begin(service, unnamed('key-3'))).run.spend.capMicros).toBe(4 * USD);
  });

  it('asks again when a limit is set at the moment of the start', async () => {
    const h = await createSwarmHarness();
    const slow = interrupting(
      h.db,
      (sql) => sql.includes('INSERT INTO swarm_runs'),
      async () => void (await lower(h, { perRunMicros: USD })),
    );
    const answer = await h.serviceOver(slow.db).start(agent(), task('key-1', { capMicros: 3 * USD }), 'mcp');
    expect(value(answer).status).toBe('approval_required');
    expect(await h.rows('SELECT id FROM swarm_runs')).toEqual([]);
  });

  it.each([
    ['the operator', { perOwnerDayMicros: 7 * USD, perDayMicros: null }, null],
    ['the owner', undefined, { perDayMicros: 7 * USD }],
  ] as const)(
    'answers a repeated start with its run when that used up the limit of %s',
    async (_who, operator, limits) => {
      const h = await createSwarmHarness(HANG);
      if (limits) await lower(h, limits);
      const over = (db: Harness['db']) => h.serviceOver(db, APPROVED_PRESET, undefined, operator);
      const input = task('key-1', { capMicros: 5 * USD });
      let runId = '';
      // The same call gets through after this one saw no run, and before it reads the limits.
      const slow = interrupting(
        h.db,
        (sql) => sql.includes('SELECT * FROM swarm_approvals'),
        async () => {
          runId = (await begin(over(h.db), input)).run.runId;
        },
      );
      const again = await begin(over(slow.db), input);
      expect(slow.state.fired).toBe(true);
      expect(again).toMatchObject({ replayed: true, run: { runId } });
      expect(await h.rows('SELECT id FROM swarm_runs')).toHaveLength(1);
      expect(await h.rows('SELECT id FROM swarm_approvals')).toEqual([]);
    },
  );
});

describe('stopping an app', () => {
  it('refuses its new starts and requests until the person allows it again', async () => {
    const h = await createSwarmHarness([...HANG]);
    const { run } = await begin(h.service);
    value(await h.service.revokeClient(owner(), 'agent-client'));
    await h.later(60_000);
    expect(value(await h.service.status(owner(), run.runId)).finished).toBe(true);
    expect(code(await h.service.start(agent(), unnamed('key-2'), 'mcp'))).toBe('app_stopped');
    expect(code(await h.service.start(agent({ grantId: 'grant-2' }), unnamed('key-2'), 'mcp'))).toBe('app_stopped');
    expect(value(await h.service.controls(owner())).stoppedApps).toEqual([{ clientId: 'agent-client', stoppedAt: T0 }]);
    // Other apps, and other people with the same app, go on.
    expect(value(await h.service.start(agent({ clientId: 'other' }), unnamed(), 'mcp')).status).toBe('started');
    expect(value(await h.service.start(agent({ subject: 'user-2' }), unnamed(), 'mcp')).status).toBe('started');
    expect(code(await h.service.allowClient(agent(), 'agent-client'))).toBe('insufficient_scope');
    expect(value(await h.service.allowClient(owner(), 'agent-client')).stoppedApps).toEqual([]);
    // What it started before stays closed to it.
    expect(code(await h.service.result(agent(), run.runId))).toBe('access_revoked');
  });

  it.each(['INSERT INTO swarm_runs', 'INSERT INTO swarm_approvals'])(
    'stops an app whose request is already on its way (%s)',
    async (statement) => {
      const h = await createSwarmHarness();
      if (statement.endsWith('approvals')) await lower(h, { perRunMicros: USD });
      const slow = interrupting(
        h.db,
        (sql) => sql.includes(statement),
        async () => void value(await h.service.revokeClient(owner(), 'agent-client')),
      );
      const input = task('key-1', { capMicros: 3 * USD });
      expect(code(await h.serviceOver(slow.db).start(agent(), input, 'mcp'))).toBe('app_stopped');
      expect(await h.rows('SELECT id FROM swarm_runs')).toEqual([]);
      expect(await h.rows('SELECT id FROM swarm_approvals')).toEqual([]);
    },
  );
});

describe('raising and removing a limit', () => {
  it('is for the person on the account page alone', async () => {
    const h = await createSwarmHarness();
    await lower(h, { perRunMicros: USD });
    const { version } = value(await h.service.limits(accountPage()));
    const wanted = { perRunMicros: null, perDayMicros: null, version };
    for (const [caller, refusal] of [
      [agent(), 'insufficient_scope'],
      [owner(), 'insufficient_scope'],
      [owner({ scopes: ['mcp:manage', 'swarm:read', 'swarm:manage'] }), 'separation_of_duties'],
      [accountPage({ clientId: 'console' }), 'separation_of_duties'],
      // The authorization server lets an app ask for fewer scopes, so these alone prove nothing.
      [agent({ scopes: ['mcp:manage'] }), 'separation_of_duties'],
      [accountPage({ scopes: ['mcp:manage', 'mcp:invoke'] }), 'separation_of_duties'],
      [accountPage({ scopes: ['mcp:manage', 'swarm:run'] }), 'separation_of_duties'],
      [accountPage({ kind: 'delegated' }), 'principal_not_allowed'],
      [accountPage({ kind: 'service' }), 'principal_not_allowed'],
      [accountPage({ kind: 'enterprise' }), 'principal_not_allowed'],
    ] as const) {
      expect(code(await h.service.setLimits(caller, wanted)), JSON.stringify(caller)).toBe(refusal);
    }
    expect(value(await h.service.limits(owner())).perRunMicros).toBe(USD);
    expect(value(await h.service.setLimits(accountPage(), wanted))).toMatchObject({ perRunMicros: null });
    expect(await h.rows("SELECT action FROM audit_events WHERE action = 'swarm.limits.set'")).not.toEqual([]);
  });

  it('is for nobody while the gateway does not name the client of that page', async () => {
    const h = await createSwarmHarness();
    await lower(h, { perRunMicros: USD });
    const { version } = value(await h.service.limits(accountPage()));
    const unnamed = createSwarmService({
      db: h.db,
      audit: sqlAuditSink(h.db),
      runtime: h.link.runtime,
      now: () => h.clock.now,
      deciderClientId: CONSOLE,
    });
    const wanted = { perRunMicros: null, perDayMicros: null, version };
    for (const caller of [accountPage(), accountPage({ clientId: '' }), agent({ scopes: ['mcp:manage'] })]) {
      expect(code(await unnamed.setLimits(caller, wanted))).toBe('separation_of_duties');
    }
    expect(value(await unnamed.limits(owner())).perRunMicros).toBe(USD);
  });

  it('refuses a change made from limits that are no longer current, and takes a repeated one', async () => {
    const h = await createSwarmHarness();
    const { version } = value(await h.service.limits(accountPage()));
    await lower(h, { perDayMicros: 10 * USD });
    const wanted = { perRunMicros: 5 * USD, perDayMicros: 20 * USD, version };
    expect(code(await h.service.setLimits(accountPage(), wanted))).toBe('limits_changed');
    await choose(h, wanted);
    expect(value(await h.service.setLimits(accountPage(), wanted))).toMatchObject({ perDayMicros: 20 * USD });
  });

  it('tells only the person what the day has cost', async () => {
    const h = await createSwarmHarness();
    await h.started();
    expect(value(await h.service.limits(owner())).usedTodayMicros).toBe(SWARM_LIMITS.defaultCapMicros);
    expect(value(await h.service.limits(agent()))).not.toHaveProperty('usedTodayMicros');
  });
});
