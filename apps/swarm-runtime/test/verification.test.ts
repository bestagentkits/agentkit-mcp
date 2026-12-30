import {
  type Sandbox,
  type SandboxCommandResult,
  SETUP_VERSIONS,
  WORKSPACE_PRICE_VERSION,
  workspaceVersion,
} from '@agentkit-mcp/swarm';
import { expect, it, vi } from 'vitest';
import { installTools, type ToolHost } from '../src/tools.js';
import { dependencyPartition, type VerificationInput, verifyPhase } from '../src/verification.js';
import { PREPARE, RUN_CHECK, UNCHANGED } from '../src/verification-scripts.js';

const pins = { 'https://registry.npmjs.org/fixture/-/fixture-1.0.0.tgz': 'sha512-' + 'A'.repeat(86) + '==' };
const partition = { owner: 'first', workspace: 'work', repository: 1, policy: 'policy' };
const response = (output = '', exitCode = 0): SandboxCommandResult => ({
  output,
  exitCode,
  truncated: false,
  timedOut: false,
});
const fail = response('EAI_AGAIN', 1);
function fake(
  options: {
    limits?: number[];
    install?: SandboxCommandResult[];
    denied?: boolean;
    timeout?: boolean;
    changed?: boolean;
    lock?: boolean;
    abort?: boolean;
  } = {},
) {
  const pending = options.install?.slice() ?? [];
  const calls: string[] = [];
  const controller = new AbortController();
  let saved = false;
  const sandbox: Sandbox = {
    origin: 'fresh',
    verificationV1: true,
    imageDigest: 'sha256:' + 'c'.repeat(64),
    diff: async () => new Uint8Array([options.changed && calls.includes('ci') ? 1 : 0]),
    readFile: async () => new Uint8Array(),
    writeFile: async () => {},
    snapshot: async () => null,
    stop: async () => {},
    exec: async ({ argv, verification, timeoutMs, maxOutputBytes }) => {
      if (options.limits && argv.includes(RUN_CHECK)) options.limits.push(timeoutMs);
      else expect(timeoutMs).toBeLessThanOrEqual(45000);
      if (argv.includes(PREPARE)) {
        return response(
          JSON.stringify({
            files: { 'package.json': JSON.stringify({ scripts: { test: 'node --test' } }), 'package-lock.json': '{}' },
            versions: SETUP_VERSIONS,
            npmLocks: { 'package-lock.json': pins },
            inputs: 'd'.repeat(64),
            tests: 'e'.repeat(64),
            tree: 'a'.repeat(40),
            platform: 'linux-x64',
          }),
        );
      }
      if (argv.includes(UNCHANGED)) return response('', options.lock ? 1 : 0);
      if (argv.includes(RUN_CHECK)) {
        expect(saved).toBe(true);
        expect(maxOutputBytes).toBeLessThanOrEqual(96000);
        if (argv.includes('ci')) {
          expect(verification?.packages).toBe(true);
          expect(verification?.npmPins).toEqual(options.limits ? pins : undefined);
          calls.push('ci');
          if (options.abort) controller.abort();
          return pending.shift() ?? response();
        }
        expect(verification?.packages).toBe(false);
        expect(verification?.npmPins).toBeUndefined();
        calls.push('test');
        return { ...response('# tests 1\n# pass 1\n# fail 0'), timedOut: !!options.timeout };
      }
      expect(argv[0]).toBe('rm');
      calls.push('cleanup');
      return response();
    },
  };
  const input: VerificationInput = {
    sandbox,
    base: 'a'.repeat(40),
    partition,
    signal: controller.signal,
    phase: 'patch',
    deadlineAt: Date.now() + 100000,
    allowed: async (cap) => cap !== 'sandbox.packages' || !options.denied,
    savePlan: () => {
      saved = true;
    },
  };
  return { input, calls };
}
it.each([
  { opts: { install: [fail, fail] }, want: 'NETWORK_BLOCKED', ops: 'ci ci cleanup' },
  { opts: { install: [fail] }, want: 'TEST_PASSED', ops: 'ci ci test cleanup' },
  { opts: { install: [response('frozen lock mismatch', 1)] }, want: 'DEPENDENCY_FAILED', ops: 'ci cleanup' },
  { opts: { denied: true }, want: 'NETWORK_BLOCKED', ops: 'cleanup' },
  { opts: { timeout: true }, want: 'NOT_VERIFIED', ops: 'ci test cleanup' },
  { opts: { changed: true }, want: 'NOT_VERIFIED', ops: 'ci cleanup' },
  { opts: { lock: true }, want: 'NOT_VERIFIED', ops: 'ci cleanup' },
  { opts: { abort: true }, want: 'NOT_VERIFIED', ops: 'ci' },
])('keeps setup and retries bounded ($ops → $want)', async ({ opts, want, ops }) => {
  const { input, calls } = fake(opts);
  const phase = await verifyPhase(input);
  expect(phase.status).toBe(want);
  expect(calls.join(' ')).toBe(ops);
});
it('will not pay twice for identical failed setup', async () => {
  const { input } = fake({ install: [fail, fail] });
  const prior = await verifyPhase(input);
  const next = fake();
  expect((await verifyPhase({ ...next.input, prior })).status).toBe('NETWORK_BLOCKED');
  expect(next.calls).toEqual(['cleanup']);
});
it('isolates and invalidates dependency archives on every change of trust or inputs', async () => {
  const phase = await verifyPhase(fake().input);
  const key = await dependencyPartition(partition, phase);
  expect(key).toMatch(/^[a-f0-9]{64}$/);
  for (const scope of [{ owner: 'other' }, { workspace: 'other' }, { repository: 2 }, { policy: 'other' }])
    expect(await dependencyPartition({ ...partition, ...scope }, phase)).not.toBe(key);
  for (const changed of [
    { platform: 'darwin' },
    { versions: { node: '0' } },
    { inputs: 'new' },
    { image: 'new' },
    { base: 'new' },
  ])
    expect(await dependencyPartition(partition, { ...phase, ...changed })).not.toBe(key);
  expect(await dependencyPartition(undefined, phase)).toBeUndefined();
});

