// Bundles the Node adapter into self-contained ESM files, so the runtime image needs no node_modules.
import { build } from 'esbuild';
import { buildConsole } from '../../packages/console/build.mjs';

// The web console bundle is embedded in the gateway, so it is generated first.
await buildConsole();

await build({
  entryPoints: { main: 'src/main.ts', healthcheck: 'src/healthcheck-main.ts' },
  outdir: 'dist',
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  sourcemap: true,
  legalComments: 'eof',
  // Code Mode's QuickJS WebAssembly file, embedded as bytes (see src/main.ts).
  loader: { '.wasm': 'binary' },
  // Some bundled dependencies are CommonJS and call require(); give the ESM bundle one.
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
  logLevel: 'info',
});
