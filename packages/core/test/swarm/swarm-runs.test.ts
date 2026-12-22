import { describe, expect, it } from 'vitest';
import { ensureSchema } from '../../src/store/sql.js';
import { SWARM_LIMITS } from '../../src/swarm/limits.js';
import { countingDatabase } from '../gateway/gateway-harness.js';
import { agent, code, crashing, createSwarmHarness, FINISH, owner, task, value } from './swarm-harness.js';

const RETENTION_MS = SWARM_LIMITS.runCeilingMs + SWARM_LIMITS.retentionMs;
const unlimited = { canAfford: () => true, charge: () => undefined } as never;

describe('Swarm run lifecycle', () => {
  it('previews without storing or spending anything', async () => {
    const h = await createSwarmHarness();
    const { idempotencyKey: _key, ...work } = task();
    const quote = value(await h.service.preview(agent(), work));
    expect(quote).toMatchObject({ simulated: true, approvalRequired: true, blockedBy: null });
    expect(quote.terms).toMatchObject({ capMicros: 5_000_000, profile: 'research', maxDurationMs: 7_200_000 });
    for (const table of ['swarm_runs', 'swarm_approvals', 'swarm_ledger', 'jobs']) {
      expect(await h.rows(`SELECT * FROM ${table}`), table).toEqual([]);
    }
    expect(h.link.state.submitted).toEqual([]);
  });

  it('runs approved work to its result while no client is connected', async () => {
    const h = await createSwarmHarness();
    const run = await h.started();
    expect(run.finished).toBe(false);
    expect(await h.ledger(run.runId)).toMatchObject({ hold: 5_000_000, open: 5_000_000 });
    expect((await h.job(run.runId))?.status).toBe('working');
    // Nobody reads the run: the scheduled pass alone records its end.
    await h.later(60_000);
    expect(await h.service.maintain(unlimited)).toMatchObject({ reconciled: 1, failed: 0 });
    const result = value(await h.service.result(agent(), run.runId));
    expect(result).toMatchObject({ state: 'completed', spendSettled: true });
    expect(result.assignments[0]).toMatchObject({ state: 'succeeded', summary: 'Three sources agree.' });
    expect(await h.ledger(run.runId)).toEqual({
      hold: 5_000_000,
      settle: 30_000,
      release: 4_970_000,
      unknown: 0,
      open: 0,
    });
    expect((await h.job(run.runId))?.status).toBe('completed');
  });

  it('replays a repeated start and refuses other work under the same key', async () => {
    const h = await createSwarmHarness();
    const run = await h.started();
    const again = value(await h.service.start(agent(), task(), 'mcp'));
    expect(again).toMatchObject({ status: 'started', replayed: true, run: { runId: run.runId } });
    expect(code(await h.service.start(agent(), task('key-1', { goal: 'Something else' }), 'mcp'))).toBe(
      'idempotency_conflict',
    );
    expect(h.link.state.submitted).toHaveLength(1);
    // Another session of the same client has its own keys and sees none of this.
    expect(value(await h.service.start(agent({ grantId: 'grant-2' }), task(), 'mcp')).status).toBe('approval_required');
  });

  it('creates one run from two starts at the same time', async () => {
    const h = await createSwarmHarness();
    await h.approved();
    const answers = await Promise.all([1, 2].map(() => h.service.start(agent(), task(), 'mcp')));
    const ids = answers.map((answer) => {
      const started = value(answer);
      return started.status === 'started' ? started.run.runId : null;
    });
    expect(new Set(ids).size).toBe(1);
    expect(await h.rows('SELECT id FROM swarm_runs')).toHaveLength(1);
    expect(await h.rows('SELECT id FROM jobs')).toHaveLength(1);
    expect(await h.rows("SELECT seq FROM swarm_ledger WHERE kind = 'hold'")).toHaveLength(1);
    expect(new Set(h.link.state.submitted.map((request) => request.runId)).size).toBe(1);
  });

  it('lets one of two approved pieces of work run at a time', async () => {
    const h = await createSwarmHarness();
    await h.approved(agent(), task('key-1'));
    await h.approved(agent(), task('key-2', { goal: 'Another goal' }));
    const answers = await Promise.all([
      h.service.start(agent(), task('key-1'), 'mcp'),
      h.service.start(agent(), task('key-2', { goal: 'Another goal' }), 'mcp'),
    ]);
    expect(answers.map(code).sort()).toEqual(['ok', 'run_limit']);
    // The approval of the refused one is still there once the first run ended.
    await h.later();
    const [first] = value(await h.service.list(agent(), { limit: 10, offset: 0 })).runs;
    expect(value(await h.service.status(agent(), first?.runId ?? '')).state).toBe('completed');
    const retry = await Promise.all([
      h.service.start(agent(), task('key-1'), 'mcp'),
      h.service.start(agent(), task('key-2', { goal: 'Another goal' }), 'mcp'),
    ]);
    expect(retry.map(code)).toEqual(['ok', 'ok']);
  });

  it.each([false, true])(
    'recovers from a crash at any statement of a start (statement applied: %s)',
    async (applied) => {
      let steps = 0;
      for (let at = 1; ; at += 1) {
        const h = await createSwarmHarness();
        await h.approved();
        const broken = crashing(h.db);
        await ensureSchema(broken.db);
        Object.assign(broken.state, { left: at, applied });
        await h
          .serviceOver(broken.db)
          .start(agent(), task(), 'mcp')
          .catch(() => undefined);
        if (!broken.state.crashed) break;
        steps = at;
        // The scheduled pass picks up what was stored; the agent repeats its call after that.
        await h.later(60_000);
        await h.service.maintain(unlimited);
        const again = value(await h.service.start(agent(), task(), 'mcp'));
        if (again.status !== 'started') throw new Error(`Lost the approval at statement ${at}`);
        await h.later(60_000);
        const run = value(await h.service.status(agent(), again.run.runId));
        expect(run.state, `statement ${at}`).toBe('completed');
        expect(await h.rows('SELECT id FROM swarm_runs'), `runs at ${at}`).toHaveLength(1);
        expect(await h.rows('SELECT id FROM jobs'), `jobs at ${at}`).toHaveLength(1);
        expect(await h.rows("SELECT seq FROM swarm_ledger WHERE kind = 'hold'"), `holds at ${at}`).toHaveLength(1);
        expect(await h.ledger(run.runId), `ledger at ${at}`).toMatchObject({ settle: 30_000, open: 0, unknown: 0 });
        expect((await h.job(run.runId))?.status, `job at ${at}`).toBe('completed');
        expect(new Set(h.link.state.submitted.map((request) => JSON.stringify(request))).size).toBe(1);
        expect(h.fake.executor.sent, `paid calls at ${at}`).toHaveLength(1);
      }
      // The sweep really went through the start: run row, hold, job, lease and submission.
      expect(steps).toBeGreaterThan(10);
    },
  );

  it.each(['before', 'after'] as const)('recovers when the runtime is lost %s it took the submission', async (down) => {
    const h = await createSwarmHarness();
    await h.approved();
    h.link.state.down = down;
    const answer = value(await h.service.start(agent(), task(), 'mcp'));
    if (answer.status !== 'started') throw new Error('Expected a started run');
    expect(answer.run).toMatchObject({ state: 'starting', stale: true, finished: false });
    h.link.state.down = null;
    await h.later();
    value(await h.service.status(agent(), answer.run.runId));
    await h.later();
    expect(value(await h.service.status(agent(), answer.run.runId)).state).toBe('completed');
    expect(h.fake.executor.sent).toHaveLength(1);
    expect(await h.ledger(answer.run.runId)).toMatchObject({ settle: 30_000, open: 0 });
  });

  it('gives up on a runtime that never comes back, without claiming the money was returned', async () => {
    const h = await createSwarmHarness([{ do: 'hang' }]);
    const run = await h.started();
    h.link.state.down = 'before';
    h.clock.now += RETENTION_MS + 1;
    const ended = value(await h.service.status(agent(), run.runId));
    expect(ended).toMatchObject({ finished: true, state: 'failed' });
    expect(await h.ledger(run.runId)).toMatchObject({ unknown: 5_000_000, open: 0 });
  });

  it('reads events from a cursor, again and after a lost connection', async () => {
    const h = await createSwarmHarness();
    const run = await h.started();
    await h.later();
    const first = value(await h.service.events(agent(), run.runId, { after: 0, limit: 2 }));
    expect(first.events.map((event) => event.seq)).toEqual([1, 2]);
    h.link.state.down = 'after';
    expect(code(await h.service.events(agent(), run.runId, { after: first.nextAfter, limit: 100 }))).toBe(
      'runtime_unavailable',
    );
    h.link.state.down = null;
    const rest = value(await h.service.events(agent(), run.runId, { after: first.nextAfter, limit: 100 }));
    expect(rest.events[0]?.seq).toBe(3);
    expect(rest.nextAfter).toBe(rest.lastSeq);
    expect(value(await h.service.events(agent(), run.runId, { after: 0, limit: 2 })).events).toEqual(first.events);
  });

  it.each(['partial', 'failed', 'expired'] as const)(
    'records a %s run as a completed job with that outcome',
    async (state) => {
      const h = await createSwarmHarness([{ do: 'fail', code: 'provider_unavailable', message: 'No answer' }]);
      // One assignment cannot end as partial, so the runtime's answer names the state under test.
      h.link.state.endsAs = state;
      const run = await h.started();
      await h.later();
      expect(value(await h.service.status(agent(), run.runId))).toMatchObject({ finished: true, state });
      const job = await h.job(run.runId);
      expect(job?.status).toBe('completed');
      expect(JSON.parse(job?.result ?? '{}')).toMatchObject({ runId: run.runId, state });
      const result = value(await h.service.result(agent(), run.runId));
      expect(result.assignments[0]?.reason?.code).toBe('provider_unavailable');
      expect((await h.ledger(run.runId)).open).toBe(0);
    },
  );

  it('cancels, and shows other clients, sessions and owners no run at all', async () => {
    const h = await createSwarmHarness([{ do: 'hang' }]);
    const run = await h.started();
    for (const other of [
      agent({ subject: 'user-2' }),
      agent({ clientId: 'other-client' }),
      agent({ grantId: 'grant-2' }),
      owner({ subject: 'user-2' }),
    ]) {
      expect(code(await h.service.status(other, run.runId))).toBe('not_found');
      expect(code(await h.service.events(other, run.runId, { after: 0, limit: 1 }))).toBe('not_found');
      expect(code(await h.service.result(other, run.runId))).toBe('not_found');
      expect(['not_found', 'insufficient_scope']).toContain(
        code(await h.service.control(other, run.runId, { action: 'cancel' })),
      );
      expect(value(await h.service.list(other, { limit: 10, offset: 0 })).runs).toEqual([]);
    }
    expect(value(await h.service.control(agent(), run.runId, { action: 'cancel' })).cancelRequested).toBe(true);
    await h.later(60_000);
    expect(value(await h.service.status(agent(), run.runId)).state).toBe('cancelled');
    expect((await h.job(run.runId))?.status).toBe('cancelled');
    expect((await h.ledger(run.runId)).open).toBe(0);
  });

  it('carries a cancel over the Tasks API to the runtime', async () => {
    const h = await createSwarmHarness([{ do: 'hang' }]);
    const run = await h.started();
    await h.db.prepare('UPDATE jobs SET cancel_requested_at = ?').bind(h.clock.now).run();
    await h.later();
    value(await h.service.status(agent(), run.runId));
    await h.later(60_000);
    expect(value(await h.service.status(agent(), run.runId)).state).toBe('cancelled');
  });

  it('steers, pauses and resumes, and keeps an owner pause against the agent', async () => {
    const h = await createSwarmHarness([{ do: 'hang' }, ...FINISH]);
    const run = await h.started();
    await h.fake.settle();
    const steer = { action: 'steer' as const, text: 'Prefer primary sources', requestId: 'steer-1' };
    value(await h.service.control(agent(), run.runId, steer));
    value(await h.service.control(agent(), run.runId, steer));
    await h.fake.settle();
    expect(h.fake.executor.steered).toHaveLength(1);
    value(await h.service.control(owner(), run.runId, { action: 'pause' }));
    expect(code(await h.service.control(agent(), run.runId, { action: 'resume' }))).toBe('owner_paused');
    expect(value(await h.service.control(owner(), run.runId, { action: 'resume' })).pausedByOwner).toBe(false);
  });

  it('deletes finished records after their retention and keeps the ledger', async () => {
    const h = await createSwarmHarness();
    const run = await h.started();
    await h.later();
    value(await h.service.status(agent(), run.runId));
    h.clock.now += RETENTION_MS;
    expect((await h.service.maintain(unlimited)).purged).toBeGreaterThan(0);
    expect(code(await h.service.status(agent(), run.runId))).toBe('not_found');
    expect((await h.ledger(run.runId)).hold).toBe(5_000_000);
  });

  it('keeps every step of the scheduled pass within its declared cost', async () => {
    const h = await createSwarmHarness();
    await h.started();
    for (const what of ['settles the run', 'deletes its records']) {
      await h.later(SWARM_LIMITS.reconcileAfterMs + 1);
      if (what === 'deletes its records') h.clock.now += SWARM_LIMITS.runCeilingMs + SWARM_LIMITS.retentionMs;
      const { db, counter } = countingDatabase(h.db);
      const declared = { queries: 0 };
      await h.serviceOver(db).maintain({
        canAfford: () => true,
        charge: (cost: { queries: number }) => {
          declared.queries += cost.queries;
        },
      } as never);
      expect(counter.calls, what).toBeGreaterThan(0);
      expect(counter.calls, what).toBeLessThanOrEqual(declared.queries);
    }
    expect(await h.rows('SELECT id FROM swarm_runs')).toEqual([]);
  });
});
