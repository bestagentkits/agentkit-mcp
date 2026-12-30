#!/usr/bin/env node
// Deploy the Swarm Workers to staging, or check whether staging is ready for a run:
// `node scripts/deploy-swarm.mjs --env staging [--dry-run|--check|--runtime-only|--github-only|--sandbox-only]`.
//
// Without a flag it deploys the GitHub Worker, the sandbox and the runtime, in this order, because
// Cloudflare refuses a Worker bound to one that does not exist. No Worker binds back, so the order also
// holds for the first deploy. The gateway binds the runtime and the GitHub Worker and comes after them,
// with its own `pnpm deploy:staging`. Nothing here turns Swarm on.
//
// Connected tools need the one binding that points back, from the runtime to the gateway, which the
// committed configuration cannot hold: a first deploy would refer to a Worker that does not exist. The
// runtime gets it here, from a generated configuration, only while the gateway version that serves has the
// entrypoint. So deploy the gateway first, then run this again.
//
// The preview Worker is optional. It comes last, because it binds the runtime, and it is deployed only when
// its domain (the variable PREVIEW_DOMAIN) and its secret are already set on it. Nothing here adds a route.
//
// `--runtime-only`, `--sandbox-only` and `--github-only` update a single staging Worker after the gateway deploy, only while idle.
// `--check` only reads: which Workers, bindings, variables and secrets exist, and what is missing before
// the first run. It exits 1 while something is missing. `--dry-run` prints the plan and runs nothing.
//
// Secrets and variables are checked by name. A value is never printed, and account ids are masked in the
// output of wrangler. Needs CLOUDFLARE_API_TOKEN, and Docker to deploy, which builds the sandbox image.
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { parseJsonc } from './lib/jsonc.mjs';

const root = resolve(import.meta.dirname, '..');
const USAGE =
  'Usage: node scripts/deploy-swarm.mjs --env staging [--dry-run|--check|--runtime-only|--github-only|--sandbox-only]';
const DOCS = 'docs/release-and-deploy.md, section "Swarm on staging"';

const GITHUB = 'agentkit-swarm-github-staging';
const SANDBOX = 'agentkit-swarm-sandbox-staging';
const RUNTIME = 'agentkit-swarm-runtime-staging';
const PREVIEW_NAME = 'agentkit-swarm-preview-staging';

/** What each Worker needs on staging, in deploy order; the gateway is only checked here. */
export const WORKERS = [
  {
    title: 'GitHub Worker',
    dir: 'apps/swarm-github',
    name: GITHUB,
    entrypoints: ['GitHubDelivery', 'RepositoryCredentials', 'GitHubConnection', 'GitHubStatus'],
    services: [],
    variables: { GITHUB_APP_ID: 'the App id of the GitHub App', GITHUB_APP_CLIENT_ID: 'the client id of that App' },
    secrets: {
      GITHUB_APP_PRIVATE_KEY: 'a private key of that App',
      GITHUB_APP_CLIENT_SECRET: 'a client secret of that App',
    },
  },
  {
    title: 'Sandbox',
    dir: 'apps/swarm-sandbox',
    name: SANDBOX,
    entrypoints: ['SandboxService'],
    services: [{ binding: 'REPOSITORY_CREDENTIALS', service: GITHUB, entrypoint: 'RepositoryCredentials' }],
    variables: {},
    secrets: {},
  },
  {
    title: 'Runtime',
    dir: 'apps/swarm-runtime',
    name: RUNTIME,
    entrypoints: [],
    services: [
      { binding: 'SANDBOX', service: SANDBOX, entrypoint: 'SandboxService' },
      { binding: 'GITHUB', service: GITHUB, entrypoint: 'GitHubDelivery' },
    ],
    variables: {},
    secrets: {
      SWARM_RUNTIME_KEY: 'at least 32 random bytes, the same value as in the gateway',
      DEEPSEEK_API_KEY: 'the DeepSeek key that pays for the models',
    },
  },
  {
    title: 'Gateway',
    dir: 'apps/worker',
    name: 'agentkit-mcp-staging',
    entrypoints: [],
    services: [
      { binding: 'SWARM_RUNTIME', service: RUNTIME },
      { binding: 'SWARM_GITHUB', service: GITHUB, entrypoint: 'GitHubConnection' },
      { binding: 'SWARM_GITHUB_STATUS', service: GITHUB, entrypoint: 'GitHubStatus' },
    ],
    variables: {},
    secrets: { SWARM_RUNTIME_KEY: 'the same value as in the runtime' },
  },
];
const GATEWAY = WORKERS[3];
const RUNTIME_WORKER = WORKERS[2];
/** Lets the runtime ask the gateway to call the connected tools of a run. */
export const TOOLS_BINDING = { binding: 'GATEWAY', service: 'agentkit-mcp-staging', entrypoint: 'SwarmGatewayTools' };
/** Written for one deploy of the runtime, beside its committed configuration, and removed after it. */
const GENERATED = 'wrangler.generated.jsonc';
const LABEL_KEY = 'at least 32 random characters, the same value in the runtime and the preview Worker';
/** Shows people the app an agent is building. Optional, so that Swarm works without a second domain. */
export const PREVIEW = {
  title: 'Preview Worker',
  dir: 'apps/swarm-preview',
  name: PREVIEW_NAME,
  entrypoints: [],
  services: [{ binding: 'RUNTIME', service: RUNTIME, entrypoint: 'PreviewGate' }],
  variables: { PREVIEW_DOMAIN: 'the domain of previews, on which nothing else runs' },
  secrets: { PREVIEW_LABEL_KEY: LABEL_KEY },
};
// Previews need all of these; they are asked for once any of the preview setup exists.
const PREVIEW_SETUP = [
  [WORKERS[2], 'secrets', 'PREVIEW_LABEL_KEY', LABEL_KEY],
  [WORKERS[2], 'variables', 'PREVIEWS', 'the value on'],
  [GATEWAY, 'variables', 'SWARM_PREVIEW_DOMAIN', 'the same domain as PREVIEW_DOMAIN'],
];
/** Whether the domain and the secret of the preview Worker are set, so that it can be deployed. */
const previewSet = (state) =>
  Boolean(state?.variables.includes('PREVIEW_DOMAIN') && state.secrets.includes('PREVIEW_LABEL_KEY'));
