import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { AttemptDispatch, AttemptExecutor, AttemptRef, RunAccess } from '../src/index.js';
import { costMicros, SwarmCoordinator } from '../src/index.js';
import { openNodeSyncSql } from '../src/node-sqlite.js';
import {
  createFakeRuntime,
  exampleAssignment,
  exampleRun,
  MemoryArtifactStore,
  MemoryRunLive,
  MemorySandboxProvider,
  SimulatedBilling,
} from '../src/testing.js';

const START = 1_800_000_000_000;
const RUN_ID = 'swr_0123456789abcdef';
const OWNER: RunAccess = { as: 'owner', owner: 'owner-1' };
const text = (content: Uint8Array) => new TextDecoder().decode(content);
const bytes = (content: string) => new TextEncoder().encode(content);

/** A model is one function: any provider that prices a call fits. */
type Model = { worstMicros: number; ask(prompt: string): Promise<{ answer: string; costMicros: number }> };

/**
 * The smallest complete coding agent built only from the ports. It loses its workspace halfway, so
 * the second attempt has to continue from the saved patch.
 */
class FixtureExecutor implements AttemptExecutor {
  coordinator!: SwarmCoordinator;
  readonly origins: string[] = [];

  constructor(
    private readonly model: Model,
    private readonly sandboxes: MemorySandboxProvider,
    private readonly artifacts: MemoryArtifactStore,
  ) {}

  async dispatch(attempt: AttemptDispatch): Promise<void> {
    const { coordinator, model, artifacts } = this;
    const { runId, assignment, capabilities } = attempt;
    const spec = {
      key: attempt.attemptId,
      target: assignment.target,
      installationId: attempt.installationId,
      capabilities,
    };
    const sandbox = await this.sandboxes.open(spec, attempt.checkpoint);
    this.origins.push(sandbox.origin);
    if (!attempt.checkpoint) {
      const callId = `${attempt.attemptId}:1`;
      const { worstMicros } = model;
      if (!coordinator.beginCall(attempt, { callId, kind: 'model', worstMicros }).ok) return;
      const reply = await model.ask(assignment.instructions);
      coordinator.settleCall(attempt, callId, { status: 'settled', actualMicros: reply.costMicros });
      await sandbox.writeFile('add.js', bytes(reply.answer));
      const patch = await artifacts.put(
        { runId, assignmentId: assignment.id },
        { kind: 'patch', mediaType: 'text/plain', content: await sandbox.diff() },
      );
      coordinator.saveArtifact(attempt, patch);
      coordinator.saveCheckpoint(attempt, {
        id: 'cp-1',
        baseSha: assignment.target?.baseSha ?? null,
        imageDigest: sandbox.imageDigest,
        patch,
        snapshotId: await sandbox.snapshot(),
        summary: 'Fixed the sum',
        createdAt: START,
      });
      const message = 'The workspace disappeared';
      const error = { code: 'sandbox_unavailable', message, retryable: true } as const;
      coordinator.finish(attempt, { status: 'failed', error });
      return;
    }
    const result = await sandbox.exec({ argv: ['npm', 'test'], timeoutMs: 1_000, maxOutputBytes: 1_000 });
    coordinator.finish(attempt, {
      status: 'succeeded',
      summary: result.exitCode === 0 ? 'Tests pass' : 'Tests fail',
    });
  }
  async stop(): Promise<void> {}
  async steer(): Promise<void> {}
  async terminate({ attemptId }: AttemptRef): Promise<void> {
    await this.sandboxes.destroy(attemptId);
  }
}

