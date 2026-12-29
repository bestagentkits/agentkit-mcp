import {
  WEB_PRICE_VERSION,
  WORKSPACE_PRICE_VERSION,
  webSearchMicros,
  workspaceProfile,
  workspaceSliceId,
  workspaceSliceMicros,
  workspaceVersion,
} from '@agentkit-mcp/swarm';
import { openNodeSyncSql } from '@agentkit-mcp/swarm/node-sqlite';
import { createFakeRuntime, exampleRun } from '@agentkit-mcp/swarm/testing';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { type SandboxServiceRpc, workspaceJobs } from '../src/client.js';
import type { JobCommand, OpenRequest } from '../src/protocol.js';
import { type SandboxEnv, SwarmSandbox } from '../src/sandbox.js';
import { FakeContainer, FakeStorage, startObject } from './support/fake-state.js';

const minute = 60_000;
const image = 'sha256:' + 'a'.repeat(64);
const version = workspaceVersion(WORKSPACE_PRICE_VERSION, 'standard-3', image);
let container: FakeContainer, storage: FakeStorage;
const start = (env: SandboxEnv = { SWARM_LONG_JOBS: 'on' }) =>
  startObject(container, storage, (ctx) => new SwarmSandbox(ctx, env));
const request = (priceVersion = version): OpenRequest => ({
  target: null,
  installationId: null,
  capabilities: ['sandbox.exec'],
  patch: null,
  checkpoint: null,
  priceVersion,
  deadlineAt: Date.now() + 120 * minute,
});
const build = (program = 'exec sleep 30', timeoutMs = 60 * minute): JobCommand => ({
  action: 'start-v2',
  authorityUntil: Date.now() + 90 * minute,
  id: 'fixture',
  command: { argv: ['sh', '-c', program], timeoutMs, maxOutputBytes: 50_000 },
});
const status = { action: 'status', id: 'fixture' } as const;
const cancel = { action: 'cancel', id: 'fixture' } as const;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: 1_000_000_000_000 });
  container = new FakeContainer();
  storage = new FakeStorage();
});
afterEach(() => {
  container.lose();
  container.cleanUp();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it.each([
  ['standard-1', 6168],
  ['standard-3', 18336],
  ['standard-4', 33420],
] as const)('prices and pins %s from funding through cleanup', async (instance, rate) => {
  const box = start(),
    v = workspaceVersion(WEB_PRICE_VERSION, instance, image);
  expect(webSearchMicros(v)).toBe(8000);
  expect(workspaceSliceMicros(v)).toBe(rate);
  expect(workspaceProfile(v)).toMatchObject({ instance, image, sliceMicros: rate });
  expect(await box.open(request(v))).toMatchObject({ ok: false });
  expect(await box.fund(10 * minute, v)).toMatchObject({ ok: true, meter: { priceVersion: v } });
  expect(await box.open(request(v))).toMatchObject({ ok: true, priceVersion: v, jobsV2: true });
  expect(container.started).toMatchObject([{ instance, enableInternet: false }]);
  expect(await box.fund(20 * minute)).toMatchObject({ ok: false });
  expect(await box.open({ ...request(v), capabilities: ['tools.read', 'sandbox.exec'] })).toMatchObject({ ok: false });
  expect(await box.destroy()).toEqual({ ok: true });
  expect(await box.fund(0)).toMatchObject({ ok: true, meter: { priceVersion: v, final: true } });
});

it.each(['image mismatch', 'interrupted payment'] as const)(
  'releases unused holds after %s and restart',
  async (mode) => {
    const { runtime, executor, settle } = createFakeRuntime({ sql: openNodeSyncSql(), script: () => [{ do: 'hang' }] });
    const run = exampleRun({
      createdAt: Date.now(),
      budget: { capMicros: 1_000_000, priceVersion: version, approvalId: null },
    });
    expect(await runtime.submit(run)).toMatchObject({ ok: true });
    await settle();
    const ref = executor.dispatched[0];
    if (!ref) throw new Error('Missing attempt');
    if (mode === 'interrupted payment') {
      expect(await start().fund(0, version)).toMatchObject({
        ok: true,
        meter: { priceVersion: version, paidMs: 0, final: false },
      });
      expect(await start().open(request())).toMatchObject({ ok: false });
      const other = workspaceVersion(WORKSPACE_PRICE_VERSION, 'standard-1', image);
      expect(await start().fund(10 * minute, other)).toMatchObject({ error: { code: 'state_conflict' } });
    }
    for (const n of [1, 2]) {
      expect(
        runtime.beginCall(ref, {
          callId: workspaceSliceId(ref.attemptId, n),
          kind: 'compute',
          worstMicros: 18336,
        }),
      ).toMatchObject({ ok: true });
    }
    if (mode === 'image mismatch') {
      container.images.workspace = 'registry.invalid/workspace@sha256:' + 'b'.repeat(64);
      expect(await start().fund(10 * minute, version)).toMatchObject({ error: { code: 'sandbox_unavailable' } });
    }
    expect(await start().destroy()).toEqual({ ok: true });
    expect(await start().fund(10 * minute, version)).toMatchObject({ ok: false });
    const answer = await start().fund(0);
    if (!answer.ok) throw new Error(answer.error.message);
    expect(runtime.settleWorkspace(ref, answer.meter)).toEqual({ ok: true });
    expect(answer.meter).toMatchObject({ priceVersion: version, complete: true, final: true, usedMs: 0, paidMs: 0 });
    expect(container.started).toHaveLength(0);
    expect(runtime.settleWorkspace(ref, answer.meter)).toEqual({ ok: true });
    await runtime.command({ as: 'owner', owner: run.principal.owner }, run.runId, {
      commandId: 'cancel',
      kind: 'cancel',
    });
    await settle();
    const result = await runtime.inspect({ as: 'owner', owner: run.principal.owner }, run.runId);
    expect(result).toMatchObject({ run: { spend: { actualMicros: 0, unknownMicros: 0, heldMicros: 0 } } });
    expect(runtime.remains(run.runId).terminations).toBe(0);
  },
);

it('fails closed on rate changes, stale images, and partial startup holds', async () => {
  const box = start();
  expect(workspaceSliceMicros(WORKSPACE_PRICE_VERSION)).toBe(6168);
  expect(workspaceSliceMicros(version + '.new')).toBeNull();
  expect(await box.fund(10 * minute, version + '.new')).toMatchObject({ ok: false });
  expect(await box.fund(10 * minute, version.slice(0, -1) + 'b')).toMatchObject({ ok: false });
  expect(await box.fund(5 * minute, version)).toMatchObject({ ok: true });
  expect(await box.open(request())).toMatchObject({ ok: false });
  expect(await box.fund(10 * minute, workspaceVersion(WORKSPACE_PRICE_VERSION, 'standard-4', image))).toMatchObject({
    ok: false,
  });
  expect(container.started).toHaveLength(0);
  expect(await box.destroy()).toEqual({ ok: true });
  expect(await box.fund(0)).toMatchObject({ ok: true, meter: { usedMs: 0, complete: true } });
});
async function funded(minutes = 60, env?: SandboxEnv) {
  const box = start(env);
  expect(await box.fund(minutes * minute, version)).toMatchObject({ ok: true });
  expect(await box.open(request())).toMatchObject({ ok: true });
  return box;
}
it('survives a lost start reply, fences writes, captures bounded logs and stops the VM before success', async () => {
  const box = await funded();
  const work = build('echo built > result; echo build-ok');
  expect(await box.job(work)).toMatchObject({ ok: true, job: { state: 'running' } });
  expect(await box.job(build('echo other'))).toMatchObject({ ok: false, error: { code: 'state_conflict' } });
  await vi.waitFor(async () =>
    expect(await box.job(status)).toMatchObject({ ok: true, job: { state: 'completed', exitCode: 0 } }),
  );
  expect(container.running).toBe(false);
  expect(await box.job(work)).toMatchObject({ ok: true, job: { state: 'completed' } });
  expect(await box.job(cancel)).toMatchObject({ ok: true, job: { state: 'completed' } });
  expect(await box.jobLogs('fixture', null)).toMatchObject({ ok: true, output: { text: 'build-ok\n' } });
  expect(await box.open(request())).toMatchObject({ ok: true, origin: 'parked' });
  expect(await box.readFile('result')).toMatchObject({ ok: true, content: new TextEncoder().encode('built\n') });
  expect(await box.destroy()).toEqual({ ok: true });
  expect([...storage.data.keys()]).toEqual(['meter']);
});

it.each(['cancel', 'reboot', 'timeout', 'budget', 'revoke'] as const)(
  'terminates a live VM before acknowledging %s',
  async (reason) => {
    let box = await funded(10);
    const work = build('exec sleep 30', 120_000);
    expect(await box.job(work)).toMatchObject({ ok: true, job: { state: 'running' } });
    expect(await box.job(work)).toMatchObject({ ok: true, job: { state: 'running' } });
    expect(await box.writeFile('no', new Uint8Array())).toMatchObject({ ok: false, error: { code: 'state_conflict' } });
    expect(await box.diff()).toMatchObject({ ok: false });
    if (reason === 'cancel') await box.job(cancel);
    if (reason === 'reboot') box = start();
    if (reason === 'revoke') box = start({ SWARM_LONG_JOBS: 'off' });
    if (reason === 'timeout') vi.setSystemTime(Date.now() + 120_000);
    if (reason === 'budget') vi.setSystemTime(Date.now() + 6 * minute);
    await box.alarm();
    const done = await box.job(status);
    expect(done).toMatchObject({
      ok: true,
      job: {
        state:
          reason === 'cancel' || reason === 'budget' ? 'cancelled' : reason === 'timeout' ? 'timed_out' : 'interrupted',
        exitCode: null,
      },
    });
    expect(await box.job(cancel)).toEqual(done);
    expect(await box.job(cancel)).toEqual(done);
    expect(container.running).toBe(false);
    expect(await box.destroy()).toEqual({ ok: true });
    expect([...storage.data.keys()]).toEqual(['meter']);
  },
);
it('refuses a pilot job on rollback and longer than one hour', async () => {
  const box = await funded(10, {});
  expect(await box.job(build())).toMatchObject({ ok: false, error: { code: 'capability_denied' } });
  expect(await box.job(build('true', 60 * minute + 1))).toMatchObject({
    ok: false,
    error: { code: 'invalid_request' },
  });
  expect(await box.destroy()).toEqual({ ok: true });
});

function delayedBuild() {
  let finish!: (exitCode: number) => void;
  const exitCode = new Promise<number>((resolve) => {
    finish = resolve;
  });
  const real = container.exec.bind(container);
  let calls = 0;
  const synthetic = ['gh', 'p_', 'a'.repeat(36)].join('');
  vi.spyOn(container, 'exec').mockImplementation(async (argv, options) => {
    if (!argv.includes('fixture:long')) return real(argv, options);
    calls++;
    return { stdout: new Blob(['building\n', synthetic, '\n']).stream(), exitCode };
  });
  return { finish, calls: () => calls };
}

it('enforces the original authority deadline while disconnected and takes a fresh grant after renewal', async () => {
  const box = await funded();
  const deferred = delayedBuild();
  const until = Date.now() + 30_000;
  const { runtime, executor, settle } = createFakeRuntime({ sql: openNodeSyncSql(), script: () => [{ do: 'hang' }] });
  const run = exampleRun({
    createdAt: Date.now(),
    authorityUntil: until,
    budget: { capMicros: 1_000_000, priceVersion: version, approvalId: null },
  });
  expect(await runtime.submit(run)).toMatchObject({ ok: true });
  await settle();
  const ref = executor.dispatched[0];
  if (!ref) throw new Error('Missing attempt');
  const service = { job: (_key: string, action: JobCommand) => box.job(action) } as unknown as SandboxServiceRpc;
  const jobs = () => {
    const grant = runtime.authorize(ref, 'sandbox.exec');
    if (!grant.ok) throw new Error('Missing build grant');
    return workspaceJobs(service, ref.attemptId, grant.authorityUntil);
  };
  const task = build('fixture:long');
  if (task.action !== 'start-v2') throw new Error('Missing command');
  const first = jobs();
  expect(await first.start(task.id, task.command)).toMatchObject({ state: 'running', deadlineAt: until });
  await vi.waitFor(() => expect(deferred.calls()).toBe(1));
  const renewed = until + 5 * minute;
  expect(
    await runtime.command({ as: 'owner', owner: run.principal.owner }, run.runId, {
      kind: 'renew_authority',
      commandId: 'renew',
      until: renewed,
    }),
  ).toMatchObject({ ok: true });
  expect(await jobs().start(task.id, task.command)).toMatchObject({ state: 'running', deadlineAt: until });
  vi.setSystemTime(until);
  await box.alarm();
  expect(container.running).toBe(false);
  expect(await jobs().start(task.id, task.command)).toMatchObject({ state: 'timed_out', deadlineAt: until });
  expect(deferred.calls()).toBe(1);
  deferred.finish(0);
  expect(await box.open(request())).toMatchObject({ ok: true });
  await expect(first.start('expired', task.command)).rejects.toMatchObject({ error: { code: 'authority_lapsed' } });
  expect(await box.job({ ...task, id: 'expired', authorityUntil: until })).toMatchObject({ ok: false });
  expect(await jobs().start('next', task.command)).toMatchObject({ deadlineAt: renewed });
  await box.destroy();
});

it('rejects legacy starts and missing job authority without launching a command', async () => {
  const box = await funded();
  const deferred = delayedBuild();
  const task = build('fixture:long');
  for (const action of ['start', 'start-v2']) {
    const missing = { ...task, action, authorityUntil: undefined } as unknown as JobCommand;
    expect(await box.job(missing)).toMatchObject({ ok: false });
  }
  expect(deferred.calls()).toBe(0);
  deferred.finish(0);
  await box.destroy();
});

it('accounts for a 25-minute disconnected build, redacts logs and settles once', async () => {
  const box = await funded();
  const deferred = delayedBuild();
  await box.job(build('fixture:long'));
  for (let t = 0; t < 100 && !deferred.calls(); t++) await new Promise((resolve) => setTimeout(resolve, 5));
  expect(deferred.calls()).toBe(1);
  for (let i = 0; i < 50; i++) {
    vi.setSystemTime(Date.now() + 30_000);
    await box.alarm();
    expect(container.running).toBe(true);
  }
  const log = await box.jobLogs('fixture', null);
  if (!log.ok) throw new Error('missing log');
  expect(log.output.text).toMatch(/^building\n(?:\[secret removed\]\n)?$/);
  expect(await box.jobLogs('fixture', { epoch: log.output.epoch, after: log.output.next })).toMatchObject({
    output: { text: '' },
  });
  expect(await box.job(build('fixture:long'))).toMatchObject({ job: { state: 'running' } });
  expect(await box.fund(0)).toMatchObject({ meter: { usedMs: 25 * minute, platformMs: 0 } });
  deferred.finish(0);
  for (let t = 0; t < 200 && container.running; t++) await new Promise((resolve) => setTimeout(resolve, 10));
  expect(await box.job(status)).toMatchObject({ job: { state: 'completed', exitCode: 0 } });
  const finalLog = await box.jobLogs('fixture', null);
  if (!finalLog.ok) throw new Error('log missing after completion');
  expect(finalLog.output.text).toBe('building\n[secret removed]\n');
  expect(deferred.calls()).toBe(1);
  expect(container.running).toBe(false);
  await box.destroy();
  vi.setSystemTime(Date.now() + minute);
  await box.destroy();
  expect(await box.fund(0)).toMatchObject({ meter: { final: true, usedMs: 25 * minute, platformMs: 0 } });
});

it('keeps a tombstone for a delayed start and fences a stale success after replacement', async () => {
  const box = await funded();
  const deferred = delayedBuild();
  expect(await box.job({ ...cancel, id: 'late' })).toMatchObject({ job: { state: 'cancelled' } });
  expect(await box.job({ ...build('fixture:long'), id: 'late' })).toMatchObject({ ok: false });
  expect(deferred.calls()).toBe(0);
  await box.job(build('fixture:long'));
  for (let t = 0; t < 100 && !deferred.calls(); t++) await new Promise((resolve) => setTimeout(resolve, 5));
  expect(deferred.calls()).toBe(1);
  const stopped = await box.job(cancel);
  expect(stopped).toMatchObject({ job: { state: 'cancelled' } });
  expect(await box.open(request())).toMatchObject({ ok: true, origin: 'fresh' });
  deferred.finish(0);
  expect(await box.writeFile('new', new Uint8Array([65]))).toMatchObject({ ok: true });
  expect(await box.job(status)).toEqual(stopped);
  expect(container.running).toBe(true);
  await box.destroy();
});

it('never enables native snapshots for a priced build even if an older deployment opted in', async () => {
  const box = await funded(20, {
    NATIVE_SNAPSHOTS: 'on',
    CLOUDFLARE_ACCOUNT_ID: 'fixture',
    SNAPSHOT_API_TOKEN: 'fixture',
  });
  expect(await box.snapshot()).toEqual({ ok: true, snapshotId: null });
  expect(container.snapshots.size).toBe(0);
  expect(await box.exec({ commandId: 'fixture', argv: ['true'], timeoutMs: 600_001, maxOutputBytes: 5 })).toMatchObject(
    { ok: false },
  );
  await box.destroy();
});

it('grants the registry only during the requested verification command, then clears it even on a failed install', async () => {
  const box = await funded(10, { SWARM_REGISTRY_POLICY: 'npm-ci-v1', SWARM_PACKAGE_CACHE: 'on' });
  expect(await box.open({ ...request(), capabilities: ['sandbox.exec', 'sandbox.packages'] })).toMatchObject({
    ok: true,
  });
  const url = 'https://registry.npmjs.org/test/-/test-0.0.1.tgz';
  const npmPins = { [url]: 'sha512-' + 'A'.repeat(86) + '==' };
  const host = 'registry.npmjs.org';
  const during: unknown[] = [];
  container.before.exec = async () => {
    during.push(container.policies.get(host));
  };
  expect(
    await box.exec({
      commandId: 'test',
      argv: ['false'],
      timeoutMs: 90_000,
      maxOutputBytes: 10,
      verification: { packages: true, npmPins, cacheScope: 'f'.repeat(64) },
    }),
  ).toMatchObject({ ok: true, exitCode: 1 });
  expect(during).toContainEqual(
    expect.objectContaining({
      packages: false,
      repository: null,
      cacheScope: 'f'.repeat(64),
      install: { attempt: 'object-1', version: 'npm-ci-v1', pins: npmPins, expiresAt: Date.now() + 90_000 },
    }),
  );
  expect(container.policies.get(host)).toEqual({ repository: null, packages: false });
  const next = start();
  during.length = 0;
  await next.exec({
    commandId: 'test',
    argv: ['true'],
    timeoutMs: 10_000,
    maxOutputBytes: 10,
    verification: { packages: true, npmPins },
  });
  expect(during[0]).toEqual({ repository: null, packages: false });
  await next.destroy();
});

it('lets forced destruction win during patch capture and rejects every late receipt', async () => {
  const box = await funded();
  const deferred = delayedBuild();
  await box.job(build('fixture:long'));
  await vi.waitFor(() => expect(deferred.calls()).toBe(1));
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  const duringCapture = vi.fn(() => waiting);
  container.before.exec = duringCapture;
  deferred.finish(0);
  await vi.waitFor(() => expect(duringCapture).toHaveBeenCalled());
  const destroy = box.destroy();
  await vi.waitFor(() => expect(container.running).toBe(false));
  release();
  expect(await destroy).toEqual({ ok: true });
  expect(await box.job(status)).toMatchObject({ ok: false });
  expect(await box.job(cancel)).toMatchObject({ ok: false });
  expect(await box.job(build('fixture:long'))).toMatchObject({ ok: false });
  expect([...storage.data.keys()]).toEqual(['meter']);
  expect(container.running).toBe(false);
});

it('fences every delayed start at the receipt cap while permitting repeated cancellation and cleanup', async () => {
  const box = await funded();
  for (let id = 0; id < 100; id++) {
    expect(await box.job({ ...cancel, id: 'f' + id })).toMatchObject({ job: { state: 'cancelled' } });
  }
  expect(await box.job(build())).toMatchObject({ error: { code: 'limit_reached' } });
  const done = await box.job(cancel);
  expect(done).toMatchObject({ job: { state: 'cancelled' } });
  vi.setSystemTime(Date.now() + minute);
  expect(await box.job(cancel)).toEqual(done);
  expect(await box.job(build())).toMatchObject({ error: { code: 'limit_reached' } });
  expect(storage.data.get('jobCount')).toBe(100);
  expect(await box.destroy()).toEqual({ ok: true });
  expect([...storage.data.keys()]).toEqual(['meter']);
});
