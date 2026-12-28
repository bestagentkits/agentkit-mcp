import { expect } from 'vitest';
import { sqlAuditSink } from '../../src/audit/audit.js';
import { ensureSchema, type SqlDatabase } from '../../src/store/sql.js';
import { createSwarmService } from '../../src/swarm/service.js';
import { NO_OPERATOR_LIMITS, type OperatorLimits } from '../../src/swarm/spend-limits.js';
import {
  APPROVED_PRESET,
  agent,
  CONSOLE,
  code,
  createSwarmHarness,
  interrupting,
  owner,
  task,
  value,
} from './swarm-harness.js';

const USD = 1_000_000;

export async function g2Harness(db?: SqlDatabase) {
  const h = await createSwarmHarness([{ do: 'hang' }], db);
  const gateway = (g2Limits: boolean) =>
    createSwarmService({
      db: h.db,
      now: () => h.clock.now,
      runtime: h.link.runtime,
      audit: sqlAuditSink(h.db),
      deciderClientId: CONSOLE,
      preset: APPROVED_PRESET,
      issuesPerRun: 3,
      g2Limits,
    });
  const trial = gateway(true);
  const standard = gateway(false);
  const quote = async (input = task()) => {
    const { idempotencyKey: _, ...asked } = input;
    return value(await trial.preview(agent(), asked));
  };
  return { ...h, trial, standard, quote };
}

/**
 * What has to hold when callers act at the same moment, on any database the gateway runs on. The
 * tests of the Worker run the same on a local D1.
 */