describe('adapters', () => {
  it.each(['provider-a', 'provider-b'])('completes a coding run with %s and no hosted service', async (provider) => {
    const artifacts = new MemoryArtifactStore();
    const sandboxes = new MemorySandboxProvider({
      base: { 'add.js': 'a - b' },
      run: (_command, files) => {
        const exitCode = text(files.get('add.js') ?? bytes('')) === 'a + b' ? 0 : 1;
        return { exitCode, output: '', truncated: false, timedOut: false };
      },
      loadPatch: (patch) => artifacts.get({ runId: RUN_ID }, patch),
    });
    const balances = new Map([['owner-1', 1_000_000]]);
    const billing = new SimulatedBilling(balances);
    const model: Model = { worstMicros: 500, ask: async () => ({ answer: 'a + b', costMicros: 200 }) };
    const executor = new FixtureExecutor(model, sandboxes, artifacts);
    const coordinator = new SwarmCoordinator({ sql: openNodeSyncSql(), executor, now: () => START });
    executor.coordinator = coordinator;

    const request = exampleRun({ createdAt: START, model: { provider, model: 'any' } });
    const { capMicros, priceVersion } = request.budget;
    const hold = { runId: RUN_ID, owner: 'owner-1', capMicros, priceVersion };
    expect(await billing.hold(hold)).toMatchObject({ ok: true });
    expect(await billing.hold(hold)).toMatchObject({ ok: true });
    expect(balances.get('owner-1')).toBe(0);
    await coordinator.submit(request);
    for (let next: number | null = START; next !== null && next <= START; ) next = await coordinator.tick();

    const result = await coordinator.inspect(OWNER, RUN_ID);
    if (!result.ok) throw new Error(result.error.code);
    expect(result.run).toMatchObject({ state: 'completed', assignments: [{ summary: 'Tests pass', attempts: 2 }] });
    expect(executor.origins).toEqual(['fresh', 'patch']);
    expect(sandboxes.live.size).toBe(0);

    const { actualMicros, unknownMicros } = result.run.spend;
    expect(actualMicros).toBe(200);
    for (let i = 0; i < 2; i++) await billing.settle({ runId: RUN_ID, actualMicros, unknownMicros });
    expect(await billing.lookup(RUN_ID)).toMatchObject({ state: 'settled', chargedMicros: 200 });
    expect(balances.get('owner-1')).toBe(999_800);
    await artifacts.deleteRun(RUN_ID);
  });

  it('holds an unknown cost back until it is reconciled', async () => {
    const balances = new Map([['o', 100]]);
    const billing = new SimulatedBilling(balances);
    await billing.hold({ runId: RUN_ID, owner: 'o', capMicros: 100, priceVersion: 'p' });
    await billing.settle({ runId: RUN_ID, actualMicros: 20, unknownMicros: 30 });
    expect(balances.get('o')).toBe(50);
    await billing.settle({ runId: RUN_ID, actualMicros: 25, unknownMicros: 0 });
    expect(balances.get('o')).toBe(75);
    const late = await billing.settle({ runId: RUN_ID, actualMicros: 60, unknownMicros: 0 });
    expect(late).toMatchObject({ ok: false, error: { code: 'state_conflict' } });
  });

  it('settles a run that cost more than its cap and charges only the cap', async () => {
    const balances = new Map([['o', 150]]);
    const billing = new SimulatedBilling(balances);
    await billing.hold({ runId: RUN_ID, owner: 'o', capMicros: 100, priceVersion: 'p' });
    const partly = await billing.settle({ runId: RUN_ID, actualMicros: 80, unknownMicros: 40 });
    expect(partly).toMatchObject({ ok: true, hold: { state: 'reconciling', chargedMicros: 80, returnedMicros: 0 } });
    for (let i = 0; i < 2; i++) {
      expect(await billing.settle({ runId: RUN_ID, actualMicros: 500, unknownMicros: 0 })).toMatchObject({
        ok: true,
        hold: { state: 'settled', chargedMicros: 100, returnedMicros: 0 },
      });
    }
    expect(balances.get('o')).toBe(50);
  });

  it('holds nothing for a run without a cap and charges all it cost', async () => {
    const balances = new Map([['o', 1_000]]);
    const billing = new SimulatedBilling(balances);
    const hold = { runId: RUN_ID, owner: 'o', capMicros: null, priceVersion: 'p' };
    for (let i = 0; i < 2; i++) {
      expect(await billing.hold(hold)).toMatchObject({ ok: true, hold: { state: 'held', capMicros: null } });
    }
    expect(balances.get('o')).toBe(1_000);
    await billing.settle({ runId: RUN_ID, actualMicros: 300, unknownMicros: 200 });
    expect(balances.get('o')).toBe(500);
    for (let i = 0; i < 2; i++) {
      expect(await billing.settle({ runId: RUN_ID, actualMicros: 350, unknownMicros: 0 })).toMatchObject({
        ok: true,
        hold: { state: 'settled', capMicros: null, chargedMicros: 350 },
      });
    }
    expect(balances.get('o')).toBe(650);
  });

  it('makes no workspace when it is only to attach to one', async () => {
    const run = () => ({ exitCode: 0, output: '', truncated: false, timedOut: false });
    const sandboxes = new MemorySandboxProvider({ base: {}, run, loadPatch: async () => null });
    const spec = { key: 'k', target: null, installationId: null, capabilities: [] };
    await expect(sandboxes.open(spec, null, { attachOnly: true })).rejects.toMatchObject({
      error: { code: 'sandbox_unavailable' },
    });
    expect(sandboxes.live.size).toBe(0);
    await sandboxes.open(spec, null);
    expect((await sandboxes.open(spec, null, { attachOnly: true })).origin).toBe('attached');
  });

  it('refuses to run a command for research', async () => {
    const sandboxes = new MemorySandboxProvider({
      base: {},
      run: () => ({ exitCode: 0, output: '', truncated: false, timedOut: false }),
      loadPatch: async () => null,
    });
    const sandbox = await sandboxes.open(
      { key: 'k', target: null, installationId: null, capabilities: ['web.fetch'] },
      null,
    );
    await expect(sandbox.exec({ argv: ['id'], timeoutMs: 1, maxOutputBytes: 1 })).rejects.toThrow(/may not run/);
  });
});

