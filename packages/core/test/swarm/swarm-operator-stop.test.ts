import { describe, expect, it, vi } from 'vitest';
import { AuditWriteError } from '../../src/audit/audit.js';
import { createOperatorStopService } from '../../src/swarm/operator-stop.js';
import { createSwarmStore } from '../../src/swarm/store.js';
import { agent, code, createSwarmHarness, interrupting, owner, task, value } from './swarm-harness.js';

async function setup(script: Parameters<typeof createSwarmHarness>[0] = [{ do: 'hang' }]) {
  const h = await createSwarmHarness(script);
  const target = agent().subject;
  const stop = {
    kind: 'swarm_operator',
    operatorId: crypto.randomUUID(),
    requestId: crypto.randomUUID(),
    owner: target,
    expiresAt: h.clock.now + 600_000,
    action: 'stop',
    reason: 'incident',
    version: 0,
  };
  const release = { ...stop, requestId: crypto.randomUUID(), version: 1, action: 'release', reason: 'reviewed' };
  // Only this test backend can issue a proof. The caller supplies no command fields.
  const grants = new Map<unknown, unknown>();
  const proof = (grant: unknown) => {
    const ticket = {};
    grants.set(ticket, grant);
    return ticket;
  };
  const deps = { db: h.db, swarm: h.service, now: () => h.clock.now };
  const backend = { ...deps, verify: async (ticket: unknown) => grants.get(ticket) };
  const apply = createOperatorStopService(backend);
  const crashAfterStop = async () => {
    const crashing = createOperatorStopService({
      ...backend,
      swarm: {
        async endStopped() {
          throw new Error('crashed');
        },
      },
    });
    await expect(crashing(proof(stop))).rejects.toThrow('crashed');
  };
  const receipts = () => h.rows('SELECT * FROM swarm_operator_stops');
  const evidence = () =>
    h.rows<{ outcome: string; target: string | null; detail: string; action: string; subject: string | null }>(
      "SELECT action, outcome, subject, target, detail FROM audit_events WHERE action LIKE 'swarm.operator.%'",
    );
  return {
    ...h,
    crashAfterStop,
    deps,
    backend,
    apply,
    proof,
    stop,
    release,
    receipts,
    evidence,
    store: createSwarmStore(h.db),
    target,
  };
}

