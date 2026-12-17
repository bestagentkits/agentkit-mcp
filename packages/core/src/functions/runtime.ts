/**
 * The execution contract of reusable functions (ADR 0043). The gateway stores, versions, types and
 * governs a function; a {@link FunctionRuntime} only evaluates its source. A runtime receives the
 * source, the validated input and a {@link FunctionBroker}, and nothing else: no network, no
 * environment, no credential, no clock beyond its own deadline. Every tool call the code makes goes
 * through the broker, which the gateway implements over the one governed call path (`invokeTool`),
 * so a nested call gets exactly the policy, approval, audit and revocation checks of a direct call.
 *
 * Source convention, whatever the runtime: the source declares `async function main(input, tools)`
 * (in TypeScript, with any type annotations). The runtime calls `main` once with the input object
 * and a `tools` object whose only member is `call(server, tool, args)`, which resolves to a
 * {@link BrokerResult} and never throws for a refused or failed call. `main`'s resolved value is the
 * function's output, checked by the gateway against the version's output schema.
 */

import type { RunOwner } from '../codemode/run-admission.js';
import { codeModeFunctionRuntime } from './quickjs-runtime.js';

export const FUNCTION_LANGUAGES = ['javascript', 'typescript'] as const;
export type FunctionLanguage = (typeof FUNCTION_LANGUAGES)[number];

/** One tool call a function's code asks the broker to make. */
export interface BrokerCall {
  server: string;
  tool: string;
  arguments: Record<string, unknown>;
}

/** The structured error a refused or failed nested call answers, as every gateway error carries it. */
export interface BrokerError {
  code: string;
  message: string;
  retryable: boolean;
  remediation?: string;
  /** Set when the call is held for a person's approval. */
  approvalId?: string;
  approvalUrl?: string;
}

/** What `tools.call` resolves to: the tool's answer, or a structured error. Never a thrown error. */
export type BrokerResult =
  | { ok: true; structuredContent?: unknown; content?: unknown[] }
  | { ok: false; error: BrokerError; content?: unknown[] };

/** The gateway side of a run: the only way a function's code reaches anything outside itself. */
export interface FunctionBroker {
  callTool(call: BrokerCall): Promise<BrokerResult>;
}

export interface FunctionRunRequest {
  language: FunctionLanguage;
  source: string;
  /** The input, already validated against the version's input schema; plain JSON. */
  input: Record<string, unknown>;
  broker: FunctionBroker;
  /** Aborted on the caller's cancellation or the run's deadline; the runtime stops evaluating then. */
  signal: AbortSignal;
  /** Whose run this is: the sandbox admits at most the owner's share of runs at once. */
  owner?: RunOwner;
  limits: {
    /** Wall-clock budget of the whole run, nested calls included. */
    timeoutMs: number;
    /** Largest serialized output the runtime may hand back. */
    maxOutputBytes: number;
  };
}

/** Why a run ended without an output. Messages from the code itself are the code's own text. */
export type FunctionRunFailure =
  | 'function_error'
  | 'timeout'
  | 'cancelled'
  | 'output_too_large'
  | 'resource_exhausted'
  | 'runtime_unavailable'
  /** The instance, or this owner, already runs as many sandboxed runs as it may; retryable, nothing ran. */
  | 'runtime_busy'
  | 'language_unsupported';

export type FunctionRunResult =
  | { ok: true; output: unknown }
  | { ok: false; code: FunctionRunFailure; message: string; remediation?: string };

/** A sandbox that evaluates function source (the Code Mode QuickJS-WASM sandbox, ADR 0042). */
export interface FunctionRuntime {
  /** Short identifier recorded with each run (`codemode-quickjs`, `unavailable`, ...). */
  readonly id: string;
  readonly languages: readonly FunctionLanguage[];
  run(request: FunctionRunRequest): Promise<FunctionRunResult>;
}

/**
 * The runtime used until a sandbox is wired: it refuses every run, so with the feature flag on and
 * no sandbox, functions can be saved, versioned, reviewed and diffed, but never executed.
 */
export const UNAVAILABLE_FUNCTION_RUNTIME: FunctionRuntime = Object.freeze({
  id: 'unavailable',
  languages: [],
  async run(): Promise<FunctionRunResult> {
    return {
      ok: false,
      code: 'runtime_unavailable',
      message: 'This gateway has no sandbox to run functions yet',
    };
  },
});

/**
 * The runtime functions run on when the deployment did not inject one through
 * `GatewayModuleOptions.functionRuntime`: the Code Mode QuickJS-WASM sandbox (ADR 0042), adapted to
 * the function calling convention in `quickjs-runtime.ts`. The sandbox is a library, so functions
 * run whenever `GATEWAY_FUNCTIONS_ENABLED` is on, whatever `GATEWAY_CODE_MODE_ENABLED` says; that
 * flag gates only the `mcp_run_code` tool. {@link UNAVAILABLE_FUNCTION_RUNTIME} stays for a host
 * that injects it to turn execution off.
 */
export function defaultFunctionRuntime(): FunctionRuntime {
  return DEFAULT_RUNTIME;
}

const DEFAULT_RUNTIME = codeModeFunctionRuntime();
