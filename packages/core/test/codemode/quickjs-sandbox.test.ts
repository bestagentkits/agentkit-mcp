import { describe, expect, it } from 'vitest';
import { MAX_CONCURRENT_RUNS, quickJsRuntime } from '../../src/codemode/quickjs-sandbox.js';
import type { Broker, BrokerAnswer, BrokerRequest, SandboxLimits } from '../../src/codemode/sandbox-model.js';

/**
 * The QuickJS sandbox on its own (ADR 0042), with a scripted broker: what the code can reach, the
 * limits that stop it, and how broker calls are bounded and cancelled.
 */

const LIMITS: SandboxLimits = {
  timeoutMs: 5_000,
  cpuTicks: 2_000,
  memoryBytes: 16 * 1024 * 1024,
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

function run(source: string, options: { broker?: Broker; limits?: Partial<SandboxLimits>; signal?: AbortSignal } = {}) {
  return quickJsRuntime.run({
    source,
    broker: options.broker ?? echo,
    limits: { ...LIMITS, ...options.limits },
    signal: options.signal ?? new AbortController().signal,
  });
}

async function value(source: string, options: Parameters<typeof run>[1] = {}) {
  const outcome = await run(source, options);
  if (outcome.status !== 'ok') throw new Error(`run failed: ${JSON.stringify(outcome.error)}`);
  return JSON.parse(outcome.result);
}

async function failure(source: string, options: Parameters<typeof run>[1] = {}) {
  const outcome = await run(source, options);
  if (outcome.status !== 'error') throw new Error(`run succeeded: ${outcome.result}`);
  return outcome.error;
}

describe('Code Mode sandbox: language', () => {
  it('runs TypeScript and returns the value as JSON', async () => {
    const source = `
      interface Row { id: string; n: number }
      const rows: Row[] = [{ id: 'a', n: 1 }, { id: 'b', n: 2 }];
      const total = rows.reduce((sum: number, row: Row) => sum + row.n, 0) as number;
      return { total, ids: rows.map((row) => row.id) };`;
    expect(await value(source)).toEqual({ total: 3, ids: ['a', 'b'] });
  });

  it('returns null for no value and refuses a value JSON cannot carry', async () => {
    expect(await value('const x = 1;')).toBeNull();
    expect((await failure('return 10n;')).code).toBe('result_not_serializable');
    expect((await failure('const a: any = {}; a.self = a; return a;')).code).toBe('result_not_serializable');
  });

  it('reports a syntax error and an uncaught exception', async () => {
    expect((await failure('return {;')).code).toBe('syntax_error');
    const thrown = await failure('throw new RangeError("nope")');
    expect(thrown).toMatchObject({ code: 'script_error', message: 'RangeError: nope' });
  });
});

describe('Code Mode sandbox: isolation', () => {
  it('exposes no network, timers, process, modules or host bridges', async () => {
    const seen = await value(`return {
      fetch: typeof fetch, XMLHttpRequest: typeof XMLHttpRequest, WebSocket: typeof WebSocket,
      setTimeout: typeof setTimeout, setInterval: typeof setInterval, queueMicrotask: typeof queueMicrotask,
      process: typeof process, require: typeof require, Deno: typeof Deno, Bun: typeof Bun,
      std: typeof std, os: typeof os, performance: typeof performance, __akHost: typeof __akHost,
      WebAssembly: typeof WebAssembly, SharedArrayBuffer: typeof SharedArrayBuffer, Atomics: typeof Atomics,
      globals: Object.getOwnPropertyNames(globalThis).filter((name) => !/^[A-Z]/.test(name)).sort(),
    };`);
    for (const name of [
      'fetch',
      'XMLHttpRequest',
      'WebSocket',
      'setTimeout',
      'setInterval',
      'process',
      'require',
      'Deno',
      'Bun',
      'std',
      'os',
      'performance',
      '__akHost',
      'WebAssembly',
    ]) {
      expect(seen[name], name).toBe('undefined');
    }
    // Only ECMAScript functions and the SDK are lower-case globals.
    expect(seen.globals).toEqual(
      expect.arrayContaining(['call', 'console', 'tools', 'globalThis', 'parseInt', 'eval', '__akResult']),
    );
    for (const name of seen.globals as string[]) {
      expect(
        [
          'call',
          'console',
          'tools',
          'globalThis',
          '__akResult',
          'decodeURI',
          'decodeURIComponent',
          'encodeURI',
          'encodeURIComponent',
          'escape',
          'eval',
          'isFinite',
          'isNaN',
          'parseFloat',
          'parseInt',
          'unescape',
          'queueMicrotask',
          'gc',
          'navigator',
          'undefined',
        ],
        name,
      ).toContain(name);
    }
  });

  it('cannot import a module, dynamically or statically', async () => {
    const dynamic = await failure('return await import("node:fs");');
    expect(dynamic.code).toBe('script_error');
    expect((await failure('import fs from "node:fs"; return typeof fs;')).code).toBe('syntax_error');
  });

  it('keeps eval and Function inside the sandbox', async () => {
    const seen = await value(`return {
      evalFetch: eval('typeof fetch'),
      fnProcess: Function('return typeof process')(),
      ctorGlobal: (() => {}).constructor('return typeof globalThis.require')(),
    };`);
    expect(seen).toEqual({ evalFetch: 'undefined', fnProcess: 'undefined', ctorGlobal: 'undefined' });
  });

  it('cannot reach or replace the host bridge through the SDK', async () => {
    const seen = await value(`
      const before = typeof call;
      try { globalThis.call = () => 'hijacked'; } catch {}
      try { tools.constructor.constructor('return this')().x = 1; } catch {}
      return { before, same: call === globalThis.call, text: String(call).includes('host') };`);
    expect(seen.before).toBe('function');
    expect(seen.same).toBe(true);
  });

  it('confines prototype pollution to the run', async () => {
    await value('Object.prototype.polluted = "yes"; Array.prototype.map = () => "no"; return 1;');
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect([1].map((n) => n + 1)).toEqual([2]);
    // A fresh run starts from a clean interpreter.
    expect(await value('return ({}).polluted ?? null;')).toBeNull();
  });

  it('never hands the broker anything but JSON values', async () => {
    const requests: BrokerRequest[] = [];
    const broker: Broker = {
      call: async (request) => {
        requests.push(request);
        return { ok: true, value: null };
      },
    };
    await value(
      `const evil = { toJSON() { return { ok: 1 }; } };
       await call('s', 't', { a: evil, f: () => 1, d: new Date(0) });
       return null;`,
      { broker },
    );
    expect(requests[0]?.arguments).toEqual({ a: { ok: 1 }, d: '1970-01-01T00:00:00.000Z' });
  });
});

describe('Code Mode sandbox: limits', () => {
  it('stops an infinite loop on the interpreter work budget', async () => {
    const error = await failure('for (;;) {}', { limits: { cpuTicks: 50 } });
    expect(error.code).toBe('cpu_limit');
  });

  it('stops an infinite loop inside a promise job', async () => {
    const error = await failure('await null; while (true) {}', { limits: { cpuTicks: 50 } });
    expect(error.code).toBe('cpu_limit');
  });

  it('stops a memory bomb', async () => {
    // Arrays, not repeated strings: those hardly use memory, so the deadline could come first.
    const error = await failure('const a = []; for (;;) a.push([1, 2, 3]);', {
      limits: { memoryBytes: 4 * 1024 * 1024, cpuTicks: 100_000 },
    });
    expect(error.code).toBe('memory_limit');
  });

  it('turns unbounded recursion into a catchable error', async () => {
    const seen = await value('const f = (n) => f(n + 1) + 1; try { f(0); } catch (e) { return e.name; }');
    expect(['RangeError', 'InternalError']).toContain(seen);
  });

  it('ends the run cleanly when the interpreter itself traps', async () => {
    // A stack limit above the WebAssembly stack lets recursion exhaust the native stack: a trap.
    const error = await failure('const f = (n) => f(n + 1) + 1; f(0);', { limits: { stackBytes: 1024 * 1024 } });
    expect(error.code).toBe('script_error');
    // The next run gets a fresh instance and works.
    expect(await value('return 2;')).toBe(2);
  });

  it('refuses a result above the output cap', async () => {
    const error = await failure('return "x".repeat(70_000);');
    expect(error.code).toBe('output_too_large');
  });

  it('keeps logs within their cap and says when it dropped some', async () => {
    const outcome = await run('for (let i = 0; i < 1000; i++) console.log("line", i, { i }); return 1;');
    expect(outcome.status).toBe('ok');
    expect(outcome.usage.logsTruncated).toBe(true);
    expect(outcome.usage.logBytes).toBeLessThanOrEqual(LIMITS.maxLogBytes);
    expect(outcome.logs[0]).toEqual({ level: 'log', text: 'line 0 {"i":0}' });
  });

  it('stops the run at the wall-clock deadline while it waits for calls', async () => {
    const slow: Broker = {
      call: (_request, signal) =>
        new Promise((resolve) => signal.addEventListener('abort', () => resolve({ ok: true, value: null }))),
    };
    const error = await failure('await call("s", "t", {}); return 1;', { broker: slow, limits: { timeoutMs: 50 } });
    expect(error.code).toBe('timeout');
  });

  it('reports a promise that can never settle', async () => {
    expect((await failure('await new Promise(() => {});')).code).toBe('script_error');
  });
});

describe('Code Mode sandbox: broker calls', () => {
  it('calls through tools.<server>.<tool> and call(), in parallel, and returns their values', async () => {
    const seen = await value(`
      const [a, b] = await Promise.all([tools.billing.get_user({ id: '1' }), call('crm', 'find', { q: 'x' })]);
      return [a, b];`);
    expect(seen).toEqual([
      { server: 'billing', tool: 'get_user', args: { id: '1' } },
      { server: 'crm', tool: 'find', args: { q: 'x' } },
    ]);
  });

  it('turns a refused call into a ToolError the code may catch', async () => {
    const broker: Broker = {
      call: async () => ({ ok: false, error: { code: 'policy_denied', message: 'The call is not allowed (deny)' } }),
    };
    const caught = await value(
      'try { await tools.s.t({}); } catch (e) { return [e instanceof ToolError, e.name, e.code, e.message]; }',
      { broker },
    );
    expect(caught).toEqual([true, 'ToolError', 'policy_denied', 'The call is not allowed (deny)']);
    const uncaught = await failure('await tools.s.t({});', { broker });
    expect(uncaught).toMatchObject({ code: 'call_failed', details: { callCode: 'policy_denied' } });
  });

  it('keeps at most maxInFlight calls in flight and queues the rest in order', async () => {
    let inFlight = 0;
    let peak = 0;
    const order: number[] = [];
    const broker: Broker = {
      call: async (request) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        order.push(request.index);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight -= 1;
        return { ok: true, value: request.index };
      },
    };
    const seen = await value('return await Promise.all(Array.from({ length: 10 }, (_, i) => call("s", "t", { i })));', {
      broker,
      limits: { maxInFlight: 3 },
    });
    expect(seen).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(peak).toBe(3);
    expect(order).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it('stops the run when the code makes more calls than allowed, sending none past the cap', async () => {
    let sent = 0;
    const broker: Broker = {
      call: async () => {
        sent += 1;
        return { ok: true, value: null };
      },
    };
    const error = await failure('for (let i = 0; i < 10; i++) await call("s", "t", {});', {
      broker,
      limits: { maxCalls: 3 },
    });
    expect(error.code).toBe('call_limit');
    expect(sent).toBe(3);
  });

  it('ends the whole run when the broker stops it, aborting the calls in flight', async () => {
    const aborted: number[] = [];
    const broker: Broker = {
      call: (request, signal) =>
        new Promise<BrokerAnswer>((resolve) => {
          if (request.index === 1) {
            resolve({ stop: { code: 'approval_required', message: 'held', details: { approvalId: 'ap_1' } } });
            return;
          }
          signal.addEventListener('abort', () => {
            aborted.push(request.index);
            resolve({ ok: false, error: { code: 'cancelled', message: 'cancelled' } });
          });
        }),
    };
    const error = await failure('try { await Promise.all([call("s","a",{}), call("s","b",{})]); } catch {} return 1;', {
      broker,
    });
    expect(error).toMatchObject({ code: 'approval_required', details: { approvalId: 'ap_1' } });
    expect(aborted).toEqual([0]);
  });

  it('cancels on the caller signal: the sandbox stops and calls in flight are aborted', async () => {
    const controller = new AbortController();
    let abortedCall = false;
    const broker: Broker = {
      call: (_request, signal) =>
        new Promise<BrokerAnswer>((resolve) => {
          setTimeout(() => controller.abort(), 10);
          signal.addEventListener('abort', () => {
            abortedCall = true;
            resolve({ ok: true, value: null });
          });
        }),
    };
    const error = await failure('await call("s", "t", {}); for (;;) {}', { broker, signal: controller.signal });
    expect(error.code).toBe('cancelled');
    expect(abortedCall).toBe(true);
  });

  it('refuses more concurrent runs than one instance holds after a short wait, as runtime_busy', async () => {
    const releases: (() => void)[] = [];
    const held: Broker = {
      call: () => new Promise<BrokerAnswer>((resolve) => releases.push(() => resolve({ ok: true, value: 1 }))),
    };
    const running = Array.from({ length: MAX_CONCURRENT_RUNS }, () =>
      run('return await call("s", "t", {});', { broker: held }),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((await failure('return 1;')).code).toBe('runtime_busy');
    for (const release of releases) release();
    for (const outcome of await Promise.all(running)) expect(outcome.status).toBe('ok');
    expect(await value('return 3;')).toBe(3);
  });

  it('caps the bytes of tool results a run receives', async () => {
    const big: Broker = { call: async () => ({ ok: true, value: 'y'.repeat(10_000) }) };
    const error = await failure('for (let i = 0; i < 5; i++) await call("s", "t", {}); return 1;', {
      broker: big,
      limits: { maxInboundBytes: 25_000 },
    });
    expect(error.code).toBe('inbound_limit');
  });
});
