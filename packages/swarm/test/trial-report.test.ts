import { expect, it } from 'vitest';
import { peakUtc, trialReport } from '../src/diagnostics.js';
import { openNodeSyncSql } from '../src/node-sqlite.js';
import { WORKSPACE_PRICE_VERSION, workspaceVersion } from '../src/prices.js';
import { createFakeRuntime, exampleRun } from '../src/testing.js';
import { assess, project, replay, retryDelayMs, type TrialWindow } from '../src/trial-replay.js';

it('reproduces the measured aggregate and keeps a replay distinct from live capacity', () => {
  const r = replay();
  expect(r.inputs).toMatchObject({
    ms: 6321997,
    calls: 1983,
    miss: 2554101,
    hit: 79290127,
    output: 808369,
    workspaceMs: 13427245,
    agentMs: 15378452,
  });
  expect(r.atTarget).toMatchObject({
    estimatedCalls: 112920,
    modelPeak: 125.96,
    workspace: 15.72,
    do: 3.2,
    peak: 144.88,
    offPeak: 81.9,
  });
  expect(r.reducedCache.peak).toBe(239.14);
  expect(r.oneBatch.peak).toBe(84.81);
  expect(r.live).toBe(false);
  expect(() => project(100, true, NaN)).toThrow();
});
it('separates probes, 429, budget, cache and duration gates and clips retries', () => {
  const w: TrialWindow = {
    durationMs: 300000,
    minTeams: 10,
    latencyMs: Array(500).fill(200),
    throttled: 0,
    hit: 97,
    miss: 3,
    accountingIntact: true,
    budgetAvailable: true,
    scopeIntact: true,
    recoveryIntact: true,
  };
  const ramps = [10, 25, 50, 100].map((minTeams) => ({ ...w, minTeams }));
  const full = { ...w, minTeams: 100, durationMs: 3600000, worstFiveMinute429Ratio: 0 };
  expect(assess([...ramps, { ...full, worstFiveMinute429Ratio: 0.01 }]).decision).toBe('reduce');
  expect(assess(ramps).decision).toBe('next');
  expect(assess([...ramps, full]).decision).toBe('measured');
  expect(assess([...ramps, { ...full, durationMs: 3599999 }]).decision).toBe('incomplete');
  expect(assess([{ ...w, throttled: 5 }]).decision).toBe('reduce');
  expect(assess([w, { ...w, minTeams: 25, latencyMs: Array(500).fill(400) }]).decision).toBe('reduce');
  expect(assess([{ ...w, miss: 10 }]).decision).toBe('reforecast');
  expect(assess([{ ...w, budgetAvailable: false }]).decision).toBe('stop');
  expect(retryDelayMs(1, 5500, 30000)).toBe(5500);
  expect(retryDelayMs(1, 5500, 5000)).toBeNull();
  expect(retryDelayMs(3, 0, 30000)).toBeNull();
});
it('reconciles a redacted cohort across retries, price boundaries, holidays and clock regression', async () => {
  let now = Date.UTC(2026, 11, 29, 0, 59, 59);
  const sql = openNodeSyncSql();
  const { executor, runtime: r, settle } = createFakeRuntime({ sql, now: () => now, script: () => [{ do: 'hang' }] });
  const request = exampleRun({
    createdAt: now,
    budget: {
      priceVersion: workspaceVersion(WORKSPACE_PRICE_VERSION, 'standard-3', 'sha256:' + 'b'.repeat(64)),
      approvalId: null,
      capMicros: 400000,
    },
  });
  await r.submit(request);
  await settle();
  const a = executor.dispatched[0];
  if (!a) throw new Error('missing attempt');
  const usage = { inputUnits: 100, cachedInputUnits: 900, outputUnits: 2, resolvedModel: 'private string' };
  const begin = (callId: string) => expect(r.beginCall(a, { kind: 'model', callId, worstMicros: 100 }).ok).toBe(true);
  const done = { status: 'settled' as const, actualMicros: 38, usage };
  const compact = 'compact:secret-id';
  begin(compact);
  now += 1200;
  r.settleCall(a, compact, done);
  r.settleCall(a, compact, done);
  begin('denied');
  r.settleCall(a, 'denied', { status: 'unsent', http429: true });
  begin('unsent');
  r.settleCall(a, 'unsent', { status: 'unsent' });
  for (let n = 0; n < 2; n++) r.recordStage(a, { stage: 'install', ms: 100, key: 'same' });
  const samples = [{ runId: request.runId, accepted: 0, doActiveMs: 3600000 }];
  const report = trialReport(sql, samples);
  expect(report.cohort).toMatchObject({
    tokens: { hit: 900, miss: 100, output: 2 },
    ledgerMicros: 38,
    hitRatio: 0.9,
    throttleRatio: 0.5,
    costPerAcceptedMicros: null,
  });
  expect(report.runs[0]).toMatchObject({
    instance: 'standard-3',
    timingMs: { install: { samples: 1, p95: 100 } },
    categories: { compact: { settledMicros: 38, count: 1 } },
    cpuMs: null,
    doDurationEstimateMicros: 5760,
  });
  expect(report.runs[0]?.flashEstimateMicros).toBeCloseTo(37.8);
  expect(trialReport(sql, samples, new Set(['2026-12-29'])).runs[0]?.flashEstimateMicros).toBeCloseTo(18.9);
  expect(peakUtc(Date.UTC(2026, 11, 29, 4), new Set())).toBe(false);
  expect(JSON.stringify(report)).not.toMatch(/owner-1|secret-id|private string|sha256:|reported issue/);
  expect(() => trialReport(sql, [...samples, ...samples])).toThrow(/Duplicate/);
  expect(() =>
    trialReport(sql, [{ runId: request.runId, accepted: 1, cacheHit: 'malformed' as unknown as boolean }]),
  ).toThrow(/Invalid measurement/);
  expect(trialReport(sql, [{ runId: request.runId, accepted: 1 }]).cohort.costPerAcceptedMicros).toBeNull();
  begin('unknown');
  r.settleCall(a, 'unknown', { status: 'unknown' });
  expect(trialReport(sql, samples).cohort.unresolvedMicros).toBe(100);
  now += 10;
  r.settleCall(a, 'unknown', { status: 'unknown' });
  expect(sql.all("SELECT ended FROM swarm_call_end WHERE call_id='unknown'")).toEqual([{ ended: now - 10 }]);
  now -= 500;
  r.settleCall(a, 'unknown', done);
  expect(trialReport(sql, samples).runs[0]).toMatchObject({ clockErrors: 1, flashEstimateMicros: null });
  sql.close();
});
