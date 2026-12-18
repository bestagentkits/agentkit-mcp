import { provideCodeRuntime, provideQuickJSWasm } from '@agentkit-mcp/core';
import { createThreadCodeRuntime } from './sandbox-threads.js';
import { type RunningServer, startNodeServer } from './server.js';

// Code Mode's interpreter (ADR 0042): the bundle carries the WebAssembly bytes, compiled on first use
// and handed to each sandbox thread.
provideQuickJSWasm(async () =>
  WebAssembly.compile((await import('@jitl/quickjs-ng-wasmfile-release-sync/wasm')).default),
);
// Every Code Mode and function run executes on a worker thread of its own, terminated at its
// deadline, so no run can block this process's event loop (`sandbox-thread.js` is built next to this
// file by build.mjs).
const sandbox = createThreadCodeRuntime({ entry: new URL('./sandbox-thread.js', import.meta.url) });
provideCodeRuntime(sandbox);

/** Process entry: start, log one line, and shut down gracefully on SIGTERM or SIGINT. */
async function main(): Promise<void> {
  let server: RunningServer;
  try {
    server = await startNodeServer(process.env);
  } catch (error) {
    // Configuration errors name the variable, never its value.
    console.error('agentkit-mcp failed to start:', error instanceof Error ? error.message : 'unknown error');
    process.exit(1);
  }
  console.log(JSON.stringify({ message: 'agentkit-mcp listening', url: server.url }));

  const shutdown = (signal: NodeJS.Signals) => {
    console.log(JSON.stringify({ message: 'agentkit-mcp shutting down', signal }));
    Promise.all([server.close(), sandbox.close()]).then(
      () => process.exit(0),
      (error: unknown) => {
        console.error('agentkit-mcp shutdown error:', error instanceof Error ? error.message : 'unknown error');
        process.exit(1);
      },
    );
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

void main();