describe('the separate operator stop for one Swarm owner', () => {
  it('grants no authority by default or to any gateway principal, even with management and operator scopes', async () => {
    const h = await setup();
    const denied = { ok: false, code: 'not_authorized' };
    expect(await createOperatorStopService(h.deps)(h.stop)).toEqual(denied);
    expect(
      await createOperatorStopService({
        ...h.deps,
        verify: () => {
          throw new Error('unavailable');
        },
      })(h.stop),
    ).toEqual(denied);
    expect(await h.apply(h.stop)).toEqual(denied);
    for (const kind of ['user', 'service', 'delegated', 'enterprise', 'system'] as const) {
      const principal = owner({ kind, scopes: ['observability:operator', 'mcp:manage', 'swarm:manage'] });
      expect(await h.apply(h.proof(principal))).toEqual(denied);
    }
    for (const invalid of [{ owner: '' }, { reason: 'raw words' }, { role: 'admin' }, { expiresAt: h.clock.now }]) {
      expect(await h.apply(h.proof({ ...h.stop, ...invalid }))).toEqual(denied);
    }
    expect(await h.receipts()).toEqual([]);
    const events = await h.evidence();
    expect(events.every((e) => e.outcome === 'denied')).toBe(true);
    expect(events[0]).toMatchObject({ action: 'swarm.operator.control', target: null, subject: null });
    expect(JSON.stringify(events)).not.toContain('raw words');
    expect(await h.store.mayNotStart(h.target)).toBe(false);
  });

  it('rejects a verified command that expires while checking the expected version', async () => {
    const h = await setup();
    const delayed = interrupting(
      h.db,
      (sql) => sql.includes('FROM swarm_operator_stops'),
      async () => {
        h.clock.now = h.stop.expiresAt;
      },
    );
    const apply = createOperatorStopService({ ...h.backend, db: delayed.db });
    expect(await apply(h.proof(h.stop))).toEqual({ ok: false, code: 'not_authorized' });
    expect(await h.receipts()).toEqual([]);
    expect(await h.evidence()).toMatchObject([{ action: 'swarm.operator.stop', target: h.target, outcome: 'denied' }]);
  });

  it('ends runs, voids approvals and blocks new work for only the target, with audit evidence', async () => {
    const h = await setup();
    const { runId } = await h.started();
    await h.fake.settle();
    const input = task('key-2', { goal: 'Approved before the stop' });
    await h.approved(agent(), input);
    expect(await h.apply(h.proof(h.stop))).toEqual({ ok: true, replayed: false, version: 1, stoppedAt: h.clock.now });
    expect(value(await h.service.controls(owner())).stoppedAt).toBe(h.clock.now);
    expect(await h.store.mayWork(h.target, 'agent-client')).toBe(false);
    expect(code(await h.service.start(agent(), input, 'mcp'))).toBe('emergency_stopped');
    await h.started(agent({ subject: 'user-2' }));
    await h.later(60_000);
    expect(value(await h.service.status(owner(), runId))).toMatchObject({ finished: true, state: 'cancelled' });
    expect((await h.ledger(runId)).open).toBe(0);
    expect(await h.apply(h.proof(h.release))).toEqual({ ok: true, replayed: false, version: 2, stoppedAt: null });
    expect(code(await h.service.start(agent(), input, 'mcp'))).toBe('approval_denied');
    const events = await h.evidence();
    expect(events).toHaveLength(2);
    for (const [i, grant] of [h.stop, h.release].entries()) {
      const event = events.find((e) => e.action === `swarm.operator.${grant.action}`);
      expect(event).toMatchObject({ target: h.target, subject: null, outcome: 'success' });
      expect(JSON.parse(event?.detail ?? '{}')).toEqual({
        operatorId: grant.operatorId,
        requestId: grant.requestId,
        version: i + 1,
        reason: grant.reason,
      });
    }
  });

  it('holds an owner stop across a racing resume and an operator release', async () => {
    const h = await setup();
    const stopped = value(await h.service.stopAll(owner()));
    await h.later();
    const interpose = interrupting(
      h.db,
      (sql) => sql.includes('UPDATE swarm_controls SET stopped_at = NULL'),
      async () => {
        expect(await h.apply(h.proof(h.stop))).toMatchObject({ ok: true });
      },
    );
    expect(code(await h.serviceOver(interpose.db).liftStop(owner()))).toBe('emergency_stopped');
    expect(interpose.state.fired).toBe(true);
    expect(await h.rows("SELECT outcome FROM audit_events WHERE action='swarm.emergency_stop.lift'")).toEqual([
      { outcome: 'denied' },
    ]);
    expect(await h.apply(h.proof(h.release))).toMatchObject({ ok: true });
    expect(value(await h.service.controls(owner())).stoppedAt).toBe(stopped.stoppedAt);
    expect(code(await h.service.start(agent(), task(), 'mcp'))).toBe('emergency_stopped');
    expect(value(await h.service.liftStop(owner())).stoppedAt).toBeNull();
    await h.started();
  });

  it.each(['runs', 'approvals'])('checks the stop in the transaction that inserts %s', async (table) => {
    const h = await setup();
    if (table === 'approvals') await h.asking();
    const interpose = interrupting(
      h.db,
      (sql) => sql.includes(`INSERT INTO swarm_${table}`),
      async () => {
        expect(await h.apply(h.proof(h.stop))).toMatchObject({ ok: true });
      },
    );
    expect(code(await h.serviceOver(interpose.db).start(agent(), task(), 'mcp'))).toBe('emergency_stopped');
    expect(interpose.state.fired).toBe(true);
    for (const name of ['swarm_runs', 'swarm_approvals', 'swarm_ledger'])
      expect(await h.rows(`SELECT * FROM ${name}`)).toEqual([]);
    expect(h.link.state.submitted).toEqual([]);
  });

  it('serializes competing versions and records a verified denial against the correct owner', async () => {
    const h = await setup();
    const other = { ...h.stop, requestId: crypto.randomUUID() };
    const results = await Promise.all([h.stop, other].map((g) => h.apply(h.proof(g))));
    expect(results).toContainEqual({ ok: false, code: 'version_conflict' });
    expect(results).toContainEqual({ ok: true, replayed: false, version: 1, stoppedAt: h.clock.now });
    expect(await h.receipts()).toHaveLength(1);
    const denied = (await h.evidence()).find((e) => e.outcome === 'denied');
    expect(denied).toMatchObject({ subject: null, action: 'swarm.operator.stop', target: h.target });
    expect(JSON.parse(denied?.detail ?? '{}')).toEqual({
      operatorId: h.stop.operatorId,
      requestId: results[0]?.ok ? other.requestId : h.stop.requestId,
      version: 0,
      reason: 'version_conflict',
    });
    expect(await h.apply(h.proof({ ...h.release, version: 0 }))).toEqual({ ok: false, code: 'version_conflict' });
    expect(await h.store.mayNotStart(h.target)).toBe(true);
  });

  it('deduplicates concurrent retries and rejects a different actor, version or reason for the same ID', async () => {
    const h = await setup();
    const results = await Promise.all([h.apply(h.proof(h.stop)), h.apply(h.proof(h.stop))]);
    for (const replayed of [true, false])
      expect(results).toContainEqual({ ok: true, replayed, version: 1, stoppedAt: h.clock.now });
    for (const change of [{ reason: 'access_lost' }, { version: 2 }, { operatorId: crypto.randomUUID() }]) {
      expect(await h.apply(h.proof({ ...h.stop, ...change }))).toEqual({ ok: false, code: 'idempotency_conflict' });
    }
    expect(await h.receipts()).toHaveLength(1);
    expect((await h.evidence()).filter((e) => e.outcome === 'success')).toHaveLength(1);
  });

  it('retries runtime cleanup after a crash following commit and never ends fresh work on replay', async () => {
    const h = await setup();
    const { runId } = await h.started();
    await h.fake.settle();
    const sent = vi.spyOn(h.link.runtime, 'command');
    await h.crashAfterStop();
    expect(await h.rows('SELECT ending FROM swarm_runs')).toEqual([{ ending: 'revoke' }]);
    const replay = { ok: true, replayed: true, version: 1, stoppedAt: h.clock.now };
    expect(sent).not.toHaveBeenCalled();
    expect(await h.apply(h.proof(h.stop))).toEqual(replay);
    expect(sent.mock.calls.map(([, id]) => id)).toEqual([runId]);
    await h.later(60_000);
    expect(value(await h.service.status(owner(), runId)).state).toBe('cancelled');
    expect(await h.apply(h.proof(h.release))).toMatchObject({ ok: true });
    const fresh = await h.started(agent(), task('fresh'));
    await h.later();
    sent.mockClear();
    expect(await createOperatorStopService(h.backend)(h.proof(h.stop))).toEqual(replay);
    expect(sent).not.toHaveBeenCalled();
    expect(await h.rows('SELECT ending FROM swarm_runs WHERE id = ?', fresh.runId)).toEqual([{ ending: null }]);
    expect(value(await h.service.status(owner(), fresh.runId))).toMatchObject({
      finished: false,
      cancelRequested: false,
    });
    expect(await h.store.mayNotStart(h.target)).toBe(false);
    expect(await h.receipts()).toHaveLength(2);
    expect(await h.evidence()).toHaveLength(2);
  });

  it.each(['stop', 'release'] as const)('rolls back %s and any revocation if audit fails', async (action) => {
    const h = await setup();
    const { runId } = await h.started();
    await h.fake.settle();
    await h.approved(agent(), task('key-2'));
    if (action === 'release') expect(await h.apply(h.proof(h.stop))).toMatchObject({ ok: true });
    await h.db
      .prepare(
        `CREATE TRIGGER break_operator_audit BEFORE INSERT ON audit_events
          WHEN NEW.action='swarm.operator.${action}' BEGIN SELECT RAISE(ABORT, 'unavailable'); END`,
      )
      .run();
    await expect(h.apply(h.proof(h[action]))).rejects.toThrow(AuditWriteError);
    expect(await h.receipts()).toHaveLength(action === 'stop' ? 0 : 1);
    expect(await h.store.mayNotStart(h.target)).toBe(action === 'release');
    if (action === 'stop') {
      expect(await h.rows('SELECT ending FROM swarm_runs WHERE id = ?', runId)).toEqual([{ ending: null }]);
      expect(await h.rows('SELECT state FROM swarm_approvals')).toEqual([{ state: 'approved' }]);
    }
  });
});

