import { describe, expect, it } from 'vitest';
import { openNodeSqlite } from '../../src/store/node-sqlite.js';
import { SWARM_LIMITS } from '../../src/swarm/limits.js';
import { limitRaces, g2Harness as setup } from './limit-races.js';
import { agent, code, owner, task, value } from './swarm-harness.js';

const HOUR = 3_600_000;
const team = () => task('team', { tasks: [{ task: 'Check the source' }, { task: 'Check the numbers' }] });

describe('staging G2 operating limits', () => {
  it(
    'admits two concurrent starts across clients, holds both and stops only this owner',
    limitRaces(openNodeSqlite).twoSlots,
  );

  it('pins the team deadline, keeps data retention separate, and replays a start after rollback', async () => {
    const h = await setup();
    const input = team();
    const quote = await h.quote(input);
    expect(quote.limits).toMatchObject({ runningRuns: 2, attempts: 4, maxDurationMs: 12 * HOUR, concurrentWorkers: 2 });
    expect(quote.terms).toMatchObject({ maxAttempts: 4, maxDurationMs: 12 * HOUR });
    expect(quote.plan?.join(' ')).toContain('12 hours');
    expect(value(await h.trial.start(agent(), input, 'mcp')).status).toBe('started');
    const [request] = h.link.state.submitted;
    if (!request) throw new Error('Missing dispatch');
    expect(request.deadlineAt - request.createdAt).toBe(12 * HOUR);
    expect(request.expiresAt - request.deadlineAt).toBe(SWARM_LIMITS.retentionMs);
    expect(request.limits.maxAttempts).toBe(4);
    expect(value(await h.standard.start(agent(), input, 'mcp'))).toMatchObject({ status: 'started', replayed: true });
    expect(h.link.state.submitted).toHaveLength(1);
    expect(await h.rows("SELECT seq FROM swarm_ledger WHERE kind = 'hold'")).toHaveLength(1);
  });

  it('gives a single assignment exactly three retries without extending its time or spending cap', async () => {
    const h = await setup();
    expect((await h.quote()).limits).toMatchObject({
      runningRuns: 2,
      attempts: 4,
      maxDurationMs: 2 * HOUR,
      concurrentWorkers: 1,
    });
    const started = value(await h.trial.start(agent(), task(), 'mcp'));
    if (started.status !== 'started') throw new Error('Expected a start');
    await h.fake.settle();
    for (let i = 0; i < 4; i++) await h.later(SWARM_LIMITS.attemptLeaseMs);
    expect(h.fake.executor.dispatched).toHaveLength(4);
    expect(value(await h.trial.status(agent(), started.run.runId))).toMatchObject({ finished: true, state: 'failed' });
    expect(await h.rows("SELECT seq FROM swarm_ledger WHERE kind = 'hold'")).toHaveLength(1);
  });

  it('does not raise the duration or retries of a previously approved team', async () => {
    const h = await setup();
    await h.asking();
    const input = team();
    const asked = value(await h.standard.start(agent(), input, 'mcp'));
    if (asked.status !== 'approval_required') throw new Error('Expected approval');
    expect(asked.approval.terms).not.toHaveProperty('maxAttempts');
    value(await h.standard.decideApproval(owner(), asked.approval.approvalId, 'approved'));
    expect(value(await h.trial.start(agent(), input, 'mcp')).status).toBe('started');
    const [request] = h.link.state.submitted;
    expect(request?.limits.maxAttempts).toBe(2);
    expect((request?.deadlineAt ?? 0) - (request?.createdAt ?? 0)).toBe(8 * HOUR);
  });

  it.each([task(), team()])('expires an unused approval above the current limits on rollback', async (input) => {
    const h = await setup();
    await h.asking();
    const asked = value(await h.trial.start(agent(), input, 'mcp'));
    if (asked.status !== 'approval_required') throw new Error('Expected approval');
    value(await h.trial.decideApproval(owner(), asked.approval.approvalId, 'approved'));
    expect(code(await h.standard.start(agent(), input, 'mcp'))).toBe('approval_expired');
    expect(h.link.state.submitted).toHaveLength(0);
    expect(await h.rows("SELECT seq FROM swarm_ledger WHERE kind = 'hold'")).toHaveLength(0);
  });
});
