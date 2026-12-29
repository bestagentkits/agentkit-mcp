import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { WORKSPACE_PRICE_VERSION, WORKSPACE_RATES, WORKSPACE_SLICE_MS, workspaceVersion } from '@agentkit-mcp/swarm';
import { expect, it } from 'vitest';
import { forward } from '../src/egress.js';
import { LOCKED_NPM } from '../src/registry-cache.js';
import { SwarmSandbox } from '../src/sandbox.js';
import { FakeContainer, FakeStorage, startObject } from './support/fake-state.js';

// No paid container, remote repository, credential or registry. The model never supplies the program.
// Run SWARM_EXECUTOR_MATRIX=10 to include ten serial attempts for each of the three modes.
const sizes = ['standard-1', 'standard-3', 'standard-4'] as const;
const archive = 'https://registry.npmjs.org/fixture-lib/-/fixture-lib-1.0.0.tgz';
const digest = 'sha256:' + 'a'.repeat(64);
const address = 'registry.npmjs.org';
const profile = (size: (typeof sizes)[number]) => workspaceVersion(WORKSPACE_PRICE_VERSION, size, digest);
const modes = ['cold', 'warm', 'patch'] as const;
const clock = () => Math.round(performance.now());

async function qualify(sequence: number) {
  const size = sizes[sequence % sizes.length] ?? sizes[0];
  const container = new FakeContainer();
  const storage = new FakeStorage();
  const cache = new Map<string, Response>();
  const scope = createHash('sha256')
    .update('fixture-' + sequence)
    .digest('hex');
  const sandbox = () =>
    startObject(
      container,
      storage,
      (ctx) =>
        new SwarmSandbox(ctx, {
          SWARM_PACKAGE_CACHE: 'on',
          SWARM_REGISTRY_POLICY: LOCKED_NPM,
        }),
    );
  const request = {
    priceVersion: profile(size),
    deadlineAt: Date.now() + 600_000,
    installationId: null,
    target: null,
    checkpoint: null,
    patch: null,
    capabilities: ['sandbox.exec', 'sandbox.packages'] as const,
  };
  const measures = [];
  try {
    const fixture = join(container.root, 'package');
    mkdirSync(fixture);
    writeFileSync(join(fixture, 'package.json'), JSON.stringify({ name: 'fixture-lib', version: '1.0.0' }));
    writeFileSync(join(fixture, 'index.js'), 'module.exports=42;');
    const bytes = execFileSync('tar', ['--sort=name', '--mtime=@0', '--owner=0', '--group=0', '-czf', '-', 'package'], {
      cwd: container.root,
    });
    const integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64');
    const root = { name: 'fixture', version: '1.0.0', dependencies: { 'fixture-lib': 'file:./archive.tgz' } };
    const expected = JSON.stringify({
      lockfileVersion: 3,
      packages: { '': root, 'node_modules/fixture-lib': { version: '1.0.0', resolved: 'file:archive.tgz', integrity } },
    });
    let box = sandbox();
    expect((await box.fund(600_000, request.priceVersion)).ok).toBe(true);
    let downloads = 0;
    for (const mode of modes) {
      if (mode === 'patch') {
        expect((await box.stop()).ok).toBe(true);
        box = sandbox();
      }
      const begin = clock();
      expect(await box.open(request)).toMatchObject({
        ok: true,
        origin: mode === 'cold' ? 'fresh' : mode === 'warm' ? 'attached' : 'parked',
      });
      const startup = clock() - begin;
      const work = container.directory;
      if (mode === 'cold') {
        writeFileSync(join(work, 'package.json'), JSON.stringify(root));
        writeFileSync(join(work, 'package-lock.json'), expected);
        writeFileSync(join(work, '.gitignore'), 'node_modules/\narchive.tgz\n');
      }
      const before = downloads;
      let verified = false;
      container.before.exec = async () => {
        const policy = container.policies.get(address);
        if (!policy?.install) return;
        const result = await forward(
          new Request(archive),
          policy,
          undefined,
          async () => {
            downloads++;
            return new Response(new Uint8Array(bytes), { headers: { 'content-length': String(bytes.byteLength) } });
          },
          {
            version: LOCKED_NPM,
            store: async () => ({
              match: async (key) => cache.get(key.url)?.clone(),
              put: async (key, value) => {
                cache.set(key.url, value);
              },
            }),
          },
        );
        expect(result.status).toBe(200);
        writeFileSync(join(work, 'archive.tgz'), new Uint8Array(await result.arrayBuffer()));
        verified = true;
      };
      const install = await box.exec({
        commandId: 'install-' + mode,
        argv: ['npm', 'ci', '--offline', '--ignore-scripts', '--no-audit', '--no-fund'],
        timeoutMs: 30_000,
        maxOutputBytes: 4_096,
        verification: { packages: true, npmPins: { [archive]: integrity }, cacheScope: scope },
      });
      delete container.before.exec;
      expect(install).toMatchObject({ ok: true, exitCode: 0, timedOut: false });
      expect(verified).toBe(true);
      expect(readFileSync(join(work, 'package-lock.json'), 'utf8')).toBe(expected);
      const setup = clock() - begin;
      const test = await box.exec({
        commandId: 'check-' + mode,
        argv: [
          'node',
          '-e',
          'require("node:assert/strict").equal(require("fixture-lib"),42); console.log(process.resourceUsage().maxRSS)',
        ],
        timeoutMs: 10_000,
        maxOutputBytes: 512,
        verification: { packages: false },
      });
      expect(test).toMatchObject({ ok: true, exitCode: 0, timedOut: false });
      if (!test.ok) throw Error('Check failed');
      const elapsed = clock() - begin;
      const diskKiB = Number(execFileSync('du', ['-sk', work], { encoding: 'utf8' }).split(/\s/)[0]);
      const hit = before === downloads;
      expect(hit).toBe(mode !== 'cold');
      measures.push({
        mode,
        size,
        startup,
        setup,
        hit,
        cacheBytes: bytes.length,
        elapsed,
        diskKiB,
        checkRssKiB: Number(test.output),
        estimatedMicros: Math.ceil((WORKSPACE_RATES[size].sliceMicros * elapsed) / WORKSPACE_SLICE_MS),
      });
    }
    expect(await box.destroy()).toEqual({ ok: true });
    expect([...storage.data.keys()]).toEqual(['meter']);
    return measures;
  } finally {
    container.lose();
    container.cleanUp();
  }
}
it.skipIf(process.platform !== 'linux')(
  'checks the same pinned archive and install cold, warm and after a patch restore',
  async () => {
    const counts = process.env.SWARM_EXECUTOR_MATRIX === '10' ? [1, 10] : [1];
    for (const tasks of counts) {
      const samples = [];
      for (let i = 0; i < tasks; i++) samples.push(...(await qualify(i)));
      for (const mode of modes) {
        const rows = samples.filter((row) => row.mode === mode).sort((a, b) => a.setup - b.setup);
        expect(rows).toHaveLength(tasks);
        if (counts.length > 1)
          console.log(
            JSON.stringify({
              tasks,
              mode,
              p50: rows[Math.ceil(tasks * 0.5) - 1]?.setup,
              p95: rows[Math.ceil(tasks * 0.95) - 1]?.setup,
              hits: rows.filter((row) => row.hit).length,
              rows,
            }),
          );
      }
    }
  },
  120_000,
);
