import { type ChildProcess, execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Checkpoint, LiveOutput, OutputCursor, SandboxCommandResult, SandboxSpec } from '@agentkit-mcp/swarm';
import type { WorkspaceMeter } from '../../src/client.js';
import type { CallerRequest } from './caller-worker.js';
import { type HostedRepository, startUpstream, type Upstream } from './upstream.js';

const APP = fileURLToPath(new URL('../../', import.meta.url));
const WRANGLER = join(createRequire(import.meta.url).resolve('wrangler/package.json'), '../bin/wrangler.js');
export const IMAGE_DIGEST = `sha256:${'a'.repeat(64)}`;

export const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8' }).trim();
const lines = (text: string) => text.split('\n').filter(Boolean);

type Distribute<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** The GitHub Worker for the stack, and the repository it may give access to. */
export interface GitHubSide {
  main: string;
  vars: Record<string, string>;
  repository: HostedRepository;
}

export type Stack = Awaited<ReturnType<typeof startStack>>;

/**
 * Runs both Workers in `wrangler dev` with real containers on the local Docker daemon. `caller` configures
 * another Worker in place of the test caller; the sandbox Worker then runs as shipped, without snapshots
 * and with repository credentials only from the `github` Worker. `repository` is served without one.
 * `secrets` are variables of `caller` that `wrangler dev` does not print.
 */
export async function startStack(
  caller?: { main: string; secrets?: Record<string, string>; [setting: string]: unknown },
  github?: GitHubSide,
  repository?: HostedRepository,
) {
  const token = `ghs_${randomBytes(18).toString('hex')}`;
  const upstream: Upstream = await startUpstream(token, repository ?? github?.repository);
  const directory = mkdtempSync(join(tmpdir(), 'swarm-stack-'));
  const before = new Set(allImages());
  // Part of every container name, so this stack never counts or removes the containers of another one.
  const sandbox = `sandbox-${randomBytes(4).toString('hex')}`;
  const port = await freePort();
  const common = { compatibility_date: '2026-11-01' };
  const { secrets = {}, ...settings } = caller ?? {};
  // In a directory of its own, because every Worker reads the secrets next to its configuration.
  mkdirSync(join(directory, 'caller'));
  writeFileSync(
    join(directory, 'caller/.dev.vars'),
    Object.entries(secrets)
      .map(([name, value]) => `${name}=${JSON.stringify(value)}\n`)
      .join(''),
  );
  writeFileSync(
    join(directory, 'caller/caller.json'),
    JSON.stringify({
      ...common,
      ...(caller ? settings : { main: join(APP, 'test/docker/caller-worker.ts') }),
      name: 'caller',
      services: [
        { binding: 'SANDBOX', service: sandbox, entrypoint: 'SandboxService' },
        ...(github ? [{ binding: 'GITHUB', service: 'github', entrypoint: 'GitHubDelivery' }] : []),
      ],
    }),
  );
  const configs = ['caller/caller', 'sandbox'];
  if (github) {
    configs.push('github');
    const { main, vars } = github;
    writeFileSync(join(directory, 'github.json'), JSON.stringify({ ...common, name: 'github', main, vars }));
  }
  writeFileSync(
    join(directory, 'sandbox.json'),
    JSON.stringify({
      ...common,
      name: sandbox,
      main: join(APP, 'test/docker/sandbox-worker.ts'),
      exports: { SwarmSandbox: { type: 'durable-object', storage: 'sqlite' } },
      durable_objects: { bindings: [{ name: 'SANDBOXES', class_name: 'SwarmSandbox' }] },
      containers: [
        {
          class_name: 'SwarmSandbox',
          scheduling_policy: 'durable_object',
          images: { workspace: { dockerfile: join(APP, 'Dockerfile') } },
        },
      ],
      ...(caller
        ? {
            vars: { UPSTREAM: upstream.url },
            ...(github
              ? {
                  services: [
                    { binding: 'REPOSITORY_CREDENTIALS', service: 'github', entrypoint: 'RepositoryCredentials' },
                  ],
                }
              : {}),
          }
        : {
            services: [{ binding: 'REPOSITORY_CREDENTIALS', service: sandbox, entrypoint: 'TestCredentials' }],
            vars: {
              UPSTREAM: upstream.url,
              TEST_TOKEN: token,
              NATIVE_SNAPSHOTS: 'on',
              CLOUDFLARE_ACCOUNT_ID: 'local',
              SNAPSHOT_API_TOKEN: 'local',
            },
          }),
    }),
  );
  const { CLOUDFLARE_API_TOKEN: _, CLOUDFLARE_ACCOUNT_ID: __, ...env } = process.env;
  const args = [WRANGLER, 'dev', ...configs.flatMap((name) => ['-c', join(directory, `${name}.json`)])];
  const url = `http://127.0.0.1:${port}`;
  let log = '';
  const snapshots: string[] = [];
  let wrangler: ChildProcess;

  async function start(): Promise<void> {
    const child = spawn(
      process.execPath,
      [...args, '--port', String(port), '--inspector-port', '0', '--persist-to', directory],
      {
        cwd: APP,
        env: { ...env, WRANGLER_SEND_METRICS: 'false', CI: '1' },
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    wrangler = child;
    for (const stream of [child.stdout, child.stderr]) stream?.on('data', (chunk) => (log += chunk));
    await until(async () => {
      if (child.exitCode !== null || child.signalCode !== null) throw new Error(`wrangler dev ended:\n${log}`);
      return (await fetch(url).catch(() => null))?.ok === true;
    }, 300_000);
  }

  const left = () => lines(docker('ps', '-aq', '--no-trunc', '--filter', `name=-${sandbox}-`));

  /**
   * Ends `wrangler dev`, which starts the removal of its containers while it exits. So nothing may kill it
   * before that. Its launcher ends only after it, but `pnpm exec` would end at once and hide that it still runs.
   */
  async function stop(): Promise<void> {
    const exited = new Promise((resolve) => wrangler.once('exit', resolve));
    stopGroup(wrangler, 'SIGTERM');
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 10_000))]);
    stopGroup(wrangler, 'SIGKILL');
    await until(() => left().length === 0, 10_000);
  }

  async function call<T>(body: CallerRequest): Promise<T> {
    const response = await fetch(url, { method: 'POST', body: JSON.stringify(body) });
    const result = (await response.json()) as { ok: T } | { code: string; message: string };
    if ('code' in result) throw Object.assign(new Error(result.message), { code: result.code });
    return result.ok;
  }

  async function close() {
    // Whatever is left after a crash goes here.
    await stop().catch(() => {
      const containers = left();
      if (containers.length > 0) docker('rm', '-f', ...containers);
    });
    // Another stack may have made images meanwhile. The log names every image this stack built.
    const own = (image: string) =>
      image.startsWith('cloudflare-dev/') ? log.includes(image) : snapshots.some((id) => image.includes(id));
    const images = allImages().filter((image) => !before.has(image) && own(image));
    if (images.length > 0) docker('rmi', '-f', ...images);
    await upstream.close();
    rmSync(directory, { recursive: true, force: true });
  }

  try {
    await start();
  } catch (error) {
    await close();
    throw new Error(`${String(error)}\n${log}`);
  }

  return {
    upstream,
    token,
    url,
    close,
    /** Ends everything and starts it again on the stored state. Fails when a container outlives the end. */
    async restart() {
      await stop();
      await start();
    },
    log: () => log,
    /** Workspace containers, without the network helpers that `wrangler dev` keeps until it ends. */
    workspaces: ({ stopped = false } = {}) =>
      lines(
        docker(
          'ps',
          '--no-trunc',
          '--filter',
          `name=-${sandbox}-`,
          '--format',
          '{{.ID}} {{.Image}}',
          ...(stopped ? ['-a'] : []),
        ),
      )
        .filter((line) => !line.includes('proxy-everything'))
        .map((line) => line.split(' ')[0] ?? ''),
    workspace(key: string, spec: Omit<SandboxSpec, 'key'>) {
      const send = <T>(body: Distribute<CallerRequest, 'key'>) => call<T>({ ...body, key } as CallerRequest);
      return {
        open: (checkpoint: Checkpoint | null = null, patch: Buffer | null = null) =>
          send<{ origin: string; imageDigest: string }>({
            op: 'open',
            spec: { ...spec, key },
            checkpoint,
            patch: patch?.toString('base64') ?? null,
          }),
        exec: (argv: string[], options: { cwd?: string; timeoutMs?: number; maxOutputBytes?: number } = {}) =>
          send<SandboxCommandResult>({ op: 'exec', argv, timeoutMs: 60_000, maxOutputBytes: 65_536, ...options }),
        abort: (argv: string[], abortAfterMs: number) =>
          send<never>({ op: 'exec', argv, timeoutMs: 60_000, maxOutputBytes: 1_024, abortAfterMs }),
        read: async (path: string) => Buffer.from(await send<string>({ op: 'readFile', path }), 'base64'),
        write: (path: string, content: string | Buffer) =>
          send<null>({ op: 'writeFile', path, content: Buffer.from(content).toString('base64') }),
        diff: async () => Buffer.from(await send<string>({ op: 'diff' }), 'base64'),
        snapshot: async () => {
          const id = await send<string | null>({ op: 'snapshot' });
          if (id) snapshots.push(id);
          return id;
        },
        stop: () => send<null>({ op: 'stop' }),
        fund: (paidMs: number) => send<WorkspaceMeter>({ op: 'fund', paidMs }),
        output: (cursor: OutputCursor | null = null) => send<LiveOutput | null>({ op: 'output', cursor }),
        destroy: () => send<null>({ op: 'destroy' }),
      };
    },
  };
}

