import { parentPort, workerData } from 'node:worker_threads';
import type { Broker, BrokerAnswer } from '@agentkit-mcp/core/codemode-host';
import {
  INTERPRETER_FAILED,
  type InterpreterOutcome,
  provideQuickJSWasm,
  runInterpreter,
} from '@agentkit-mcp/core/codemode-host';
import type { FromThread, ThreadData, ToThread } from './sandbox-thread-protocol.js';

/**
 * A sandbox thread (ADR 0042): runs exactly one Code Mode or function run in a fresh QuickJS
 * instance and reports its outcome; the gateway thread then terminates it, which frees the
 * instance's WebAssembly memory at once. The gateway thread also terminates it at the run's deadline
 * whatever the interpreter is doing, so a long native call can never hold the gateway's event loop.
 */

const port = parentPort;
if (!port) throw new Error('The sandbox thread entry runs only as a worker thread');
const data = workerData as ThreadData | undefined;
if (data?.wasm) {
  const wasm = data.wasm;
  provideQuickJSWasm(async () => wasm);
}

const controller = new AbortController();
const waiting = new Map<number, (answer: BrokerAnswer) => void>();
let nextId = 0;
let started = false;
const send = (message: FromThread) => port.postMessage(message);

const broker: Broker = {
  call(request) {
    const id = nextId;
    nextId += 1;
    return new Promise<BrokerAnswer>((resolve) => {
      waiting.set(id, resolve);
      send({ type: 'call', id, request });
    });
  },
};

port.on('message', (message: ToThread) => {
  if (message.type === 'answer') {
    const resolve = waiting.get(message.id);
    waiting.delete(message.id);
    resolve?.(message.answer);
  } else if (message.type === 'abort') {
    controller.abort();
  } else if (message.type === 'run' && !started) {
    started = true;
    void runInterpreter(
      { source: message.source, limits: message.limits, broker, signal: controller.signal },
      { onTicks: (ticks) => send({ type: 'ticks', ticks }) },
    )
      .catch(
        (): InterpreterOutcome => ({
          status: 'error',
          error: INTERPRETER_FAILED,
          usage: { calls: 0, wallMs: 0, cpuTicks: 0, logBytes: 0, logsTruncated: false },
          logs: [],
        }),
      )
      .then((outcome) => send({ type: 'done', outcome }));
  }
});
