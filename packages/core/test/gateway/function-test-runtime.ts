import { defaultFunctionRuntime, type FunctionRunRequest, type FunctionRuntime } from '../../src/functions/runtime.js';

/**
 * The production function runtime (the Code Mode QuickJS sandbox) with test hooks around its
 * broker: the code runs in the real sandbox, and a test can act between two of its tool calls, such
 * as revoking a right, before the next call reaches the gateway. Nothing in `src/` imports this.
 */
export interface TestRuntimeOptions {
  onRun?: (request: FunctionRunRequest) => void;
  /** Runs before the code's `index`-th tool call (from 0) reaches the broker: revocation between steps. */
  beforeCall?: (index: number) => Promise<void> | void;
}

export function testFunctionRuntime(options: TestRuntimeOptions = {}): FunctionRuntime {
  const inner = defaultFunctionRuntime();
  return {
    id: inner.id,
    languages: inner.languages,
    run(request) {
      options.onRun?.(request);
      let index = 0;
      const broker = {
        callTool: async (call: Parameters<FunctionRunRequest['broker']['callTool']>[0]) => {
          await options.beforeCall?.(index++);
          return request.broker.callTool(call);
        },
      };
      return inner.run({ ...request, broker });
    },
  };
}
