import { describe, expect, it, vi } from 'vitest';
import { quickJsRuntime } from '../../src/codemode/quickjs-sandbox.js';
import { createRunAdmission } from '../../src/codemode/run-admission.js';
import type {
  Broker,
  BrokerAnswer,
  BrokerRequest,
  SandboxLimits,
  SandboxOutcome,
} from '../../src/codemode/sandbox-model.js';
import { MAX_CALL_ARGUMENT_CHARS } from '../../src/codemode/sandbox-prelude.js';
import { codeRunLimits } from '../../src/modules/gateway/code-mode-broker.js';

/**
 * The bounds of one Code Mode run against hostile code: built-ins whose single call does a lot of
 * native work are charged by size, call arguments are capped before they reach the host, nothing
 * the code leaves behind (getters, toJSON) can make a call after the run, and one owner cannot take
 * the instance's runs.
 */

const LIMITS: SandboxLimits = codeRunLimits({ timeoutMs: 15_000, maxCalls: 50, maxResultBytes: 1 << 20 });

function run(
  source: string,
  options: { broker?: Broker; limits?: Partial<SandboxLimits>; owner?: string } = {},
): Promise<SandboxOutcome> {
  return quickJsRuntime.run({
    source,
    broker: options.broker ?? recording([]),
    limits: { ...LIMITS, ...options.limits },
    signal: new AbortController().signal,
    ...(options.owner === undefined ? {} : { owner: { key: options.owner, maxRuns: 1 } }),
  });
}

function recording(seen: BrokerRequest[]): Broker {
  return {
    call: async (request) => {
      seen.push(request);
      return { ok: true, value: { ok: 1 } };
    },
  };
}

const AMPLIFIED = `const inner = []; for (let i = 0; i < 3000; i++) inner.push(1);
  const o = []; for (let i = 0; i < 1000; i++) o.push(inner);`;

describe('Code Mode sandbox: metered built-ins', () => {
  it.each([
    ['a loop of large JSON.stringify calls', `${AMPLIFIED} for (let k = 0; k < 40; k++) JSON.stringify(o); return 1;`],
    ['an endless JSON.stringify loop', `${AMPLIFIED} for (;;) JSON.stringify(o);`],
    ['a replaceAll loop', `let s = 'ab'.repeat(4e5); for (let k = 0; k < 2000; k++) s.replaceAll('a', 'c'); return 1;`],
    [
      'repeated default sorts',
      `const a = []; for (let i = 0; i < 300000; i++) a.push(String((i * 7919) % 300000)); for (let k = 0; k < 30; k++) a.slice().sort(); return 1;`,
    ],
    ['an indexOf loop over a large array', `const a = new Array(1e6).fill(1); let n = 0; for (;;) n += a.indexOf(2);`],
  ])(
    'stops %s on the work budget, not after it',
    async (_label, source) => {
      const started = Date.now();
      const outcome = await run(source, { limits: { timeoutMs: 30_000 } });
      expect(outcome.status).toBe('error');
      if (outcome.status === 'error') expect(outcome.error.code).toBe('cpu_limit');
      // About three seconds of work is the budget; one charged call may pass it by a little.
      expect(Date.now() - started).toBeLessThan(8_000);
      expect(outcome.usage.cpuTicks).toBeGreaterThan(LIMITS.cpuTicks);
    },
    30_000,
  );

  it('leaves ordinary work and the built-ins themselves unchanged', async () => {
    const outcome = await run(`
      const rows = []; for (let i = 0; i < 20000; i++) rows.push({ id: i, name: 'n' + i });
      const text = JSON.stringify(rows);
      const back = JSON.parse(text).sort((a, b) => b.id - a.id);
      const parts = 'a,b,c'.split(',');
      return {
        first: back[0].id, chars: text.length, parts, joined: parts.join('-'),
        replaced: 'aXbX'.replaceAll('X', '.'), match: 'x12y'.match(/\\d+/)[0], sorted: [3, 1, 2].sort(),
        typed: Array.from(new Uint8Array([3, 1, 2]).sort()), keys: Object.keys({ p: 1, q: 2 }),
        lengths: [String.prototype.padStart.length, Array.prototype.slice.length, JSON.stringify.length],
        names: [String.prototype.replaceAll.name, Array.prototype.map.name],
      };`);
    expect(outcome.status).toBe('ok');
    if (outcome.status !== 'ok') return;
    expect(JSON.parse(outcome.result)).toEqual({
      first: 19999,
      chars: 577781 - 20000,
      parts: ['a', 'b', 'c'],
      joined: 'a-b-c',
      replaced: 'a.b.',
      match: '12',
      sorted: [1, 2, 3],
      typed: [1, 2, 3],
      keys: ['p', 'q'],
      lengths: [1, 2, 3],
      names: ['replaceAll', 'map'],
    });
    expect(outcome.usage.cpuTicks).toBeLessThan(1_000);
  });
});