describe('live output', () => {
  function setup(script: Parameters<typeof createFakeRuntime>[0]['script']) {
    const clock = { now: START };
    const sql = openNodeSyncSql();
    const fake = createFakeRuntime({ sql, script, now: () => clock.now });
    const live = new MemoryRunLive({ runtime: fake.runtime, now: () => clock.now });
    const read = (assignmentId = 'issue-1', by = OWNER) => live.output(by, RUN_ID, assignmentId, null);
    const attempt = (at = -1) => fake.executor.dispatched.at(at) as AttemptDispatch;
    const print = (content: string) => {
      const workspace = live.workspace(attempt().attemptId);
      workspace.begin(clock.now);
      workspace.write(bytes(content), clock.now);
    };
    return { ...fake, sql, clock, live, read, attempt, print };
  }

  it('follows an assignment from its start to its end', async () => {
    const { runtime, executor, settle, live, read, print } = setup(() => [
      { do: 'hang' },
      { do: 'approval', requestId: 'a-1', action: 'Go on' },
      { do: 'hang' },
      { do: 'finish', summary: 'Done' },
    ]);
    await runtime.submit(exampleRun({ createdAt: START }));
    const nothing = (state: string) => ({ ok: true, state, output: null });
    await settle();
    expect(await read()).toEqual(nothing('running'));
    print('hello\n');
    expect(await read()).toMatchObject({ state: 'running', output: { text: 'hello\n' } });
    executor.resume();
    expect(await read()).toMatchObject({ state: 'waiting', output: { text: 'hello\n' } });
    live.isAvailable = false;
    expect(await read()).toEqual(nothing('unavailable'));
    live.isAvailable = true;
    await runtime.command(OWNER, RUN_ID, {
      commandId: 'c',
      kind: 'resolve_approval',
      requestId: 'a-1',
      decision: 'approved',
    });
    await settle();
    executor.resume();
    expect(await read()).toEqual(nothing('ended'));
  });

  it('reads the workspace of the attempt that replaced a lost one, and none in between', async () => {
    const { runtime, clock, settle, read, attempt, print } = setup(() => [{ do: 'hang' }]);
    await runtime.submit(exampleRun({ createdAt: START }));
    await settle();
    print('old\n');
    const error = { code: 'sandbox_unavailable', message: 'Gone', retryable: true } as const;
    runtime.finish(attempt(), { status: 'failed', error });
    expect(await read()).toEqual({ ok: true, state: 'waiting', output: null });
    clock.now += 60_000;
    await settle();
    expect(attempt().fence).toBe(2);
    print('new\n');
    expect(await read()).toMatchObject({ state: 'running', output: { text: 'new\n' } });
  });

  it('has ended for work that the owner stops, as soon as its workspace is being removed', async () => {
    const { runtime, executor, settle, read, print } = setup(() => [{ do: 'hang' }]);
    const assignments = [exampleAssignment('issue-1'), exampleAssignment('issue-2', ['issue-1'])];
    await runtime.submit(exampleRun({ createdAt: START, assignments }));
    await settle();
    print('x\n');
    executor.cooperative = false;
    await runtime.command(OWNER, RUN_ID, { commandId: 'c', kind: 'revoke' });
    expect(await read()).toEqual({ ok: true, state: 'ended', output: null });
    expect(await read('issue-2')).toEqual({ ok: true, state: 'none', output: null });
  });

  it('refuses whoever may not read the run, and writes nothing', async () => {
    const { runtime, settle, sql, read, print } = setup(() => [{ do: 'hang' }]);
    await runtime.submit(exampleRun({ createdAt: START }));
    await settle();
    print('x\n');
    const changes = () => sql.all<{ n: number }>('SELECT total_changes() AS n')[0]?.n;
    const before = changes();
    const other: RunAccess = { as: 'owner', owner: 'owner-2' };
    expect(await read('issue-1', other)).toEqual(await runtime.inspect(other, RUN_ID));
    expect(await read('issue-1', other)).toMatchObject({ ok: false, error: { code: 'not_found' } });
    expect(await read('issue-9')).toMatchObject({ ok: false, error: { code: 'not_found' } });
    expect(await read()).toMatchObject({ ok: true });
    expect(changes()).toBe(before);
  });
});

describe('money', () => {
  it('rounds a cost up and refuses anything that is not a whole amount', () => {
    expect(costMicros(1, 150_000)).toBe(1);
    expect(costMicros(1_000_000, 150_000)).toBe(150_000);
    expect(costMicros(0, 150_000)).toBe(0);
    expect(() => costMicros(1.5, 1)).toThrow(RangeError);
    expect(() => costMicros(-1, 1)).toThrow(RangeError);
  });
});

describe('portability', () => {
  it('names no hosting platform, agent framework or billing provider in its imports', () => {
    const directory = new URL('../src/', import.meta.url);
    const imports = readdirSync(directory)
      .flatMap((file) => [...readFileSync(new URL(file, directory), 'utf8').matchAll(/from '([^'.][^']*)'/g)])
      .map((match) => match[1]);
    expect([...new Set(imports)].sort()).toEqual(['jose', 'node:sqlite', 'zod/v4']);
  });
});
