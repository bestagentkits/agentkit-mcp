// Redacted, offline projection. No environment, provider, remote database or API access.

import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const simulation = process.argv.includes('--simulate');
const { outputFiles } = await build({
  entryPoints: [
    fileURLToPath(new URL(simulation ? './src/trial-simulation.ts' : './src/trial-replay.ts', import.meta.url)),
  ],
  bundle: true,
  platform: 'node',
  format: 'esm',
  write: false,
});
const { replay, simulate } = await import(
  'data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64')
);
console.log(JSON.stringify(simulation ? await simulate() : replay(), null, 2));
