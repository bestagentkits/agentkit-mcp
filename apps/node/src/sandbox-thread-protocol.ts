import type { BrokerAnswer, BrokerRequest, InterpreterOutcome, SandboxLimits } from '@agentkit-mcp/core/codemode-host';

/**
 * Messages between the gateway thread and a sandbox thread (`thread-runtime.ts`,
 * `thread-entry.ts`). Everything crosses as structured-clone data: the run's source and limits in,
 * broker calls out and their answers back in, and the outcome out. The sandbox thread holds no
 * credential, database or network handle; its only way out is a `call` message the gateway thread
 * answers through the run's broker.
 */

export interface ThreadData {
  /** The compiled QuickJS module, shared with the thread so it is never compiled again. */
  wasm: WebAssembly.Module;
}

export type ToThread =
  | { type: 'run'; source: string; limits: SandboxLimits }
  | { type: 'answer'; id: number; answer: BrokerAnswer }
  | { type: 'abort' };

export type FromThread =
  | { type: 'call'; id: number; request: BrokerRequest }
  | { type: 'ticks'; ticks: number }
  | { type: 'done'; outcome: InterpreterOutcome };