// One person's runs on their own OpenCode Go subscription: either none of these secrets exists or all do.
const SUBSCRIPTION = [
  [WORKERS[2], 'OPENCODE_API_KEY', "the subscriber's OpenCode Go key"],
  [WORKERS[2], 'SWARM_OPENCODE_OWNER', "the subscriber's owner id"],
  [GATEWAY, 'SWARM_OPENCODE_OWNER', 'the same owner id as in the runtime'],
];
const DEPLOYED = WORKERS.slice(0, 3);

export function parseArgs(argv) {
  let env;
  let mode = 'deploy';
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--env') env = argv[++i];
    else if (arg.startsWith('--env=')) env = arg.slice('--env='.length);
    else if (
      ['--dry-run', '--check', '--runtime-only', '--github-only', '--sandbox-only'].includes(arg) &&
      mode === 'deploy'
    )
      mode = arg.slice(2);
    else throw new Error(`Unexpected argument: ${arg}. ${USAGE}`);
  }
  if (env !== 'staging') {
    throw new Error(`The Swarm Workers are deployed to staging only (asked for: ${env ?? 'nothing'}). ${USAGE}`);
  }
  return { mode };
}

const describe = ({ binding, service, entrypoint }) =>
  `${binding} to ${service}${entrypoint ? ` (${entrypoint})` : ''}`;
const sameService = (a, b) =>
  a.binding === b.binding && a.service === b.service && (a.entrypoint ?? '') === (b.entrypoint ?? '');

/** Why the committed configuration must not be deployed. `configs` holds each wrangler.jsonc by folder. */
export function configProblems(configs) {
  const problems = [];
  for (const worker of [...WORKERS, PREVIEW]) {
    const file = `${worker.dir}/wrangler.jsonc`;
    const config = configs[worker.dir];
    const staging = config?.env?.staging;
    if (!staging) {
      problems.push(`${file} has no env.staging.`);
      continue;
    }
    const services = staging.services ?? [];
    for (const wanted of worker.services) {
      if (!services.some((service) => sameService(service, wanted))) {
        problems.push(`${file}: env.staging must bind ${describe(wanted)}.`);
      }
    }
    if (worker === GATEWAY) continue;
    if (staging.name !== worker.name) problems.push(`${file}: env.staging must be named ${worker.name}.`);
    if (services.length > worker.services.length) problems.push(`${file}: env.staging has an unknown service binding.`);
    if (config.keep_vars !== true) {
      problems.push(`${file} must set keep_vars, or a deploy deletes the variables set in the dashboard.`);
    }
    if (config.workers_dev !== false || [config, staging].some(({ route, routes }) => route || routes?.length)) {
      problems.push(`${file} must have no public address: workers_dev false and no route.`);
    }
    for (const name of [...Object.keys(worker.variables), ...Object.keys(worker.secrets)]) {
      if (Object.hasOwn(staging.vars ?? {}, name)) {
        problems.push(`${file} declares ${name}, which would replace the value set for the Worker.`);
      }
    }
  }
  return problems;
}

