import { readFile } from 'node:fs/promises';
import { createRequire as moduleRequire } from 'node:module';
import { availableParallelism } from 'node:os';
import { Worker } from 'node:worker_threads';
import type {
  BrokerAnswer,
  BrokerStop,
  CodeRuntime,
  SandboxOutcome,
  SandboxRun,
} from '@agentkit-mcp/core/codemode-host';
import {
  CANCELLED,
  createRunAdmission,
  INTERPRETER_FAILED,
  type InterpreterOutcome,
  MEMORY_LIMIT,
  providedQuickJSWasm,
  recordingBroker,
  refusedOutcome,
  SETTLE_GRACE_MS,
  TIMEOUT,
} from '@agentkit-mcp/core/codemode-host';
import type { FromThread, ThreadData, ToThread } from './sandbox-thread-protocol.js';

/**
 * The Node runtime of Code Mode and functions (ADR 0042, ADR 0043): each run executes on a worker
 * thread of its own, so the interpreter never runs on the gateway's event loop. The gateway thread
 * keeps the run's deadline and terminates the thread when it passes (or shortly after a
 * cancellation the thread does not answer), whatever the interpreter is doing, including one long
 * native call the interpreter cannot interrupt. Terminating the thread also frees the run's
 * WebAssembly memory at once instead of at the next collection.
 *
 * Broker calls cross as messages: the thread sends the call, the gateway thread makes it through the
 * run's broker (the governed `invokeTool` path) and sends the answer back. One spare thread is kept
 * started so a run does not wait for a thread to boot; every thread serves exactly one run.
 */

export interface ThreadRuntimeOptions {
  /** The sandbox thread script: `thread-entry.ts` bundled to JavaScript. */
  entry: URL;
  /** Runs (threads) at once. Default: the machine's parallelism, between 2 and 8. */
  threads?: number;
  /** How long a run waits for a free thread before it is refused as `runtime_busy`. */
  queueMs?: number;
  /** Time a thread gets past the deadline, or after a cancellation, to stop on its own. */
  graceMs?: number;
}

export const THREAD_RUNTIME_ID = 'quickjs-threads';
const DEFAULT_GRACE_MS = 250;

/** V8 heap of a sandbox thread; the interpreter's own heap is WebAssembly memory outside it. */
const THREAD_RESOURCE_LIMITS = { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 };

async function packagedQuickJSWasm(): Promise<WebAssembly.Module> {
  const path = moduleRequire(import.meta.url).resolve('@jitl/quickjs-ng-wasmfile-release-sync/wasm');
  return WebAssembly.compile(await readFile(path));
}

