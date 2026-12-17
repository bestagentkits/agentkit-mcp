import type { QuickJSContext, QuickJSDeferredPromise, QuickJSHandle } from 'quickjs-emscripten-core';
import { recordingBroker, SETTLE_GRACE_MS } from './call-recorder.js';
import { freshQuickJS } from './quickjs-loader.js';
import { createRunAdmission, type RunAdmission } from './run-admission.js';
import type {
  BrokerAnswer,
  BrokerRequest,
  BrokerStop,
  CodeRuntime,
  LogLine,
  SandboxOutcome,
  SandboxRun,
} from './sandbox-model.js';
import { MAX_CALL_ARGUMENT_CHARS, PRELUDE } from './sandbox-prelude.js';
import { stripTypes } from './transpile.js';

/**
 * The QuickJS runtime of Code Mode (ADR 0042): the QuickJS-ng interpreter compiled to WebAssembly,
 * one fresh instance per run. The code runs inside the interpreter's own heap and sees only
 * ECMAScript built-ins plus the broker SDK the prelude installs (`tools`, `call`, `console`,
 * `ToolError`, see `sandbox-prelude.ts`): no `fetch`, timers, modules, `process`, host objects or
 * host functions other than three private bridges (call, log, charge) that the prelude captures in a
 * closure and removes from the global object.
 * Values cross the boundary only as JSON text, so no host object, prototype or function is ever
 * reachable from the code, and nothing the code builds is ever read by the host as anything but a
 * string.
 */

const LOG_LEVELS = new Set<LogLine['level']>(['log', 'info', 'warn', 'error', 'debug']);
/** Bookkeeping charged per log line on top of its text, so many empty lines still fill the cap. */
const LOG_LINE_OVERHEAD = 16;
/** Longest error text the host copies out of the interpreter. */
const MAX_ERROR_CHARS = 1000;
const encoder = new TextEncoder();
const utf8Length = (text: string) => encoder.encode(text).length;

export const CANCELLED: BrokerStop = {
  code: 'cancelled',
  message: 'The run was cancelled; calls in flight were aborted',
  remediation: 'Run the code again if you still need its result.',
};

export const TIMEOUT: BrokerStop = {
  code: 'timeout',
  message: 'The run passed its time limit and was stopped',
  remediation: 'Make fewer or smaller calls, or split the work into several runs.',
};

export const CPU_LIMIT: BrokerStop = {
  code: 'cpu_limit',
  message: 'The code used more computation than a run may and was stopped',
  remediation: 'Simplify the computation, or let the tools filter and aggregate (projection, page).',
};

export const MEMORY_LIMIT: BrokerStop = {
  code: 'memory_limit',
  message: 'The code used more memory than a run may and was stopped',
  remediation: 'Keep less data at once: project results down to the fields you need.',
};

export const INTERPRETER_FAILED: BrokerStop = {
  code: 'script_error',
  message: 'The interpreter ran out of native stack or failed',
  remediation: 'Avoid deep recursion and run the code again.',
};

/**
 * Runs at once in one isolate or process when the interpreter runs on the request's own thread
 * (Cloudflare Workers, and Node without the worker-thread runtime). Each holds its own WebAssembly
 * memory (the heap limit plus the interpreter's stack and globals), and a Workers isolate has 128 MB
 * in all, so a further run waits briefly and is then refused as retryable instead of risking the
 * isolate.
 */
export const MAX_CONCURRENT_RUNS = 2;
/** How long a run waits for a free slot before it is refused as `runtime_busy`. */
export const ADMISSION_QUEUE_MS = 1_000;

const inlineAdmission: RunAdmission = createRunAdmission({
  maxRuns: MAX_CONCURRENT_RUNS,
  queueMs: ADMISSION_QUEUE_MS,
  maxQueued: 8,
});

interface Pending {
  request: BrokerRequest;
  deferred: QuickJSDeferredPromise;
}

interface Settled {
  deferred: QuickJSDeferredPromise;
  answer: BrokerAnswer;
}

/** A string handle's text, or undefined when it is not a string or longer than `max` characters. */
function boundedString(ctx: QuickJSContext, handle: QuickJSHandle | undefined, max: number): string | undefined {
  if (handle === undefined || ctx.typeof(handle) !== 'string') return undefined;
  // `getLength` reads only objects; a string primitive's length is read as a property.
  const lengthHandle = ctx.getProp(handle, 'length');
  const length = ctx.typeof(lengthHandle) === 'number' ? ctx.getNumber(lengthHandle) : Number.NaN;
  lengthHandle.dispose();
  if (!(length <= max)) return undefined;
  return ctx.getString(handle);
}