/** The parts of `wrangler versions view --json` that the check needs. Values of variables stay out. */
export function readVersion(version) {
  const bindings = version.resources.bindings;
  const named = (type) => bindings.filter((binding) => binding.type === type);
  const variables = named('plain_text').filter(({ text }) => text !== '');
  return {
    entrypoints: (version.resources.script.named_handlers ?? []).map(({ name }) => name),
    services: named('service').map(({ name, service, entrypoint }) => ({ binding: name, service, entrypoint })),
    variables: variables.map(({ name }) => name),
    secrets: named('secret_text').map(({ name }) => name),
    // The spellings that the gateway reads as on.
    on: variables.filter(({ text }) => /^\s*(true|1)\s*$/i.test(text)).map(({ name }) => name),
  };
}

/** What exists on staging and what is missing. `states` holds `readVersion` by Worker name, or null for no Worker. */
export function readiness(states) {
  const lines = [];
  const missing = [];
  const report = (ok, text, todo) => {
    lines.push(`  ${ok ? 'ok     ' : 'MISSING'} ${text}`);
    if (!ok) missing.push(todo);
  };
  const has = (worker, name) => Boolean(states[worker.name]?.secrets.includes(name));
  const variable = (worker, name, what) => {
    // A deploy of the gateway replaces what the dashboard holds, so its variables live in its configuration.
    const where =
      worker === GATEWAY
        ? `in env.staging.vars of ${worker.dir}/wrangler.jsonc`
        : `in the Cloudflare dashboard of ${worker.name}`;
    const todo = `Set the variable ${name} (${what}) ${where}`;
    report(Boolean(states[worker.name]?.variables.includes(name)), `variable ${name}`, todo);
  };
  const secret = (worker, name, what) => {
    const todo = `Store the secret ${name} (${what}): in ${worker.dir} run npx wrangler secret put ${name} --env staging`;
    report(has(worker, name), `secret ${name}`, todo);
  };
  const inspect = (worker) => {
    const state = states[worker.name];
    const deploy = worker === GATEWAY ? 'pnpm deploy:staging' : 'pnpm deploy:swarm:staging';
    lines.push(`${worker.title}: ${worker.name}`);
    report(Boolean(state), 'Worker exists', `Deploy the ${worker.title}: ${deploy}`);
    if (state) {
      for (const name of worker.entrypoints) {
        const todo = `The ${worker.title} is too old: ${deploy}`;
        report(state.entrypoints.includes(name), `entrypoint ${name}`, todo);
      }
      for (const wanted of worker.services) {
        const found = state.services.some((service) => sameService(service, wanted));
        report(found, `service binding ${describe(wanted)}`, `Connect ${describe(wanted)}: ${deploy}`);
      }
    }
    for (const [name, what] of Object.entries(worker.variables)) variable(worker, name, what);
    for (const [name, what] of Object.entries(worker.secrets)) secret(worker, name, what);
  };
  WORKERS.forEach(inspect);
  if (SUBSCRIPTION.some(([worker, name]) => has(worker, name))) {
    lines.push('OpenCode Go for one person');
    for (const [worker, name, what] of SUBSCRIPTION) secret(worker, name, what);
  }
  const wanted =
    Boolean(states[PREVIEW.name]) ||
    PREVIEW_SETUP.some(([worker, kind, name]) => states[worker.name]?.[kind].includes(name));
  if (wanted) {
    inspect(PREVIEW);
    lines.push('Previews in the other Workers');
    for (const [worker, kind, name, what] of PREVIEW_SETUP) {
      (kind === 'secrets' ? secret : variable)(worker, name, what);
    }
    const runtime = states[RUNTIME];
    const todo = 'The Runtime is too old: pnpm deploy:swarm:staging';
    report(Boolean(runtime?.entrypoints.includes('PreviewGate')), 'entrypoint PreviewGate', todo);
  } else {
    lines.push(`Previews: not set up, which is allowed (${DOCS})`);
  }
  const on = states[GATEWAY.name]?.on ?? [];
  const tools = on.includes('SWARM_TOOLS_ENABLED');
  if (tools) {
    lines.push('Connected tools');
    const { binding, entrypoint } = TOOLS_BINDING;
    const gateway = states[GATEWAY.name]?.entrypoints.includes(entrypoint);
    report(Boolean(gateway), `entrypoint ${entrypoint}`, 'The Gateway is too old: pnpm deploy:staging');
    const bound = states[RUNTIME]?.services.some((service) => sameService(service, TOOLS_BINDING));
    const todo = `Connect ${binding} to the gateway: pnpm deploy:swarm:staging`;
    report(Boolean(bound), `service binding ${describe(TOOLS_BINDING)}`, todo);
  }
  const flag = (name) => `${name} is ${on.includes(name) ? 'on' : 'off'}`;
  const extra = tools ? `, ${flag('SWARM_TOOLS_ENABLED')}` : '';
  lines.push(`Gateway settings: ${flag('SWARM_ENABLED')}, ${flag('SWARM_GITHUB_ENABLED')}${extra}`);
  return { lines, missing: [...new Set(missing)] };
}

