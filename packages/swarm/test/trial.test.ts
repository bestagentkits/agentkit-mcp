import { generateKeyPair, SignJWT } from 'jose';
import { expect, it } from 'vitest';
import {
  reviewReserve,
  SwarmCoordinator,
  type TrialProfile,
  WORKSPACE_PRICE_VERSION,
  workspaceSliceId,
} from '../src/index.js';
import { openNodeSyncSql } from '../src/node-sqlite.js';
import { exampleAssignment, exampleRun, ScriptedExecutor } from '../src/testing.js';
import { verifyTrialGrant } from '../src/trial.js';
import { preflight } from '../src/trial-replay.js';

const start = Date.UTC(2026, 11, 29, 23, 55);
const hour = 3600000;
const imageDigest = 'sha256:' + 'c'.repeat(64);
const profile: TrialProfile = {
  version: 1,
  environment: 'staging',
  trialId: 'test',
  operator: 'operator',
  owner: 'owner-1',
  clientId: 'client-1',
  grantId: 'grant-1',
  fixtures: [{ repository: 'example/fixture', repositoryId: 1, baseSha: 'a'.repeat(40) }],
  imageDigest,
  provider: 'deepseek',
  model: 'deepseek-flash',
  priceVersion: WORKSPACE_PRICE_VERSION,
  start,
  expires: start + hour,
  slots: 10,
  ownerMicros: 500000000,
  gatewayMicros: 500000000,
  clientMicros: 500000000,
  repoMicros: 500000000,
  perRunMicros: 3000000,
  spendMicros: 200000000,
  cleanupMicros: 1000000,
};
const run = (i: number, size = 1) =>
  exampleRun({
    createdAt: start,
    runId: 'swr_' + String(i).padStart(16, '0'),
    deadlineAt: start + hour,
    capabilities: ['repo.read', 'sandbox.exec'],
    budget: { capMicros: 3000000, approvalId: null, priceVersion: WORKSPACE_PRICE_VERSION },
    ...(size > 1
      ? {
          assignments: [
            ...Array.from({ length: size }, (_, n) => exampleAssignment('t' + n)),
            exampleAssignment('review'),
          ],
          closing: { assignmentId: 'review', ...reviewReserve({ capMicros: 3000000, runMs: hour }) },
        }
      : {}),
    limits: { ...exampleRun({ createdAt: start }).limits, maxConcurrent: Math.min(size, 3), maxTurns: 200 },
  });
it('verifies a distinct operator grant, image, pinned profile and expiry and rechecks revocation', async () => {
  const keys = await generateKeyPair('ES256');
  const token = await new SignJWT({ profile })
    .setProtectedHeader({ alg: 'ES256' })
    .setIssuer('agentkit-swarm-staging')
    .setAudience('swarm-trial-v1')
    .setSubject(profile.operator)
    .setJti(profile.trialId)
    .setNotBefore(start / 1000)
    .setExpirationTime(profile.expires / 1000)
    .sign(keys.privateKey);
  let valid = true;
  const props = {
    token,
    publicKey: keys.publicKey,
    operator: profile.operator,
    trialId: profile.trialId,
    imageDigest,
    now: start,
    authorized: () => valid,
  };
  const authority = await verifyTrialGrant(props);
  expect(authority.active(authority.profile)).toBe(true);
  expect(authority.active({ ...authority.profile, slots: 100 })).toBe(false);
  for (const extra of [
    { imageDigest: 'changed' },
    { operator: 'other' },
    { trialId: 'other' },
    { now: start - 1 },
    { now: profile.expires },
    { publicKey: (await generateKeyPair('ES256')).publicKey },
  ])
    await expect(verifyTrialGrant({ ...props, ...extra })).rejects.toThrow();
  valid = false;
  expect(authority.active(authority.profile)).toBe(false);
});

function preflightInputs() {
  const available = {
    availableInstances: 30,
    applicationSlots: 30,
    providerConcurrency: 30,
    vCPU: 15,
    memoryGiB: 120,
    diskGB: 240,
    direct: true,
    fixturesVerifiedPublic: true,
    resolvedModel: 'DeepSeek-V4.1-Flash-1214',
    ratesVerified: true,
    cleanupFunded: true,
    now: start,
  };
  const probes = [10, 25, 50, 100].map((minTeams) => ({
    durationMs: 300000,
    minTeams,
    latencyMs: Array(500).fill(200),
    throttled: 0,
    hit: 97,
    miss: 3,
    accountingIntact: true,
    budgetAvailable: true,
    scopeIntact: true,
    recoveryIntact: true,
  }));
  const free = {
    ...available,
    availableInstances: 300,
    applicationSlots: 300,
    providerConcurrency: 300,
    vCPU: 150,
    memoryGiB: 1200,
    diskGB: 2400,
    now: start + 5000,
  };
  return { available, probes, free };
}

