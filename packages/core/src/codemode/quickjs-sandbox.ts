import type { QuickJSContext, QuickJSDeferredPromise, QuickJSHandle } from 'quickjs-emscripten-core';
import { freshQuickJS } from './quickjs-loader.js';
import type {
  BrokerAnswer,
  BrokerRequest,
  BrokerStop,
  CodeRuntime,
  LogLine,
  SandboxOutcome,
  SandboxRun,
} from './sandbox-model.js';
import { stripTypes } from './transpile.js';

/**
 * The QuickJS runtime of Code Mode (ADR 0042): the QuickJS-ng interpreter compiled to WebAssembly,
 * one fresh instance per run. The code runs inside the interpreter's own heap and sees only
 * ECMAScript built-ins plus the broker SDK this file installs (`tools`, `call`, `console`,
 * `ToolError`): no `fetch`, timers, modules, `process`, host objects or host functions other than
 * two private bridges that the prelude captures in a closure and removes from the global object.
 * Values cross the boundary only as JSON text, so no host object, prototype or function is ever
 * reachable from the code, and nothing the code builds is ever read by the host as anything but a
 * string.
 */

const PRELUDE = `(() => {
  'use strict';
  const host = globalThis.__akHost;
  delete globalThis.__akHost;
  delete globalThis.performance;
  const stringify = JSON.stringify;
  const parse = JSON.parse;
  const define = (name, value) =>
    Object.defineProperty(globalThis, name, { value, writable: false, configurable: false, enumerable: false });
  class ToolError extends Error {
    constructor(error) {
      super(String(error.message));
      this.name = 'ToolError';
      this.code = String(error.code);
      this.retryable = error.retryable === true;
      if (error.remediation !== undefined) this.remediation = String(error.remediation);
      if (error.result !== undefined) this.result = error.result;
    }
  }
  const call = async (server, tool, args, options) => {
    if (typeof server !== 'string' || typeof tool !== 'string') {
      throw new TypeError('call(server, tool, args) needs a server name and a tool name');
    }
    const encoded = stringify(args === undefined ? {} : args);
    const settings = options === undefined ? '{}' : stringify(options);
    const answer = parse(await host.call(server, tool, encoded, settings));
    if (answer.ok) return answer.value;
    throw new ToolError(answer.error);
  };
  const named = (server) =>
    new Proxy({}, { get: (_, tool) => (typeof tool === 'string' ? (args, options) => call(server, tool, args, options) : undefined) });
  const tools = new Proxy({}, { get: (_, server) => (typeof server === 'string' ? named(server) : undefined) });
  const format = (value) => {
    if (typeof value === 'string') return value;
    try {
      const text = stringify(value);
      return text === undefined ? String(value) : text;
    } catch {
      return String(value);
    }
  };
  const logger = (level) => (...values) => host.log(level, values.map(format).join(' '));
  define('call', call);
  define('tools', tools);
  define('ToolError', ToolError);
  define('console', Object.freeze({
    log: logger('log'), info: logger('info'), warn: logger('warn'), error: logger('error'), debug: logger('debug'),
  }));
  define('__akResult', (value) => {
    const text = stringify(value === undefined ? null : value);
    return text === undefined ? 'null' : text;
  });
})();`;

const LOG_LEVELS = new Set<LogLine['level']>(['log', 'info', 'warn', 'error', 'debug']);
/** Bookkeeping charged per log line on top of its text, so many empty lines still fill the cap. */
const LOG_LINE_OVERHEAD = 16;
const encoder = new TextEncoder();
const utf8Length = (text: string) => encoder.encode(text).length;

export const CANCELLED: BrokerStop = {
  code: 'cancelled',
  message: 'The run was cancelled; calls in flight were aborted',
  remediation: 'Run the code again if you still need its result.',
};

const TIMEOUT: BrokerStop = {
  code: 'timeout',
  message: 'The run passed its time limit and was stopped',
  remediation: 'Make fewer or smaller calls, or split the work into several runs.',
};

const CPU_LIMIT: BrokerStop = {
  code: 'cpu_limit',
  message: 'The code used more computation than a run may and was stopped',
  remediation: 'Simplify the computation, or let the tools filter and aggregate (projection, page).',
};

const MEMORY_LIMIT: BrokerStop = {
  code: 'memory_limit',
  message: 'The code used more memory than a run may and was stopped',
  remediation: 'Keep less data at once: project results down to the fields you need.',
};