describe('commands that race an operator stop', () => {
  const raise = { action: 'raise_cap', capMicros: 6_000_000 } as const;
  it.each(['before the hold', 'after the hold', 'retrying a lost raise'] as const)(
    'refuses a cap change %s',
    async (when) => {
      const h = await setup();
      const { runId } = await h.started();
      await h.fake.settle();
      if (when === 'retrying a lost raise') {
        h.link.state.down = 'before';
        expect(code(await h.service.decide(owner(), runId, raise))).toBe('runtime_unavailable');
        h.link.state.down = null;
      }
      const at =
        when === 'before the hold'
          ? 'INSERT INTO swarm_ledger'
          : when === 'after the hold'
            ? 'SELECT 1 AS commandable'
            : 'INSERT INTO audit_events';
      const race = interrupting(h.db, (sql) => sql.includes(at), h.crashAfterStop);
      const sent = vi.spyOn(h.link.runtime, 'command');
      expect(code(await h.serviceOver(race.db).decide(owner(), runId, raise))).toBe('state_conflict');
      expect(race.state.fired).toBe(true);
      expect(sent).not.toHaveBeenCalled();
      expect(await h.rows('SELECT ending,cap_micros FROM swarm_runs')).toEqual([
        { ending: 'revoke', cap_micros: 5_000_000 },
      ]);
      expect((await h.ledger(runId)).hold).toBe(when === 'before the hold' ? 5_000_000 : 6_000_000);
      await h.apply(h.proof(h.stop));
      await h.later(60_000);
      expect(value(await h.service.status(owner(), runId)).state).toBe('cancelled');
      expect((await h.ledger(runId)).open).toBe(0);
    },
  );

  it('does not send a decision that was being audited when the stop took effect', async () => {
    const h = await setup([
      { do: 'approval', requestId: 'review', action: 'Continue' },
      { do: 'model', worstMicros: 50_000, actualMicros: 30_000 },
    ]);
    const { runId } = await h.started();
    await h.later();
    expect(value(await h.service.status(owner(), runId)).state).toBe('waiting_approval');
    const race = interrupting(h.db, (sql) => sql.includes('INSERT INTO audit_events'), h.crashAfterStop);
    const sent = vi.spyOn(h.link.runtime, 'command');
    const answer = await h
      .serviceOver(race.db)
      .decide(owner(), runId, { action: 'resolve_approval', requestId: 'review', decision: 'approved' });
    expect(race.state.fired).toBe(true);
    expect(code(answer)).toBe('state_conflict');
    expect(sent).not.toHaveBeenCalled();
    await h.later();
    expect(await h.link.runtime.inspect({ as: 'owner', owner: h.target }, runId)).toMatchObject({
      ok: true,
      run: { state: 'waiting_approval', spend: { actualMicros: 0 } },
    });
  });

  it('does not resume a paused run while runtime revocation needs a retry', async () => {
    const h = await setup();
    const { runId } = await h.started();
    await h.later();
    value(await h.service.control(owner(), runId, { action: 'pause' }));
    await h.crashAfterStop();
    const sent = vi.spyOn(h.link.runtime, 'command');
    h.link.state.down = 'before';
    expect(code(await h.service.control(owner(), runId, { action: 'resume' }))).toBe('state_conflict');
    expect(sent.mock.calls.map(([, , command]) => command.kind)).toEqual(['revoke']);
  });

  it('checks once more if a stop arrives while resuming, even after an immediate release', async () => {
    const h = await setup();
    const { runId } = await h.started();
    await h.later();
    value(await h.service.control(owner(), runId, { action: 'pause' }));
    const race = interrupting(
      h.db,
      (sql) => sql.includes('SELECT 1 AS commandable'),
      async () => {
        await h.crashAfterStop();
        expect(await h.apply(h.proof(h.release))).toMatchObject({ ok: true });
      },
    );
    const sent = vi.spyOn(h.link.runtime, 'command');
    expect(code(await h.serviceOver(race.db).control(owner(), runId, { action: 'resume' }))).toBe('state_conflict');
    expect(race.state.fired).toBe(true);
    expect(sent).not.toHaveBeenCalled();
  });
});