it('requires a verified direct account and free quota at every step of a paid plan', () => {
  const { available, probes, free } = preflightInputs();
  expect(preflight([], profile, available)).toBe('ready');
  const hourProfile = { ...profile, slots: 100 as const, expires: profile.expires + 300000 };
  expect(preflight(probes, { ...profile, slots: 100 }, free)).toBe('duration');
  expect(preflight(probes, hourProfile, free)).toBe('unverified');
  expect(preflight(probes, { ...hourProfile, setupMs: 300000 }, free)).toBe('ready');
  expect
    .soft(preflight(probes, { ...hourProfile, setupMs: 300000, expires: hourProfile.expires - 1 }, free))
    .toBe('duration');
  expect(preflight(probes, { ...hourProfile, setupMs: 300000 }, { ...free, now: start + 300001 })).toBe('duration');
  expect(preflight([], profile, { ...available, now: start - 1 })).toBe('duration');
  expect(preflight([], profile, { ...available, now: profile.expires })).toBe('duration');
  expect(preflight([], { ...profile, spendMicros: profile.cleanupMicros + 1 }, available)).toBe('budget');
  for (const key of ['availableInstances', 'applicationSlots', 'providerConcurrency', 'vCPU', 'memoryGiB', 'diskGB'])
    expect(preflight([], profile, { ...available, [key]: 1 })).toBe('quota');
  for (const key of ['direct', 'fixturesVerifiedPublic', 'ratesVerified', 'cleanupFunded'])
    expect(preflight([], profile, { ...available, [key]: false })).toBe('unverified');
  expect(preflight([], profile, { ...available, resolvedModel: 'other' })).toBe('unverified');
  expect(preflight([], { ...profile, slots: 100 }, available)).toBe('step');
  expect(preflight([], { ...profile, clientMicros: 100 }, available)).toBe('budget');
  expect(preflight([], { ...profile, expires: start + 200000 }, available)).toBe('duration');
});

it('funds the hour at the worst observed cache ratio and never discounts the archived forecast', () => {
  const { probes, free } = preflightInputs();
  free.now = start;
  const grant = { ...profile, slots: 100 as const };
  // The unrounded reference projection plus 20% costs 173,858,034 micro-USD.
  const funds = profile.cleanupMicros + 173858034;
  expect.soft(preflight(probes, { ...grant, spendMicros: funds - 1 }, free)).toBe('budget');
  expect(preflight(probes, { ...grant, spendMicros: funds }, free)).toBe('ready');
  const costly = probes.map((p) => (p.minTeams === 25 ? { ...p, hit: 95, miss: 5 } : p));
  expect(preflight(costly, grant, free)).toBe('budget');
});

function pool(extra: Partial<TrialProfile> = {}) {
  const state = { now: start, valid: true };
  const sql = openNodeSyncSql();
  const props = {
    sql,
    now: () => state.now,
    trial: { profile: { ...profile, ...extra }, imageDigest, active: () => state.valid },
  };
  const executor = new ScriptedExecutor(() => [{ do: 'hang' }], props.now);
  function open() {
    const runtime = new SwarmCoordinator({ ...props, executor });
    executor.coordinator = runtime;
    return runtime;
  }
  return { sql, state, open, runtime: open(), executor };
}

