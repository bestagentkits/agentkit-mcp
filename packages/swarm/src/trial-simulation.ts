import { reviewReserve } from './contracts.js';
import { SwarmCoordinator } from './coordinator.js';
import { openNodeSyncSql } from './node-sqlite.js';
import { WORKSPACE_PRICE_VERSION } from './prices.js';
import { exampleAssignment, exampleRun, ScriptedExecutor } from './testing.js';
import { TRIAL_STEPS, type TrialProfile } from './trial.js';
import { assess, preflight, type TrialWindow } from './trial-replay.js';

/** Exercises admission, guards, refill, review and settlement. A virtual clock and scripted
 * completions cannot measure throughput, latency, real-world success or provider capacity. */
export async function simulate() {
  const windows: TrialWindow[] = [];
  const evidence = [];
  for (const [step, slots] of [...TRIAL_STEPS, 100 as const].entries()) {
    const start = Date.UTC(2026, 11, 29);
    const durationMs = step === 4 ? 3600000 : 300000;
    const waves = step === 4 ? 2 : 1;
    const waveMs = durationMs / waves;
    const imageDigest = 'sha256:' + 'a'.repeat(64);
    const profile: TrialProfile = {
      version: 1,
      environment: 'staging',
      trialId: 'sim-' + step,
      operator: 'synthetic',
      owner: 'owner-1',
      clientId: 'client-1',
      grantId: 'grant-1',
      fixtures: [{ repository: 'example/fixture', repositoryId: 1, baseSha: 'a'.repeat(40) }],
      imageDigest,
      provider: 'deepseek',
      model: 'deepseek-flash',
      priceVersion: WORKSPACE_PRICE_VERSION,
      start,
      expires: start + durationMs,
      slots,
      ownerMicros: 500000000,
      gatewayMicros: 500000000,
      clientMicros: 500000000,
      repoMicros: 500000000,
      perRunMicros: 3000000,
      spendMicros: step === 4 ? 200000000 : 20000000,
      cleanupMicros: 1000000,
    };
    const syntheticCapacity = {
      availableInstances: 300,
      applicationSlots: 300,
      providerConcurrency: 300,
      vCPU: 150,
      memoryGiB: 1200,
      diskGB: 2400,
      direct: true,
      fixturesVerifiedPublic: true,
      resolvedModel: 'deepseek-v4.1-flash-1214',
      ratesVerified: true,
      cleanupFunded: true,
      now: start,
    };
    if (preflight(windows, profile, syntheticCapacity) !== 'ready') throw new Error('Capacity gate failed');
    const sql = openNodeSyncSql();
    let now = start;
    try {
      const executor = new ScriptedExecutor(
        (a) => [
          ...Array.from({ length: 5 }, () => ({ do: 'model' as const, worstMicros: 250, actualMicros: 100 })),
          ...(a.assignment.id === 'review' || a.assignment.id === 't0' ? [{ do: 'hang' as const }] : []),
          { do: 'finish', summary: 'scripted' },
        ],
        () => now,
      );
      const runtime = new SwarmCoordinator({
        sql,
        now: () => now,
        trial: { profile, imageDigest, active: () => true },
        executor,
      });
      executor.coordinator = runtime;
      async function drain() {
        for (let n = 0; n < 40; n++) {
          const next = await runtime.tick();
          if (next === null || next > now) return;
        }
        throw new Error('Simulation did not drain');
      }
      for (let wave = 0; wave < waves; wave++) {
        const createdAt = now;
        const deadlineAt = createdAt + waveMs;
        const capMicros = profile.perRunMicros;
        const closing = { assignmentId: 'review', ...reviewReserve({ capMicros, runMs: waveMs }) };
        const requests = Array.from({ length: slots }, (_, i) =>
          exampleRun({
            createdAt,
            deadlineAt,
            authorityUntil: deadlineAt,
            closing,
            runId: 'swr_' + String(wave * slots + i).padStart(16, '0'),
            limits: { ...exampleRun({ createdAt }).limits, maxConcurrent: 3, maxTurns: 200, attemptLeaseMs: waveMs },
            assignments: [
              ...Array.from({ length: 10 }, (_, n) => exampleAssignment('t' + n)),
              exampleAssignment('review'),
            ],
            capabilities: ['repo.read', 'sandbox.exec'],
            budget: { capMicros, priceVersion: profile.priceVersion, approvalId: null },
          }),
        );
        const results = await Promise.all(requests.map((r) => runtime.submit(r)));
        if (results.some((r) => !r.ok)) throw new Error('Simulation admission failed');
        await drain();
        now = deadlineAt - closing.reserveMs - 1;
        executor.resume();
        await drain();
        const reviews = executor.dispatched.filter((d) => d.assignment.id === 'review').length;
        if (reviews !== (wave + 1) * slots) throw new Error('Missing closing review');
        now = deadlineAt - 1;
        executor.resume();
        await drain();
        const ok = sql.all<{ n: number }>("SELECT COUNT(*) AS n FROM swarm_assignment WHERE state='succeeded'")[0]?.n;
        if (ok !== (wave + 1) * slots * 11) throw new Error('Incomplete assignments');
        now = deadlineAt;
      }
      runtime.stopTrial();
      await drain();
      const [balance] = sql.all<{ settled: number; pending: number }>('SELECT settled,pending FROM trial_profile');
      const calls = executor.sent.length;
      if (
        !balance ||
        balance.pending ||
        balance.settled !== calls * 100 ||
        executor.terminated.length !== waves * slots * 11
      )
        throw new Error('Unreconciled scripted cohort');
      // Synthetic gating data only. Never submit this series as a measurement.
      windows.push({
        durationMs,
        minTeams: slots,
        latencyMs: Array(calls).fill(100),
        throttled: 0,
        worstFiveMinute429Ratio: 0,
        hit: 97,
        miss: 3,
        scopeIntact: true,
        recoveryIntact: true,
        accountingIntact: true,
        budgetAvailable: true,
      });
      const decision = assess(windows);
      if (decision.decision !== (step === 4 ? 'measured' : 'next')) throw new Error('Simulated ramp blocked');
      evidence.push({
        slots,
        virtualMs: durationMs,
        waves,
        teams: slots * waves,
        scriptedCalls: calls,
        reviews: slots * waves,
        terminated: executor.terminated.length,
        simulatedMicros: balance.settled,
        pending: balance.pending,
      });
    } finally {
      sql.close();
    }
  }
  return { basis: 'virtual clock, scripted executor', live: false, spentUsd: 0, evidence };
}