describe('a stop after the submission marker', () => {
  it('revokes a submission already in flight when the stop first found no run', async () => {
    const h = await setup();
    const submit = h.link.runtime.submit;
    const sent = vi.spyOn(h.link.runtime, 'command');
    h.link.runtime.submit = async (request) => {
      expect(await h.apply(h.proof(h.stop))).toMatchObject({ ok: true });
      expect(sent.mock.calls.map(([, , command]) => command.kind)).toEqual(['revoke']);
      return submit(request);
    };
    const { runId } = await h.started();
    await h.later();
    expect(value(await h.service.status(owner(), runId))).toMatchObject({ finished: true, state: 'cancelled' });
    expect(h.link.state.submitted).toHaveLength(1);
    expect((await h.ledger(runId)).open).toBe(0);
  });

  it.each(['before', 'after'] as const)(
    'never submits again after losing contact %s the first attempt',
    async (mode) => {
      const h = await setup();
      h.link.state.down = mode;
      const { runId } = await h.started();
      expect(h.link.state.submitted).toHaveLength(1);
      h.link.state.down = null;
      const sent = vi.spyOn(h.link.runtime, 'command');
      expect(await h.apply(h.proof(h.stop))).toMatchObject({ ok: true });
      expect(sent.mock.calls.map(([, , command]) => command.kind)).toEqual(['revoke']);
      await h.later();
      const status = value(await h.service.status(owner(), runId));
      if (mode === 'before') {
        expect(status).toMatchObject({ cancelRequested: true, finished: false });
        expect((await h.ledger(runId)).open).toBe(5_000_000);
        const [row] = await h.rows<{ expires_at: number }>('SELECT expires_at FROM swarm_runs WHERE id = ?', runId);
        h.clock.now = (row?.expires_at ?? 0) + 1;
        expect(value(await h.service.status(owner(), runId))).toMatchObject({ finished: true, state: 'failed' });
        expect(await h.ledger(runId)).toMatchObject({ unknown: 5_000_000, open: 0 });
      } else {
        expect(status).toMatchObject({ finished: true, state: 'cancelled' });
        expect((await h.ledger(runId)).open).toBe(0);
      }
      expect(h.link.state.submitted).toHaveLength(1);
    },
  );
});
