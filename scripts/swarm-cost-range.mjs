// Local operator check for a redacted export of modeled charges. No network or payment access.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { build } from 'esbuild';

try {
  const { outputFiles } = await build({
    entryPoints: [resolve(import.meta.dirname, '../packages/swarm/src/cost-range.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
    logLevel: 'error',
  });
  const { costRange } = await import(
    `data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`
  );
  const report = costRange(JSON.parse(readFileSync(0, 'utf8')));
  console.log(JSON.stringify(report, null, 2));
} catch {
  // A validation error may quote private input.
  console.error('No range calculated. Check the export format, configuration, amounts and duplicate rows.');
  process.exitCode = 1;
}
