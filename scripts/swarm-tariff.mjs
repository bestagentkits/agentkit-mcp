#!/usr/bin/env node
// What the Swarm runs of the last days cost, what they would sell for and what margin that leaves:
// `node scripts/swarm-tariff.mjs --env staging [--days 7]`, or `--local` for the database of `wrangler dev`.
//
// For whoever runs the gateway only: it needs CLOUDFLARE_API_TOKEN to read the gateway's database. It only
// reads, and only amounts, states and run ids, never an owner or content. The price is simulated and
// nobody is charged by it. It lists the runs started in those days whose records are still stored.
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { build } from 'esbuild';

const root = resolve(import.meta.dirname, '..');
const USAGE = 'Usage: node scripts/swarm-tariff.mjs (--env staging | --local [--persist-to <dir>]) [--days <n>]';

// The calculation is TypeScript of the swarm package, so it is bundled here instead of copied.
const { outputFiles } = await build({
  entryPoints: [resolve(root, 'packages/swarm/src/tariff-report.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  write: false,
  logLevel: 'error',
});
const bundle = `data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`;
const { readTariffOptions, tariffReport } = await import(bundle);

function refuse(reason) {
  console.error(`${reason}\n${USAGE}`);
  process.exit(1);
}

function commandLine() {
  try {
    return parseArgs({
      options: {
        env: { type: 'string' },
        local: { type: 'boolean' },
        'persist-to': { type: 'string' },
        days: { type: 'string', default: '7' },
      },
    }).values;
  } catch (error) {
    return refuse(error.message);
  }
}

const { env: target, local, days: daysText, 'persist-to': persistTo } = commandLine();
const options = readTariffOptions({ env: target, local, days: daysText, persistTo });
if ('error' in options) refuse(options.error);
const { days } = options;

const since = Date.now() - days * 86_400_000;
// A run without a limit is stored with a limit of 0. A run the runtime never reported has no snapshot.
const sql = `SELECT id, price_version AS priceVersion, phase, state, submitted_at AS submittedAt,
  NULLIF(cap_micros, 0) AS capMicros, json_extract(reason, '$.code') AS reasonCode,
  json_extract(reason, '$.retryable') AS retryable, json_extract(snapshot, '$.state') AS reportedState,
  json_extract(snapshot, '$.spend') AS spend, json_extract(snapshot, '$.usage') AS usage
  FROM swarm_runs WHERE created_at >= ${since} ORDER BY created_at`;
const database = local
  ? ['DB', '--local', ...(persistTo ? ['--persist-to', resolve(persistTo)] : [])]
  : ['DB', '--env', 'staging', '--remote'];
const read = spawnSync('npx', ['wrangler', 'd1', 'execute', ...database, '--json', '--command', sql], {
  cwd: resolve(root, 'apps/worker'),
  encoding: 'utf8',
  maxBuffer: 64 * 1024 * 1024,
});
if (read.status !== 0) {
  console.error('The database could not be read. Check CLOUDFLARE_API_TOKEN, or run with --local.');
  console.error(`${read.stdout}${read.stderr}`.replace(/\b[0-9a-f]{32}\b/g, '***'));
  process.exit(1);
}
const rows = JSON.parse(read.stdout)[0].results.map(
  ({ reasonCode, retryable, reportedState, spend, usage, ...row }) => ({
    ...row,
    reason: reasonCode === null ? null : { code: reasonCode, retryable: Boolean(retryable) },
    snapshot:
      spend === null
        ? null
        : { state: reportedState, spend: JSON.parse(spend), usage: usage === null ? null : JSON.parse(usage) },
  }),
);
console.log(tariffReport(rows, days));