/** The places in a container where any line of `text` is, as root and with every process: more than an agent sees. */
export function searchContainer(container: string, text: string): string {
  return spawnSync(
    'docker',
    [
      ...['exec', '-i', container, 'sh', '-c'],
      'grep -rlaF -f - /workspace /home /root /tmp /etc /run /var /proc/[0-9]*/environ /proc/[0-9]*/cmdline',
    ],
    { input: text, encoding: 'utf8', timeout: 60_000 },
  ).stdout;
}

export function checkpointOf(baseSha: string | null, patch: Buffer, snapshotId: string | null = null): Checkpoint {
  const sha256 = createHash('sha256').update(patch).digest('hex');
  return {
    id: 'checkpoint-1',
    baseSha,
    imageDigest: IMAGE_DIGEST,
    patch: { id: 'patch-1', kind: 'patch', mediaType: 'text/x-diff', bytes: patch.length, sha256 },
    snapshotId,
    summary: 'saved by a test',
    createdAt: Date.now(),
  };
}

export async function until(done: () => boolean | Promise<boolean>, timeoutMs = 30_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!(await done())) {
    if (Date.now() > end) throw new Error('Timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

function allImages(): string[] {
  return lines(docker('images', '--format', '{{.Repository}}:{{.Tag}}'));
}

function stopGroup(child: ChildProcess, signal: 'SIGTERM' | 'SIGKILL'): void {
  try {
    if (child.pid) process.kill(-child.pid, signal);
  } catch {
    // Already gone.
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => resolve(typeof address === 'object' && address ? address.port : 0));
    });
  });
}
