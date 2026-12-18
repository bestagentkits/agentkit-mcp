import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { MAX_CONCURRENT_RUNS, quickJsRuntime } from '../../src/codemode/quickjs-sandbox.js';
import type { BrokerAnswer } from '../../src/codemode/sandbox-model.js';
import { FUNCTION_LIMITS } from '../../src/functions/model.js';
import { FUNCTION_RUNTIME_ID, SANDBOX_MAX_CALLS } from '../../src/functions/quickjs-runtime.js';
import {
  type BrokerCall,
  type BrokerResult,
  defaultFunctionRuntime,
  type FunctionBroker,
  type FunctionRunRequest,
} from '../../src/functions/runtime.js';

/**
 * The function runtime on the Code Mode QuickJS sandbox (ADR 0042, ADR 0043), with a scripted
 * functions broker: the calling convention, the limits that stop a run, cancellation, the shared
 * concurrency cap, and that no test-only runtime is reachable from production code.
 */

const runtime = defaultFunctionRuntime();

const echo: FunctionBroker = {
  callTool: async (call) => ({
    ok: true,
    structuredContent: { server: call.server, tool: call.tool, args: call.arguments },
  }),
};

function run(source: string, options: Partial<Omit<FunctionRunRequest, 'limits'>> & { timeoutMs?: number } = {}) {
  return runtime.run({
    language: options.language ?? 'typescript',
    source,
    input: options.input ?? {},
    broker: options.broker ?? echo,
    signal: options.signal ?? new AbortController().signal,
    limits: { timeoutMs: options.timeoutMs ?? 5_000, maxOutputBytes: FUNCTION_LIMITS.maxOutputBytes },
  });
}

describe('function runtime: the Code Mode sandbox is the default', () => {
  it('runs on QuickJS for both languages', () => {
    expect(runtime.id).toBe(FUNCTION_RUNTIME_ID);
    expect(runtime.id).toBe('codemode-quickjs');
    expect([...runtime.languages]).toEqual(['javascript', 'typescript']);
  });

  it('never reaches node:vm or another in-process evaluator from production code', () => {
    const root = fileURLToPath(new URL('../../src', import.meta.url));
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.[cm]?ts$/.test(name)) {
          const text = readFileSync(path, 'utf8');
          if (/['"](?:node:)?vm['"]|runInNewContext|function-test-runtime|test-vm/.test(text)) offenders.push(path);
        }
      }
    };
    walk(root);
    expect(offenders).toEqual([]);
  });

  it('lets the broker refuse past maxToolCalls before the sandbox would stop the run', () => {
    expect(SANDBOX_MAX_CALLS).toBeGreaterThan(FUNCTION_LIMITS.maxToolCalls);
  });
});

describe('function runtime: calling convention', () => {
  it('calls main(input, tools) with the input and returns its value; TypeScript types are stripped', async () => {
    const source = `
      interface In { name: string; n: number }
      type Out = { greeting: string; doubled: number; seen: unknown };
      async function main(input: In, tools: { call(s: string, t: string, a: object): Promise<any> }): Promise<Out> {
        const r = await tools.call('s', 't', { name: input.name });
        return { greeting: 'hi ' + input.name, doubled: input.n * 2, seen: r.structuredContent };
      }`;
    expect(await run(source, { input: { name: 'ada', n: 21 } })).toEqual({
      ok: true,
      output: { greeting: 'hi ada', doubled: 42, seen: { server: 's', tool: 't', args: { name: 'ada' } } },
    });
  });

  it('accepts main as a const arrow function and plain JavaScript', async () => {
    const source = 'const main = async (input) => ({ echoed: input.v });';
    expect(await run(source, { language: 'javascript', input: { v: [1, '\u2028"'] } })).toEqual({
      ok: true,
      output: { echoed: [1, '\u2028"'] },
    });
  });

  it('answers a refused call as {ok: false, error} and never throws into the code', async () => {
    const refusing: FunctionBroker = {
      callTool: async () => ({ ok: false, error: { code: 'tool_not_declared', message: 'no', retryable: false } }),
    };
    const source = `async function main(input, tools) {
      const refused = await tools.call('s', 't', {});
      return { refused: refused.error.code };
    }`;
    expect(await run(source, { broker: refusing })).toEqual({ ok: true, output: { refused: 'tool_not_declared' } });
  });

  it("fails as function_error for a missing main, a syntax error and the code's own throw", async () => {
    for (const source of [
      'const x = 1;',
      'async function main( {',
      'async function main() { throw new Error("boom"); }',
    ]) {
      const result = await run(source);
      expect(result).toMatchObject({ ok: false, code: 'function_error' });
    }
    expect(await run('async function main() { throw new Error("boom"); }')).toMatchObject({ message: 'Error: boom' });
  });

  it('cannot reach the host: no network, timers, process, require or bridge', async () => {
    const source = `async function main() {
      return { kinds: [typeof fetch, typeof setTimeout, typeof process, typeof require, typeof __akHost, typeof performance, typeof WebAssembly] };
    }`;
    expect(await run(source)).toEqual({ ok: true, output: { kinds: Array(7).fill('undefined') } });
  });
});

