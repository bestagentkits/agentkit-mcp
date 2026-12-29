#!/usr/bin/env node
// Deploy the Worker to one named environment: `node scripts/deploy.mjs --env staging|production [--dry-run]`.
//
// Guards, checked before anything runs:
// - the selected environment must route exactly its own host, so a copy-paste mistake in
//   wrangler.jsonc cannot publish one environment's build on the other's domain;
// - production refuses to run while its D1 database_id is still the all-zero placeholder;
// - Swarm feature flags must be spelled and combined as lib/swarm-guard.mjs allows, and
//   with Swarm on, its service bindings and the secret SWARM_RUNTIME_KEY must exist, because the gateway
//   would otherwise refuse to start and stop answering altogether.
//
// Production steps: record the D1 Time Travel bookmark in the job log (the restore point for a
// rollback), apply wrangler D1 migrations when a migrations directory exists (the gateway schema
// otherwise migrates itself on first use), then `wrangler deploy`. Staging only deploys, as before.
// `--dry-run` prints the plan and runs nothing, and needs no credentials. Credentials come from the
// environment (CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID) and are never printed.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseJsonc } from './lib/jsonc.mjs';
import { swarmGuard } from './lib/swarm-guard.mjs';
import {
  checkIssuer,
  checkProductionBindings,
  prepareProductionSwarm,
  workerBindings,
} from './lib/swarm-production.mjs';

const TARGETS = {
  staging: {
    host: 'staging.mcp.agentkit.best',
    issuer: 'https://staging.agentkit.best',
    database: 'agentkit-mcp-staging',
    bucket: 'agentkit-mcp-artifacts-staging',
    d1Steps: false,
    requiredSecrets: [],
  },
  production: {
    host: 'mcp.agentkit.best',
    issuer: 'https://agentkit.best',
    database: 'agentkit-mcp-production',
    bucket: 'agentkit-mcp-artifacts-production',
    d1Steps: true,
    // Checked by name with `wrangler secret list` before deploying; values are never read.
    requiredSecrets: ['DATA_ENCRYPTION_KEYS', 'AGENTKIT_MCP_GATEWAY_CLIENT_SECRET'],
  },
};
const PLACEHOLDER_ID = '00000000-0000-0000-0000-000000000000';
const DOCS = 'docs/release-and-deploy.md, section "Production deploy"';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const workerDir = join(root, 'apps', 'worker');

function fail(message) {
  console.error(message);
  process.exit(1);
}

function parseArgs(argv) {
  let env;
  let dryRun = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') dryRun = true;
    else if (arg === '--env') env = argv[++i];
    else if (arg.startsWith('--env=')) env = arg.slice('--env='.length);
    else fail(`Unknown argument: ${arg}. Usage: deploy.mjs --env staging|production [--dry-run]`);
  }
  if (!env || !Object.hasOwn(TARGETS, env)) fail(`--env must be one of: ${Object.keys(TARGETS).join(', ')}`);
  return { env, dryRun };
}

const { env, dryRun } = parseArgs(process.argv.slice(2));
const target = TARGETS[env];

let config;
try {
  config = parseJsonc(readFileSync(join(workerDir, 'wrangler.jsonc'), 'utf8'));
} catch (error) {
  fail(`Could not read apps/worker/wrangler.jsonc: ${error instanceof Error ? error.message : String(error)}`);
}
const envConfig = config.env?.[env];
if (!envConfig) fail(`wrangler.jsonc has no env.${env}.`);

const patterns = (envConfig.routes ?? []).map((r) => (typeof r === 'string' ? r : r.pattern));
if (patterns.length !== 1 || patterns[0] !== target.host) {
  fail(`Refusing to deploy: env.${env} must route only ${target.host} (found: ${patterns.join(', ') || 'none'}).`);
}
const db = (envConfig.d1_databases ?? []).find((d) => d.binding === 'DB');
if (!db || db.database_name !== target.database) {
  fail(`Refusing to deploy: env.${env} must bind DB to ${target.database}.`);
}
const vars = envConfig.vars ?? {};
const expectVar = (name, expected) => {
  if (vars[name] !== expected) {
    fail(`Refusing to deploy: env.${env}.vars.${name} must be ${expected} (found: ${vars[name] ?? 'unset'}).`);
  }
};
expectVar('DEPLOY_ENV', env);
expectVar('MCP_RESOURCE_URL', `https://${target.host}/mcp`);
expectVar('OAUTH_ISSUER', target.issuer);
const bucket = (envConfig.r2_buckets ?? []).find((b) => b.binding === 'ARTIFACTS');
if (bucket?.bucket_name !== target.bucket) {
  fail(
    `Refusing to deploy: env.${env} must bind ARTIFACTS to ${target.bucket} (found: ${bucket?.bucket_name ?? 'none'}).`,
  );
}
const services = (envConfig.services ?? []).map((service) => service.binding);
const swarm = swarmGuard(envConfig);
if (swarm.problems.length > 0) {
  fail(`Refusing to deploy: in env.${env}, ${swarm.problems.join('; ')}.`);
}
const provision = env === 'production' && vars.SWARM_ENABLED === 'true';
// On a first deployment the gateway and runtime receive a new internal key together. Every other
// secret must already be present. The same deployment verifies both names before publishing.
const requiredSecrets = [
  ...target.requiredSecrets,
  ...swarm.secrets.filter((name) => !provision || name !== 'SWARM_RUNTIME_KEY'),
];
if (provision) {
  checkProductionBindings(envConfig);
  console.log('Production Swarm: check OAuth scopes, deploy and verify isolated dependencies, check signing pair.');
  if (dryRun) {
    const result = spawnSync(process.execPath, ['scripts/deploy-swarm-production.mjs', '--dry-run'], {
      cwd: root,
      stdio: 'inherit',
    });
    if (result.status !== 0) fail('Invalid production Swarm plan.');
  } else if (
    process.env.GITHUB_ACTIONS !== 'true' ||
    process.env.GITHUB_REF !== 'refs/heads/main' ||
    process.env.GITHUB_JOB !== 'deploy-production' ||
    process.env.CLOUDFLARE_ACCOUNT_ID !== config.account_id
  ) {
    fail('Production Swarm requires the protected main deploy-production job and its configured account.');
  }
}
const otherIds = [
  config,
  ...Object.entries(config.env ?? {})
    .filter(([name]) => name !== env)
    .map(([, c]) => c),
]
  .flatMap((c) => c.d1_databases ?? [])
  .map((d) => d.database_id)
  .filter((id) => id !== PLACEHOLDER_ID);