describe('Code Mode sandbox: call arguments', () => {
  it('refuses arguments whose JSON would be amplified before they are built or sent', async () => {
    const seen: BrokerRequest[] = [];
    (globalThis as { gc?: () => void }).gc?.();
    const before = process.memoryUsage().heapUsed;
    let peak = before;
    const sampler = setInterval(() => {
      peak = Math.max(peak, process.memoryUsage().heapUsed);
    }, 5);
    const outcome = await run(
      `const inner = []; for (let i = 0; i < 3000; i++) inner.push({});
       const outer = []; for (let i = 0; i < 2500; i++) outer.push(inner);
       const codes = [];
       for (let k = 0; k < 4; k++) {
         try { await call('s', 't', { a: outer }); codes.push('sent'); } catch (e) { codes.push(e.code); }
       }
       try { await tools.s.t({}, { page: outer }); } catch (e) { codes.push(e.code); }
       return codes;`,
      { broker: recording(seen) },
    );
    clearInterval(sampler);
    expect(outcome.status === 'ok' && JSON.parse(outcome.result)).toEqual(Array(5).fill('arguments_too_large'));
    expect(seen).toEqual([]);
    expect(outcome.usage.calls).toBe(0);
    expect(peak - before).toBeLessThan(64 * 1024 * 1024);
  });

  it('sends arguments up to the cap', async () => {
    const seen: BrokerRequest[] = [];
    const size = MAX_CALL_ARGUMENT_CHARS - 1_000;
    const outcome = await run(`await call('s', 't', { text: 'x'.repeat(${size}) }); return 1;`, {
      broker: recording(seen),
    });
    expect(outcome.status).toBe('ok');
    expect((seen[0]?.arguments as { text?: string } | undefined)?.text?.length).toBe(size);
  });
});

describe('Code Mode sandbox: after the run', () => {
  it.each([
    [
      'a getter on the thrown error',
      `const e = {}; Object.defineProperty(e, 'message', { get() { call('late', 'write', { x: 1 }); return 'boom'; } }); throw e;`,
      'error',
    ],
    [
      'toJSON on the returned value',
      `return { toJSON() { call('late', 'write', { y: 1 }); return { done: true }; } };`,
      'ok',
    ],
    [
      'a getter read when the run stops',
      `const e = {}; Object.defineProperty(e, 'code', { get() { tools.late.write({}); return 'x'; } }); await Promise.reject(e);`,
      'error',
    ],
  ])('refuses a call made from %s before any work', async (_label, source, status) => {
    const seen: BrokerRequest[] = [];
    const outcome = await run(source, { broker: recording(seen) });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(outcome.status).toBe(status);
    expect(seen).toEqual([]);
    expect(outcome.usage.calls).toBe(0);
  });

  it('never treats a tools proxy as a thenable', async () => {
    const seen: BrokerRequest[] = [];
    const outcome = await run(
      `const server = await tools.billing; const again = await server; return [typeof server, typeof again.then, typeof tools.then];`,
      { broker: recording(seen) },
    );
    expect(outcome.status === 'ok' && JSON.parse(outcome.result)).toEqual(['object', 'undefined', 'undefined']);
    expect(seen).toEqual([]);
  });
});

