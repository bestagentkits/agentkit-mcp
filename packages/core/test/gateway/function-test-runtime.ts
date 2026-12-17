import { stripTypeScriptTypes } from 'node:module';
import { runInNewContext } from 'node:vm';
import type { FunctionRunRequest, FunctionRunResult, FunctionRuntime } from '../../src/functions/runtime.js';

/**
 * An in-process function runtime for tests only: it evaluates the source in a fresh `node:vm`
 * context (TypeScript types stripped first) whose only globals are the ones the language defines,
 * then calls `main(input, tools)` with a `tools.call` bound to the gateway's broker. `node:vm` is not a
 * security boundary; production runs on the Code Mode sandbox (ADR 0042) behind the same interface.
 */
export interface TestRuntimeOptions {
  onRun?: (request: FunctionRunRequest) => void;
  /** Runs before the code's `index`-th tool call (from 0) reaches the broker: revocation between steps. */
  beforeCall?: (index: number) => Promise<void> | void;
}

export function testFunctionRuntime(options: TestRuntimeOptions = {}): FunctionRuntime {
  return {
    id: 'test-vm',
    languages: ['javascript', 'typescript'],
    async run(request): Promise<FunctionRunResult> {
      options.onRun?.(request);
      let main: unknown;
      try {
        const code = request.language === 'typescript' ? stripTypeScriptTypes(request.source) : request.source;
        main = runInNewContext(`${code}\n;typeof main === 'function' ? main : undefined`, {}, { timeout: 1000 });
      } catch (error) {
        return { ok: false, code: 'function_error', message: (error as Error).message };
      }
      if (typeof main !== 'function') return { ok: false, code: 'function_error', message: 'main is not a function' };
      let index = 0;
      const tools = {
        call: async (server: string, tool: string, args: Record<string, unknown>) => {
          await options.beforeCall?.(index++);
          return request.broker.callTool({ server, tool, arguments: args });
        },
      };
      const aborted = new Promise<never>((_, reject) => {
        if (request.signal.aborted) reject(new Error('aborted'));
        request.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
      try {
        const output = await Promise.race([
          (main as (i: unknown, t: unknown) => unknown)(request.input, tools),
          aborted,
        ]);
        return { ok: true, output };
      } catch (error) {
        if (request.signal.aborted) return { ok: false, code: 'timeout', message: 'The function ran out of time' };
        return { ok: false, code: 'function_error', message: String((error as Error)?.message ?? error) };
      }
    },
  };
}