export function limitRaces(open: () => SqlDatabase | Promise<SqlDatabase>) {
  /** One request for each of `count` people, under the operator's limits: approved, or free to start. */
  async function waiting(
    count: number,
    limits: Partial<OperatorLimits>,
    { capMicros, approved = true }: { capMicros?: number; approved?: boolean } = {},
  ) {
    const h = await createSwarmHarness([{ do: 'hang' }], await open());
    const operator = { ...NO_OPERATOR_LIMITS, ...limits };
    const service = h.serviceOver(h.db, undefined, undefined, operator);
    const tag = crypto.randomUUID();
    const people = Array.from({ length: count }, (_, index) => `person-${index}-${tag}`);
    const input = task('key-1', { capMicros });
    if (approved) for (const subject of people) await h.approved(agent({ subject }), input);
    const start = (subject: string) => service.start(agent({ subject }), input, 'mcp');
    const held = async () => {
      const runs = await h.rows<{ cap: number; asked: number; held: number; audited: number }>(
        `SELECT cap_micros AS cap, json_extract(request, '$.budget.capMicros') AS asked,
           (SELECT SUM(amount_micros) FROM swarm_ledger WHERE run_id = r.id) AS held,
           (SELECT json_extract(detail, '$.capMicros') FROM audit_events
            WHERE action = 'swarm.run.start' AND target = r.id) AS audited
         FROM swarm_runs r`,
      );
      // The row, the request the runtime gets, the hold and the audit always say the same.
      for (const run of runs) expect(run).toEqual({ cap: run.cap, asked: run.cap, held: run.cap, audited: run.cap });
      return runs.reduce((sum, run) => sum + run.held, 0);
    };
    return { ...h, service, people, input, start, held };
  }

  return {
    async twoSlots() {
      const h = await g2Harness(await open());
      const answers = await Promise.all(
        [1, 2, 3].map((n) => h.trial.start(agent({ clientId: `app-${n}` }), task(`request-${n}`), 'mcp')),
      );
      expect(answers.map(code).sort()).toEqual(['ok', 'ok', 'run_limit']);
      const runs = await h.rows<{ id: string }>('SELECT id FROM swarm_runs');
      expect(runs).toHaveLength(2);
      expect(await h.rows("SELECT seq FROM swarm_ledger WHERE kind = 'hold'")).toHaveLength(2);
      expect((await h.quote()).blockedBy).toBe('run_limit');
      for (const run of runs) expect((await h.ledger(run.id)).open).toBe(5_000_000);
      const other = agent({ subject: 'user-2' });
      const started = value(await h.trial.start(other, task('independent'), 'mcp'));
      if (started.status !== 'started') throw new Error('Expected a start');
      await h.fake.settle();
      // Withdrawing the trial still lets a person stop both jobs.
      expect(value(await h.standard.stopAll(owner()))).toMatchObject({ runs: 2 });
      await h.later(60_000);
      for (const run of runs) {
        expect(value(await h.standard.status(owner(), run.id))).toMatchObject({ state: 'cancelled', finished: true });
        expect((await h.ledger(run.id)).open).toBe(0);
      }
      expect(value(await h.trial.status(other, started.run.runId)).finished).toBe(false);
      expect(code(await h.trial.start(agent(), task('blocked'), 'mcp'))).toBe('emergency_stopped');
    },

    async namedCaps() {
      const h = await waiting(10, { perDayMicros: 17 * USD }, { capMicros: 5 * USD, approved: false });
      const answers = await Promise.all(h.people.map(h.start));
      expect(answers.filter((answer) => answer.ok)).toHaveLength(3);
      expect(await h.held()).toBe(15 * USD);
    },

    async offeredCaps() {
      const h = await waiting(10, { perDayMicros: 17 * USD });
      const answers = await Promise.all(h.people.map(h.start));
      const started = answers.filter((answer) => answer.ok).length;
      const held = await h.held();
      expect(held).toBeLessThanOrEqual(17 * USD);
      expect(started).toBeGreaterThanOrEqual(3);
      // The last start gets what the others left, and the same call still finds each run.
      for (const [index, subject] of h.people.entries()) {
        if (!answers[index]?.ok) continue;
        expect(value(await h.start(subject))).toMatchObject({ status: 'started', replayed: true });
      }
      expect(await h.held()).toBe(held);
    },

    async sameCall() {
      const h = await waiting(1, { perOwnerDayMicros: 7 * USD });
      const [subject = ''] = h.people;
      const answers = await Promise.all(Array.from({ length: 8 }, () => h.start(subject)));
      expect(answers.every((answer) => answer.ok && answer.value.status === 'started')).toBe(true);
      expect(await h.held()).toBe(5 * USD);
    },

    async startAndLower() {
      const h = await waiting(8, {});
      await Promise.all(
        h.people.map(async (subject) => {
          const lower = h.service.lowerLimits(owner({ subject, scopes: ['swarm:run'] }), { perRunMicros: USD });
          const [started, lowered] = await Promise.all([h.start(subject), lower]);
          // A run that passes the new limit is always named as still working.
          const cap = started.ok && started.value.status === 'started' ? started.value.run.spend.capMicros : 0;
          if (cap !== USD) expect(value(lowered).message.includes('still working')).toBe(cap === 5 * USD);
        }),
      );
    },

    async lowerAndStart() {
      const h = await waiting(8, {}, { capMicros: 5 * USD, approved: false });
      await Promise.all(
        h.people.map(async (subject) => {
          const lower = h.service.lowerLimits(owner({ subject }), { perRunMicros: USD });
          const [started, lowered] = await Promise.all([h.start(subject), lower]);
          expect(value(lowered).message.includes('still working')).toBe(value(started).status === 'started');
        }),
      );
    },

    async lowerings() {
      const h = await createSwarmHarness([], await open());
      const subject = `person-${crypto.randomUUID()}`;
      const lower = (service: typeof h.service, perDayMicros: number) =>
        service.lowerLimits(agent({ subject }), { perDayMicros });
      // Both read that there is no limit yet; the smaller one is stored first.
      const { db, state } = interrupting(
        h.db,
        (sql) => sql.includes('INSERT INTO swarm_controls'),
        async () => void value(await lower(h.service, USD)),
      );
      await ensureSchema(db);
      expect(code(await lower(h.serviceOver(db), 5 * USD))).toBe('limit_not_lowered');
      expect(state.fired).toBe(true);
      expect(value(await h.service.limits(agent({ subject }))).perDayMicros).toBe(USD);
      const changes = await h.rows<{ detail: string }>(
        "SELECT detail FROM audit_events WHERE action = 'swarm.limits.lower' AND outcome = 'success'",
      );
      expect(changes.map(({ detail }) => JSON.parse(detail).perDayMicros)).toEqual([USD]);
    },

    /** The limits for a month and for one app, on every statement that reads, writes or enforces them. */
    async monthAndApp() {
      const h = await createSwarmHarness([{ do: 'hang' }], await open());
      const subject = `person-${crypto.randomUUID()}`;
      const me = agent({ subject });
      value(await h.service.lowerLimits(me, { perMonthMicros: 9 * USD }));
      const lowered = value(await h.service.lowerLimits(me, { perDayMicros: 7 * USD, clientId: me.clientId }));
      expect(lowered).toMatchObject({ perMonthMicros: 9 * USD, leftTodayMicros: 7 * USD, version: 2 });
      expect(lowered.apps).toEqual([
        { clientId: me.clientId, perRunMicros: null, perDayMicros: 7 * USD, perMonthMicros: null },
      ]);
      const start = (key: string) => h.service.start(me, task(key), 'mcp');
      const [first, second] = await Promise.all([start('key-1'), start('key-2')]);
      expect([first, second].filter((answer) => answer.ok && answer.value.status === 'started')).toHaveLength(1);
      expect(value(await h.service.limits(me))).toMatchObject({
        leftTodayMicros: 2 * USD,
        leftThisMonthMicros: 4 * USD,
      });
    },

    async raises() {
      const h = await waiting(2, { perDayMicros: 16 * USD }, { capMicros: 5 * USD });
      const runs = [];
      for (const subject of h.people) {
        const answer = value(await h.start(subject));
        if (answer.status !== 'started') throw new Error('Expected a started run');
        runs.push({ subject, runId: answer.run.runId });
      }
      await h.fake.settle();
      const answers = await Promise.all(
        runs.map(({ subject, runId }) =>
          h.service.decide(owner({ subject }), runId, { action: 'raise_cap', capMicros: 10 * USD }),
        ),
      );
      expect(answers.filter((answer) => answer.ok)).toHaveLength(1);
      const [sum] = await h.rows<{ held: number }>('SELECT SUM(amount_micros) AS held FROM swarm_ledger');
      expect(sum?.held).toBe(15 * USD);
    },
  };
}
