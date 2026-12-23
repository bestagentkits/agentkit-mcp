/** Prints the numbers in the README: `MEASURE=10 pnpm test:docker measure`. */
import { arch, cpus, release, totalmem } from 'node:os';
import type { SandboxSpec } from '@agentkit-mcp/swarm';
import { afterAll, beforeAll, test } from 'vitest';
import { checkpointOf, docker, type Stack, startStack } from './stack.js';

const samples = Number(process.env.MEASURE ?? 0);
let stack: Stack;

beforeAll(async () => {
  if (samples > 0) stack = await startStack();
});
afterAll(async () => {
  await stack?.close();
});

test.skipIf(samples === 0)('measure', { timeout: 1_800_000 }, async () => {
  const { baseSha } = stack.upstream;
  const capabilities: SandboxSpec['capabilities'] = ['repo.read', 'sandbox.exec', 'sandbox.packages'];
  const target: SandboxSpec['target'] = {
    provider: 'github',
    repositoryId: 1,
    repository: 'example/public',
    issue: null,
    baseBranch: 'main',
    baseSha,
  };
  const results = new Map<string, number[]>();
  const record = (name: string, value: number) => results.set(name, [...(results.get(name) ?? []), value]);
  const time = async <T>(name: string, work: () => Promise<T>): Promise<T> => {
    const started = performance.now();
    const value = await work();
    record(`${name} (ms)`, performance.now() - started);
    return value;
  };
  const cgroup = (container: string, file: string) =>
    Number(docker('exec', container, 'cat', `/sys/fs/cgroup/${file}`));

  // One unmeasured round, so that image layers and code are loaded.
  for (let round = -1; round < samples; round++) {
    if (round === 0) results.clear();
    const empty = stack.workspace(`empty-${round}`, { target: null, installationId: null, capabilities });
    await time('Cold start, no repository', () => empty.open());
    await time('One short command', () => empty.exec(['true']));
    await empty.destroy();

    const workspace = stack.workspace(`repo-${round}`, { target, installationId: null, capabilities });
    await time('Cold start and checkout', () => workspace.open());
    const [container = ''] = stack.workspaces();
    record('Memory in use after checkout (MB)', cgroup(container, 'memory/memory.usage_in_bytes') / 1e6);
    await workspace.exec(['npm', 'install']);
    await workspace.write('src/add.js', 'export const add = (a, b) => a + b;\n');
    const cpuBefore = cgroup(container, 'cpuacct/cpuacct.usage');
    await time('npm test', () => workspace.exec(['npm', 'test']));
    record('CPU time of npm test (ms)', (cgroup(container, 'cpuacct/cpuacct.usage') - cpuBefore) / 1e6);
    record('Peak memory of the whole run (MB)', cgroup(container, 'memory/memory.max_usage_in_bytes') / 1e6);
    record('Disk written (MB)', Number(docker('inspect', '--size', '-f', '{{.SizeRw}}', container)) / 1e6);
    const idleBefore = cgroup(container, 'cpuacct/cpuacct.usage');
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    record('CPU time while idle for 5 s (ms)', (cgroup(container, 'cpuacct/cpuacct.usage') - idleBefore) / 1e6);
    const patch = await time('Save the change', () => workspace.diff());
    const snapshotId = await time('Native snapshot', () => workspace.snapshot());
    docker('kill', container);
    await time('Restore from base and patch', () => workspace.open(checkpointOf(baseSha, patch), patch));
    docker('kill', ...stack.workspaces());
    const { origin } = await time('Restore from native snapshot', () =>
      workspace.open(checkpointOf(baseSha, patch, snapshotId), patch),
    );
    if (origin !== 'snapshot') throw new Error(`Expected a snapshot restore, got ${origin}`);
    if (round === 0) {
      const [current = ''] = stack.workspaces();
      const limits = '{{.HostConfig.NanoCpus}} {{.HostConfig.CpuQuota}} {{.HostConfig.Memory}} {{.HostConfig.Runtime}}';
      console.log(
        'container limits (nano CPUs, CPU quota, memory, runtime):',
        docker('inspect', '-f', limits, current),
      );
    }
    await time('Destroy', () => workspace.destroy());
  }

  const machine = `${cpus().length} x ${cpus()[0]?.model}, ${(totalmem() / 2 ** 30).toFixed(1)} GiB`;
  const rows = [...results].map(([name, values]) => {
    const sorted = values.toSorted((a, b) => a - b);
    const at = (part: number) => (sorted[Math.round((sorted.length - 1) * part)] ?? 0).toFixed(1);
    return `| ${name} | ${at(0)} | ${at(0.5)} | ${at(1)} |`;
  });
  const version = docker('version', '-f', '{{.Server.Version}}');
  console.log(
    [
      `${machine}, Linux ${release()} ${arch()}, Docker ${version}, ${samples} samples`,
      '',
      '| Measured | Lowest | Median | Highest |',
      '| --- | ---: | ---: | ---: |',
      ...rows,
    ].join('\n'),
  );
});