it('survives midnight and restart without releasing uncertain spend or granting a second last dollar', async () => {
  const { state, open, runtime: r, executor, sql } = pool({ spendMicros: 1000200 });
  await Promise.all([r.submit(run(1)), r.submit(run(2))]);
  await r.tick();
  const [a, b] = executor.dispatched;
  if (!a || !b) throw new Error('dispatch');
  const op = { callId: 'last', kind: 'model' as const, worstMicros: 150 };
  expect(r.beginCall(a, op).ok).toBe(true);
  expect(r.beginCall(b, op)).toMatchObject({ error: { code: 'budget_exhausted' } });
  expect(r.settleCall(a, 'last', { status: 'unknown' }).ok).toBe(true);
  const r2 = open();
  expect(r2.beginCall(b, op).ok).toBe(false);
  for (let i = 0; i < 2; i++) expect(r2.settleCall(a, 'last', { status: 'settled', actualMicros: 50 }).ok).toBe(true);
  expect(r2.beginCall(b, op).ok).toBe(true);
  expect(r2.beginCall(b, op).ok).toBe(false);
  state.now += 600000;
  await expect(r2.submit(run(3))).resolves.toMatchObject({ error: { code: 'budget_exhausted' } });
  expect(sql.all('SELECT settled,pending FROM trial_profile')).toEqual([{ settled: 50, pending: 150 }]);
  expect(() => new SwarmCoordinator({ sql, executor })).toThrow(/pinned/);
  expect(() => new SwarmCoordinator({ sql, executor, trial: { profile, imageDigest, active: () => true } })).toThrow(
    /different/,
  );
  sql.close();
});
it('keeps the last trial funds reserved across restart until observed workspace time is reconciled', async () => {
  const { sql, open, runtime, executor } = pool({ spendMicros: profile.cleanupMicros + 6168 });
  await Promise.all([runtime.submit(run(1)), runtime.submit(run(2))]);
  await runtime.tick();
  const [a, b] = executor.dispatched;
  if (!a || !b) throw new Error('missing attempts');
  const slice = { callId: workspaceSliceId(a.attemptId, 1), kind: 'compute' as const, worstMicros: 6168 };
  expect(runtime.beginCall(a, slice).ok).toBe(true);
  const meter = { final: true, complete: false, usedMs: 120000, platformMs: 0 };
  expect(runtime.settleWorkspace(a, meter).ok).toBe(true);
  const resumed = open();
  expect(resumed.settleWorkspace(a, { ...meter, usedMs: 0, complete: true })).toMatchObject({
    error: { code: 'state_conflict' },
  });
  const op = { callId: 'last', kind: 'model' as const, worstMicros: 6168 };
  expect(resumed.beginCall(b, op)).toMatchObject({ error: { code: 'budget_exhausted' } });
  expect(sql.all('SELECT settled,pending FROM trial_profile')).toEqual([{ settled: 0, pending: 6168 }]);
  expect(resumed.settleWorkspace(a, { ...meter, complete: true }).ok).toBe(true);
  expect(sql.all('SELECT settled,pending FROM trial_profile')).toEqual([{ settled: 2468, pending: 0 }]);
  expect(resumed.beginCall(b, { ...op, worstMicros: 3700 }).ok).toBe(true);
  sql.close();
});

it('refuses work whose retention can expire during the grant without changing retention', async () => {
  const { runtime, sql } = pool();
  const short = { ...run(1), deadlineAt: start + 5000, expiresAt: start + 5000 };
  expect(await runtime.submit(short)).toMatchObject({ error: { code: 'capability_denied' } });
  expect(await runtime.submit({ ...short, expiresAt: profile.expires })).toMatchObject({
    error: { code: 'capability_denied' },
  });
  expect(sql.all('SELECT * FROM swarm_run')).toEqual([]);
  sql.close();
});

it.each(['settled', 'unknown'] as const)('rechecks legacy purged holds after cleanup with %s spend', async (status) => {
  const { sql, state, executor, runtime, open } = pool({ ownerMicros: 3000100 });
  expect((await runtime.submit(run(1))).ok).toBe(true);
  await runtime.tick();
  const a = executor.dispatched[0];
  if (!a) throw new Error('missing attempt');
  expect(runtime.beginCall(a, { kind: 'model', callId: 'm', worstMicros: 100 }).ok).toBe(true);
  expect(runtime.settleCall(a, 'm', status === 'settled' ? { status, actualMicros: 100 } : { status }).ok).toBe(true);
  // Reopen a database admitted under the previous policy, with an early expiry.
  sql.all('UPDATE swarm_run SET expires_at = ?, deadline_at = ?', start + 5000, start + 5000);
  state.now += 5001;
  const resumed = open();
  const terminate = executor.terminate.bind(executor);
  executor.terminate = async () => {
    throw new Error('cleanup delayed');
  };
  await resumed.tick();
  expect(sql.all('SELECT purged,request FROM swarm_run')).toEqual([{ purged: 1, request: '' }]);
  expect((await resumed.submit(run(2))).ok).toBe(false);
  executor.terminate = terminate;
  state.now += 1000;
  await resumed.tick();
  expect(executor.terminated).toHaveLength(1);
  expect((await resumed.submit(run(2))).ok).toBe(status === 'settled');
  expect(sql.all('SELECT pending,settled FROM trial_profile')).toEqual([
    status === 'settled' ? { pending: 0, settled: 100 } : { pending: 100, settled: 0 },
  ]);
  sql.close();
});