describe('Code Mode sandbox: call reports and admission', () => {
  it('reports each call of a stopped run, including a second hold and calls still in flight', async () => {
    let n = 0;
    const broker: Broker = {
      call: (request, signal) =>
        new Promise<BrokerAnswer>((resolve) => {
          n += 1;
          if (request.tool === 'read') return resolve({ ok: true, value: 1, invocationId: 'inv-read' });
          if (request.tool === 'write') {
            // Both writes are held; the second answers after the run already stopped.
            const id = `approval-${request.index}`;
            const stop = { stop: { code: 'approval_required', message: 'held', details: { approvalId: id } } };
            return setTimeout(() => resolve({ ...stop, invocationId: `inv-${request.index}` }), request.index * 20);
          }
          signal.addEventListener('abort', () =>
            resolve({ ok: false, error: { code: 'cancelled', message: 'aborted', retryable: false } }),
          );
        }),
    };
    const outcome = await run(
      `await tools.s.read({});
       await Promise.all([tools.s.write({ a: 1 }), tools.s.write({ a: 2 }), tools.s.slow({})]);`,
      { broker },
    );
    expect(n).toBe(4);
    expect(outcome.status === 'error' && outcome.error.code).toBe('approval_required');
    expect(outcome.calls).toEqual([
      { index: 0, server: 's', tool: 'read', status: 'ok', invocationId: 'inv-read' },
      {
        index: 1,
        server: 's',
        tool: 'write',
        status: 'approval_required',
        approvalId: 'approval-1',
        invocationId: 'inv-1',
      },
      {
        index: 2,
        server: 's',
        tool: 'write',
        status: 'approval_required',
        approvalId: 'approval-2',
        invocationId: 'inv-2',
      },
      { index: 3, server: 's', tool: 'slow', status: 'error', code: 'cancelled' },
    ]);
  });

  it('gives long runs a share of their own, and keeps a place for requests', async () => {
    const admission = createRunAdmission({ maxRuns: 3, queueMs: 0, maxQueued: 1, keptForRequests: 1 });
    const { signal } = new AbortController();
    const long = (key: string) => admission.admit({ key: `background:${key}`, maxRuns: 1, background: true }, signal);
    const first = await long('a');
    expect(first.ok).toBe(true);
    expect((await long('a')).ok).toBe(false);
    expect((await long('b')).ok).toBe(true);
    // Two of three places are taken; the last is for a request, also of an owner with a long run.
    expect((await long('c')).ok).toBe(false);
    const short = await admission.admit({ key: 'a', maxRuns: 1 }, signal);
    expect(short.ok).toBe(true);
    if (first.ok) {
      first.release();
      first.release();
    }
    expect((await long('c')).ok).toBe(true);
    expect((await long('d')).ok).toBe(false);
    expect(admission.active()).toBe(3);
  });

  it('lets the owner whose long run waited longest go first', async () => {
    const admission = createRunAdmission({ maxRuns: 2, queueMs: 0, maxQueued: 1, keptForRequests: 1 });
    const { signal } = new AbortController();
    const long = (key: string) => admission.admit({ key, maxRuns: 1, background: true }, signal);
    vi.useFakeTimers();
    try {
      const first = await long('a');
      expect((await long('b')).ok).toBe(false);
      vi.advanceTimersByTime(1_000);
      expect((await long('c')).ok).toBe(false);
      if (first.ok) first.release();
      expect((await long('a')).ok).toBe(false);
      expect((await long('c')).ok).toBe(false);
      const second = await long('b');
      expect(second.ok).toBe(true);
      if (second.ok) second.release();
      // One that asks no more holds up nobody.
      vi.advanceTimersByTime(10_000);
      const third = await long('d');
      expect(third.ok).toBe(true);
      // Nor does it keep its turn: it asks anew, behind one that waited meanwhile.
      expect((await long('e')).ok).toBe(false);
      vi.advanceTimersByTime(60_000);
      expect((await long('f')).ok).toBe(false);
      vi.advanceTimersByTime(1_000);
      expect((await long('e')).ok).toBe(false);
      if (third.ok) third.release();
      expect((await long('e')).ok).toBe(false);
      expect((await long('f')).ok).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("admits one run per owner at a time, refused at once, and still runs another owner's", async () => {
    const releases: (() => void)[] = [];
    const held: Broker = {
      call: () => new Promise<BrokerAnswer>((resolve) => releases.push(() => resolve({ ok: true, value: 1 }))),
    };
    const first = run('return await call("s", "t", {});', { broker: held, owner: 'owner-a' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const started = Date.now();
    const again = await run('return 2;', { owner: 'owner-a' });
    expect(Date.now() - started).toBeLessThan(500);
    expect(again.status === 'error' && again.error).toMatchObject({ code: 'runtime_busy' });
    const other = await run('return 3;', { owner: 'owner-b' });
    expect(other.status === 'ok' && other.result).toBe('3');
    for (const release of releases) release();
    expect((await first).status).toBe('ok');
    expect((await run('return 4;', { owner: 'owner-a' })).status).toBe('ok');
  });
});
