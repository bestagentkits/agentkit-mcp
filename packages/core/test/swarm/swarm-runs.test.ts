import { describe, expect, it } from 'vitest';
import { ensureSchema } from '../../src/store/sql.js';
import { DEFAULT_RETENTION, SWARM_LIMITS } from '../../src/swarm/limits.js';
import { countingDatabase } from '../gateway/gateway-harness.js';
import {
  agent,
  code,
  crashing,
  createSwarmHarness,
  FINISH,
  interrupting,
  owner,
  task,
  value,
} from './swarm-harness.js';

const RETENTION_MS = SWARM_LIMITS.runCeilingMs + SWARM_LIMITS.retentionMs;
const unlimited = { canAfford: () => true, charge: () => undefined } as never;

describe('Swarm run lifecycle', () => {
  it('previews without storing or spending anything', async () => {
    const h = await createSwarmHarness();
    const { idempotencyKey: _key, ...work } = task();
    const quote = value(await h.service.preview(agent(), work));
    expect(quote).toMatchObject({ simulated: true, approvalRequired: false, blockedBy: null });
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
    expect(code(await h.service.start(agent({ grantId: 'grant-2' }), task(), 'mcp'))).toBe('run_limit');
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

  it.each([
    [false, 'approved'],
    [true, 'approved'],
    [false, 'within the limits'],
    [true, 'within the limits'],
  ])(
    'recovers from a crash at any statement of a start (statement applied: %s, %s)',
    async (applied, kind) => {
      let steps = 0;
      for (let at = 1; ; at += 1) {
        const h = await createSwarmHarness();
        if (kind === 'approved') await h.approved();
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
        if (again.status !== 'started') throw new Error(`Lost the start at statement ${at}`);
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
      // Every step starts on a fresh database, which takes seconds on a busy machine.
    },
    30_000,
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

  it('filters events by assignment and type, and goes on from what it looked at', async () => {
    const h = await createSwarmHarness();
    const run = await h.started();
    await h.later();
    const read = async (page: { after?: number; limit?: number; assignmentId?: string; types?: string[] }) =>
      value(await h.service.events(agent(), run.runId, { after: 0, limit: 100, ...page }));
    const all = await read({});
    const [type] = all.events.map((event) => event.type);
    const ofType = all.events.filter((event) => event.type === type);
    expect(ofType.length).toBeLessThan(all.events.length);
    expect((await read({ types: [type as string] })).events).toEqual(ofType);
    const mine = all.events.filter((event) => event.assignmentId === 'main');
    expect((await read({ assignmentId: 'main' })).events).toEqual(mine);
    expect(await read({ assignmentId: 'nobody' })).toMatchObject({ events: [], nextAfter: all.lastSeq });
    const first = await read({ assignmentId: 'main', limit: 1 });
    expect(first).toMatchObject({ events: mine.slice(0, 1), nextAfter: mine[0]?.seq });
    expect((await read({ assignmentId: 'main', after: first.nextAfter })).events).toEqual(mine.slice(1));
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

  it('says of each task what it waits for, what it cost and what it published', async () => {
    const h = await createSwarmHarness();
    const receipt = 'https://github.com/acme/shop/pull/7';
    const effect = { kind: 'pull_request', target: 'acme/shop', state: 'applied', receipt } as const;
    const { inspect } = h.link.runtime;
    h.link.runtime.inspect = async (access, runId) => {
      const answer = await inspect(access, runId);
      const [first] = answer.ok ? answer.run.assignments : [];
      if (!answer.ok || !first) return answer;
      const assignments = [
        { ...first, effects: [effect] },
        // Not started yet.
        { ...first, id: 'docs', title: 'Describe it', state: 'pending' as const, dependsOn: ['main'], actualMicros: 0 },
      ];
      return { ...answer, run: { ...answer.run, assignments } };
    };
    const { runId } = await h.started();
    await h.later();
    const tasks = [
      { id: 'main', dependsOn: [], actualMicros: 30_000, effects: [effect] },
      { id: 'docs', dependsOn: ['main'], actualMicros: 0, effects: [] },
    ];
    const run = value(await h.service.status(agent(), runId));
    expect(run.assignments).toMatchObject(tasks);
    expect(value(await h.service.list(owner(), { limit: 5, offset: 0 })).runs[0]?.assignments).toMatchObject(tasks);
    const result = value(await h.service.result(agent(), runId));
    expect(result.assignments.map(({ actualMicros }) => actualMicros)).toEqual([30_000, 0]);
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

  it.each([
    ['its first look at the ledger', 'FROM swarm_ledger'],
    ['its first look at the run', 'FROM swarm_runs WHERE owner'],
  ])('leaves a run alone that another caller started and raised before %s', async (_when, statement) => {
    const h = await createSwarmHarness([{ do: 'hang' }]);
    const runId = await h.abandoned();
    await h.later(60_000);
    const slow = interrupting(
      h.db,
      (sql) => sql.includes(statement),
      async () => {
        value(await h.service.status(agent(), runId));
        await h.fake.settle();
        value(await h.service.decide(owner(), runId, { action: 'raise_cap', capMicros: 8_000_000 }));
      },
    );
    expect(await h.serviceOver(slow.db).maintain(unlimited)).toMatchObject({ reconciled: 1, failed: 0 });
    expect(slow.state.fired).toBe(true);
    expect(await h.ledger(runId)).toMatchObject({ hold: 8_000_000, open: 8_000_000 });
    expect(value(await h.service.status(agent(), runId))).toMatchObject({ finished: false, reason: null });
    // It can still be stopped.
    value(await h.service.control(agent(), runId, { action: 'cancel' }));
    await h.later(60_000);
    expect(value(await h.service.status(agent(), runId)).state).toBe('cancelled');
    expect((await h.ledger(runId)).open).toBe(0);
  });

  it('never closes a run that another caller submitted while this one found it too late to start', async () => {
    const h = await createSwarmHarness([{ do: 'hang' }]);
    const runId = await h.abandoned();
    const { deadlineAt } = value(await h.service.list(agent(), { limit: 1, offset: 0 })).runs[0] ?? {};
    h.clock.now = deadlineAt ?? 0;
    let claimed = false;
    // The first statement after the job is claimed: this caller has just decided that time is up.
    const afterDecision = (sql: string) => {
      const next = claimed;
      if (/UPDATE jobs/.test(sql)) claimed = true;
      return next;
    };
    const slow = interrupting(h.db, afterDecision, async () => {
      h.clock.now -= 10_000;
      expect(value(await h.service.status(agent(), runId)).state).not.toBe('starting');
    });
    await h.serviceOver(slow.db).maintain(unlimited);
    expect(slow.state.fired).toBe(true);
    expect(h.link.state.submitted).toHaveLength(1);
    expect(await h.ledger(runId)).toMatchObject({ hold: 5_000_000, open: 5_000_000 });
    expect(value(await h.service.status(agent(), runId)).finished).toBe(false);
  });

  it.each([false, true])(
    'ends a run that came too late to start, whatever statement it crashed at (applied: %s)',
    async (applied) => {
      let steps = 0;
      for (let at = 1; ; at += 1) {
        const h = await createSwarmHarness();
        const runId = await h.abandoned();
        h.clock.now += RETENTION_MS / 2;
        const broken = crashing(h.db);
        await ensureSchema(broken.db);
        Object.assign(broken.state, { left: at, applied });
        await h
          .serviceOver(broken.db)
          .status(agent(), runId)
          .catch(() => undefined);
        if (!broken.state.crashed) break;
        steps = at;
        const run = value(await h.service.status(agent(), runId));
        expect(run, `statement ${at}`).toMatchObject({
          state: 'failed',
          finished: true,
          cancelRequested: false,
          reason: { code: 'deadline_exceeded' },
        });
        expect(await h.ledger(runId), `ledger at ${at}`).toMatchObject({ settle: 0, unknown: 0, open: 0 });
        expect((await h.job(runId))?.status, `job at ${at}`).toBe('failed');
        expect(h.link.state.submitted).toEqual([]);
      }
      expect(steps).toBeGreaterThan(8);
    },
    // One gateway for every statement it can crash at: about 3 s alone, longer on a busy machine.
    20_000,
  );

  it.each([3_000, RETENTION_MS + 1])(
    'settles the outcome it stored before a crash while the runtime stays unreachable (%i ms later)',
    async (ms) => {
      const h = await createSwarmHarness();
      const run = await h.started();
      await h.later();
      // Dies between storing the final answer and settling the money.
      const dying = interrupting(
        h.db,
        (sql) => sql.includes('FROM swarm_ledger'),
        () => Promise.reject(new Error('The process died here')),
      );
      await expect(h.serviceOver(dying.db).status(agent(), run.runId)).rejects.toThrow('died');
      h.link.state.down = 'before';
      await h.later(ms);
      expect(value(await h.service.status(agent(), run.runId))).toMatchObject({ state: 'completed', finished: true });
      expect(await h.ledger(run.runId)).toMatchObject({ settle: 30_000, release: 4_970_000, unknown: 0 });
      expect((await h.job(run.runId))?.status).toBe('completed');
    },
  );

  it('checks the other runs even when the ones that waited longest keep failing', async () => {
    const h = await createSwarmHarness();
    const failing = new Set<string>();
    for (let n = 0; n < SWARM_LIMITS.reconcileBatch; n += 1) {
      failing.add((await h.started(agent({ subject: `user-${n}` }))).runId);
      h.clock.now += 1;
    }
    const healthy = await h.started(agent({ subject: 'user-last' }));
    const { inspect } = h.link.runtime;
    h.link.runtime.inspect = (access, runId) =>
      failing.has(runId) ? Promise.reject(new Error('Broken')) : inspect(access, runId);
    await h.later(60_000);
    expect(await h.service.maintain(unlimited)).toMatchObject({ reconciled: 0, failed: failing.size });
    expect((await h.service.maintain(unlimited)).reconciled).toBe(1);
    expect((await h.job(healthy.runId))?.status).toBe('completed');
  });

  it('keeps an owner pause that lands while the agent is resuming', async () => {
    const h = await createSwarmHarness([{ do: 'hang' }, ...FINISH]);
    const run = await h.started();
    await h.fake.settle();
    value(await h.service.control(agent(), run.runId, { action: 'pause' }));
    const { command } = h.link.runtime;
    h.link.runtime.command = async (access, runId, input) => {
      h.link.runtime.command = command;
      value(await h.service.control(owner(), runId, { action: 'pause' }));
      return command(access, runId, input);
    };
    expect(code(await h.service.control(agent(), run.runId, { action: 'resume' }))).toBe('owner_paused');
    const actual = await h.link.runtime.inspect({ as: 'owner', owner: 'user-1' }, run.runId);
    expect(actual).toMatchObject({ ok: true, run: { state: 'paused' } });
    await h.later();
    expect(value(await h.service.status(agent(), run.runId))).toMatchObject({ state: 'paused', pausedByOwner: true });
    value(await h.service.control(owner(), run.runId, { action: 'resume' }));
  });

  it('deletes finished records after their retention and keeps the ledger', async () => {
    const h = await createSwarmHarness();
    const run = await h.started();
    await h.later();
    value(await h.service.status(agent(), run.runId));
    h.clock.now += DEFAULT_RETENTION.filesMs;
    await h.service.maintain(unlimited);
    expect(value(await h.service.status(agent(), run.runId))).toMatchObject({
      goal: 'Deleted',
      content: { state: 'deleted' },
    });
    h.clock.now += DEFAULT_RETENTION.recordsMs;
    expect((await h.service.maintain(unlimited)).purged).toBeGreaterThan(0);
    expect(code(await h.service.status(agent(), run.runId))).toBe('not_found');
    expect((await h.ledger(run.runId)).hold).toBe(5_000_000);
  });

  it('keeps every step of the scheduled pass within its declared cost', async () => {
    const h = await createSwarmHarness();
    await h.started();
    for (const [what, ms] of [
      ['settles the run', 0],
      ['deletes its content', DEFAULT_RETENTION.filesMs],
      ['deletes its records', DEFAULT_RETENTION.recordsMs],
    ] as const) {
      await h.later(SWARM_LIMITS.reconcileAfterMs + 1 + ms);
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
