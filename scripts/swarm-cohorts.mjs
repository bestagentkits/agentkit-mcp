// Local operator report. No network, data collection or payment access.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { build } from 'esbuild';

try {
  const { outputFiles } = await build({
    entryPoints: [resolve(import.meta.dirname, '../packages/swarm/src/cohort-report.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
    logLevel: 'error',
  });
  const { cohortReport } = await import(
    `data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`
  );
  const report = cohortReport(JSON.parse(readFileSync(0, 'utf8')));
  console.log(JSON.stringify(report, null, 2));
} catch {
  // A parse error may quote private input. Never print it.
  console.error('Could not calculate cohorts. Check the snapshot format, timestamps, amounts and duplicate rows.');
  process.exitCode = 1;
}
