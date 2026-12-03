// Bundles the Node adapter into self-contained ESM files, so the runtime image needs no node_modules.
import { build } from 'esbuild';

await build({
  entryPoints: { main: 'src/main.ts', healthcheck: 'src/healthcheck-main.ts' },
  outdir: 'dist',
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  sourcemap: true,
  legalComments: 'eof',
  // Some bundled dependencies are CommonJS and call require(); give the ESM bundle one.
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
  logLevel: 'info',
});
