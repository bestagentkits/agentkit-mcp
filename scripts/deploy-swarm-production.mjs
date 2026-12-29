#!/usr/bin/env node
// Production infrastructure only. The gateway, its flags, DNS, routes and credentials are managed separately.
// --dry-run validates the checkout. --check reads Cloudflare and checks the serving versions without deploying.
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readVersion } from './deploy-swarm.mjs';
import { parseJsonc } from './lib/jsonc.mjs';

const root = resolve(import.meta.dirname, '..');
const gateway = { name: 'agentkit-mcp', dir: 'apps/worker', entrypoints: ['SwarmGatewayTools'] };
const github = 'agentkit-swarm-github-production';
const sandbox = 'agentkit-swarm-sandbox-production';
const runtime = 'agentkit-swarm-runtime';

// Independent of the config being checked. Each named service must already be serving before its caller.
const workers = [
  {
    name: github,
    dir: 'apps/swarm-github',
    entrypoints: ['GitHubDelivery', 'RepositoryCredentials', 'GitHubConnection', 'GitHubStatus'],
    services: [],
  },
  {
    name: sandbox,
    dir: 'apps/swarm-sandbox',
    entrypoints: ['SandboxService', 'OutboundGateway'],
    services: [{ binding: 'REPOSITORY_CREDENTIALS', service: github, entrypoint: 'RepositoryCredentials' }],
    objects: [{ name: 'SANDBOXES', class_name: 'SwarmSandbox' }],
    vars: { NATIVE_SNAPSHOTS: 'off', SWARM_PACKAGE_CACHE: 'off' },
  },
  {
    name: runtime,
    dir: 'apps/swarm-runtime',
    entrypoints: ['PreviewGate'],
    services: [
      { binding: 'SANDBOX', service: sandbox, entrypoint: 'SandboxService' },
      { binding: 'GITHUB', service: github, entrypoint: 'GitHubDelivery' },
      { binding: 'GATEWAY', service: gateway.name, entrypoint: 'SwarmGatewayTools' },
    ],
    objects: [
      { name: 'SWARM_RUN', class_name: 'SwarmRun' },
      { name: 'SWARM_AGENT', class_name: 'SwarmAgent' },
    ],
    vars: { SWARM_VERIFY: 'on' },
  },
  {
    name: 'agentkit-swarm-preview-production',
    dir: 'apps/swarm-preview',
    entrypoints: [],
    services: [{ binding: 'RUNTIME', service: runtime, entrypoint: 'PreviewGate' }],
  },
];

class Refusal extends Error {}
function requireSafe(condition, reason) {
  if (!condition) throw new Refusal(reason);
}

function checkBindings(worker, services, objects) {
  const wanted = worker.objects ?? [];
  for (const { binding, service, entrypoint } of worker.services) {
    requireSafe(
      services.some((row) => row.binding === binding && row.service === service && row.entrypoint === entrypoint),
      `${worker.name} needs ${binding} bound to ${service}.${entrypoint}.`,
    );
  }
  requireSafe(services.length === worker.services.length, `${worker.name} has unexpected service bindings.`);
  for (const { name, class_name } of wanted) {
    requireSafe(
      objects.some(
        (row) =>
          row.name === name && row.class_name === class_name && (!row.script_name || row.script_name === worker.name),
      ),
      `${worker.name} needs its own ${name} bound to ${class_name}.`,
    );
  }
  requireSafe(objects.length === wanted.length, `${worker.name} has unexpected Durable Object bindings.`);
}

function checkEnvironments(worker, bindings) {
  requireSafe(
    bindings.every((row) => !row.environment || row.environment === 'production'),
    `${worker.name} cannot bind another environment.`,
  );
}

/** The same checks protect the local plan and the inputs to a real deploy. */
export function validateConfig(configs) {
  const account = configs[gateway.dir].account_id;
  const production = configs[gateway.dir].env.production;
  requireSafe(
    account && production.name === gateway.name && (!production.account_id || production.account_id === account),
    'Check the production gateway name and account.',
  );
  for (const worker of workers) {
    const config = configs[worker.dir];
    const target = config.env?.production;
    requireSafe(target?.name === worker.name, `${worker.dir} must target ${worker.name}.`);
    requireSafe(config.keep_vars === true, `${worker.name} must preserve operator variables.`);
    for (const scope of [config, target]) {
      requireSafe(!scope.account_id || scope.account_id === account, `${worker.name} cannot change accounts.`);
      requireSafe(
        (scope.workers_dev ?? config.workers_dev) === false &&
          (scope.preview_urls ?? config.preview_urls) === false &&
          !scope.route &&
          !scope.routes?.length,
        `${worker.name} must have no public route, workers.dev or preview URL.`,
      );
    }
    // Only the reviewed switches may be set in source. A declared variable overrides a dashboard setting.
    const vars = target.vars ?? {};
    const expected = Object.entries(worker.vars ?? {});
    requireSafe(
      Object.keys(vars).length === expected.length && expected.every(([key, value]) => vars[key] === value),
      `${worker.name} has unexpected production variables.`,
    );
    const services = target.services ?? [];
    const objects = target.durable_objects?.bindings ?? [];
    checkEnvironments(worker, [...services, ...objects]);
    checkBindings(worker, services, objects);
  }
  return account;
}