it('gives the priced pilot separate install and check deadlines within the remaining run', async () => {
  const limits: number[] = [];
  const { input } = fake({ limits });
  input.extended = true;
  input.deadlineAt = Date.now() + 1000_000;
  expect((await verifyPhase(input)).status).toBe('TEST_PASSED');
  expect(limits).toEqual([300_000, 600_000]);
  const limited = fake({ limits });
  expect((await verifyPhase({ ...limited.input, extended: true })).status).toBe('TEST_PASSED');
  expect(limits[2]).toBeLessThanOrEqual(93500);
  expect(limits[3]).toBeLessThanOrEqual(93500);
});

it.each([true, false])('gives finish enough time for priced verification only (priced=%s)', async (priced) => {
  const tools: {
    name: string;
    execute(
      args: object,
      api: object,
      context: object,
    ): Promise<{ isError?: boolean; control?: { terminate: boolean } }>;
  }[] = [];
  const registry = { install: (group: { tools: typeof tools }) => tools.push(...group.tools) };
  const host = {
    observe: async () => {},
    stopped: () => false,
    failed: async () => null,
    repeated: async () => null,
    asData: (text: string) => text,
    news: () => null,
    finish: async (signal: AbortSignal) => {
      // Recovery may need to verify both the base and the saved patch.
      for (const ms of [250_000, 400_000, 250_000, 400_000]) {
        await new Promise((resolve) => setTimeout(resolve, ms));
        if (signal.aborted) return 'interrupted';
      }
      return null;
    },
  };
  const priceVersion = priced
    ? workspaceVersion(WORKSPACE_PRICE_VERSION, 'standard-3', 'sha256:' + 'b'.repeat(64))
    : WORKSPACE_PRICE_VERSION;
  installTools(
    registry as unknown as Parameters<typeof installTools>[0],
    host as unknown as ToolHost,
    {
      capabilities: ['sandbox.exec'],
      profile: 'coding',
      inputs: [],
      priceVersion,
    } as Parameters<typeof installTools>[2],
  );
  const finish = tools.find((t) => t.name === 'finish');
  if (!finish) throw new Error('missing finish');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const done = finish.execute({}, { callId: 'finish', taskId: 1 }, {});
    await vi.advanceTimersByTimeAsync(1_300_001);
    expect(await done).toMatchObject(priced ? { control: { terminate: true } } : { isError: true });
  } finally {
    vi.useRealTimers();
  }
});

it('keeps the storage limits large enough for current Workers toolchains', () => {
  // `ulimit -f` counts 512-byte blocks in sh. workerd alone is about 148 MiB.
  const bytes = Number(/^ulimit -f (\d+)$/m.exec(RUN_CHECK)?.[1]) * 512;
  expect(bytes).toBeGreaterThan(200 * 2 ** 20);
  // A clean install of a Workers monorepo, package store included, takes about 1.2 GiB.
  for (const script of [RUN_CHECK, UNCHANGED]) {
    const kib = Number(/-(?:gt|le) (\d{4,}) \]/.exec(script)?.[1]);
    expect(kib * 1024).toBeGreaterThan(1.5 * 1024 ** 3);
    expect(bytes).toBeLessThan(kib * 1024);
  }
});
