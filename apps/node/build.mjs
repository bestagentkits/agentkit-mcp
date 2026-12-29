// Bundles the Node adapter into self-contained ESM files, so the runtime image needs no node_modules.
import { build } from 'esbuild';
import { buildConsole } from '../../packages/console/build.mjs';

// The web console bundle is embedded in the gateway, so it is generated first.
await buildConsole();

await build({
  // `sandbox-thread` is the script each Code Mode or function run executes on, on a worker thread of
  // its own (src/sandbox-threads.ts); main.ts starts it from next to itself.
  entryPoints: {
    main: 'src/main.ts',
    'database-portable': 'src/database-runner/portable-main.ts',
    'database-runner': 'src/database-runner-main.ts',
    'database-worker': 'src/databases/worker.mjs',
    healthcheck: 'src/healthcheck-main.ts',
    'sandbox-thread': 'src/sandbox-thread-main.ts',
  },
  outdir: 'dist',
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  sourcemap: true,
  legalComments: 'eof',
  // Code Mode's QuickJS WebAssembly file, embedded as bytes (see src/main.ts).
  loader: { '.wasm': 'binary' },
  // The banner declares `createRequire`; a source module importing it under that name would collide.
  // Some bundled dependencies are CommonJS and call require(); give the ESM bundle one.
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
  logLevel: 'info',
});
