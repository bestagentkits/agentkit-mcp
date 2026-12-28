// Run from the repository root after building agentkit-swarm-workspace, with Node and Docker.
// Uses the actual verifier, planner, sandbox client, binding entrypoint and workspace implementation.
// Durable storage and service routing are in memory. The Git fixture uses file:// and Docker
// has no network. This does not test Cloudflare intercepts, live registries or native snapshots.

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';

const root = process.cwd();
const require = createRequire(join(root, 'package.json'));
const scratch = mkdtempSync(join(tmpdir(), 'verification-'));
function load() {
  const file = join(scratch, 'modules.cjs');
  try {
    require('esbuild').buildSync({
      stdin: {
        contents: `export {SandboxService,SwarmSandbox} from './apps/swarm-sandbox/src/index.ts';
        export {createSandboxProvider} from './apps/swarm-sandbox/src/client.ts';
        export {CHECKOUT} from './apps/swarm-sandbox/src/scripts.ts';
        export {FakeStorage,startObject} from './apps/swarm-sandbox/test/support/fake-state.ts';
        export {verifyPhase} from './apps/swarm-runtime/src/verification.ts';
        export {compareTests} from './apps/swarm-runtime/src/verification-result.ts';`,
        resolveDir: root,
      },
      platform: 'node',
      format: 'cjs',
      target: 'node24',
      bundle: true,
      outfile: file,
      alias: { 'cloudflare:workers': join(root, 'apps/swarm-sandbox/test/support/cloudflare-workers.ts') },
    });
    return require(file);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
const {
  createSandboxProvider,
  SandboxService,
  SwarmSandbox,
  FakeStorage,
  startObject,
  CHECKOUT,
  verifyPhase,
  compareTests,
} = load();
const sha = (b) => createHash('sha256').update(b).digest('hex');
const enc = (s) => Buffer.from(s);
const docker = (args, input) =>
  execFileSync('docker', args, { input, timeout: 60000, stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 4000000 });
const limits = [
  '--pull=never',
  '--rm',
  '--network=none',
  '--security-opt=no-new-privileges',
  '--cap-drop=ALL',
  '--pids-limit=120',
  '--memory=512m',
  '--cpus=.5',
  '--read-only',
  ...['/tmp', '/workspace', '/home/node'].map(
    (dir) => '--tmpfs=' + dir + ':rw,exec,nosuid,nodev,uid=1000,gid=1000,size=128m',
  ),
];
const image = docker(['image', 'inspect', 'agentkit-swarm-workspace', '--format', '{{.Id}}']).toString().trim();
assert.match(image, /^sha256:[0-9a-f]{64}$/);
const seed = `set -e
mkdir -p src test fixture-dependency
echo '{"name":"demo","version":"1.0.0","dependencies":{"fixture-dependency":"file:./fixture-dependency"},"scripts":{"test":"node --test"}}' > package.json
echo '{"name":"fixture-dependency","version":"1.0.0","main":"index.cjs"}' > fixture-dependency/package.json
echo 'module.exports = 42' > fixture-dependency/index.cjs
echo 'module.exports = 21 * 2' > src/value.cjs
echo "require('node:test')('fixture arithmetic',()=>require('node:assert/strict').equal(require('../src/value.cjs'),require('fixture-dependency')));" > test/fixture.test.cjs
npm install --offline --no-audit --no-fund --ignore-scripts --package-lock-only >/dev/null
git init -q
git add -A
export GIT_COMMITTER_DATE=2026-12-01T00:00:00Z GIT_AUTHOR_DATE=2026-12-01T00:00:00Z
git -c user.name=fixture -c user.email=fixture@example.invalid commit -qm base
git rev-parse HEAD
tar -cf - .`;
const bytes = docker(['run', ...limits, '--user=node', '--workdir=/workspace', image, 'sh', '-c', seed]);
const base = bytes.subarray(0, 40).toString(),
  archive = bytes.subarray(41);
assert.match(base, /^[a-f0-9]{40}$/);
const ids = new Set();
const cleanup = (id) => {
  if (ids.has(id)) {
    docker(['kill', id]);
    ids.delete(id);
  }
};
class DockerContainer {
  running = false;
  images = { workspace: 'local.fixture/sandbox@' + image };
  id = '';
  aborts = 0;
  calls = 0;
  policies = new Map();
  started = 0;
  start(opts) {
    assert.equal(opts.enableInternet, false);
    assert.equal(opts.image, this.images.workspace);
    const id = docker(['run', '-d', ...limits, image, ...opts.entrypoint])
      .toString()
      .trim();
    assert.match(id, /^[0-9a-f]{64}$/);
    ids.add(id);
    docker(
      [
        'exec',
        '-i',
        '--user=node',
        id,
        'sh',
        '-c',
        'mkdir -p /tmp/upstream/example/fixture.git && tar -xf - -C /tmp/upstream/example/fixture.git',
      ],
      archive,
    );
    this.id = id;
    this.running = true;
    this.started++;
  }
  async destroy() {
    if (this.running) cleanup(this.id);
    this.running = false;
  }
  async setInactivityTimeout(ms) {
    assert(ms > 0);
  }
  async interceptOutboundHttps(host, handler) {
    this.policies.set(host, handler.props);
  }
  async exec(argv, opts) {
    assert(this.running);
    assert.equal(opts.user, 'node');
    this.calls++;
    // No Cloudflare proxy CA in offline Docker. Keep certificate validation enabled.
    const env = { ...opts.env };
    for (const [k, v] of Object.entries(env))
      if (v === '/etc/cloudflare/certs/cloudflare-containers-ca.crt') env[k] = '/etc/ssl/certs/ca-certificates.crt';
    if (argv.includes(CHECKOUT))
      Object.assign(env, {
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'url.file:///tmp/upstream/.insteadOf',
        GIT_CONFIG_VALUE_0: 'https://github.com/',
      });
    const args = [
      'exec',
      '-i',
      '--user=node',
      '-w',
      opts.cwd,
      ...Object.entries(env).flatMap(([k, v]) => ['-e', k + '=' + v]),
      this.id,
    ];
    const launch = opts.stderr === 'combined' ? ['sh', '-c', 'exec "$@" 2>&1', 'sh', ...argv] : argv;
    const child = spawn('docker', [...args, ...launch], { stdio: ['pipe', 'pipe', 'pipe'] });
    const exitCode = new Promise((ok, bad) => {
      child.on('error', bad);
      child.on('close', (code) => ok(code ?? 1));
    });
    child.stderr.resume();
    child.stdin.on('error', () => {});
    if (opts.stdin) Readable.fromWeb(opts.stdin).pipe(child.stdin);
    else child.stdin.end();
    return { stdout: Readable.toWeb(child.stdout), exitCode };
  }
}
const records = new Map(),
  part = new Map();
const env = {
  SANDBOXES: {
    getByName(key) {
      if (!records.has(key)) {
        const dc = new DockerContainer(),
          db = new FakeStorage(),
          obj = startObject(dc, db, (ctx) => new SwarmSandbox(ctx, { NATIVE_SNAPSHOTS: 'off' }));
        records.set(key, { dc, db, obj });
      }
      return records.get(key).obj;
    },
  },
};
const service = new SandboxService({}, env);
const provider = createSandboxProvider({ service, loadPatch: async ({ id }) => part.get(id) ?? null });
const spec = {
  key: 'test-427-' + randomUUID(),
  target: {
    provider: 'github',
    repositoryId: 1,
    repository: 'example/fixture',
    issue: 1,
    baseBranch: 'main',
    baseSha: base,
  },
  installationId: null,
  capabilities: ['repo.read', 'sandbox.exec', 'sandbox.packages'],
};
let phase = 'init';
const exec = async (box, argv, packages = false) =>
  box.exec({ argv, maxOutputBytes: 420000, timeoutMs: 35000, verification: { packages } });
let baseline;
async function run(box, kind, expectCode) {
  const checked = [];
  const saved = [];
  const permissions = async (c) => {
    checked.push(c);
    return spec.capabilities.includes(c);
  };
  const report = await verifyPhase({
    sandbox: box,
    phase: kind,
    base,
    signal: new AbortController().signal,
    deadlineAt: Date.now() + 120000,
    allowed: permissions,
    savePlan: (v) => saved.push(v),
    partition: { owner: 'test', workspace: spec.key, repository: 1, policy: 'offline' },
  });
  console.log(
    JSON.stringify({
      phase,
      origin: box.origin,
      manager: report.plan?.manager,
      versions: [report.versions?.node, report.versions?.npm],
      test: report.plan?.checks,
      status: report.status,
      reason: report.reason,
      steps: report.steps.map((x) => [x.status, x.exit, x.counts]),
      ms: report.ms,
    }),
  );
  assert.equal(report.status, expectCode === 0 ? 'TEST_PASSED' : 'TEST_FAILED');
  assert.equal(saved.length, 1);
  assert.equal(report.steps[0].status, 'INSTALLED');
  assert.equal(report.steps[1].exit, expectCode);
  assert.deepEqual(
    report.steps[1].counts,
    kind === 'base' ? { passed: 1, failed: 0 } : expectCode ? { passed: 0, failed: 2 } : { passed: 2, failed: 0 },
  );
  assert(checked.includes('sandbox.packages'));
  assert(checked.includes('sandbox.exec'));
  if (kind === 'base') baseline = report;
  else {
    assert.equal(compareTests(baseline, report).status, report.status);
    assert.equal(report.patch, sha(await box.diff()));
  }
}
async function main() {
  const key = spec.key;
  phase = 'fund';
  await provider.fund(key, 600000);
  phase = 'open';
  let box = await provider.open(spec, null);
  assert.equal(box.origin, 'fresh');
  assert.equal(box.imageDigest, image);
  const dc = records.get(key).dc;
  const lock = sha(await box.readFile('package-lock.json'));
  phase = 'baseline';
  await run(box, 'base', 0);
  assert.equal((await box.diff()).byteLength, 0);
  phase = 'regression';
  await box.writeFile('src/value.cjs', enc('module.exports = 40\n'));
  await box.writeFile(
    'test/add.test.cjs',
    enc(
      "require('node:test')('additional test',()=>require('node:assert/strict').equal(require('../src/value.cjs'),42));\n",
    ),
  );
  await run(box, 'patch', 1);
  phase = 'repair';
  await box.writeFile('src/value.cjs', enc('module.exports = 40 + 2\n'));
  await run(box, 'patch', 0);
  phase = 'checkpoint';
  const patch = await box.diff();
  assert(Buffer.from(patch).includes('test/add.test.cjs'));
  assert(!Buffer.from(patch).includes('node_modules/'));
  assert.equal(sha(await box.readFile('package-lock.json')), lock);
  const patchRef = { id: 'qa', kind: 'patch', mediaType: 'text/x-diff', bytes: patch.byteLength, sha256: sha(patch) };
  part.set('qa', patch);
  const snapshotId = await box.snapshot();
  assert.equal(snapshotId, null);
  const checkpoint = {
    id: 'cp',
    baseSha: base,
    imageDigest: image,
    patch: patchRef,
    snapshotId,
    summary: 'test',
    createdAt: Date.now(),
  };
  phase = 'interrupt';
  const old = dc.id;
  const inFlight = exec(box, ['sh', '-c', 'echo interrupted > no-ack; sleep 15']).then(
    (r) => r.exitCode,
    (e) => e.error?.code || 'lost',
  );
  for (let i = 0; i < 20; i++) {
    try {
      docker(['exec', '--user=node', dc.id, 'test', '-f', '/workspace/no-ack']);
      break;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 150));
      if (i === 19) throw Error('marker not set');
    }
  }
  await dc.destroy();
  const killed = await inFlight;
  assert.notEqual(killed, 0);
  phase = 'restored';
  box = await provider.open(spec, checkpoint);
  assert.notEqual(old, dc.id);
  assert.equal(box.origin, 'patch');
  await assert.rejects(box.readFile('no-ack'));
  assert.equal(sha(await box.diff()), patchRef.sha256);
  await run(box, 'patch', 0);
  assert.equal(sha(await box.readFile('package-lock.json')), lock);
  phase = 'teardown';
  await provider.destroy(key);
  const meter = await provider.fund(key, 0);
  assert(meter.final);
  assert.equal(ids.size, 0);
  console.log(
    JSON.stringify({
      ok: true,
      base,
      image,
      patch: patchRef.sha256,
      patchBytes: patch.byteLength,
      killed,
      containers: dc.started,
      commandCount: dc.calls,
      usedMs: meter.usedMs,
      final: meter.final,
      unchangedLock: true,
    }),
  );
}
await main()
  .catch((e) => {
    console.error(
      'Docker verification failed',
      phase,
      e.code ?? e.error?.code ?? e.status ?? e.name,
      e.stack
        ?.split('\n')
        .find((l) => l.includes('verify-docker.mjs'))
        ?.slice(0, 110),
    );
    process.exitCode = 1;
  })
  .finally(() => {
    for (const id of ids) cleanup(id);
  });