function errorFacts(ctx: QuickJSContext, handle: QuickJSHandle): { name: string; message: string; code?: string } {
  const text = (value: QuickJSHandle) => {
    if (ctx.typeof(value) !== 'string') return undefined;
    return boundedString(ctx, value, MAX_ERROR_CHARS) ?? '(error text too long to show)';
  };
  try {
    if (ctx.typeof(handle) === 'string') return { name: 'Error', message: text(handle) ?? '' };
    if (ctx.typeof(handle) !== 'object') return { name: 'Error', message: 'A non-error value was thrown' };
    const read = (key: string) => {
      const value = ctx.getProp(handle, key);
      try {
        return text(value);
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

/** An interpreter run's outcome before the host adds its call reports. */
export type InterpreterOutcome =
  | Omit<Extract<SandboxOutcome, { status: 'ok' }>, 'calls'>
  | Omit<Extract<SandboxOutcome, { status: 'error' }>, 'calls'>;

export interface InterpreterHooks {
  /** Called with the run's tick count about every 256 ticks (the worker-thread runtime reports it). */
  onTicks?: (ticks: number) => void;
}

/**
 * One run in a fresh interpreter on the current thread. Every limit is enforced here, but the
 * interpreter runs synchronously between broker calls: a single native call is not interrupted, so
 * on a shared thread a run can hold it for up to one such call (see `sandbox-prelude.ts`). The Node
 * worker-thread runtime runs this function on its own thread and terminates that thread at the
 * deadline.
 */
export async function runInterpreter(
  input: Omit<SandboxRun, 'owner'>,
  hooks: InterpreterHooks = {},
): Promise<InterpreterOutcome> {
  const { limits, broker } = input;
  const started = Date.now();
  const logs: LogLine[] = [];
  let logBytes = 0;
  let logsTruncated = false;
  let calls = 0;
  let ticks = 0;
  let reported = 0;
  const usage = () => ({ calls, wallMs: Date.now() - started, cpuTicks: ticks, logBytes, logsTruncated });
  const fail = (error: BrokerStop): InterpreterOutcome => ({ status: 'error', error, usage: usage(), logs });
  if (input.signal.aborted) return fail(CANCELLED);
  const stripped = stripTypes(input.source);
  if (!stripped.ok) {
    return fail({ code: 'syntax_error', message: stripped.message, remediation: 'Fix the syntax and run it again.' });
  }

  // The run's own signal: aborted by the caller's cancellation, the deadline or any stop, so every
  // broker call in flight is aborted with the run.
  const controller = new AbortController();
  let stop: BrokerStop | undefined;
  // Set once the code's own part of the run is over (its promise settled, or the run stopped): from
  // then on the host reads the result or the error, which may run getters or `toJSON` of the code,
  // and any call they try is refused before any work.
  let closed = false;
  let wakeUp: (() => void) | undefined;
  const wake = () => {
    const resume = wakeUp;
    wakeUp = undefined;
    resume?.();
  };
  const halt = (reason: BrokerStop) => {
    if (!stop) {
      stop = reason;
      closed = true;
      controller.abort();
    }
    wake();
  };
  const onAbort = () => halt(CANCELLED);
  input.signal.addEventListener('abort', onAbort, { once: true });
  const deadline = started + limits.timeoutMs;
  const timer = setTimeout(() => halt(TIMEOUT), limits.timeoutMs);
  /** Adds ticks; true once the run must stop (budget spent, deadline passed or any other stop). */
  const spend = (count: number) => {
    ticks += count;
    if (hooks.onTicks && ticks - reported >= 256) {
      reported = ticks;
      hooks.onTicks(ticks);
    }
    if (ticks > limits.cpuTicks) halt(CPU_LIMIT);
    else if (!stop && Date.now() > deadline) halt(TIMEOUT);
    return stop !== undefined;
  };

  const module = await freshQuickJS();
  const runtime = module.newRuntime();
  runtime.setMemoryLimit(limits.memoryBytes);
  runtime.setMaxStackSize(limits.stackBytes);
  runtime.setInterruptHandler(() => spend(1));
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
  const settle = async (main: QuickJSHandle): Promise<InterpreterOutcome> => {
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
        closed = true;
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
        // A string longer than the byte cap in characters is over it in UTF-8 too: refused unread.
        const result = boundedString(ctx, serialized.value, limits.maxOutputBytes);
        serialized.value.dispose();
        if (stop) return fail(stop);
        if (result === undefined || utf8Length(result) > limits.maxOutputBytes) {
          return fail({
            code: 'output_too_large',
            message: `The returned value is larger than ${limits.maxOutputBytes} bytes of JSON`,
            remediation: 'Return a smaller summary: aggregate, count or pick the fields you need.',
          });
        }
        return { status: 'ok', result, usage: usage(), logs };
      }
      if (state.type === 'rejected') {
        closed = true;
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
      // After the run ended (or while the host reads its result or error), nothing is dispatched or
      // counted: the promise is never settled and the instance is discarded.
      if (stop || closed) return deferred.handle;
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
      const refuse = (code: string, message: string) => {
        settled.push({ deferred, answer: { ok: false, error: { code, message, retryable: false } } });
        wake();
        return deferred.handle;
      };
      // The prelude caps the JSON text; the host checks the length again before it copies anything.
      const serverName = boundedString(ctx, server, 256);
      const toolName = boundedString(ctx, tool, 256);
      const argsText = boundedString(ctx, args, MAX_CALL_ARGUMENT_CHARS);
      const optionsText = boundedString(ctx, options, MAX_CALL_ARGUMENT_CHARS);
      if (
        (args !== undefined && ctx.typeof(args) === 'string' && argsText === undefined) ||
        (options !== undefined && ctx.typeof(options) === 'string' && optionsText === undefined)
      ) {
        return refuse(
          'arguments_too_large',
          `The arguments of a tool call are larger than ${MAX_CALL_ARGUMENT_CHARS} characters of JSON`,
        );
      }
      let parsedArgs: unknown;
      let parsedOptions: unknown;
      try {
        parsedArgs = argsText === undefined ? undefined : JSON.parse(argsText);
        parsedOptions = optionsText === undefined ? undefined : JSON.parse(optionsText);
      } catch {
        parsedArgs = undefined;
      }
      if (serverName === undefined || toolName === undefined || parsedArgs === undefined) {
        return refuse('invalid_arguments', 'A tool call needs a server name, a tool name and JSON arguments');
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
      const name = (boundedString(ctx, level, 16) ?? 'log') as LogLine['level'];
      const room = limits.maxLogBytes - logBytes - LOG_LINE_OVERHEAD;
      const line = ctx.typeof(text) === 'string' ? boundedString(ctx, text, Math.max(0, room)) : '';
      const bytes = line === undefined ? Number.POSITIVE_INFINITY : utf8Length(line) + LOG_LINE_OVERHEAD;
      if (logBytes + bytes > limits.maxLogBytes) {
        logsTruncated = true;
        return;
      }
      logBytes += bytes;
      logs.push({ level: LOG_LEVELS.has(name) ? name : 'log', text: line ?? '' });
    });
    const chargeFn = ctx.newFunction('charge', (count) => {
      const units = count !== undefined && ctx.typeof(count) === 'number' ? ctx.getNumber(count) : 0;
      return spend(Number.isFinite(units) && units > 0 ? Math.ceil(units) : 0) ? ctx.true : ctx.false;
    });
    ctx.setProp(bridge, 'call', callFn);
    ctx.setProp(bridge, 'log', logFn);
    ctx.setProp(bridge, 'charge', chargeFn);
    ctx.setProp(ctx.global, '__akHost', bridge);
    callFn.dispose();
    logFn.dispose();
    chargeFn.dispose();
    bridge.dispose();
    const prelude = ctx.evalCode(PRELUDE, 'prelude.js');
    if (prelude.error) {
      prelude.error.dispose();
      throw new Error('The Code Mode prelude failed');
    }
    prelude.value.dispose();

    const evaluated = ctx.evalCode(`(async () => {\n${stripped.code}\n})()`, 'code.js');
    if (evaluated.error) {
      closed = true;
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
    closed = true;
    if (stop) return fail(stop);
    if (error instanceof RangeError || error instanceof WebAssembly.RuntimeError) return fail(INTERPRETER_FAILED);
    throw error;
  } finally {
    closed = true;
    clearTimeout(timer);
    input.signal.removeEventListener('abort', onAbort);
    controller.abort();
    // Teardown frees the interpreter. Its WebAssembly instance (the linear memory) is unreachable
    // once this function returns; the engine reclaims it at its next collection, or at once when the
    // worker-thread runtime ends the thread.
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

/** A refused run: nothing ran and no call was made. */
export function refusedOutcome(stop: BrokerStop): SandboxOutcome {
  return {
    status: 'error',
    error: stop,
    usage: { calls: 0, wallMs: 0, cpuTicks: 0, logBytes: 0, logsTruncated: false },
    logs: [],
    calls: [],
  };
}

async function runInline(input: SandboxRun): Promise<SandboxOutcome> {
  const admitted = await inlineAdmission.admit(input.owner, input.signal);
  if (!admitted.ok) return refusedOutcome(admitted.stop);
  try {
    const recorder = recordingBroker(input.broker);
    const outcome = await runInterpreter({ ...input, broker: recorder.broker });
    const calls = await recorder.reports(outcome.status === 'error' ? SETTLE_GRACE_MS : 0);
    return { ...outcome, calls };
  } finally {
    admitted.release();
  }
}

/**
 * The JavaScript and TypeScript runtime: QuickJS in WebAssembly on the request's own thread, at most
 * {@link MAX_CONCURRENT_RUNS} at once per isolate or process. The Node gateway replaces it with the
 * worker-thread runtime (`node/thread-runtime.ts`) through `provideCodeRuntime`.
 */
export const quickJsRuntime: CodeRuntime = { language: 'typescript', id: 'quickjs-inline', run: runInline };
