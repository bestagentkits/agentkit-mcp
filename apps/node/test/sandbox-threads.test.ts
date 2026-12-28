import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Broker, BrokerAnswer, SandboxLimits, SandboxOutcome } from '@agentkit-mcp/core/codemode-host';
import { build } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createThreadCodeRuntime } from '../src/sandbox-threads.js';

/**
 * The Node sandbox runtime: every run on a worker thread of its own, terminated at its deadline. The
 * thread script is bundled here exactly as build.mjs bundles it for the image.
 */

const LIMITS: SandboxLimits = {
  timeoutMs: 5_000,
  cpuTicks: 8_000,
  memoryBytes: 32 * 1024 * 1024,
  stackBytes: 256 * 1024,
  maxOutputBytes: 64 * 1024,
  maxLogBytes: 4 * 1024,
  maxCalls: 20,
  maxInFlight: 4,
  maxInboundBytes: 1024 * 1024,
};

const echo: Broker = {
  call: async (request) => ({
    ok: true,
    value: { server: request.server, tool: request.tool, args: request.arguments },
  }),
};

let dir: string;
let runtime: ReturnType<typeof createThreadCodeRuntime>;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'agentkit-sandbox-thread-'));
  await build({
    entryPoints: { 'sandbox-thread': join(import.meta.dirname, '../src/sandbox-thread-main.ts') },
    outdir: dir,
    outExtension: { '.js': '.mjs' },
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'esm',
    banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
    logLevel: 'silent',
  });
  runtime = createThreadCodeRuntime({ entry: pathToFileURL(join(dir, 'sandbox-thread.mjs')), threads: 3 });
}, 60_000);

afterAll(async () => {
  await runtime?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function run(
  source: string,
  options: { broker?: Broker; limits?: Partial<SandboxLimits>; signal?: AbortSignal; owner?: string } = {},
): Promise<SandboxOutcome> {
  return runtime.run({
    source,
    broker: options.broker ?? echo,
    limits: { ...LIMITS, ...options.limits },
    signal: options.signal ?? new AbortController().signal,
    ...(options.owner === undefined ? {} : { owner: { key: options.owner, maxRuns: 1 } }),
  });
}

/** Runs `work` while sampling the event loop; the longest gap between two 10 ms ticks, in ms. */
async function eventLoopGap<T>(work: () => Promise<T>): Promise<{ value: T; gap: number; ms: number }> {
  let last = Date.now();
  let gap = 0;
  const sampler = setInterval(() => {
    const now = Date.now();
    gap = Math.max(gap, now - last);
    last = now;
  }, 10);
  const started = Date.now();
  try {
    const value = await work();
    // One more tick, so a block that ended just before the run settled is still measured.
    await new Promise((resolve) => setTimeout(resolve, 20));
    return { value, gap: Math.max(gap, Date.now() - last), ms: Date.now() - started };
  } finally {
    clearInterval(sampler);
  }
}

const AMPLIFIED = `const inner = []; for (let i = 0; i < 3000; i++) inner.push(1);
  const o = []; for (let i = 0; i < 1000; i++) o.push(inner);`;

describe('Node sandbox threads', () => {
  it('runs code and its broker calls across the thread boundary, with a report per call', async () => {
    const outcome = await run(
      'const [a, b] = await Promise.all([tools.s.t({ n: 1 }), call("s", "u", { n: 2 })]); return [a.args.n, b.tool];',
    );
    expect(outcome.status).toBe('ok');
    if (outcome.status !== 'ok') return;
    expect(JSON.parse(outcome.result)).toEqual([1, 'u']);
    expect(outcome.usage.calls).toBe(2);
  });

  it('stops a loop of expensive native calls near the deadline without blocking the event loop', async () => {
    for (const source of [
      `${AMPLIFIED} for (let k = 0; k < 40; k++) JSON.stringify(o); return 1;`,
      `${AMPLIFIED} for (;;) JSON.stringify(o);`,
      `let s = 'ab'.repeat(4e5); for (let k = 0; k < 2000; k++) s.replaceAll('a', 'c'); return 1;`,
    ]) {
      // Without the tick budget (as if metering were defeated) only the deadline is left.
      const { value, gap, ms } = await eventLoopGap(() => run(source, { limits: { timeoutMs: 1_500, cpuTicks: 1e9 } }));
      expect(value.status).toBe('error');
      if (value.status === 'error') expect(value.error.code).toBe('timeout');
      expect(ms).toBeLessThan(1_500 + 1_000);
      expect(gap).toBeLessThan(250);
    }
  }, 60_000);

  it('terminates the thread at the deadline even inside one native call that never polls', async () => {
    // One stringify of about 60 MB of JSON, with room in the heap for it: it takes seconds and the
    // interpreter cannot interrupt it.
    const source = `const inner = []; for (let i = 0; i < 3000; i++) inner.push(1);
      const o = []; for (let i = 0; i < 10000; i++) o.push(inner); return JSON.stringify(o).length;`;
    const { value, gap, ms } = await eventLoopGap(() =>
      run(source, { limits: { timeoutMs: 800, cpuTicks: 1e9, memoryBytes: 512 * 1024 * 1024 } }),
    );
    expect(value.status).toBe('error');
    if (value.status === 'error') expect(value.error.code).toBe('timeout');
    expect(ms).toBeLessThan(800 + 600);
    expect(gap).toBeLessThan(250);
  }, 30_000);

  it('cancels a run on the caller signal, aborting its calls in flight', async () => {
    const controller = new AbortController();
    let aborted = false;
    const broker: Broker = {
      call: (_request, signal) =>
        new Promise<BrokerAnswer>((resolve) => {
          signal.addEventListener('abort', () => {
            aborted = true;
            resolve({ ok: false, error: { code: 'cancelled', message: 'aborted', retryable: false } });
          });
        }),
    };
    setTimeout(() => controller.abort(), 200);
    const outcome = await run('await call("s", "t", {}); return 1;', { broker, signal: controller.signal });
    expect(outcome.status).toBe('error');
    if (outcome.status === 'error') expect(outcome.error.code).toBe('cancelled');
    expect(aborted).toBe(true);
  });

  it("admits one run per owner at a time and still runs another owner's", async () => {
    // The other thread can finish before the first one reaches its broker on a busy host.
    let entered!: (release: () => void) => void;
    const ready = new Promise<() => void>((resolve) => {
      entered = resolve;
    });
    const held: Broker = {
      call: () => new Promise<BrokerAnswer>((resolve) => entered(() => resolve({ ok: true, value: 1 }))),
    };
    const first = run('return await call("s", "t", {});', { broker: held, owner: 'owner-a' });
    const release = await ready;
    try {
      const again = await run('return 2;', { owner: 'owner-a' });
      expect(again.status === 'error' && again.error.code).toBe('runtime_busy');
      const other = await run('return 3;', { owner: 'owner-b' });
      expect(other.status === 'ok' && other.result).toBe('3');
    } finally {
      release();
    }
    expect((await first).status).toBe('ok');
  });
});
