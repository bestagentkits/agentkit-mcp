import { describe, expect, it } from 'vitest';
import { cohortReport } from '../src/cohort-report.js';

const day = 86_400_000;
const at = (n: number) => (10 + n) * day;
const task = (id: string, started: number, session = id) => ({
  id,
  session,
  startedAt: at(started),
  endedAt: at(started) + 1,
  state: 'completed',
  useful: true,
  paid: true,
});
const purchase = (id: string, reversedMicros = 0) => ({
  id,
  settledAt: at(1),
  funding: 'customer',
  settledMicros: 3_000_000,
  reversedMicros,
});
const person = { id: 'u', kind: 'customer', tasks: [task('first', 0)], purchases: [purchase('once')] };
const base = { source: 'fixture', start: at(0), asOf: at(61), people: [person] };

describe('the local Swarm cohort report', () => {
  it('counts a person once, separates a new session from more work and nets confirmed reversals', () => {
    const report = cohortReport({
      ...base,
      people: [
        {
          ...person,
          tasks: [task('third', 2, 's'), task('first', 0, 's'), task('second', 1, 's')],
          purchases: [purchase('first'), purchase('refund', 3_000_000), purchase('partial', 500_000)],
        },
      ],
    });
    expect(report).toMatchObject({
      source: 'fixture',
      windowComplete: true,
      activated: 1,
      payers: 1,
      netDepositsMicros: 5_500_000,
      reversedMicros: 3_500_000,
      conversion: { numerator: 1, denominator: 1 },
      repeatFunding: { fraction: 1 },
      returningPayers: { fraction: 0 },
      paidCompletion: { numerator: 3, denominator: 3 },
    });
  });
  it('keeps reversed and promotional purchases out of funding and filters staff and bots', () => {
    const people = [
      {
        ...person,
        purchases: [{ ...purchase('promo'), funding: 'promo' }, purchase('gone', 3_000_000)],
        tasks: [{ ...task('free', 0), paid: false }],
      },
      { ...person, id: 'employee', kind: 'staff' },
      { id: 'test', kind: 'bot', purchases: [purchase('bot-deposit')], tasks: [task('bot-task', 1)] },
    ];
    const report = cohortReport({ ...base, people });
    expect(report).toMatchObject({
      activated: 1,
      payers: 0,
      netDepositsMicros: 0,
      conversion: { fraction: 0 },
      returningPayers: { denominator: 0, fraction: null },
      paidCompletion: { fraction: null },
    });
    expect(JSON.stringify(report)).not.toContain('employee');
  });
  it('counts repeat paid sessions, includes unfinished work in the denominator and excludes later completions', () => {
    const report = cohortReport({
      ...base,
      people: [
        {
          ...person,
          tasks: [
            task('first', 0),
            { ...task('failed', 2), state: 'failed', useful: false },
            { ...task('stays', 4), state: 'working', useful: false, endedAt: null },
            { ...task('late', 29), endedAt: at(30) },
            task('after', 30),
          ],
        },
      ],
    });
    expect(report.returningPayers.fraction).toBe(1);
    expect(report.repeatFunding.fraction).toBe(0);
    expect(report.paidCompletion).toEqual({ numerator: 1, denominator: 4, fraction: 0.25 });
  });
  it('uses first useful completion, full observation days and follow-up beyond the acquisition window', () => {
    const people = [
      { ...person, tasks: [task('later', 30.5), task('again', 7.5), task('start', 0)] },
      { id: 'v', kind: 'customer', tasks: [{ ...task('early', 1), useful: false }, task('new', 29)], purchases: [] },
    ];
    const partial = cohortReport({ ...base, asOf: at(31), people });
    expect(partial.retention).toEqual([
      { day: 7, numerator: 1, denominator: 1, fraction: 1 },
      { day: 30, numerator: 0, denominator: 0, fraction: null },
    ]);
    const full = cohortReport({ ...base, people });
    expect(full.conversion).toEqual({ numerator: 1, denominator: 2, fraction: 0.5 });
    expect(full.retention).toEqual([7, 30].map((day) => ({ day, numerator: 1, denominator: 2, fraction: 0.5 })));
  });
  it('never reactivates a returning user or converts someone outside the activation cohort', () => {
    const report = cohortReport({
      ...base,
      asOf: at(10),
      people: [{ ...person, tasks: [task('new', 0), task('old', -1)] }],
    });
    expect(report).toMatchObject({
      windowComplete: false,
      activated: 0,
      payers: 1,
      conversion: { numerator: 0, denominator: 0, fraction: null },
    });
  });
  it('rejects duplicates and future records even across excluded people', () => {
    for (const other of [
      { tasks: person.tasks, purchases: [] },
      { tasks: [], purchases: person.purchases },
      { tasks: [task('future', 65)], purchases: [] },
      { tasks: [], purchases: [{ ...purchase('later'), settledAt: at(61) }] },
    ])
      expect(() => cohortReport({ ...base, people: [person, { ...other, id: 'staff', kind: 'staff' }] })).toThrow();
  });
  it('times the first useful result from the first attempt and groups only activations by channel', () => {
    const report = cohortReport({
      ...base,
      people: [
        { ...person, channel: 'partner', tasks: [task('first', 2), { ...task('early', 0), useful: false }] },
        { id: 'second', kind: 'customer', purchases: [], tasks: [task('quick', 3)] },
      ],
    });
    expect(report.activationsByChannel).toMatchObject({ partner: 1, unknown: 1 });
    expect(report.timeToFirstUsefulMs).toEqual({ count: 2, p50: 1, p95: 2 * day + 1 });
    expect(cohortReport({ ...base, people: [] }).timeToFirstUsefulMs).toEqual({ count: 0, p50: null, p95: null });
  });
  it('rejects ambiguous, future, contradictory or unnecessary data instead of guessing', () => {
    for (const one of [
      { ...person, email: 'private' },
      { ...person, purchases: [purchase('a'), purchase('a')] },
      { ...person, purchases: [purchase('a', 4_000_000)] },
      { ...person, tasks: [task('a', 2), task('a', 3)] },
      { ...person, tasks: [task('future', 61)] },
      { ...person, tasks: [{ ...task('a', 1), state: 'cancelled' }] },
      { ...person, purchases: ['a', 'b'].map((id) => ({ ...purchase(id), settledMicros: Number.MAX_SAFE_INTEGER })) },
    ])
      expect(() => cohortReport({ ...base, people: [one] })).toThrow();
    expect(() => cohortReport({ ...base, people: [person, person] })).toThrow();
  });
});