/**
 * Runs at once in one isolate or process. Each holds its own WebAssembly memory (the heap limit plus
 * the interpreter's stack and globals), and a Workers isolate has 128 MB in all, so a further run is
 * refused as retryable instead of risking the isolate.
 */
export const MAX_CONCURRENT_RUNS = 2;
let activeRuns = 0;

const BUSY: BrokerStop = {
  code: 'unavailable',
  message: `This gateway instance is already running ${MAX_CONCURRENT_RUNS} Code Mode runs`,
  remediation: 'Repeat the request shortly; nothing was run.',
};

interface Pending {
  request: BrokerRequest;
  deferred: QuickJSDeferredPromise;
}

interface Settled {
  deferred: QuickJSDeferredPromise;
  answer: BrokerAnswer;
}

function errorFacts(ctx: QuickJSContext, handle: QuickJSHandle): { name: string; message: string; code?: string } {
  try {
    if (ctx.typeof(handle) === 'string') return { name: 'Error', message: ctx.getString(handle).slice(0, 1000) };
    if (ctx.typeof(handle) !== 'object') return { name: 'Error', message: 'A non-error value was thrown' };
    const read = (key: string) => {
      const value = ctx.getProp(handle, key);
      try {
        return ctx.typeof(value) === 'string' ? ctx.getString(value).slice(0, 1000) : undefined;
      } finally {
        value.dispose();
      }
    };
    const code = read('code');
    return { name: read('name') ?? 'Error', message: read('message') ?? '', ...(code === undefined ? {} : { code }) };
  } catch {
    return { name: 'Error', message: 'The error could not be read' };
  }
}

const OUT_OF_MEMORY = /out of memory/i;

/** The run's failure for an exception the code did not catch. */
function scriptFailure(facts: { name: string; message: string; code?: string }): BrokerStop {
  if (OUT_OF_MEMORY.test(facts.message)) return MEMORY_LIMIT;
  if (facts.name === 'ToolError' && facts.code !== undefined) {
    return {
      code: 'call_failed',
      message: `A tool call failed and the code did not catch it: ${facts.message}`,
      remediation: 'Fix the call the message names, or catch ToolError and handle error.code in the code.',
      details: { callCode: facts.code },
    };
  }
  return {
    code: 'script_error',
    message: `${facts.name}: ${facts.message}`,
    remediation: 'Fix the code and run it again.',
  };
}