export function createThreadCodeRuntime(options: ThreadRuntimeOptions): CodeRuntime & { close(): Promise<void> } {
  const threads = Math.max(1, Math.floor(options.threads ?? Math.min(8, Math.max(2, availableParallelism()))));
  const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
  const admission = createRunAdmission({
    maxRuns: threads,
    queueMs: options.queueMs ?? 1_000,
    maxQueued: threads * 2,
    keptForRequests: 1,
  });
  let wasm: Promise<WebAssembly.Module> | undefined;
  let spare: Worker | undefined;
  let closed = false;
  const live = new Set<Worker>();

  const compiled = () => {
    wasm ??= providedQuickJSWasm()
      .then((provided) => provided ?? packagedQuickJSWasm())
      .catch((error: unknown) => {
        wasm = undefined;
        throw error;
      });
    return wasm;
  };
  const spawn = async (): Promise<Worker> => {
    const data: ThreadData = { wasm: await compiled() };
    const worker = new Worker(options.entry, { workerData: data, resourceLimits: THREAD_RESOURCE_LIMITS });
    // An unused thread or one that failed on its own is never reused.
    worker.once('exit', () => {
      live.delete(worker);
      if (spare === worker) spare = undefined;
    });
    worker.on('error', () => undefined);
    live.add(worker);
    return worker;
  };
  const replenish = () => {
    if (closed || spare) return;
    spawn().then(
      (worker) => {
        if (closed || spare) {
          void worker.terminate();
          return;
        }
        worker.unref();
        spare = worker;
      },
      () => undefined,
    );
  };
  const take = async (): Promise<Worker> => {
    const ready = spare;
    spare = undefined;
    const worker = ready ?? (await spawn());
    worker.ref();
    replenish();
    return worker;
  };

  const runOn = (worker: Worker, input: SandboxRun): Promise<SandboxOutcome> =>
    new Promise<SandboxOutcome>((resolve) => {
      const started = Date.now();
      const recorder = recordingBroker(input.broker);
      const calls = new AbortController();
      let highestCall = 0;
      let ticks = 0;
      let finished = false;
      let abortTimer: ReturnType<typeof setTimeout> | undefined;
      const send = (message: ToThread) => {
        if (finished) return;
        try {
          worker.postMessage(message);
        } catch {
          finish(hardStop(INTERPRETER_FAILED));
        }
      };
      const hardStop = (stop: BrokerStop): InterpreterOutcome => ({
        status: 'error',
        error: stop,
        usage: { calls: highestCall, wallMs: Date.now() - started, cpuTicks: ticks, logBytes: 0, logsTruncated: false },
        logs: [],
      });
      const finish = (outcome: InterpreterOutcome) => {
        if (finished) return;
        finished = true;
        clearTimeout(deadline);
        clearTimeout(abortTimer);
        input.signal.removeEventListener('abort', onAbort);
        worker.off('message', onMessage);
        worker.off('error', onError);
        worker.off('exit', onExit);
        calls.abort();
        void worker.terminate();
        void recorder
          .reports(outcome.status === 'error' ? SETTLE_GRACE_MS : 0)
          .then((reports) => resolve({ ...outcome, calls: reports }));
      };
      const onMessage = (message: FromThread) => {
        if (message.type === 'ticks') {
          ticks = message.ticks;
        } else if (message.type === 'done') {
          finish(message.outcome);
        } else if (message.type === 'call') {
          highestCall = Math.max(highestCall, message.request.index + 1);
          recorder.broker
            .call(message.request, calls.signal)
            .catch(
              (): BrokerAnswer => ({
                ok: false,
                error: {
                  code: 'internal_error',
                  message: 'The gateway could not complete this call',
                  retryable: false,
                },
              }),
            )
            .then((answer) => send({ type: 'answer', id: message.id, answer }));
        }
      };
      const onError = (error: unknown) => {
        const code = (error as { code?: unknown } | null)?.code;
        finish(hardStop(code === 'ERR_WORKER_OUT_OF_MEMORY' ? MEMORY_LIMIT : INTERPRETER_FAILED));
      };
      const onExit = () => finish(hardStop(closed ? CANCELLED : INTERPRETER_FAILED));
      const onAbort = () => {
        send({ type: 'abort' });
        abortTimer = setTimeout(() => finish(hardStop(CANCELLED)), graceMs);
      };
      // The interpreter enforces the deadline itself; this is the bound when it cannot (one native
      // call that does not return), and it does not depend on anything the thread does.
      const deadline = setTimeout(() => finish(hardStop(TIMEOUT)), input.limits.timeoutMs + graceMs);
      worker.on('message', onMessage);
      worker.on('error', onError);
      worker.on('exit', onExit);
      input.signal.addEventListener('abort', onAbort, { once: true });
      if (input.signal.aborted) {
        finish(hardStop(CANCELLED));
        return;
      }
      send({ type: 'run', source: input.source, limits: input.limits });
    });

  return {
    language: 'typescript',
    id: THREAD_RUNTIME_ID,
    async run(input) {
      if (closed) return refusedOutcome(CANCELLED);
      const admitted = await admission.admit(input.owner, input.signal);
      if (!admitted.ok) return refusedOutcome(admitted.stop);
      try {
        let worker: Worker;
        try {
          worker = await take();
        } catch {
          return refusedOutcome(INTERPRETER_FAILED);
        }
        return await runOn(worker, input);
      } finally {
        admitted.release();
      }
    },
    async close() {
      closed = true;
      const all = [...live];
      spare = undefined;
      await Promise.all(all.map((worker) => worker.terminate()));
    },
  };
}
