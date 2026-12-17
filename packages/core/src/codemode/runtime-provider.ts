import { quickJsRuntime } from './quickjs-sandbox.js';
import type { CodeRuntime } from './sandbox-model.js';

let selected: CodeRuntime = quickJsRuntime;

/**
 * Where Code Mode and function runs execute (ADR 0042). By default the interpreter runs on the
 * request's own thread, which is all Cloudflare Workers offers. The Node entry point provides the
 * worker-thread runtime (`@agentkit-mcp/core/codemode-node`), which runs each run on a thread of its
 * own and terminates it at the deadline, so a run can never block the gateway's event loop. Called
 * once by a host entry point before it serves requests.
 */
export function provideCodeRuntime(runtime: CodeRuntime): void {
  selected = runtime;
}

/** The runtime runs use now. */
export function codeRuntime(): CodeRuntime {
  return selected;
}