// Neither stdout nor stderr of a child is safe to print. Wrangler metadata may contain plaintext variables,
// and even a failed command can include the account, private registry names or other operator settings.
// Only these fixed messages reach CI. Never interpolate a match or a child error.
function diagnosis(tail) {
  if (/\[code: 10000\]|authentication error|unauthorized/i.test(tail)) return 'Authentication failed.';
  if (/\[code: 10001\]|forbidden|insufficient permissions/i.test(tail)) return 'Check deployment permissions.';
  if (/too many requests|rate limit exceeded/i.test(tail)) return 'Rate limit reached.';
  if (/no space left on device/i.test(tail)) return 'Runner disk full.';
  if (/cannot connect to the docker daemon/i.test(tail)) return 'Docker unavailable.';
  if (/failed to solve|failed to build|failed to compute cache key/i.test(tail)) return 'Container image build failed.';
  if (/failed to push|failed to upload image/i.test(tail)) return 'Image registry upload failed.';
  if (/ETIMEDOUT|ECONNRESET|EAI_AGAIN|ENOTFOUND/i.test(tail)) return 'Network failure.';
  return 'Check Cloudflare access and Worker status.';
}

async function deployWorker(worker) {
  // Drain both streams even for large Docker builds. Only retain a bounded tail in memory.
  let tail = '';
  const status = await new Promise((resolve) => {
    const child = spawn(
      'npx',
      [
        '--no-install',
        'wrangler',
        'deploy',
        '--env',
        'production',
        '--config',
        'wrangler.jsonc',
        ...(worker.name === github && process.env.SWARM_APP_FILE ? ['--secrets-file', process.env.SWARM_APP_FILE] : []),
      ],
      {
        cwd: join(root, worker.dir),
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    for (const stream of [child.stdout, child.stderr]) {
      stream.on('data', (chunk) => {
        tail = (tail + chunk.toString()).slice(-16384);
      });
    }
    child.once('error', () => resolve(null));
    child.once('close', resolve);
  });
  if (status !== 0) throw new Refusal(`${worker.name} failed during deploy. ${diagnosis(tail)}`);
}

function wrangler(worker, args) {
  const result = spawnSync('npx', ['--no-install', 'wrangler', ...args], {
    cwd: join(root, worker.dir),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    maxBuffer: 16 * 1024 * 1024,
  });
  requireSafe(
    result.status === 0,
    `${worker.name} failed during ${args[0]}. Check Cloudflare access and Worker status.`,
  );
  try {
    return JSON.parse(result.stdout);
  } catch {
    throw new Refusal(`Could not read Cloudflare metadata for ${worker.name}.`);
  }
}

function checkServing(worker) {
  const options = ['--name', worker.name, '--json'];
  const { versions } = wrangler(worker, ['deployments', 'status', ...options]);
  // A traffic split can leave one version without the required entrypoint.
  requireSafe(
    versions?.length === 1 && versions[0].percentage === 100 && /^[a-f0-9-]{36}$/i.test(versions[0].version_id),
    `${worker.name} needs one serving version at 100%.`,
  );
  const version = wrangler(worker, ['versions', 'view', versions[0].version_id, ...options]);
  const state = readVersion(version);
  for (const name of worker.entrypoints) {
    requireSafe(state.entrypoints.includes(name), `${worker.name} is missing entrypoint ${name}.`);
  }
  // The gateway may still be running without Swarm. Its outbound bindings belong to the activation step.
  if (worker !== gateway) {
    const bindings = version.resources.bindings;
    checkEnvironments(worker, bindings);
    checkBindings(
      worker,
      state.services,
      bindings.filter((row) => row.type === 'durable_object_namespace'),
    );
    for (const [name, expected] of Object.entries(worker.vars ?? {})) {
      requireSafe(
        bindings.some((row) => row.type === 'plain_text' && row.name === name && row.text === expected),
        `${worker.name} needs its reviewed ${name} setting.`,
      );
    }
  }
  console.log(`Verified ${worker.name}.`);
}

async function main(args) {
  const [mode] = args;
  requireSafe(
    !args.length || (args.length === 1 && ['--dry-run', '--check'].includes(mode)),
    'Usage: node scripts/deploy-swarm-production.mjs [--dry-run|--check]',
  );
  const configs = Object.fromEntries(
    [gateway, ...workers].map(({ dir }) => [dir, parseJsonc(readFileSync(join(root, dir, 'wrangler.jsonc'), 'utf8'))]),
  );
  const account = validateConfig(configs);
  if (mode === '--dry-run') {
    console.log(`Check ${gateway.name}.SwarmGatewayTools before deploying.`);
    for (const { name } of workers) console.log(`Plan to deploy and verify ${name}.`);
    return;
  }
  const env = process.env;
  requireSafe(
    env.CLOUDFLARE_ACCOUNT_ID === account && env.CLOUDFLARE_API_TOKEN?.trim(),
    'Production Cloudflare credentials are missing or the account does not match.',
  );
  const deploy = !mode;
  if (deploy) {
    requireSafe(
      env.GITHUB_ACTIONS === 'true' && env.GITHUB_REF === 'refs/heads/main' && env.GITHUB_JOB === 'deploy-production',
      'Only the deploy-production job on main can deploy the Swarm Workers.',
    );
    requireSafe(spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0, 'The sandbox needs Docker.');
  }
  checkServing(gateway);
  for (const worker of workers) {
    if (deploy) {
      console.log(`Deploying ${worker.name}.`);
      await deployWorker(worker);
    }
    checkServing(worker);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Refusal ? error.message : 'Cannot verify the production Worker configuration.');
    process.exitCode = 1;
  }
}
