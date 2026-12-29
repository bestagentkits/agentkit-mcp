import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import {
  planSetup,
  SETUP_VERSIONS,
  WORKSPACE_RATES,
  WORKSPACE_SLICE_MS,
  type WorkspaceSize,
} from '@agentkit-mcp/swarm';
import { expect, test } from 'vitest';
import projects from './projects.json';

// A fresh non-root container with no mounts or network per case. This checks the real
// Docker toolchain against the planner, independently of Wrangler's local proxy.
function disposable(script: string, input: unknown, browser = false, size?: WorkspaceSize) {
  const image = browser ? 'agentkit-swarm-browser' : 'agentkit-swarm-workspace';
  const program = readFileSync(new URL(script, import.meta.url), 'utf8');
  const profile = size && WORKSPACE_RATES[size];
  const before = Date.now();
  // All diagnostics are numeric and come from a disposable Linux cgroup. Never print the page or command.
  const observe = String.raw`
  const fixtureReady=Date.now();
  process.on('exit',()=>{
    const system=require('node:fs')
    const read=(name)=>system.readFileSync('/sys/fs/cgroup/'+name,'utf8')
    const cpuUsec=Number(read('cpu.stat').match(/usage_usec (\d+)/)[1])
    const peakBytes=Number(read('memory.peak').trim())
    const stat=system.statfsSync('/workspace')
    console.log('measurement '+JSON.stringify({fixtureReady,cpuUsec,peakBytes,diskBytes:(stat.blocks-stat.bfree)*stat.bsize}))
  });
  `;
  const result = spawnSync(
    'docker',
    [
      'run',
      '--rm',
      '-i',
      '--pull=never',
      '--network=none',
      '--user=node',
      '--cap-drop=ALL',
      '--security-opt=no-new-privileges',
      `--memory=${profile?.memoryGiB ?? 1}g`,
      `--cpus=${profile?.cpu ?? 1}`,
      '--pids-limit=180',
      '--read-only',
      '--tmpfs=/tmp:rw,exec,nosuid,nodev,uid=1000,gid=1000,size=384m',
      '--tmpfs=/workspace:rw,exec,nosuid,nodev,uid=1000,gid=1000,size=384m',
      image,
      'env',
      '-i',
      'HOME=/tmp/home',
      'PATH=/usr/local/bin:/usr/bin:/bin',
      'npm_package_config_node_gyp_nodedir=/usr/local',
      'YARN_ENABLE_TELEMETRY=0',
      'timeout',
      '-k',
      '3',
      '75',
      'node',
      '-e',
      size ? observe + program : program,
    ],
    { input: JSON.stringify(input), encoding: 'utf8', timeout: size ? 180_000 : 100_000, maxBuffer: 512 * 1024 },
  );
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr + result.stdout).toBe(0);
  if (profile) {
    const match = result.stdout.match(/measurement (.+)$/m);
    if (!match?.[1]) throw new Error('Missing container metrics');
    const { fixtureReady, cpuUsec, peakBytes, diskBytes } = JSON.parse(match[1]);
    const ms = Date.now() - before;
    console.log(
      JSON.stringify({
        size,
        script,
        startup: fixtureReady - before,
        cpuUsec,
        peakBytes,
        diskBytes,
        ms,
        estimatedMicros: Math.ceil((profile.sliceMicros * ms) / WORKSPACE_SLICE_MS),
      }),
    );
  }
  return result.stdout;
}

const addon = `#include <node_api.h>
NAPI_MODULE_INIT() {
  napi_value value;
  napi_create_int32(env, 42, &value);
  return value;
}
`;
for (const [name, metadata] of Object.entries(projects)) {
  test(`${name} installs its dependency and tests it without touching the lock`, () => {
    const native = name === 'native';
    const mono = name === 'pnpm';
    const dependency = native ? './build/Release/fixture.node' : 'fixture-lib';
    const files = {
      ...metadata,
      ...(native
        ? { 'addon.cc': addon }
        : { [mono ? 'packages/lib/index.js' : 'lib/index.js']: 'module.exports = 42;' }),
      [mono ? 'packages/api/add.test.js' : 'add.test.js']:
        `require('node:test')('fixture', () => require('node:assert/strict').equal(require('${dependency}'),42));`,
    };
    const plan = planSetup(files, mono ? 'packages/api' : '.');
    expect(plan.status, plan.reasons.join(' ')).toBe('READY');
    expect(plan.install).toHaveLength(1);
    expect(plan.checks).toHaveLength(1);
    expect(disposable('install.cjs', { files, plan })).toMatch(/^(?:ℹ|#) pass 1$/mu);
  });
}

for (const manager of ['pip', 'uv']) {
  test(`${manager} installs a local wheel in the isolated environment`, () => {
    const files = {
      ...(manager === 'pip'
        ? { 'requirements.txt': './fixture_lib-1.0-py3-none-any.whl\n' }
        : {
            'pyproject.toml': `[project]
name = "sample"
version = "1.0"
requires-python = ">=3.13"
dependencies = ["fixture-lib==1.0"]
[tool.uv.sources]
fixture-lib = { path = "fixture_lib-1.0-py3-none-any.whl" }
`,
            'uv.lock': 'version = 1\n',
          }),
      'test_add.py': `import unittest, sys, fixture_lib
class TestAdd(unittest.TestCase):
    def test_answer(self):
        self.assertNotEqual(sys.prefix, sys.base_prefix)
        self.assertEqual(fixture_lib.answer, 42)
`,
    };
    const plan = planSetup(files);
    expect(plan.status).toBe('READY');
    expect(plan.reproducible).toBe(manager === 'uv');
    expect(plan.install.length).toBeGreaterThan(0);
    expect(plan.checks).toHaveLength(1);
    expect(disposable('install.cjs', { files, plan })).toContain('Ran 1 test');
  });
}

test('installed tool versions match the planner', () => {
  expect(disposable('install.cjs', { versions: SETUP_VERSIONS })).toContain('versions matched');
});

test('browser assertion fails, then passes, without exposing DOM text', () => {
  expect(disposable('browser.cjs', {}, true)).toContain('assertions verified');
});

test.runIf(process.env.SWARM_EXECUTOR_MATRIX === '10').each(['standard-1', 'standard-3', 'standard-4'] as const)(
  'checks matching build and browser fixtures for %s',
  (size) => {
    const files = {
      ...projects.npm,
      'lib/index.js': 'module.exports=42;',
      'add.test.js': `require('node:test')('fixture', () => require('node:assert/strict').equal(require('fixture-lib'),42));`,
    };
    const plan = planSetup(files);
    expect(disposable('install.cjs', { files, plan }, false, size)).toMatch(/^(?:ℹ|#) pass 1$/mu);
    expect(disposable('browser.cjs', {}, true, size)).toContain('assertions verified');
  },
  // Allow two slow VFS image copies. Each isolated program still gets at most 75 seconds.
  370_000,
);