it('serializes the final slot and preserves FIFO across retries', async () => {
  const { runtime: r, sql } = pool();
  for (let i = 0; i < 9; i++) expect((await r.submit(run(i))).ok).toBe(true);
  const res = await Promise.all([9, 10].map((i) => r.submit(run(i))));
  expect(res.filter((x) => x.ok)).toHaveLength(1);
  const win = res[0]?.ok ? 9 : 10;
  const waiting = win === 9 ? 10 : 9;
  expect((await r.submit(run(11))).ok).toBe(false);
  expect(JSON.stringify(sql.all('SELECT * FROM trial_queue'))).not.toContain('reported issue');
  expect(await r.submit(run(win))).toMatchObject({ ok: true, created: false });
  await r.command({ as: 'owner', owner: profile.owner }, run(0).runId, { kind: 'cancel', commandId: 'cancel' });
  for (let i = 0; i < 4; i++) await r.tick();
  expect(await r.submit(run(11))).toMatchObject({ error: { code: 'limit_reached' } });
  expect(await r.submit(run(waiting))).toMatchObject({ ok: true });
  sql.close();
});
it('keeps every VM slot until teardown is acknowledged before dispatching replacements', async () => {
  const { runtime: r, state, executor, sql } = pool();
  const finish = executor.terminate.bind(executor);
  executor.terminate = async () => {
    throw new Error('unacknowledged');
  };
  expect((await r.submit(run(1, 4))).ok).toBe(true);
  expect(
    await r.command({ as: 'owner', owner: profile.owner }, run(1).runId, {
      kind: 'stop_assignment',
      assignmentId: 'review',
      commandId: 'stop-review',
    }),
  ).toMatchObject({ error: { code: 'capability_denied' } });
  await r.tick();
  expect(executor.dispatched).toHaveLength(3);
  const a = executor.dispatched[0];
  if (!a) throw new Error('missing agent');
  r.finish(a, { status: 'succeeded', summary: 'ok' });
  await r.tick();
  await r.tick();
  expect(executor.dispatched).toHaveLength(3);
  executor.terminate = finish;
  state.now += 1000;
  await r.tick();
  await r.tick();
  expect(executor.dispatched).toHaveLength(4);
  expect(executor.terminated).toHaveLength(1);
  sql.close();
});
it('keeps a slot until termination was confirmed, and freezes new work after an overrun', async () => {
  const { runtime: r, executor, sql } = pool();
  for (let i = 0; i < 10; i++) await r.submit(run(i));
  await r.tick();
  const [first, other] = executor.dispatched;
  if (!first || !other) throw new Error('no worker');
  r.finish(first, { status: 'succeeded', summary: 'ready' });
  expect(await r.submit(run(10))).toMatchObject({ error: { code: 'limit_reached' } });
  await r.tick();
  expect((await r.submit(run(10))).ok).toBe(true);
  r.beginCall(other, { kind: 'model', callId: 'over', worstMicros: 300 });
  r.settleCall(other, 'over', { status: 'settled', actualMicros: 301 });
  expect(sql.all('SELECT stopped,settled FROM trial_profile')).toEqual([{ stopped: 1, settled: 301 }]);
  expect(r.authorize(other, 'sandbox.exec')).toMatchObject({ error: { code: 'stale_writer' } });
  expect(await r.submit(run(20))).toMatchObject({ error: { code: 'access_revoked' } });
  sql.close();
});
it('checks scopes, ceilings and revocation before new work while accepting late settlement', async () => {
  const { runtime: r, state, executor, sql } = pool({ repoMicros: 3000000 });
  const bad = run(0);
  bad.principal.clientId = 'other';
  expect((await r.submit(bad)).ok).toBe(false);
  const changed = run(0);
  changed.budget.priceVersion = 'later';
  expect((await r.submit(changed)).ok).toBe(false);
  expect((await r.submit(run(1))).ok).toBe(true);
  expect(await r.submit(run(2))).toMatchObject({ error: { code: 'budget_exhausted' } });
  await r.tick();
  const a = executor.dispatched[0];
  if (!a) throw new Error('dispatch');
  expect(r.beginCall(a, { callId: 'before', kind: 'model', worstMicros: 30 }).ok).toBe(true);
  state.valid = false;
  expect(r.authorize(a, 'sandbox.exec').ok).toBe(false);
  expect(r.beginCall(a, { callId: 'after', kind: 'model', worstMicros: 1 }).ok).toBe(false);
  r.stopTrial();
  state.valid = true;
  expect(r.settleCall(a, 'before', { status: 'settled', actualMicros: 20 }).ok).toBe(true);
  expect((await r.submit(run(3))).ok).toBe(false);
  sql.close();
});
it('holds $300 for 100 concurrent ten-task teams with review and dispatches exactly 300 agents', async () => {
  const { sql, runtime: r, executor } = pool({ slots: 100 });
  const denied = run(999, 10);
  if (denied.closing) denied.closing.reserveMicros = 0;
  expect((await r.submit(denied)).ok).toBe(false);
  const admitted = await Promise.all(Array.from({ length: 101 }, (_, n) => r.submit(run(n, 10))));
  expect(admitted.filter((x) => x.ok)).toHaveLength(100);
  await r.tick();
  expect(executor.dispatched).toHaveLength(300);
  expect(new Set(executor.dispatched.map((x) => x.runId)).size).toBe(100);
  expect(sql.all('SELECT SUM(cap) AS held FROM swarm_run')).toEqual([{ held: 300000000 }]);
  r.stopTrial();
  for (let i = 0; i < 4; i++) await r.tick();
  expect(executor.terminated).toHaveLength(300);
  sql.close();
}, 30000);
