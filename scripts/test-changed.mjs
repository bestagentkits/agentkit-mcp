#!/usr/bin/env node
// Blast-radius test runner: run the tests of workspace packages touched since BASE (default
// origin/dev) plus every package that depends on them. Root-level or unknown changes (lockfile,
// tsconfig, CI, scripts) fall back to the full suite.
//
//   node scripts/test-changed.mjs                              typecheck, then test, what changed
//   node scripts/test-changed.mjs --typecheck                  typecheck only
//   node scripts/test-changed.mjs --group core --shard 1/2     one CI job's share of the tests
//   node scripts/test-changed.mjs --group core --shard 1/2 --plan    only say whether it has work
//   --all                                                      ignore the diff (dev and main)
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    all: { type: 'boolean' },
    typecheck: { type: 'boolean' },
    plan: { type: 'boolean' },
    group: { type: 'string' },
    shard: { type: 'string', default: '1/1' },
  },
});

// `runtime.test.ts` holds most of that package's time, so it is split by test name. The second share
// is the exact complement of the first: a new describe block lands in it without an edit here.
const RUNTIME_FIRST = '(tools|interruptions|what the owner says|files)';
const SSH_RUNNER = 'ssh-runner';

// One CI job per group and shard (.github/workflows/ci.yml lists each one). `rest` is every package
// no other group names, so a new package is covered without an edit here.
const GROUPS = {
  core: { name: '@agentkit-mcp/core', shards: [['--shard=1/2'], ['--shard=2/2']] },
  'swarm-runtime': {
    name: '@agentkit-mcp/swarm-runtime',
    shards: [
      ['-t', `^${RUNTIME_FIRST} `],
      ['-t', `^(?!${RUNTIME_FIRST} )`],
    ],
  },
  'swarm-benchmark': {
    name: '@agentkit-mcp/swarm-benchmark',
    shards: [['batch-2'], ['--exclude=**/batch-2.test.js']],
  },
  [SSH_RUNNER]: { name: SSH_RUNNER, shards: [[]] },
  rest: { shards: [[]] },
};

// The SSH runner is Go, not a pnpm package: its own commands stand in for the package scripts.
const packages = [{ dir: 'apps/ssh-runner', name: SSH_RUNNER, deps: [] }];
for (const group of ['packages', 'apps', 'test']) {
  for (const dir of readdirSync(group, { withFileTypes: true })) {
    if (!dir.isDirectory() || !existsSync(join(group, dir.name, 'package.json'))) continue;
    const manifest = JSON.parse(readFileSync(join(group, dir.name, 'package.json'), 'utf8'));
    const deps = Object.keys({ ...manifest.dependencies, ...manifest.devDependencies });
    packages.push({ dir: `${group}/${dir.name}`, name: manifest.name, deps });
  }
}

// Documents that tests read, and the directory of committed contracts.
const testInputs = new Set([
  'docs/openapi.yaml',
  'docs/auth-contract.md',
  'docs/support-matrix.md',
  'docs/usage-data-dictionary.md',
]);
// Other Markdown, such as the bundled SKILL.md files, is code that tests read.
const docsOnly = (f) =>
  !testInputs.has(f) &&
  !f.startsWith('docs/conformance/') &&
  (f.startsWith('docs/') ||
    f.startsWith('plans/') ||
    f === 'LICENSE' ||
    /^(\.github\/)?[^/]+\.md$/.test(f) ||
    /(^|\/)README(\.[a-z]+)?\.md$/.test(f) ||
    /^apps\/ssh-runner\/[^/]+\.md$/.test(f));

function selectPackages() {
  if (values.all) return packages;
  const base = process.env.BASE_REF || 'origin/dev';
  const changed = execFileSync('git', ['diff', '--name-only', `${base}...HEAD`], { encoding: 'utf8' })
    .split('\n')
    .filter(Boolean);
  const relevant = changed.filter((f) => !docsOnly(f));
  const owner = (f) => packages.find((p) => f.startsWith(`${p.dir}/`));
  if (relevant.some((f) => !owner(f) && !f.startsWith('.github/ISSUE_TEMPLATE'))) {
    console.log('Shared files changed; running the full suite.');
    return packages;
  }
  const names = new Set(relevant.flatMap((f) => owner(f)?.name ?? []));
  let grew = true;
  while (grew) {
    grew = false;
    for (const p of packages) {
      if (!names.has(p.name) && p.deps.some((d) => names.has(d))) {
        names.add(p.name);
        grew = true;
      }
    }
  }
  return packages.filter((p) => names.has(p.name));
}

function run(command, args, cwd) {
  const result = spawnSync(command, args, { stdio: 'inherit', cwd });
  if (result.error) console.error(`${command}: ${result.error.message}`);
  if (result.status !== 0) process.exit(result.status ?? 1);
}

function pnpm(script, names, args = []) {
  const filters = names.flatMap((name) => ['--filter', name]);
  if (names.length)
    run('pnpm', [...filters, ...(script === 'typecheck' ? ['--parallel'] : []), 'run', script, ...args]);
}

function goRunner(args) {
  run('go', args, 'apps/ssh-runner');
}

const group = values.group === undefined ? undefined : GROUPS[values.group];
let shardArgs = [];
if (values.group !== undefined) {
  const [index, count] = values.shard.split('/').map(Number);
  if (!group || count !== group.shards.length || !(index >= 1 && index <= count)) {
    console.error(`Unknown group or shard: ${values.group} ${values.shard}`);
    process.exit(2);
  }
  shardArgs = group.shards[index - 1];
}

const named = new Set(Object.values(GROUPS).flatMap((g) => g.name ?? []));
const selected = selectPackages()
  .map((p) => p.name)
  .filter((name) => !group || (group.name ? name === group.name : !named.has(name)));

if (values.plan) {
  if (process.env.GITHUB_OUTPUT)
    appendFileSync(process.env.GITHUB_OUTPUT, `run=${selected.length > 0}\npackages=${selected.join(' ')}\n`);
  console.log(selected.length ? `Will test: ${selected.join(', ')}` : 'Nothing to test here.');
  process.exit(0);
}
if (selected.length === 0) {
  console.log('Nothing changed that this run tests.');
  process.exit(0);
}

const node = selected.filter((name) => name !== SSH_RUNNER);
const go = selected.includes(SSH_RUNNER);
if (!group) console.log(`${values.typecheck ? 'Typechecking' : 'Testing'}: ${selected.join(', ')}`);
if (!group) pnpm('typecheck', node);
if (!values.typecheck) pnpm('test', node, shardArgs);
// Go last, so that a machine without it still runs everything else first.
if (go && !group) goRunner(['vet', './...']);
if (go && !values.typecheck) goRunner(['test', './...']);
