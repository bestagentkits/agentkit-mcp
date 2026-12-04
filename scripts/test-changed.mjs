#!/usr/bin/env node
// Blast-radius test runner for pull requests: run the tests of workspace packages touched since
// BASE (default origin/dev) plus every package that depends on them. Root-level or unknown
// changes (lockfile, tsconfig, CI, scripts) fall back to the full suite.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const base = process.env.BASE_REF || 'origin/dev';
const changed = execFileSync('git', ['diff', '--name-only', `${base}...HEAD`], { encoding: 'utf8' })
  .split('\n')
  .filter(Boolean);

const packages = [];
for (const group of ['packages', 'apps', 'test']) {
  for (const dir of readdirSync(group, { withFileTypes: true })) {
    if (!dir.isDirectory() || !existsSync(join(group, dir.name, 'package.json'))) continue;
    const manifest = JSON.parse(readFileSync(join(group, dir.name, 'package.json'), 'utf8'));
    const deps = Object.keys({ ...manifest.dependencies, ...manifest.devDependencies });
    packages.push({ dir: `${group}/${dir.name}`, name: manifest.name, deps });
  }
}

// Documents that tests read (the committed OpenAPI contract and the error table it must cover).
const testInputs = new Set(['docs/openapi.yaml', 'docs/auth-contract.md']);
const docsOnly = (f) => !testInputs.has(f) && (/\.(md|mdx)$/.test(f) || f.startsWith('docs/') || f === 'LICENSE');
const relevant = changed.filter((f) => !docsOnly(f));
if (relevant.length === 0) {
  console.log('Only documentation changed; no tests to run.');
  process.exit(0);
}

const owner = (f) => packages.find((p) => f.startsWith(`${p.dir}/`));
const fullSuite = relevant.some((f) => !owner(f) && !f.startsWith('.github/ISSUE_TEMPLATE'));
let selected;
if (fullSuite) {
  selected = packages;
  console.log('Shared files changed; running the full suite.');
} else {
  const names = new Set(relevant.map((f) => owner(f).name));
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
  selected = packages.filter((p) => names.has(p.name));
}

const filters = selected.flatMap((p) => ['--filter', p.name]);
console.log(`Testing: ${selected.map((p) => p.name).join(', ')}`);
for (const script of ['typecheck', 'test']) {
  const result = spawnSync('pnpm', [...filters, script], { stdio: 'inherit' });
  if (result.status !== 0) process.exit(result.status ?? 1);
}