/** Masks account ids and other 32-digit hexadecimal ids. */
export const mask = (text) => text.replace(/[0-9a-f]{32}/gi, '<id>');

/** Runs wrangler and returns its parsed JSON, or null when the Worker does not exist. */
function wranglerJson(args, env) {
  const result = spawnSync('npx', ['wrangler', ...args, '--json'], {
    cwd: join(root, GATEWAY.dir),
    encoding: 'utf8',
    env,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.status !== 0) {
    if (/\[code: 10007\]/.test(result.stderr)) return null;
    throw new Error(`wrangler ${args.join(' ')} failed:\n${(result.stderr ?? '').trim()}`);
  }
  try {
    return JSON.parse(result.stdout);
  } catch {
    throw new Error(`Could not read the answer of wrangler ${args.join(' ')}.`);
  }
}

/** The state of the version that serves most requests of a Worker, or null for no Worker. */
function readWorker(name, env) {
  const deployment = wranglerJson(['deployments', 'status', '--name', name], env);
  if (!deployment) return null;
  const [serving] = [...deployment.versions].sort((a, b) => b.percentage - a.percentage);
  return readVersion(wranglerJson(['versions', 'view', serving.version_id, '--name', name], env));
}

/** Prints the readiness of staging and returns whether nothing is missing. */
function check(env) {
  const states = Object.fromEntries([...WORKERS, PREVIEW].map(({ name }) => [name, readWorker(name, env)]));
  const { lines, missing } = readiness(states);
  console.log(lines.join('\n'));
  console.log(
    missing.length > 0
      ? `\nStill missing before the first run:\n${missing.map((todo) => `- ${todo}`).join('\n')}`
      : '\nEverything that can be checked from here is in place.',
  );
  console.log(
    [
      '\nNot visible from here, so check by hand:',
      '- SWARM_RUNTIME_KEY has the same value in the gateway and the runtime.',
      '- SWARM_OPENCODE_OWNER has the same value in the gateway and the runtime. With SWARM_OWNER_ONLY, only that person can start runs.',
      '- The GitHub App is installed on the test repository.',
      '- AGENTKIT_MCP_CONSOLE_CLIENT_ID on the staging sign-in server equals CONSOLE_OAUTH_CLIENT_ID of the gateway.',
      `See ${DOCS}.`,
    ].join('\n'),
  );
  return missing.length === 0;
}

/** Runs one deploy and prints its output with ids masked: it names the image registry of the account. */
function deployWorker(worker, env, config, workerOnly = false) {
  return new Promise((done) => {
    const args = [
      'wrangler',
      'deploy',
      '--env',
      'staging',
      ...(config ? ['--config', config] : []),
      ...(workerOnly ? ['--containers-rollout=none'] : []),
    ];
    const child = spawn('npx', args, {
      cwd: join(root, worker.dir),
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    createInterface({ input: child.stdout }).on('line', (line) => console.log(mask(line)));
    createInterface({ input: child.stderr }).on('line', (line) => console.error(mask(line)));
    child.on('error', () => done(false));
    child.on('close', (code) => done(code === 0));
  });
}

/** The version of the gateway that serves staging, or null when there is none; undefined when reading failed. */
function servingGateway(env) {
  try {
    return readWorker(GATEWAY.name, env);
  } catch (error) {
    console.error(mask(error instanceof Error ? error.message : String(error)));
    return undefined;
  }
}

/**
 * Whether connected tools are on: in the committed configuration of the gateway, which a deploy of it puts
 * in place, or in the version that serves it.
 */
export const toolsWanted = (vars, state) =>
  /^\s*(true|1)\s*$/i.test(vars?.SWARM_TOOLS_ENABLED ?? '') || Boolean(state?.on.includes('SWARM_TOOLS_ENABLED'));

/**
 * How the runtime is deployed: `bind` to the gateway for connected tools, `without` that binding, or
 * `refuse` when the flag is on and the gateway cannot take the calls. A gateway that could not be read
 * is bound, so that tools are never taken from runs; wrangler fails the deploy if it cannot be.
 */
export const toolsBinding = (vars, state) => {
  // No gateway yet: there is nothing to bind to, and the next deploy after it binds.
  if (state === null) return 'without';
  if (state === undefined || state?.entrypoints.includes(TOOLS_BINDING.entrypoint)) return 'bind';
  return toolsWanted(vars, state) ? 'refuse' : 'without';
};

/** Deploys the runtime, bound to the gateway for connected tools when the gateway can take those calls. */
async function deployRuntime(config, env, gatewayVars, gateway = servingGateway(env)) {
  const choice = toolsBinding(gatewayVars, gateway);
  if (choice === 'refuse') {
    console.error(
      `The gateway has no ${TOOLS_BINDING.entrypoint} while SWARM_TOOLS_ENABLED is on. Run pnpm deploy:staging, or turn the flag off.`,
    );
    return false;
  }
  if (choice === 'without') {
    console.log(`Without connected tools: the gateway has no ${TOOLS_BINDING.entrypoint} yet.`);
    return deployWorker(RUNTIME_WORKER, env);
  }
  const generated = structuredClone(config);
  generated.env.staging.services = [...generated.env.staging.services, TOOLS_BINDING];
  const file = join(root, RUNTIME_WORKER.dir, GENERATED);
  writeFileSync(file, JSON.stringify(generated, null, 2));
  try {
    return await deployWorker(RUNTIME_WORKER, env, GENERATED);
  } finally {
    rmSync(file, { force: true });
  }
}

/** Deploys the preview Worker once it is set up; a failure to deploy it is a failure, not being set up is not. */
async function deployPreview(env) {
  console.log(`\n== ${PREVIEW.title} (${PREVIEW.name})`);
  let state;
  try {
    state = readWorker(PREVIEW.name, env);
  } catch (error) {
    console.error(mask(error instanceof Error ? error.message : String(error)));
    console.log('Skipped: whether it is set up could not be read. Run the same command again later.');
    return;
  }
  if (!previewSet(state)) {
    console.log(`Skipped: previews are optional, and PREVIEW_DOMAIN or PREVIEW_LABEL_KEY is not set. See ${DOCS}.`);
    return;
  }
  if (await deployWorker(PREVIEW, env)) return;
  const before = DEPLOYED.map(({ title }) => title).join(', ');
  throw new Error(`${PREVIEW.title} failed. Deployed before it: ${before}. Fix the error above and run it again.`);
}

// A recurring CI update must never bootstrap an unbound runtime or interrupt a known run.
async function updateIdleWorker(configs, env, mode) {
  const gateway = configs[GATEWAY.dir].env.staging;
  const db = gateway.d1_databases?.find(({ binding }) => binding === 'DB');
  if (gateway.name !== GATEWAY.name || db?.database_name !== 'agentkit-mcp-staging') {
    throw new Error('Unexpected staging gateway or database. Worker deploy skipped.');
  }
  const serving = readWorker(GATEWAY.name, env);
  if (!serving?.entrypoints.includes(TOOLS_BINDING.entrypoint)) {
    throw new Error('Cannot confirm the staging gateway entrypoint. Worker deploy skipped.');
  }
  const answer = wranglerJson(
    [
      'd1',
      'execute',
      db.database_name,
      '--env',
      'staging',
      '--remote',
      '--command',
      "SELECT COUNT(*) AS open_runs FROM swarm_runs WHERE phase NOT IN ('ended', 'reconciling')",
    ],
    env,
  );
  const result = answer?.[0];
  if (
    answer?.length !== 1 ||
    result?.success !== true ||
    result.results?.length !== 1 ||
    result.results[0]?.open_runs !== 0
  ) {
    throw new Error('Could not confirm zero open staging runs. Worker deploy skipped.');
  }
  if (mode === 'github-only') return deployWorker(WORKERS[0], env);
  // Wrangler verifies the deployed versions share identical Container metadata before uploading.
  if (mode === 'sandbox-only') return deployWorker(WORKERS[1], env, undefined, true);
  return deployRuntime(configs[RUNTIME_WORKER.dir], env, gateway.vars, serving);
}

async function main(argv) {
  const { mode } = parseArgs(argv);
  const configs = Object.fromEntries(
    [...WORKERS, PREVIEW].map(({ dir }) => [dir, parseJsonc(readFileSync(join(root, dir, 'wrangler.jsonc'), 'utf8'))]),
  );
  const problems = configProblems(configs);
  if (mode !== 'check' && problems.length > 0) throw new Error(`Refusing to deploy:\n- ${problems.join('\n- ')}`);

  if (mode === 'dry-run') {
    for (const { title, name, dir } of DEPLOYED) {
      console.log(`plan: ${title} (${name}): in ${dir}: wrangler deploy --env staging`);
    }
    console.log(`plan: ${RUNTIME_WORKER.title}: bound to the gateway only when it has ${TOOLS_BINDING.entrypoint}`);
    console.log(`plan: ${PREVIEW.title} (${PREVIEW.name}): only when its domain and secret are set`);
    console.log('plan: check what is still missing\nDry run: nothing was executed.');
    return true;
  }

  if (!process.env.CLOUDFLARE_API_TOKEN) {
    throw new Error('CLOUDFLARE_API_TOKEN is not set. Export it (from your secret store) and retry.');
  }
  // Service bindings only reach Workers of the same account, and only the gateway names its account.
  const account = configs[GATEWAY.dir].account_id;
  if (process.env.CLOUDFLARE_ACCOUNT_ID && process.env.CLOUDFLARE_ACCOUNT_ID !== account) {
    throw new Error('CLOUDFLARE_ACCOUNT_ID is another account than the one in apps/worker/wrangler.jsonc.');
  }
  const env = { ...process.env, CLOUDFLARE_ACCOUNT_ID: account };
  if (mode === 'check') return check(env);
  if (mode === 'runtime-only' || mode === 'github-only' || mode === 'sandbox-only')
    return updateIdleWorker(configs, env, mode);

  if (spawnSync('docker', ['info'], { stdio: 'ignore' }).status !== 0) {
    throw new Error('Docker does not answer. Start it and retry: the sandbox image is built on this machine.');
  }
  for (const [index, worker] of DEPLOYED.entries()) {
    console.log(`\n== ${worker.title} (${worker.name})`);
    const deployed =
      worker === RUNTIME_WORKER
        ? deployRuntime(configs[worker.dir], env, configs[GATEWAY.dir].env.staging.vars)
        : deployWorker(worker, env);
    if (await deployed) continue;
    const before = DEPLOYED.slice(0, index).map(({ title }) => title);
    throw new Error(
      `${worker.title} failed, and later Workers were skipped. Deployed before it: ${before.join(', ') || 'nothing'}. Fix the error above and run the same command again; repeating it is safe.`,
    );
  }
  await deployPreview(env);
  console.log('\nDeployed. Only the gateway settings turn Swarm on or off.\n');
  // What is missing now, such as a secret, does not undo the deploy, so it is reported and not a failure.
  // The same holds when Cloudflare cannot be read.
  try {
    check(env);
  } catch (error) {
    console.error(mask(error instanceof Error ? error.message : String(error)));
    console.error(
      '\nThe Workers are deployed, but what is still missing could not be read. Run pnpm check:swarm:staging again later.',
    );
  }
  return true;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (!(await main(process.argv.slice(2)))) process.exitCode = 1;
  } catch (error) {
    console.error(mask(error instanceof Error ? error.message : String(error)));
    process.exitCode = 1;
  }
}
