/**
 * The contract between a Code Mode runtime and the gateway (ADR 0042). A runtime runs untrusted
 * code that can reach the outside only through a {@link Broker}; it never sees a credential, the
 * network, the host's globals or another run. QuickJS is the only runtime today; another language
 * (Python, deferred until there is demand) implements the same {@link CodeRuntime}.
 */

/** Resource ceilings of one run. Every one is enforced by the runtime, not by the code it runs. */
export interface SandboxLimits {
  /** Wall-clock deadline of the whole run, broker calls included, in milliseconds. */
  timeoutMs: number;
  /**
   * Interpreter work, in interrupt ticks (QuickJS checks its interrupt handler about every 10,000
   * bytecode operations). Counted, not timed, so it holds on Cloudflare Workers too, where the clock
   * does not advance while code runs.
   */
  cpuTicks: number;
  /** Heap of the run's interpreter, in bytes. */
  memoryBytes: number;
  /** Native stack of the interpreter, in bytes (bounds recursion). */
  stackBytes: number;
  /** The returned value, serialized as JSON, in UTF-8 bytes. */
  maxOutputBytes: number;
  /** Everything the code logs through `console`, in UTF-8 bytes; the rest is dropped and flagged. */
  maxLogBytes: number;
  /** Broker calls the run may start in total. */
  maxCalls: number;
  /** Broker calls in flight at once; more wait in a queue, in order. */
  maxInFlight: number;
  /** Bytes of broker results the run may receive in total. */
  maxInboundBytes: number;
}

/** One SDK call the code made: `tools.<server>.<tool>(args, options)` or `call(server, tool, args, options)`. */
export interface BrokerRequest {
  /** 0-based, in the order the code made the calls. */
  index: number;
  server: string;
  tool: string;
  arguments: unknown;
  options: unknown;
}

/** An error the code sees as a thrown `ToolError` with these fields; it may catch it. */
export interface BrokerError {
  code: string;
  message: string;
  remediation?: string;
  retryable?: boolean;
  /** The upstream's own error answer, when the tool itself answered with an error. */
  result?: unknown;
}

/** Why a broker call ends the whole run instead of answering the code. */
export interface BrokerStop {
  code: string;
  message: string;
  remediation?: string;
  /** Machine-readable facts for the caller (an approval id and URL), never a submitted value. */
  details?: Record<string, unknown>;
}

export type BrokerAnswer = { ok: true; value: unknown } | { ok: false; error: BrokerError } | { stop: BrokerStop };

/**
 * Checks and performs one SDK call. Each call is its own governed gateway call; the broker never
 * throws (a failure is an answer) and stops sending once `signal` aborts.
 */
export interface Broker {
  call(request: BrokerRequest, signal: AbortSignal): Promise<BrokerAnswer>;
}

export interface LogLine {
  level: 'log' | 'info' | 'warn' | 'error' | 'debug';
  text: string;
}

export interface SandboxUsage {
  calls: number;
  wallMs: number;
  cpuTicks: number;
  logBytes: number;
  logsTruncated: boolean;
}

export type SandboxOutcome =
  | { status: 'ok'; result: string; usage: SandboxUsage; logs: LogLine[] }
  | { status: 'error'; error: BrokerStop; usage: SandboxUsage; logs: LogLine[] };

export interface SandboxRun {
  /** JavaScript or TypeScript; TypeScript type syntax is removed before the run. */
  source: string;
  limits: SandboxLimits;
  broker: Broker;
  /** The caller's cancellation: aborting it ends the run and every broker call in flight. */
  signal: AbortSignal;
}

export interface CodeRuntime {
  readonly language: 'typescript';
  run(input: SandboxRun): Promise<SandboxOutcome>;
}
