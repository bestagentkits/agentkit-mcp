import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Checkpoint, SandboxCommandResult, SandboxSpec } from '@agentkit-mcp/swarm';
import type { CallerRequest } from './caller-worker.js';
import { startUpstream, type Upstream } from './upstream.js';

const APP = fileURLToPath(new URL('../../', import.meta.url));
export const IMAGE_DIGEST = `sha256:${'a'.repeat(64)}`;

export const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8' }).trim();
const lines = (text: string) => text.split('\n').filter(Boolean);

type Distribute<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export type Stack = Awaited<ReturnType<typeof startStack>>;

/** Runs both Workers in `wrangler dev` with real containers on the local Docker daemon. */
export async function startStack() {
  const token = `ghs_${randomBytes(18).toString('hex')}`;
  const upstream: Upstream = await startUpstream(token);
  const directory = mkdtempSync(join(tmpdir(), 'swarm-stack-'));
  const before = new Set([...allContainers(), ...allImages()]);
  const port = await freePort();
  const common = { compatibility_date: '2026-11-01' };
  writeFileSync(
    join(directory, 'caller.json'),
    JSON.stringify({
      ...common,
      name: 'caller',
      main: join(APP, 'test/docker/caller-worker.ts'),
      services: [{ binding: 'SANDBOX', service: 'sandbox', entrypoint: 'SandboxService' }],
    }),
  );
  writeFileSync(
    join(directory, 'sandbox.json'),
    JSON.stringify({
      ...common,
      name: 'sandbox',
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
      services: [{ binding: 'REPOSITORY_CREDENTIALS', service: 'sandbox', entrypoint: 'TestCredentials' }],
      vars: {
        UPSTREAM: upstream.url,
        TEST_TOKEN: token,
        NATIVE_SNAPSHOTS: 'on',
        CLOUDFLARE_ACCOUNT_ID: 'local',
        SNAPSHOT_API_TOKEN: 'local',
      },
    }),
  );
  const { CLOUDFLARE_API_TOKEN: _, CLOUDFLARE_ACCOUNT_ID: __, ...env } = process.env;
  const args = ['exec', 'wrangler', 'dev', '-c', join(directory, 'caller.json'), '-c', join(directory, 'sandbox.json')];
  const wrangler = spawn(
    'pnpm',
    [...args, '--port', String(port), '--inspector-port', '0', '--persist-to', directory],
    {
      cwd: APP,
      env: { ...env, WRANGLER_SEND_METRICS: 'false', CI: '1' },
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let log = '';
  for (const stream of [wrangler.stdout, wrangler.stderr]) stream?.on('data', (chunk) => (log += chunk));

  const url = `http://127.0.0.1:${port}`;

  async function call<T>(body: CallerRequest): Promise<T> {
    const response = await fetch(url, { method: 'POST', body: JSON.stringify(body) });
    const result = (await response.json()) as { ok: T } | { code: string; message: string };
    if ('code' in result) throw Object.assign(new Error(result.message), { code: result.code });
    return result.ok;
  }

  async function close() {
    const exited = new Promise((resolve) => wrangler.once('exit', resolve));
    stopGroup(wrangler, 'SIGTERM');
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 10_000))]);
    stopGroup(wrangler, 'SIGKILL');
    // `wrangler dev` removes its containers itself; whatever is left after a crash goes here.
    const left = () => allContainers().filter((id) => !before.has(id));
    await until(() => left().length === 0, 10_000).catch(() => docker('rm', '-f', ...left()));
    const images = allImages().filter((image) => !before.has(image) && /snap|sandbox/.test(image));
    if (images.length > 0) docker('rmi', '-f', ...images);
    await upstream.close();
    rmSync(directory, { recursive: true, force: true });
  }

  try {
    await until(async () => {
      if (wrangler.exitCode !== null) throw new Error(`wrangler dev ended:\n${log}`);
      return (await fetch(url).catch(() => null))?.ok === true;
    }, 300_000);
  } catch (error) {
    await close();
    throw new Error(`${String(error)}\n${log}`);
  }

  return {
    upstream,
    token,
    close,
    log: () => log,
    /** Workspace containers, without the network helpers that `wrangler dev` keeps until it ends. */
    workspaces: ({ stopped = false } = {}) =>
      lines(docker('ps', '--no-trunc', '--format', '{{.ID}} {{.Image}}', ...(stopped ? ['-a'] : [])))
        .filter((line) => !line.includes('proxy-everything'))
        .map((line) => line.split(' ')[0] ?? '')
        .filter((id) => !before.has(id)),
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
        snapshot: () => send<string | null>({ op: 'snapshot' }),
        stop: () => send<null>({ op: 'stop' }),
        destroy: () => send<null>({ op: 'destroy' }),
      };
    },
  };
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

function allContainers(): string[] {
  return lines(docker('ps', '-aq', '--no-trunc'));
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