if (otherIds.includes(db.database_id)) {
  fail(`Refusing to deploy: env.${env} D1 database_id is shared with another environment.`);
}
if (db.database_id === PLACEHOLDER_ID) {
  const message =
    `env.${env} D1 database_id is still the placeholder. ` +
    `Create the database once (wrangler d1 create ${target.database}) and paste its id; see ${DOCS}.`;
  if (!dryRun) fail(`Refusing to deploy ${env}: ${message}`);
  console.warn(`WARNING: a real deploy would refuse: ${message}`);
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
const hasMigrations = existsSync(join(workerDir, envConfig.migrations_dir ?? config.migrations_dir ?? 'migrations'));

const steps = [];
if (target.d1Steps) {
  steps.push({
    label: 'D1 Time Travel bookmark (restore point)',
    args: ['d1', 'time-travel', 'info', target.database, '--env', env],
  });
  if (hasMigrations) {
    steps.push({
      label: 'D1 migrations',
      args: ['d1', 'migrations', 'apply', target.database, '--remote', '--env', env],
    });
  }
}
steps.push({
  label: 'Worker deploy',
  args: ['deploy', '--env', env, '--var', `APP_COMMIT:${commit}`, '--var', `APP_VERSION:${version}`],
});

console.log(`Deploying ${version} (${commit.slice(0, 12)}) to https://${target.host}`);
if (target.d1Steps && !hasMigrations) {
  console.log('No D1 migrations directory: the gateway schema migrates itself on first use after deploy.');
}
if (requiredSecrets.length > 0) {
  console.log(`${dryRun ? 'plan' : 'run'}: check Worker secrets exist: ${requiredSecrets.join(', ')}`);
}
for (const step of steps) console.log(`${dryRun ? 'plan' : 'run'}: ${step.label}: wrangler ${step.args.join(' ')}`);
if (dryRun) {
  console.log('Dry run: nothing was executed.');
  process.exit(0);
}

for (const name of ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID']) {
  if (!process.env[name]) fail(`${name} is not set. Export it (from your secret store) and retry.`);
}
if (requiredSecrets.length > 0) {
  // stdout is parsed, never echoed: the listing holds secret names and types only, but stays quiet.
  const listed = spawnSync('npx', ['wrangler', 'secret', 'list', '--env', env, '--format', 'json'], {
    cwd: workerDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  if (listed.status !== 0) fail(`wrangler secret list --env ${env} failed; deploy skipped.`);
  let names;
  try {
    names = JSON.parse(listed.stdout).map((entry) => entry.name);
  } catch {
    fail(`Could not parse the output of wrangler secret list --env ${env}; deploy skipped.`);
  }
  const missing = requiredSecrets.filter((name) => !names.includes(name));
  if (missing.length > 0) {
    fail(
      `Refusing to deploy ${env}: missing Worker secrets ${missing.join(', ')}; put them with wrangler secret put <NAME> --env ${env} (see ${DOCS}).`,
    );
  }
}
if (provision) {
  try {
    await checkIssuer();
  } catch {
    fail('Production OAuth discovery failed or lacks the expected Swarm scopes. Check the account deployment.');
  }
}
for (const step of steps) {
  if (provision && step.args[0] === 'deploy') {
    const child = spawnSync(process.execPath, ['scripts/deploy-swarm-production.mjs'], { cwd: root, stdio: 'inherit' });
    if (child.status !== 0) fail('Production Swarm dependency deployment failed. Gateway deploy skipped.');
    const api = workerBindings(config.account_id, process.env.CLOUDFLARE_API_TOKEN);
    const flags = await prepareProductionSwarm(api, vars);
    if (process.env.SWARM_WEBHOOK_FILE) {
      if (flags.length) fail('Production GitHub App secrets were not installed. Gateway deploy skipped.');
      step.args.push('--secrets-file', process.env.SWARM_WEBHOOK_FILE);
    }
    step.args.push(...flags);
  }
  console.log(`\n== ${step.label}`);
  const result = spawnSync('npx', ['wrangler', ...step.args], { cwd: workerDir, stdio: 'inherit' });
  if (result.status !== 0 && step.args[0] === 'deploy' && services.length > 0) {
    console.error(
      `The version that served before still serves. This Worker is bound to ${services.join(' and ')}: if Cloudflare says that a service does not exist, check the Swarm Workers first (docs/release-and-deploy.md).`,
    );
  }
  if (result.status !== 0) fail(`${step.label} failed (exit ${result.status ?? 'signal'}); later steps were skipped.`);
}
