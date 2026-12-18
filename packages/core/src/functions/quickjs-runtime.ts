import { codeRuntime } from '../codemode/runtime-provider.js';
import type { Broker, BrokerAnswer, BrokerStop, CodeRuntime, SandboxLimits } from '../codemode/sandbox-model.js';
import type {
  BrokerResult,
  FunctionRunFailure,
  FunctionRunRequest,
  FunctionRunResult,
  FunctionRuntime,
} from './runtime.js';

/**
 * Functions on the Code Mode sandbox (ADR 0042, ADR 0043): each run is one Code Mode QuickJS-WASM
 * run, a fresh interpreter instance with its own heap, no host globals and no way out but the
 * broker. The adapter adds only the function calling convention: the source (TypeScript types
 * stripped by the Code Mode transpiler) is followed by a fixed epilogue that calls
 * `main(input, tools)` and returns its value, and `tools.call(server, tool, args)` maps onto the
 * functions broker ({@link FunctionRunRequest.broker}), which enforces the declared tools, the call
 * cap, the D1 budget, revocation and the governed `invokeTool` path. The broker answers a
 * {@link BrokerResult}, handed to the code as the call's value, so a refused or failed call never
 * throws inside the code.
 *
 * The sandbox is a library: it runs functions whenever `GATEWAY_FUNCTIONS_ENABLED` is on, whatever
 * `GATEWAY_CODE_MODE_ENABLED` says (that flag gates only the `mcp_run_code` tool). Function runs
 * share the sandbox's admission with Code Mode runs (the instance's capacity and each owner's share,
 * `run-admission.ts`), so a run past either is refused as `runtime_busy` (retryable) before anything
 * of it runs. Runs execute where the host put them (`provideCodeRuntime`): on a worker thread of
 * their own on Node, on the request's thread on Workers.
 */

export const FUNCTION_RUNTIME_ID = 'codemode-quickjs';

/**
 * Sandbox calls a function run may start. Well above `FUNCTION_LIMITS.maxToolCalls` (pinned in a
 * test; not imported, since `model.ts` imports `runtime.ts`), so the version's own `maxToolCalls` is
 * always refused by the functions broker first (`call_limit`, an answer the code may handle); this
 * only ends a run that keeps calling after being refused.
 */
export const SANDBOX_MAX_CALLS = 100;

/** The sandbox limits of a function run; interpreter limits are Code Mode's own. */
export function functionSandboxLimits(limits: FunctionRunRequest['limits']): SandboxLimits {
  return {
    timeoutMs: limits.timeoutMs,
    // About three seconds of interpreter work, counted in interrupt ticks (as for `mcp_run_code`).
    cpuTicks: 8_000,
    memoryBytes: 32 * 1024 * 1024,
    stackBytes: 256 * 1024,
    maxOutputBytes: limits.maxOutputBytes,
    // A function's logs are not returned to the caller; a small cap keeps a chatty function cheap.
    maxLogBytes: 4 * 1024,
    maxCalls: SANDBOX_MAX_CALLS,
    // Nested calls are serialized by the functions broker; up to four wait in flight at once.
    maxInFlight: 4,
    maxInboundBytes: 8 * 1024 * 1024,
  };
}

/**
 * Called after the source, inside the sandbox's async wrapper. `main` may be a function declaration
 * or a `const`/`let` binding; `__akFnTools.call` turns any thrown `ToolError` (a call the sandbox
 * itself refused, such as arguments that are not JSON) into the same `{ok: false, error}` answer.
 */
function epilogue(input: Record<string, unknown>): string {
  const literal = JSON.stringify(JSON.stringify(input));
  return `
;return await (async (__akMain) => {
  if (typeof __akMain !== 'function') throw new TypeError('The source must declare async function main(input, tools)');
  const __akFnTools = Object.freeze({
    call: async (server, tool, args) => {
      try {
        return await call(server, tool, args === undefined ? {} : args);
      } catch (error) {
        if (error instanceof ToolError) {
          return { ok: false, error: { code: error.code, message: error.message, retryable: error.retryable } };
        }
        throw error;
      }
    },
  });
  return await __akMain(JSON.parse(${literal}), __akFnTools);
})(typeof main === 'function' ? main : undefined);
`;
}

/** The sandbox broker over the functions broker: every answer is the {@link BrokerResult} itself. */
function sandboxBroker(request: FunctionRunRequest): Broker {
  return {
    async call(call, signal): Promise<BrokerAnswer> {
      if (signal.aborted) return { stop: { code: 'cancelled', message: 'The run was cancelled' } };
      const args =
        call.arguments !== null && typeof call.arguments === 'object' && !Array.isArray(call.arguments)
          ? (call.arguments as Record<string, unknown>)
          : {};
      let result: BrokerResult;
      try {
        result = await request.broker.callTool({ server: call.server, tool: call.tool, arguments: args });
      } catch {
        result = {
          ok: false,
          error: { code: 'internal_error', message: 'The gateway could not complete this call', retryable: false },
        };
      }
      return { ok: true, value: result };
    },
  };
}

const FAILURES: Record<string, FunctionRunFailure> = {
  cancelled: 'cancelled',
  timeout: 'timeout',
  output_too_large: 'output_too_large',
  cpu_limit: 'resource_exhausted',
  memory_limit: 'resource_exhausted',
  inbound_limit: 'resource_exhausted',
  call_limit: 'resource_exhausted',
  runtime_busy: 'runtime_busy',
};

/** The function run failure a sandbox stop maps to; the code's own errors are `function_error`. */
function failureOf(stop: BrokerStop): Extract<FunctionRunResult, { ok: false }> {
  const code = FAILURES[stop.code] ?? 'function_error';
  if (code === 'runtime_busy') {
    return {
      ok: false,
      code,
      message: stop.message,
      remediation: 'Call the function again shortly; nothing was run.',
    };
  }
  return {
    ok: false,
    code,
    message: stop.message,
    ...(stop.remediation === undefined ? {} : { remediation: stop.remediation }),
  };
}

/** A function runtime over a Code Mode sandbox; the default is the one the host provided. */
export function codeModeFunctionRuntime(sandbox?: CodeRuntime): FunctionRuntime {
  return Object.freeze({
    id: FUNCTION_RUNTIME_ID,
    languages: Object.freeze(['javascript', 'typescript'] as const),
    async run(request: FunctionRunRequest): Promise<FunctionRunResult> {
      if (request.signal.aborted) return { ok: false, code: 'cancelled', message: 'The run was cancelled' };
      const outcome = await (sandbox ?? codeRuntime()).run({
        source: `${request.source}\n${epilogue(request.input)}`,
        limits: functionSandboxLimits(request.limits),
        broker: sandboxBroker(request),
        signal: request.signal,
        ...(request.owner === undefined ? {} : { owner: request.owner }),
      });
      if (outcome.status === 'error') return failureOf(outcome.error);
      try {
        return { ok: true, output: JSON.parse(outcome.result) as unknown };
      } catch {
        return { ok: false, code: 'function_error', message: 'The function returned a value that is not JSON' };
      }
    },
  });
}
