import { describe, expect, it } from 'vitest';
import { SWARM_LIMITS } from '../../src/swarm/limits.js';
import { ACCOUNT_PAGE, agent, code, createSwarmHarness, owner, task, value } from './swarm-harness.js';

const USD = 1_000_000;
type Harness = Awaited<ReturnType<typeof createSwarmHarness>>;

/** The person on the account page, the only one who can allow more. */
const account = () => agent({ clientId: ACCOUNT_PAGE, grantId: 'account', scopes: ['mcp:manage'] });
const other = () => agent({ clientId: 'other-client', grantId: 'grant-2' });
const named = (key: string, capMicros: number | undefined = undefined) => task(key, { capMicros });

/** Start, work to the end and settle: FINISH costs 30000. */
async function finished(h: Harness, key: string, principal = agent()) {
  const run = await h.started(principal, task(key));
  await h.later();
  await h.service.status(principal, run.runId);
  await h.later();
  await h.service.status(principal, run.runId);
  return run.runId;
}
const limits = async (h: Harness, principal = agent()) => value(await h.service.limits(principal));

describe('a limit for a month', () => {
  it('counts earlier days, gives an unnamed run what is left and starts again next month', async () => {
    const h = await createSwarmHarness();
    value(await h.service.lowerLimits(agent(), { perMonthMicros: 6 * USD }));
    await finished(h, 'key-1');
    h.clock.now = Date.parse('2026-12-28T10:00:00Z');
    expect(await limits(h)).toMatchObject({ leftTodayMicros: null, leftThisMonthMicros: 6 * USD - 30_000 });
    const asked = value(await h.service.start(agent(), named('key-2', 6 * USD), 'mcp'));
    expect(asked).toMatchObject({ status: 'approval_required' });
    if (asked.status === 'approval_required') expect(asked.message).toMatch(/limit for this month is 6\.00 USD/);
    expect((await h.started(agent(), named('key-3'))).spend.capMicros).toBe(6 * USD - 30_000);
    h.clock.now = Date.parse('2027-01-01T00:00:00Z');
    expect((await limits(h)).leftThisMonthMicros).toBe(6 * USD);
  });

  it('still counts a run whose records were deleted', async () => {
    const h = await createSwarmHarness();
    value(await h.service.lowerLimits(agent(), { perMonthMicros: 6 * USD }));
    value(await h.service.lowerLimits(agent(), { perMonthMicros: 6 * USD, clientId: 'agent-client' }));
    const runId = await finished(h, 'key-1');
    await h.rows('DELETE FROM swarm_runs WHERE id = ?', runId);
    expect((await limits(h)).leftThisMonthMicros).toBe(6 * USD - 30_000);
  });
});

describe('limits for one app', () => {
  it('bind that app alone, and are listed to it and to the person', async () => {
    const h = await createSwarmHarness();
    value(await h.service.lowerLimits(agent(), { perRunMicros: USD, clientId: 'agent-client' }));
    const mine = { clientId: 'agent-client', perRunMicros: USD, perDayMicros: null, perMonthMicros: null };
    expect((await limits(h)).apps).toEqual([mine]);
    expect((await limits(h, other())).apps).toEqual([]);
    expect((await limits(h, owner())).apps).toEqual([mine]);
    expect(value(await h.service.preview(agent(), named('key-1', 2 * USD)))).toMatchObject({ approvalRequired: true });
    expect(value(await h.service.preview(other(), named('key-1', 2 * USD)))).toMatchObject({ approvalRequired: false });
    expect((await h.started(agent(), named('key-2'))).spend.capMicros).toBe(USD);
  });

  it('count only what that app started', async () => {
    const h = await createSwarmHarness();
    value(
      await h.service.lowerLimits(owner(), {
        perDayMicros: 5 * USD,
        clientId: 'other-client',
      }),
    );
    await finished(h, 'key-1');
    expect((await limits(h, other())).leftTodayMicros).toBe(5 * USD);
    await finished(h, 'key-2', other());
    expect((await limits(h, other())).leftTodayMicros).toBe(5 * USD - 30_000);
  });

  it('are set by an app only for itself, and raised or removed only by the person', async () => {
    const h = await createSwarmHarness();
    expect(code(await h.service.lowerLimits(agent(), { perRunMicros: USD, clientId: 'other-client' }))).toBe(
      'principal_not_allowed',
    );
    value(await h.service.lowerLimits(agent(), { perDayMicros: USD, clientId: 'agent-client' }));
    expect(code(await h.service.lowerLimits(agent(), { perDayMicros: 2 * USD, clientId: 'agent-client' }))).toBe(
      'limit_not_lowered',
    );
    const { version } = await limits(h);
    const removed = value(
      await h.service.setLimits(account(), {
        perRunMicros: null,
        perDayMicros: null,
        perMonthMicros: null,
        clientId: 'agent-client',
        version,
      }),
    );
    expect(removed).toMatchObject({ apps: [], version: version + 1, perDayMicros: null });
  });

  it('keep the month of the owner when a change leaves it out', async () => {
    const h = await createSwarmHarness();
    value(await h.service.lowerLimits(agent(), { perMonthMicros: 8 * USD }));
    const set = value(await h.service.setLimits(account(), { perRunMicros: USD, perDayMicros: null, version: 1 }));
    expect(set).toMatchObject({ perRunMicros: USD, perMonthMicros: 8 * USD });
  });

  it('end the open approvals when they get smaller', async () => {
    const h = await createSwarmHarness();
    await h.approved(agent(), task('key-1'));
    value(
      await h.service.lowerLimits(agent(), {
        perRunMicros: SWARM_LIMITS.smallestLimitMicros,
        clientId: 'agent-client',
      }),
    );
    expect(code(await h.service.start(agent(), task('key-1'), 'mcp'))).toBe('approval_expired');
  });

  it('end only the approvals of that app when its limit gets smaller', async () => {
    const h = await createSwarmHarness();
    const mine = await h.approved(agent(), task('key-1'));
    const theirs = await h.approved(other(), task('key-2'));
    value(await h.service.lowerLimits(owner(), { perMonthMicros: 100 * USD, clientId: 'agent-client' }));
    const states = await h.rows<{ id: string; current: number }>(
      `SELECT id, limits_version = (SELECT limits_version FROM swarm_controls c WHERE c.owner = a.owner) AS current
       FROM swarm_approvals a`,
    );
    expect(Object.fromEntries(states.map((row) => [row.id, row.current]))).toEqual({ [mine]: 0, [theirs]: 1 });
    expect(code(await h.service.start(agent(), task('key-1'), 'mcp'))).toBe('approval_expired');
    expect(value(await h.service.start(other(), task('key-2'), 'mcp'))).toMatchObject({ status: 'started' });
  });

  it('are named when a month of one app makes a start ask', async () => {
    const h = await createSwarmHarness();
    value(await h.service.lowerLimits(agent(), { perMonthMicros: USD, clientId: 'agent-client' }));
    const asked = value(await h.service.start(agent(), named('key-1', 2 * USD), 'mcp'));
    if (asked.status !== 'approval_required') throw new Error('expected a question');
    expect(asked.message).toMatch(/limit for this app this month is 1\.00 USD/);
  });
});