describe('function runtime: limits and cancellation', () => {
  it('stops a busy loop at its timeout', async () => {
    const result = await run('async function main() { for (;;) {} }', { timeoutMs: 150 });
    expect(result).toMatchObject({ ok: false });
    expect(['timeout', 'resource_exhausted']).toContain((result as { code: string }).code);
  });

  it('stops a run waiting on a slow call at its timeout', async () => {
    const slow: FunctionBroker = { callTool: () => new Promise<BrokerResult>(() => undefined) };
    const result = await run("async function main(i, tools) { await tools.call('s', 't', {}); return {}; }", {
      broker: slow,
      timeoutMs: 150,
    });
    expect(result).toMatchObject({ ok: false, code: 'timeout' });
  });

  it('stops a memory bomb as resource_exhausted', async () => {
    const source = `async function main() {
      const parts = [];
      for (;;) parts.push({ n: parts.length });
    }`;
    expect(await run(source, { timeoutMs: 30_000 })).toMatchObject({ ok: false, code: 'resource_exhausted' });
  }, 30_000);

  it('stops a computation past its interpreter budget as resource_exhausted', async () => {
    const source = 'async function main() { let n = 0; for (;;) n += 1; }';
    expect(await run(source, { timeoutMs: 120_000 })).toMatchObject({ ok: false, code: 'resource_exhausted' });
  }, 30_000);

  it('cancels the run and the call in flight when the signal aborts', async () => {
    const controller = new AbortController();
    let started!: () => void;
    const begun = new Promise<void>((resolve) => {
      started = resolve;
    });
    const slow: FunctionBroker = {
      callTool: () => {
        started();
        return new Promise<BrokerResult>(() => undefined);
      },
    };
    const running = run("async function main(i, tools) { await tools.call('s', 't', {}); for (;;) {} }", {
      broker: slow,
      signal: controller.signal,
    });
    await begun;
    controller.abort();
    expect(await running).toMatchObject({ ok: false, code: 'cancelled' });
    expect(await run('async function main() { return {}; }', { signal: controller.signal })).toMatchObject({
      ok: false,
      code: 'cancelled',
    });
  });

  it('keeps parallel calls within the in-flight cap and answers each in order', async () => {
    let inFlight = 0;
    let peak = 0;
    const seen: BrokerCall[] = [];
    const counting: FunctionBroker = {
      callTool: async (call) => {
        seen.push(call);
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight -= 1;
        return { ok: true, structuredContent: { n: call.arguments.n } };
      },
    };
    const source = `async function main(i, tools) {
      const all = await Promise.all(Array.from({ length: 10 }, (_, n) => tools.call('s', 't', { n })));
      return { ns: all.map((r) => r.structuredContent.n) };
    }`;
    expect(await run(source, { broker: counting })).toEqual({
      ok: true,
      output: { ns: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9] },
    });
    expect(seen).toHaveLength(10);
    expect(peak).toBeLessThanOrEqual(4);
  });

  it('refuses an output larger than its limit', async () => {
    const result = await runtime.run({
      language: 'javascript',
      source: "async function main() { return { s: 'x'.repeat(5000) }; }",
      input: {},
      broker: echo,
      signal: new AbortController().signal,
      limits: { timeoutMs: 5_000, maxOutputBytes: 1_000 },
    });
    expect(result).toMatchObject({ ok: false, code: 'output_too_large' });
  });

  it('shares the per-instance cap with Code Mode runs and answers runtime_busy, retryable', async () => {
    const releases: (() => void)[] = [];
    const held = {
      call: () => new Promise<BrokerAnswer>((resolve) => releases.push(() => resolve({ ok: true, value: 1 }))),
    };
    const limits = {
      timeoutMs: 5_000,
      cpuTicks: 2_000,
      memoryBytes: 16 * 1024 * 1024,
      stackBytes: 256 * 1024,
      maxOutputBytes: 1024,
      maxLogBytes: 1024,
      maxCalls: 5,
      maxInFlight: 1,
      maxInboundBytes: 1024,
    };
    const running = Array.from({ length: MAX_CONCURRENT_RUNS }, () =>
      quickJsRuntime.run({
        source: 'return await call("s", "t", {});',
        broker: held,
        limits,
        signal: new AbortController().signal,
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await run('async function main() { return {}; }')).toMatchObject({
      ok: false,
      code: 'runtime_busy',
      remediation: expect.stringContaining('again'),
    });
    for (const release of releases) release();
    for (const outcome of await Promise.all(running)) expect(outcome.status).toBe('ok');
    expect(await run('async function main() { return { n: 1 }; }')).toEqual({ ok: true, output: { n: 1 } });
  });
});