async function runIsolated(input: SandboxRun): Promise<SandboxOutcome> {
  const { limits, broker } = input;
  const started = Date.now();
  const logs: LogLine[] = [];
  let logBytes = 0;
  let logsTruncated = false;
  let calls = 0;
  let ticks = 0;
  const usage = () => ({ calls, wallMs: Date.now() - started, cpuTicks: ticks, logBytes, logsTruncated });
  const fail = (error: BrokerStop): SandboxOutcome => ({ status: 'error', error, usage: usage(), logs });
  if (input.signal.aborted) return fail(CANCELLED);
  const stripped = stripTypes(input.source);
  if (!stripped.ok) {
    return fail({ code: 'syntax_error', message: stripped.message, remediation: 'Fix the syntax and run it again.' });
  }

  // The run's own signal: aborted by the caller's cancellation, the deadline or any stop, so every
  // broker call in flight is aborted with the run.
  const controller = new AbortController();
  let stop: BrokerStop | undefined;
  let wakeUp: (() => void) | undefined;
  const wake = () => {
    const resume = wakeUp;
    wakeUp = undefined;
    resume?.();
  };
  const halt = (reason: BrokerStop) => {
    if (!stop) {
      stop = reason;
      controller.abort();
    }
    wake();
  };
  const onAbort = () => halt(CANCELLED);
  input.signal.addEventListener('abort', onAbort, { once: true });
  const deadline = started + limits.timeoutMs;
  const timer = setTimeout(() => halt(TIMEOUT), limits.timeoutMs);

  const module = await freshQuickJS();
  const runtime = module.newRuntime();
  runtime.setMemoryLimit(limits.memoryBytes);
  runtime.setMaxStackSize(limits.stackBytes);
  runtime.setInterruptHandler(() => {
    ticks += 1;
    if (ticks > limits.cpuTicks) halt(CPU_LIMIT);
    else if (!stop && Date.now() > deadline) halt(TIMEOUT);
    return stop !== undefined;
  });
  const ctx = runtime.newContext();
  const deferreds = new Set<QuickJSDeferredPromise>();
  const queue: Pending[] = [];
  const settled: Settled[] = [];
  let inFlight = 0;
  let inbound = 0;
  let main: QuickJSHandle | undefined;
  let trapped = false;

  const pump = () => {
    while (!stop && inFlight < limits.maxInFlight && queue.length > 0) {
      const job = queue.shift() as Pending;
      inFlight += 1;
      broker
        .call(job.request, controller.signal)
        .catch(
          (): BrokerAnswer => ({
            ok: false,
            error: { code: 'internal_error', message: 'The gateway could not complete this call', retryable: false },
          }),
        )
        .then((answer) => {
          inFlight -= 1;
          settled.push({ deferred: job.deferred, answer });
          pump();
          wake();
        });
    }
  };

  const deliver = ({ deferred, answer }: Settled) => {
    if ('stop' in answer) return halt(answer.stop);
    const text = JSON.stringify(
      answer.ok ? { ok: true, value: answer.value ?? null } : { ok: false, error: answer.error },
    );
    inbound += utf8Length(text);
    if (inbound > limits.maxInboundBytes) {
      return halt({
        code: 'inbound_limit',
        message: `The tool results of this run passed ${limits.maxInboundBytes} bytes`,
        remediation:
          'Ask for less: project results down to the fields you need, or page through them over several runs.',
      });
    }
    try {
      const handle = ctx.newString(text);
      deferred.resolve(handle);
      handle.dispose();
      deferreds.delete(deferred);
    } catch {
      halt(MEMORY_LIMIT);
    }
  };

  /** Drive the run until the code's promise settles or the run stops. */
  const settle = async (main: QuickJSHandle): Promise<SandboxOutcome> => {
    for (;;) {
      while (settled.length > 0 && !stop) deliver(settled.shift() as Settled);
      if (stop) return fail(stop);
      const jobs = runtime.executePendingJobs();
      if (jobs.error) {
        const facts = errorFacts(ctx, jobs.error);
        jobs.error.dispose();
        if (!stop && OUT_OF_MEMORY.test(facts.message)) halt(MEMORY_LIMIT);
      } else jobs.dispose();
      if (stop) return fail(stop);
      const state = ctx.getPromiseState(main);
      if (state.type === 'fulfilled') {
        const serialize = ctx.getProp(ctx.global, '__akResult');
        const serialized = ctx.callFunction(serialize, ctx.undefined, state.value);
        serialize.dispose();
        state.value.dispose();
        if (serialized.error) {
          const facts = errorFacts(ctx, serialized.error);
          serialized.error.dispose();
          if (stop) return fail(stop);
          if (OUT_OF_MEMORY.test(facts.message)) return fail(MEMORY_LIMIT);
          return fail({
            code: 'result_not_serializable',
            message: `The returned value cannot be sent as JSON: ${facts.message}`,
            remediation: 'Return plain JSON data: objects, arrays, strings, numbers, booleans and null.',
          });
        }
        const result = ctx.getString(serialized.value);
        serialized.value.dispose();
        if (stop) return fail(stop);
        if (utf8Length(result) > limits.maxOutputBytes) {
          return fail({
            code: 'output_too_large',
            message: `The returned value is larger than ${limits.maxOutputBytes} bytes of JSON`,
            remediation: 'Return a smaller summary: aggregate, count or pick the fields you need.',
          });
        }
        return { status: 'ok', result, usage: usage(), logs };
      }
      if (state.type === 'rejected') {
        const facts = errorFacts(ctx, state.error);
        state.error.dispose();
        return fail(stop ?? scriptFailure(facts));
      }
      if (settled.length > 0 || runtime.hasPendingJob()) continue;
      if (queue.length === 0 && inFlight === 0) {
        return fail({
          code: 'script_error',
          message: 'The code is waiting for a promise that can never settle',
          remediation: 'Await only tool calls and promises the code itself resolves; timers are not available.',
        });
      }
      await new Promise<void>((resolve) => {
        wakeUp = resolve;
      });
    }
  };
  try {
    const bridge = ctx.newObject();
    const callFn = ctx.newFunction('call', (server, tool, args, options) => {
      const deferred = ctx.newPromise();
      deferreds.add(deferred);
      if (stop) return deferred.handle;
      const index = calls;
      calls += 1;
      if (calls > limits.maxCalls) {
        halt({
          code: 'call_limit',
          message: `The code made more than ${limits.maxCalls} tool calls; a run may make at most ${limits.maxCalls}`,
          remediation:
            'Make fewer calls per run (filter or page on the server side), or split the work into several runs.',
        });
        return deferred.handle;
      }
      const strings = [server, tool, args, options].map((handle) =>
        handle !== undefined && ctx.typeof(handle) === 'string' ? ctx.getString(handle) : undefined,
      );
      const [serverName, toolName, argsText, optionsText] = strings;
      let parsedArgs: unknown;
      let parsedOptions: unknown;
      try {
        parsedArgs = argsText === undefined ? undefined : JSON.parse(argsText);
        parsedOptions = optionsText === undefined ? undefined : JSON.parse(optionsText);
      } catch {
        parsedArgs = undefined;
      }
      if (serverName === undefined || toolName === undefined || parsedArgs === undefined) {
        settled.push({
          deferred,
          answer: {
            ok: false,
            error: {
              code: 'invalid_arguments',
              message: 'A tool call needs a server name, a tool name and JSON arguments',
              retryable: false,
            },
          },
        });
        wake();
        return deferred.handle;
      }
      queue.push({
        request: { index, server: serverName, tool: toolName, arguments: parsedArgs, options: parsedOptions ?? {} },
        deferred,
      });
      pump();
      return deferred.handle;
    });
    const logFn = ctx.newFunction('log', (level, text) => {
      if (logsTruncated || level === undefined || text === undefined) return;
      const name = ctx.typeof(level) === 'string' ? (ctx.getString(level) as LogLine['level']) : 'log';
      const line = ctx.typeof(text) === 'string' ? ctx.getString(text) : '';
      const bytes = utf8Length(line) + LOG_LINE_OVERHEAD;
      if (logBytes + bytes > limits.maxLogBytes) {
        logsTruncated = true;
        return;
      }
      logBytes += bytes;
      logs.push({ level: LOG_LEVELS.has(name) ? name : 'log', text: line });
    });
    ctx.setProp(bridge, 'call', callFn);
    ctx.setProp(bridge, 'log', logFn);
    ctx.setProp(ctx.global, '__akHost', bridge);
    callFn.dispose();
    logFn.dispose();
    bridge.dispose();
    const prelude = ctx.evalCode(PRELUDE, 'prelude.js');
    if (prelude.error) {
      prelude.error.dispose();
      throw new Error('The Code Mode prelude failed');
    }
    prelude.value.dispose();

    const evaluated = ctx.evalCode(`(async () => {\n${stripped.code}\n})()`, 'code.js');
    if (evaluated.error) {
      const facts = errorFacts(ctx, evaluated.error);
      evaluated.error.dispose();
      if (stop) return fail(stop);
      return fail(
        facts.name === 'SyntaxError'
          ? { code: 'syntax_error', message: facts.message, remediation: 'Fix the syntax and run it again.' }
          : scriptFailure(facts),
      );
    }
    main = evaluated.value;
    return await settle(main);
  } catch (error) {
    // The interpreter itself failed (a WebAssembly trap such as native stack exhaustion): the run
    // ends, and its instance is discarded without teardown.
    trapped = true;
    if (stop) return fail(stop);
    if (error instanceof RangeError || error instanceof WebAssembly.RuntimeError) {
      return fail({
        code: 'script_error',
        message: 'The interpreter ran out of native stack or failed',
        remediation: 'Avoid deep recursion and run the code again.',
      });
    }
    throw error;
  } finally {
    clearTimeout(timer);
    input.signal.removeEventListener('abort', onAbort);
    controller.abort();
    // Teardown frees the interpreter; the instance's whole linear memory is dropped with it.
    try {
      if (!trapped) {
        for (const deferred of deferreds) deferred.dispose();
        main?.dispose();
        ctx.dispose();
        runtime.dispose();
      }
    } catch {
      // A run stopped mid-operation may leave the interpreter inconsistent; its instance is discarded.
    }
  }
}

async function runQuickJS(input: SandboxRun): Promise<SandboxOutcome> {
  if (activeRuns >= MAX_CONCURRENT_RUNS) {
    const usage = { calls: 0, wallMs: 0, cpuTicks: 0, logBytes: 0, logsTruncated: false };
    return { status: 'error', error: BUSY, usage, logs: [] };
  }
  activeRuns += 1;
  try {
    return await runIsolated(input);
  } finally {
    activeRuns -= 1;
  }
}

/** The JavaScript and TypeScript runtime: QuickJS in WebAssembly. */
export const quickJsRuntime: CodeRuntime = { language: 'typescript', run: runQuickJS };
