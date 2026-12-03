#!/usr/bin/env node
// Deploy the Worker to the staging environment only.
// Refuses to run when the wrangler config names any route other than the staging host, so a
// copy-paste mistake cannot publish to production. Credentials come from the environment
// (CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID) and are never printed.
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const STAGING_HOST = 'staging.mcp.agentkit.best';
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const workerDir = join(root, 'apps', 'worker');
const config = readFileSync(join(workerDir, 'wrangler.jsonc'), 'utf8');

const patterns = [...config.matchAll(/"pattern"\s*:\s*"([^"]+)"/g)].map((m) => m[1]);
const offending = patterns.filter((p) => p !== STAGING_HOST);
if (offending.length > 0 || /"production"\s*:/.test(config)) {
  console.error(
    `Refusing to deploy: wrangler.jsonc must only route ${STAGING_HOST} (found: ${offending.join(', ') || 'a production env'}).`,
  );
  process.exit(1);
}
for (const name of ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID']) {
  if (!process.env[name]) {
    console.error(`${name} is not set. Export it (from your secret store) and retry.`);
    process.exit(1);
  }
}

const git = (args) => {
  try {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  } catch {
    return '';
  }
};
const commit = process.env.GITHUB_SHA || git(['rev-parse', 'HEAD']);
const version = process.env.APP_VERSION || git(['describe', '--tags', '--always']) || '0.0.0-development';

const args = [
  'wrangler',
  'deploy',
  '--env',
  'staging',
  '--var',
  `APP_COMMIT:${commit}`,
  '--var',
  `APP_VERSION:${version}`,
];
console.log(`Deploying ${version} (${commit.slice(0, 12)}) to https://${STAGING_HOST}`);
const result = spawnSync('npx', args, { cwd: workerDir, stdio: 'inherit' });
process.exit(result.status ?? 1);