describe('operator measures after reconciliation', () => {
  const observations = {
    source: 'fixture',
    interventions: 2,
    pullRequest: 'accepted',
    earnedMicros: 1_000,
    platformPaidMicros: 70,
    directMicros: { model: 100, workspace: 100, tools: 20, network: 30, storage: 10, workers: 40 },
    allocated: { paymentFeesMicros: 40, operationsMicros: 5, supportMicros: 5 },
  };
  const success = { ...task('first', 0), observations };
  const cancelled = {
    ...task('next', 1),
    state: 'cancelled',
    useful: false,
    cancellationReason: 'budget',
    observations: { ...observations, pullRequest: 'not_accepted', interventions: 0, earnedMicros: 100 },
  };
  const input = (tasks: unknown[]) => ({ ...base, people: [{ ...person, tasks }] });

  it('counts rejected work in cost per acceptance and keeps usage apart from funding and platform losses', () => {
    const data = input([success, cancelled, { ...success, id: 'after', startedAt: at(31), endedAt: at(32) }]);
    const report = cohortReport({
      ...data,
      people: [
        ...data.people,
        { id: 'internal', kind: 'staff', tasks: [{ ...success, id: 'staff-work' }], purchases: [] },
      ],
    });
    expect(report.netDepositsMicros).toBe(3_000_000);
    expect(report.cancellations).toMatchObject({ budget: 1, unknown: 0 });
    expect(report.outcomes).toEqual({
      tasks: 2,
      reported: 2,
      interventions: 2,
      pullRequests: { classifiedTasks: 2, accepted: 1, directMicros: 600, costPerAcceptedMicros: 600 },
      earnedMicros: 1_100,
      platformPaidMicros: 140,
      directMicros: { model: 200, workspace: 200, tools: 40, network: 60, storage: 20, workers: 80 },
      totalDirectMicros: 600,
      allocated: { paymentFeesMicros: 80, operationsMicros: 10, supportMicros: 10 },
      gross: { profitMicros: 500, share: 500 / 1_100 },
      fullyLoaded: { profitMicros: 400, share: 400 / 1_100 },
    });
    expect(JSON.stringify(report)).not.toContain('staff-work');
  });

  it('keeps losses on unpaid failures and reports neither a percentage without revenue nor a price without acceptance', () => {
    const lost = {
      ...cancelled,
      paid: false,
      cancellationReason: undefined,
      observations: { ...cancelled.observations, earnedMicros: 0, platformPaidMicros: 300 },
    };
    const report = cohortReport(input([lost]));
    expect(report.outcomes).toMatchObject({
      earnedMicros: 0,
      platformPaidMicros: 300,
      interventions: 0,
      pullRequests: { accepted: 0, directMicros: 300, costPerAcceptedMicros: null },
      gross: { profitMicros: -300, share: null },
      fullyLoaded: { profitMicros: -350, share: null },
    });
    expect(report.cancellations.unknown).toBe(1);
  });

  it('never borrows future observations or silently discards incomplete work', () => {
    const open = { ...task('open', 3), state: 'working', endedAt: null, useful: false };
    const late = { ...cancelled, endedAt: at(30) };
    for (const missing of [open, late, task('older', 2)]) {
      const report = cohortReport(input([success, missing]));
      expect(report.cancellations.budget).toBe(0);
      expect(report.outcomes).toMatchObject({
        tasks: 2,
        reported: 1,
        interventions: null,
        earnedMicros: null,
        totalDirectMicros: null,
        pullRequests: { classifiedTasks: 1, costPerAcceptedMicros: null },
        gross: null,
        fullyLoaded: null,
      });
    }
    expect(cohortReport(input([])).outcomes).toMatchObject({ tasks: 0, gross: null, earnedMicros: null });
  });

  it('makes the affected totals unknown on a missing direct or shared cost and distinguishes a measured zero', () => {
    const inspect = (changes: object) =>
      cohortReport(input([{ ...success, observations: { ...observations, ...changes } }])).outcomes;
    expect(inspect({ directMicros: { ...observations.directMicros, storage: null } })).toMatchObject({
      directMicros: { model: 100, storage: null },
      earnedMicros: 1_000,
      totalDirectMicros: null,
      gross: null,
      fullyLoaded: null,
      pullRequests: { costPerAcceptedMicros: null },
    });
    expect(inspect({ allocated: { ...observations.allocated, paymentFeesMicros: null } })).toMatchObject({
      gross: { profitMicros: 700 },
      fullyLoaded: null,
    });
    expect(inspect({ allocated: { ...observations.allocated, supportMicros: 0 } })).toMatchObject({
      gross: { profitMicros: 700 },
      fullyLoaded: { profitMicros: 655 },
    });
    expect(inspect({ earnedMicros: null, pullRequest: 'none' })).toMatchObject({
      gross: null,
      fullyLoaded: null,
      pullRequests: { accepted: 0, costPerAcceptedMicros: null },
    });
  });

  it('refuses mixed sources, inconsistent or unsafe amounts and extra private fields', () => {
    for (const change of [
      { source: 'settled-export' },
      { platformPaidMicros: 301 },
      { earnedMicros: 0 },
      { interventions: 1.5 },
      { interventions: -1 },
      { name: 'do not export' },
      { directMicros: { ...observations.directMicros, storage: Number.MAX_SAFE_INTEGER } },
    ]) {
      expect(() => cohortReport(input([{ ...success, observations: { ...observations, ...change } }]))).toThrow();
    }
    for (const change of [
      { paid: false },
      { cancellationReason: 'owner' },
      { useful: false },
      { state: 'working', useful: false, endedAt: null },
    ])
      expect(() => cohortReport(input([{ ...success, ...change }]))).toThrow();
    const large = { ...success, id: 'large', observations: { ...observations, earnedMicros: Number.MAX_SAFE_INTEGER } };
    expect(() => cohortReport(input([success, large]))).toThrow();
    expect(() => cohortReport({ ...input([success]), source: 'settled-export' })).toThrow();
  });
});
