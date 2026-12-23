import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Checkpoint } from '@agentkit-mcp/swarm';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { OpenRequest } from '../src/protocol.js';
import { type SandboxEnv, SwarmSandbox } from '../src/sandbox.js';
import { FakeContainer, FakeStorage, never, startObject } from './support/fake-state.js';

const MINUTE = 60_000;
const DIGEST = `sha256:${'a'.repeat(64)}`;
const SNAPSHOTS_ON = { NATIVE_SNAPSHOTS: 'on', CLOUDFLARE_ACCOUNT_ID: 'test', SNAPSHOT_API_TOKEN: 'test' };

class TestSandbox extends SwarmSandbox {
  readonly deleted: string[] = [];
  refusals = 0;
  /** A snapshot that builds on another one keeps it from being deleted. */
  readonly basis: Record<string, string> = {};
  protected override async deleteSnapshot(id: string): Promise<boolean> {
    if (this.refusals-- > 0) return false;
    if (Object.entries(this.basis).some(([child, base]) => base === id && !this.deleted.includes(child))) return false;
    this.deleted.push(id);
    return true;
  }
}

let container: FakeContainer;
let storage: FakeStorage;
let baseSha: string;

const repository = () => join(container.upstream, 'example/fixture.git');
const git = (...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args], {
    cwd: repository(),
    encoding: 'utf8',
  }).trim();

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: 1_000_000_000_000 });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  container = new FakeContainer();
  storage = new FakeStorage();
  mkdirSync(repository(), { recursive: true });
  git('init', '-q');
  writeFileSync(join(repository(), 'kept.txt'), 'kept\n');
  writeFileSync(join(repository(), 'removed.txt'), 'removed\n');
  git('add', '-A');
  git('commit', '-qm', 'base');
  git('config', 'uploadpack.allowAnySHA1InWant', 'true');
  baseSha = git('rev-parse', 'HEAD');
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  rmSync(container.root, { recursive: true, force: true });
});

/** A new instance over the same storage and container is what a restart of the object looks like. */
const start = (env: SandboxEnv = {}) => startObject(container, storage, (ctx) => new TestSandbox(ctx, env));
const bytes = (text: string) => new TextEncoder().encode(text);

function request(overrides: Partial<OpenRequest> = {}): OpenRequest {
  return {
    target: {
      provider: 'github',
      repositoryId: 1,
      repository: 'example/fixture',
      issue: 1,
      baseBranch: 'main',
      baseSha,
    },
    installationId: null,
    capabilities: ['repo.read', 'sandbox.exec'],
    checkpoint: null,
    patch: null,
    ...overrides,
  };
}

function saved(patch: Uint8Array, overrides: Partial<Checkpoint> = {}): Pick<OpenRequest, 'checkpoint' | 'patch'> {
  const sha256 = createHash('sha256').update(patch).digest('hex');
  const checkpoint: Checkpoint = {
    id: 'checkpoint-1',
    baseSha,
    imageDigest: DIGEST,
    patch: { id: 'patch-1', kind: 'patch', mediaType: 'text/x-diff', bytes: patch.byteLength, sha256 },
    snapshotId: null,
    summary: '',
    createdAt: Date.now(),
    ...overrides,
  };
  return { checkpoint, patch };
}

async function content(sandbox: SwarmSandbox, path: string): Promise<string> {
  const file = await sandbox.readFile(path);
  return file.ok ? new TextDecoder().decode(file.content) : file.error.code;
}

async function change(sandbox: SwarmSandbox): Promise<Uint8Array> {
  const result = await sandbox.diff();
  if (!result.ok) throw new Error(result.error.message);
  return result.patch;
}

/** From here on only `settled` lets time pass. */
function fakeWaits(): void {
  const now = Date.now();
  vi.useRealTimers();
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'], now });
}

/** The result of `work` if it comes within this time. */
async function settled<T>(work: Promise<T>, milliseconds: number): Promise<T | 'still waiting' | 'object ended'> {
  let result: T | 'still waiting' | 'object ended' = 'still waiting';
  void work.then(
    (value) => (result = value),
    () => (result = 'object ended'),
  );
  for (let passed = 0; passed < milliseconds && result === 'still waiting'; passed += 1_000) {
    // Lets the processes behind the fake container end too.
    await new Promise((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(1_000);
  }
  return result;
}

/**
 * Lets time pass and delivers each alarm once, in a new object if the last one ended itself. The platform
 * would repeat a failed alarm a few times; the workspace must not depend on that.
 */
async function pass(milliseconds: number, env: SandboxEnv = {}): Promise<number> {
  let alarms = 0;
  let aborts = container.aborts;
  let sandbox = start(env);
  let delivered: Promise<unknown> | undefined;
  for (let passed = 0; passed < milliseconds; passed += 1_000) {
    if (!delivered && storage.alarm !== null && storage.alarm <= Date.now()) {
      storage.alarm = null;
      alarms += 1;
      if (container.aborts > aborts) sandbox = start(env);
      aborts = container.aborts;
      delivered = sandbox.alarm().catch(() => {});
      void delivered.then(() => (delivered = undefined));
    }
    // Lets the processes behind the fake container end too.
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(1_000);
  }
  return alarms;
}

const after = (milliseconds: number) => () => new Promise<void>((resolve) => setTimeout(resolve, milliseconds));

const command = (argv: string[], commandId = 'command-1') => ({
  commandId,
  argv,
  timeoutMs: 10_000,
  maxOutputBytes: 1_000,
});

// The scripts need GNU tools, as the image has them.
describe.skipIf(process.platform !== 'linux')('a workspace', () => {
  test('starts at the pinned commit, without internet and with its own policy', async () => {
    const sandbox = start();
    expect(await sandbox.open(request())).toEqual({ ok: true, origin: 'fresh', imageDigest: DIGEST });
    expect(container.started).toEqual([
      expect.objectContaining({ image: container.images.workspace, enableInternet: false }),
    ]);
    expect([...container.policies.keys()]).toEqual(['github.com', 'registry.npmjs.org', 'registry.yarnpkg.com']);
    const repository = { repositoryId: 1, repository: 'example/fixture', installationId: null };
    expect(container.policies.get('registry.npmjs.org')).toEqual({ repository, packages: false });
    const head = await sandbox.exec(command(['git', 'rev-parse', 'HEAD']));
    expect(head).toMatchObject({ ok: true, output: `${baseSha}\n` });
  });

  test('attaches while it runs and takes over changed capabilities', async () => {
    const sandbox = start();
    await sandbox.open(request());
    expect(await sandbox.open(request({ capabilities: ['repo.read'] }))).toMatchObject({ origin: 'attached' });
    expect(await sandbox.exec(command(['true']))).toMatchObject({ error: { code: 'capability_denied' } });
    expect(container.started).toHaveLength(1);
  });

  test('refuses another target under the same key, a target without the right to read it, and odd names', async () => {
    const sandbox = start();
    const { target } = request();
    if (!target) throw new Error('unreachable');
    const code = async (overrides: Partial<OpenRequest>) => {
      const result = await sandbox.open(request(overrides));
      return result.ok ? result.origin : result.error.code;
    };
    expect(await code({ capabilities: ['sandbox.exec'] })).toBe('capability_denied');
    expect(await code({ target: { ...target, repository: '../fixture' } })).toBe('invalid_request');
    expect(await code({ target: { ...target, baseSha: '--upload-pack=x' } })).toBe('invalid_request');
    expect(await code({})).toBe('fresh');
    expect(await code({ target: { ...target, baseSha: 'b'.repeat(40) } })).toBe('state_conflict');
    expect(await code({ target: null })).toBe('state_conflict');
  });

  test('keeps the approved installation of a workspace, and refuses any other or none', async () => {
    const bound: SandboxEnv = { REPOSITORY_CREDENTIALS: { token: async () => 'unused' } };
    const code = async (sandbox: SwarmSandbox, overrides: Partial<OpenRequest>) => {
      const result = await sandbox.open(request(overrides));
      return result.ok ? result.origin : result.error.code;
    };
    for (const installationId of [0, -1, 1.5, '501', undefined]) {
      expect(await code(start(bound), { installationId } as never), String(installationId)).toBe('invalid_request');
    }
    expect(await code(start(), { installationId: 501 })).toBe('invalid_request');
    expect(container.started).toHaveLength(0);
    expect(await code(start(bound), { installationId: 501 })).toBe('fresh');
    expect(container.policies.get('github.com')).toMatchObject({ repository: { installationId: 501 } });
    expect(await code(start(bound), { installationId: 502 })).toBe('state_conflict');
    expect(await code(start(bound), { installationId: null })).toBe('state_conflict');
    // Work in a running workspace can still be saved once the binding is gone.
    expect(await code(start(), { installationId: 501 })).toBe('attached');
  });

  test('restores a lost container from the base and the patch', async () => {
    const sandbox = start();
    await sandbox.open(request());
    await sandbox.writeFile('kept.txt', bytes('changed\n'));
    await sandbox.writeFile('new/binary.bin', new Uint8Array([0, 255, 10, 0]));
    await sandbox.exec(command(['rm', 'removed.txt']));
    const patch = await change(sandbox);
    container.lose();
    expect(await sandbox.readFile('kept.txt')).toMatchObject({
      error: { code: 'sandbox_unavailable', retryable: true },
    });

    expect(await sandbox.open(request(saved(patch)))).toMatchObject({ origin: 'patch' });
    expect(await content(sandbox, 'kept.txt')).toBe('changed\n');
    expect(await content(sandbox, 'removed.txt')).toBe('not_found');
    expect(await sandbox.readFile('new/binary.bin')).toEqual({ ok: true, content: new Uint8Array([0, 255, 10, 0]) });
    expect(await change(sandbox)).toEqual(patch);
  });

  test('comes back when the container dies just as it is asked whether it still runs', async () => {
    const sandbox = start();
    await sandbox.open(request());
    await sandbox.writeFile('kept.txt', bytes('changed\n'));
    const patch = await change(sandbox);
    const running = sandbox.exec(command(['sleep', '60']));
    await new Promise((resolve) => setTimeout(resolve, 200));
    fakeWaits();
    container.silence();
    container.lose();
    // Nobody reports the end.
    container.running = true;
    expect(await settled(running, 20_000)).toBe('object ended');
    expect(container.aborts).toBe(1);
    vi.useRealTimers();
    container.answerAgain();
    container.running = false;

    const next = start();
    expect(await next.open(request(saved(patch)))).toMatchObject({ origin: 'patch' });
    expect(await content(next, 'kept.txt')).toBe('changed\n');
  });

  test('starts nothing in a container that is just ending', async () => {
    const sandbox = start();
    await sandbox.open(request());
    await sandbox.writeFile('kept.txt', bytes('changed\n'));
    const patch = await change(sandbox);
    const running = sandbox.exec(command(['sleep', '60']));
    await new Promise((resolve) => setTimeout(resolve, 200));
    // The command ends first, and the end of its container is reported a moment later.
    container.silence();
    container.lose();
    container.running = true;
    setTimeout(() => (container.running = false), 300);
    expect(await running).toMatchObject({ error: { code: 'sandbox_unavailable', retryable: true } });
    container.answerAgain();
    expect(container.aborts).toBe(0);
    expect(await sandbox.open(request(saved(patch)))).toMatchObject({ origin: 'patch' });
    expect(await content(sandbox, 'kept.txt')).toBe('changed\n');
  });

  test.each([
    ['open', (sandbox: SwarmSandbox) => sandbox.open(request()), 20_000],
    ['read', (sandbox: SwarmSandbox) => sandbox.readFile('kept.txt'), 20_000],
    ['stop', (sandbox: SwarmSandbox) => sandbox.stop(), 20_000],
    ['destroy', (sandbox: SwarmSandbox) => sandbox.destroy(), 70_000],
  ])('%s ends although the container does not answer, and works after that', async (_, call, milliseconds) => {
    const sandbox = start();
    await sandbox.open(request());
    fakeWaits();
    container.silence();
    expect(await settled(call(sandbox), milliseconds)).toBe('object ended');
    expect(container.aborts).toBe(1);
    vi.useRealTimers();
    container.answerAgain();
    expect(await call(start())).toMatchObject({ ok: true });
  });

  test('does not wait for the time limit of a command whose container is gone', async () => {
    const sandbox = start();
    await sandbox.open(request());
    fakeWaits();
    const running = sandbox.exec({ ...command(['sleep', '60']), timeoutMs: 60 * MINUTE });
    expect(await settled(running, 3_000)).toBe('still waiting');
    // Lost without a word: the command's streams stay open.
    container.running = false;
    expect(await settled(running, 20_000)).toMatchObject({ error: { code: 'sandbox_unavailable' } });
    container.lose();
  });

  test('restores although the base holds files that Git already sees as modified', async () => {
    writeFileSync(join(repository(), 'windows.cs'), 'one\r\ntwo\r\n');
    git('add', '-A');
    git('commit', '-qm', 'windows line endings');
    writeFileSync(join(repository(), '.gitattributes'), '*.cs text\n');
    git('add', '.gitattributes');
    git('commit', '-qm', 'attributes');
    baseSha = git('rev-parse', 'HEAD');
    const sandbox = start();
    await sandbox.open(request());
    await sandbox.writeFile('new.txt', bytes('new\n'));
    const patch = await change(sandbox);
    expect(await sandbox.stop()).toMatchObject({ ok: true });
    expect(await sandbox.open(request())).toMatchObject({ origin: 'parked' });
    expect(await content(sandbox, 'new.txt')).toBe('new\n');
    expect(await change(sandbox)).toEqual(patch);
  });

  test('keeps ignored files that the agent added to Git, over more than one restore', async () => {
    const sandbox = start();
    await sandbox.open(request());
    await sandbox.writeFile('.gitignore', bytes('dist/\n'));
    await sandbox.writeFile('dist/a file.js', bytes('committed\n'));
    await sandbox.writeFile('dist/gone.js', bytes('gone\n'));
    await sandbox.writeFile('dist/ignored.js', bytes('ignored\n'));
    const commit =
      "git add -f 'dist/a file.js' dist/gone.js && git -c user.name=t -c user.email=t@example.invalid commit";
    expect(await sandbox.exec(command(['sh', '-c', `${commit} -qm work`]))).toMatchObject({ exitCode: 0 });
    await sandbox.writeFile('dist/a file.js', bytes('edited\n'));
    await sandbox.exec(command(['rm', 'dist/gone.js']));
    const patch = await change(sandbox);
    for (let round = 0; round < 2; round++) {
      await sandbox.stop();
      expect(await sandbox.open(request())).toMatchObject({ origin: 'parked' });
      expect(await content(sandbox, 'dist/a file.js')).toBe('edited\n');
      expect(await content(sandbox, 'dist/gone.js')).toBe('not_found');
      expect(await content(sandbox, 'dist/ignored.js')).toBe('not_found');
      expect(await change(sandbox)).toEqual(patch);
    }
  });

  test('saves an ignored file of the base while it has a merge conflict', async () => {
    writeFileSync(join(repository(), '.gitignore'), 'kept.txt\n');
    git('add', '-A');
    git('commit', '-qm', 'ignore');
    baseSha = git('rev-parse', 'HEAD');
    const sandbox = start();
    await sandbox.open(request());
    const merge = `git config user.name t; git config user.email t@example.invalid
      git checkout -qb other; echo 1 > kept.txt; git commit -qam a
      git checkout -q --detach "$1"; echo 2 > kept.txt; git commit -qam b; git merge other`;
    expect(await sandbox.exec(command(['sh', '-c', merge, 'sh', baseSha]))).toMatchObject({ exitCode: 1 });
    const patch = await change(sandbox);
    await sandbox.stop();
    expect(await sandbox.open(request())).toMatchObject({ origin: 'parked' });
    expect(await content(sandbox, 'kept.txt')).toContain('<<<<<<<');
    expect(await change(sandbox)).toEqual(patch);
  });

  test('refuses a damaged, missing or foreign checkpoint and leaves no container', async () => {
    const sandbox = start();
    await sandbox.open(request());
    await sandbox.writeFile('kept.txt', bytes('changed\n'));
    const patch = await change(sandbox);
    container.lose();
    const { checkpoint } = saved(patch);
    for (const broken of [
      { checkpoint, patch: null },
      { checkpoint, patch: bytes('something else') },
      saved(patch, { baseSha: 'b'.repeat(40) }),
    ]) {
      expect(await sandbox.open(request(broken))).toMatchObject({ error: { code: 'checkpoint_invalid' } });
      expect(container.running).toBe(false);
    }
    expect(await sandbox.open(request(saved(bytes('not a patch'))))).toMatchObject({ ok: false });
    expect(container.running).toBe(false);
  });

  test('keeps files and commands inside the workspace', async () => {
    const sandbox = start();
    await sandbox.open(request());
    symlinkSync('/etc', join(container.directory, 'escape'));
    symlinkSync('kept.txt', join(container.directory, 'inside'));
    for (const path of ['../x', '/etc/hostname', 'escape/hostname', '', 'a\nb', 'a\0b', '.']) {
      expect(await content(sandbox, path), JSON.stringify(path)).toBe('invalid_request');
      expect(await sandbox.writeFile(path, bytes('x')), path).toMatchObject({ error: { code: 'invalid_request' } });
    }
    for (const cwd of ['..', 'escape', '/etc']) {
      expect(await sandbox.exec({ ...command(['true']), cwd }), cwd).toMatchObject({
        error: { code: 'invalid_request' },
      });
    }
    expect(await content(sandbox, 'inside')).toBe('kept\n');
    expect(await sandbox.exec({ ...command(['pwd']), cwd: '.' })).toMatchObject({ output: `${container.directory}\n` });
  });

  test.each([
    ['with commits', 'git -c user.name=t -c user.email=t@example.invalid commit -q --allow-empty -m nested'],
    ['without commits', 'echo a > file'],
  ])('refuses to save a nested repository %s instead of losing its files', async (_, fill) => {
    const sandbox = start();
    await sandbox.open(request());
    await sandbox.exec(command(['sh', '-c', `git init -q nested && cd nested && ${fill}`]));
    expect(await sandbox.diff()).toMatchObject({ error: { code: 'invalid_request', retryable: false } });
    expect(await sandbox.stop()).toMatchObject({ ok: false });
    expect(container.running).toBe(true);
  });

  test('keeps an ignored file whose name looks like an index stage', async () => {
    const sandbox = start();
    await sandbox.open(request());
    await sandbox.writeFile('.gitignore', bytes('dist/\n'));
    await sandbox.writeFile('dist/a 1\tb.js', bytes('kept\n'));
    await sandbox.exec(command(['git', 'add', '-f', 'dist/a 1\tb.js']));
    expect(new TextDecoder().decode(await change(sandbox))).toContain('+kept');
  });

  test('ignores a nested repository that Git ignores', async () => {
    const sandbox = start();
    await sandbox.open(request());
    await sandbox.writeFile('.gitignore', bytes('cache/\n'));
    await sandbox.exec(command(['git', 'init', '-q', 'cache/nested']));
    expect(await sandbox.diff()).toMatchObject({ ok: true });
  });

  test('limits output and rejects limits out of range', async () => {
    const sandbox = start();
    await sandbox.open(request());
    const loud = { ...command(['sh', '-c', 'yes | head -c 200000']), maxOutputBytes: 10 };
    expect(await sandbox.exec(loud)).toMatchObject({ exitCode: 0, output: 'y\ny\ny\ny\ny\n', truncated: true });
    for (const limits of [
      { timeoutMs: 0 },
      { timeoutMs: Number.NaN },
      { timeoutMs: 1e12 },
      { maxOutputBytes: -1 },
      { maxOutputBytes: 1e12 },
      { argv: [] },
    ]) {
      const result = await sandbox.exec({ ...command(['true']), ...limits });
      expect(result, JSON.stringify(limits)).toMatchObject({ error: { code: 'invalid_request' } });
    }
  });

  test('cancels a running and a queued command, and only those', async () => {
    const sandbox = start();
    await sandbox.open(request());
    const running = sandbox.exec(command(['sleep', '30'], 'running'));
    const queued = sandbox.exec(command(['touch', 'must-not-exist'], 'queued'));
    const next = sandbox.exec(command(['echo', 'ok'], 'next'));
    await sandbox.cancel('queued');
    await new Promise((resolve) => setTimeout(resolve, 200));
    await sandbox.cancel('running');
    expect(await running).toMatchObject({ error: { code: 'cancelled' } });
    expect(await queued).toMatchObject({ error: { code: 'cancelled' } });
    expect(await next).toMatchObject({ output: 'ok\n' });
    expect(await content(sandbox, 'must-not-exist')).toBe('not_found');
  });

  test('starts nothing more to cancel a command that has ended', async () => {
    const sandbox = start();
    await sandbox.open(request());
    const running = sandbox.exec(command(['sleep', '30']));
    await new Promise((resolve) => setTimeout(resolve, 200));
    await sandbox.cancel('command-1');
    expect(await running).toMatchObject({ error: { code: 'cancelled' } });
    expect(container.calls.filter((call) => call === 'reap')).toHaveLength(1);
  });

  test('does not wait without end for the cancel of a command', async () => {
    const sandbox = start();
    await sandbox.open(request());
    const running = sandbox.exec(command(['sleep', '30']));
    await new Promise((resolve) => setTimeout(resolve, 200));
    fakeWaits();
    container.before.reap = never;
    const cancelled = sandbox.cancel('command-1');
    expect(await settled(running, 10_000)).toBe('still waiting');
    expect(await settled(cancelled, 10_000)).toBe('object ended');
    expect(container.aborts).toBe(1);
    container.lose();
  });

  test('refuses a command whose cancel came first, and forgets it after a while', async () => {
    const sandbox = start();
    await sandbox.open(request());
    await sandbox.cancel('late');
    expect(await sandbox.exec(command(['touch', 'must-not-exist'], 'late'))).toMatchObject({
      error: { code: 'cancelled' },
    });
    expect(await content(sandbox, 'must-not-exist')).toBe('not_found');
    vi.setSystemTime(Date.now() + 2 * MINUTE);
    await sandbox.cancel('another');
    expect(await sandbox.exec(command(['true'], 'late'))).toMatchObject({ exitCode: 0 });
  });

  test('attaches only to a workspace that runs, when asked to', async () => {
    const sandbox = start();
    const attach = () => sandbox.open(request({ attachOnly: true }));
    const unavailable = { error: { code: 'sandbox_unavailable' } };
    expect(await attach()).toMatchObject(unavailable);
    await sandbox.open(request());
    expect(await attach()).toMatchObject({ origin: 'attached' });
    await sandbox.writeFile('new.txt', bytes('new\n'));
    await sandbox.stop();
    expect(await attach()).toMatchObject(unavailable);
    expect(container.started).toHaveLength(1);
    expect(await sandbox.open(request())).toMatchObject({ origin: 'parked' });
    container.lose();
    expect(await attach()).toMatchObject(unavailable);
    expect(container.started).toHaveLength(2);
  });

  test('says that nothing was lost when its own saved work comes back, whatever the clocks say', async () => {
    const sandbox = start();
    await sandbox.open(request());
    // Also when there was nothing to save.
    await sandbox.stop();
    expect(await sandbox.open(request())).toMatchObject({ origin: 'parked' });

    await sandbox.writeFile('new.txt', bytes('one\n'));
    const ahead = saved(await change(sandbox), { createdAt: Date.now() + MINUTE });
    await sandbox.writeFile('new.txt', bytes('two\n'));
    await sandbox.stop();
    expect(await sandbox.open(request(ahead))).toMatchObject({ origin: 'parked' });
    expect(await content(sandbox, 'new.txt')).toBe('two\n');
  });

  test('reports the saved work as a patch once something may have happened since', async () => {
    const sandbox = start();
    await sandbox.open(request());
    await sandbox.writeFile('new.txt', bytes('one\n'));
    await sandbox.stop();
    await sandbox.open(request());
    await sandbox.writeFile('new.txt', bytes('two\n'));
    container.lose();
    expect(await sandbox.open(request())).toMatchObject({ origin: 'patch' });
    expect(await content(sandbox, 'new.txt')).toBe('one\n');
  });

  test('still says that nothing was lost when an earlier attempt to come back failed', async () => {
    const sandbox = start();
    await sandbox.open(request());
    await sandbox.writeFile('new.txt', bytes('one\n'));
    await sandbox.stop();
    const { workspace } = container.images;
    delete container.images.workspace;
    expect(await sandbox.open(request())).toMatchObject({ ok: false });
    container.images.workspace = workspace as string;
    const { upstream } = container;
    const hidden = `${upstream}-hidden`;
    renameSync(upstream, hidden);
    expect(await sandbox.open(request())).toMatchObject({ ok: false });
    renameSync(hidden, upstream);
    expect(await start().open(request())).toMatchObject({ origin: 'parked' });
  });

  test('stops after ten idle minutes and continues from its own saved work', async () => {
    const sandbox = start();
    await sandbox.open(request());
    const old = saved(await change(sandbox));
    vi.advanceTimersByTime(MINUTE);
    const large = 'x'.repeat(3_000_000);
    await sandbox.writeFile('large.txt', bytes(large));
    expect(storage.alarm).toBe(Date.now() + 10 * MINUTE);
    vi.advanceTimersByTime(9 * MINUTE);
    await sandbox.alarm();
    expect(container.running).toBe(true);
    expect(storage.alarm).toBe(Date.now() + MINUTE);
    vi.advanceTimersByTime(MINUTE);
    await sandbox.alarm();
    expect(container.running).toBe(false);
    expect(storage.alarm).toBe(Date.now() - 10 * MINUTE + 14 * 24 * 60 * MINUTE);

    // The checkpoint is older than the parked work, which must win even after a restart.
    const restarted = start();
    expect(await restarted.open(request(old))).toMatchObject({ origin: 'parked' });
    expect(await content(restarted, 'large.txt')).toBe(large);
  });

  test('prefers a checkpoint that is newer than the parked work', async () => {
    const sandbox = start();
    await sandbox.open(request());
    await sandbox.writeFile('kept.txt', bytes('parked\n'));
    await sandbox.stop();
    await sandbox.open(request());
    expect(await content(sandbox, 'kept.txt')).toBe('parked\n');
    vi.advanceTimersByTime(MINUTE);
    await sandbox.writeFile('kept.txt', bytes('newer\n'));
    const checkpoint = saved(await change(sandbox));
    container.lose();
    await sandbox.open(request(checkpoint));
    expect(await content(sandbox, 'kept.txt')).toBe('newer\n');
  });

  test('does not pay forever for work that cannot be saved', async () => {
    const sandbox = start();
    await sandbox.open(request());
    rmSync(join(container.directory, '.git'), { recursive: true });
    vi.advanceTimersByTime(10 * MINUTE);
    await sandbox.alarm();
    expect(container.running).toBe(true);
    expect(storage.alarm).toBe(Date.now() + MINUTE);
    for (let attempt = 2; attempt <= 5; attempt++) {
      vi.advanceTimersByTime(MINUTE);
      await sandbox.alarm();
      expect(container.running).toBe(true);
    }
    vi.advanceTimersByTime(MINUTE);
    await sandbox.alarm();
    expect(container.running).toBe(false);
  });

  test.each([
    ['commands', false],
    ['commands and all later calls of the same object', true],
  ])('stops an idle container that leaves %s unanswered', async (_, oneByOne) => {
    await start().open(request());
    const opened = Date.now();
    fakeWaits();
    container.oneByOne = oneByOne;
    container.before.exec = never;
    await pass(14 * MINUTE);
    expect(container.running).toBe(true);
    await pass(3 * MINUTE);
    expect(container.running).toBe(false);
    expect(container.calls.filter((call) => call === 'destroy')).toHaveLength(1);
    // Nothing is left but its removal after two weeks.
    expect(Math.abs((storage.alarm ?? 0) - opened - 14 * 24 * 60 * MINUTE)).toBeLessThan(MINUTE);
  });

  test('tries five times to save, however long ago the last use was and however late the alarms come', async () => {
    const refused = () => Promise.reject(new Error('platform error'));
    await start().open(request());
    // The object ended during a long command, so nothing was stored since that began.
    await start().writeFile('new.txt', bytes('new\n'));
    for (const minutes of [40, 10]) {
      vi.advanceTimersByTime(minutes * MINUTE);
      container.before.exec = refused;
      await start().alarm();
      for (let attempt = 2; attempt <= 5; attempt++) {
        vi.advanceTimersByTime(20 * MINUTE);
        await start().alarm();
        expect(container.running).toBe(true);
      }
      expect(storage.alarm).toBe(Date.now() + MINUTE);
      container.answerAgain();
      // The next use starts the five attempts again.
      expect(await content(start(), 'new.txt')).toBe('new\n');
    }
    vi.advanceTimersByTime(10 * MINUTE);
    await start().alarm();
    expect(container.running).toBe(false);
    expect(await start().open(request())).toMatchObject({ origin: 'parked' });
  });

  test('retries a removal soon that began while an idle container was stopped', async () => {
    const sandbox = start();
    await sandbox.open(request());
    vi.advanceTimersByTime(10 * MINUTE);
    let answer = () => {};
    container.before.destroy = () => new Promise<void>((resolve) => (answer = resolve));
    const alarm = sandbox.alarm();
    await vi.waitFor(() => expect(container.calls.at(-1)).toBe('destroy'));
    container.before.destroy = never;
    void sandbox.destroy().catch(() => {});
    await vi.waitFor(() => expect(container.calls.slice(-2)).toEqual(['destroy', 'destroy']));
    answer();
    await alarm;
    expect(storage.data.get('destroying')).toBe(true);
    expect(storage.alarm).toBeLessThanOrEqual(Date.now() + MINUTE);
  });

  test('goes on removing a container that does not answer until it is gone', async () => {
    const sandbox = start();
    await sandbox.open(request());
    fakeWaits();
    container.silence();
    expect(await settled(sandbox.destroy(), 70_000)).toBe('object ended');
    expect(await pass(20 * MINUTE)).toBeGreaterThan(10);
    expect(container.calls.filter((call) => call === 'destroy').length).toBeGreaterThan(10);
    expect(container.running).toBe(true);
    container.answerAgain();
    await pass(3 * MINUTE);
    expect(container.running).toBe(false);
    expect([...storage.data.keys()]).toEqual([]);
    expect(storage.alarm).toBeNull();
  });

  test('leaves no alarm when it is destroyed before or while its alarm runs', async () => {
    const sandbox = start();
    await sandbox.open(request());
    vi.advanceTimersByTime(10 * MINUTE);
    storage.alarm = null;
    const alarm = sandbox.alarm();
    // The alarm has begun to save the change.
    await vi.waitFor(() => expect(container.calls.at(-1)).toBe('exec'));
    const destroyed = sandbox.destroy();
    await Promise.all([alarm, destroyed]);
    expect(await destroyed).toEqual({ ok: true });
    expect(storage.alarm).toBeNull();
    expect([...storage.data.keys()]).toEqual([]);

    await sandbox.alarm();
    expect(storage.alarm).toBeNull();
    expect([...storage.data.keys()]).toEqual([]);
  });

  test('gives a container that starts five minutes to answer, and no more', async () => {
    const slow = start();
    let answer = () => {};
    container.before.exec = () => new Promise<void>((resolve) => (answer = resolve));
    fakeWaits();
    const slowly = slow.open(request());
    expect(await settled(slowly, 4 * MINUTE)).toBe('still waiting');
    vi.useRealTimers();
    container.answerAgain();
    answer();
    expect(await slowly).toMatchObject({ origin: 'fresh' });
    expect(container.aborts).toBe(0);
    expect(await slow.destroy()).toEqual({ ok: true });

    fakeWaits();
    for (const call of ['exec', 'setInactivityTimeout'] as const) {
      container.before[call] = never;
      const aborts = container.aborts;
      const opened = start().open(request());
      expect(await settled(opened, 5 * MINUTE - 5_000), call).toBe('still waiting');
      expect(await settled(opened, 10_000), call).toBe('object ended');
      expect(container.aborts).toBe(aborts + 1);
      container.answerAgain();
      container.lose();
    }
  });

  test('can still be destroyed after a restart when the container takes no idle limit', async () => {
    await start().open(request());
    fakeWaits();
    container.before.setInactivityTimeout = never;
    expect(await settled(start().destroy(), 20_000)).toEqual({ ok: true });
    expect(container.aborts).toBe(0);
    expect(container.running).toBe(false);
  });

  test('keeps a container alive again after the object restarts', async () => {
    await start().open(request());
    container.inactivityMs = 0;
    start();
    await vi.waitFor(() => expect(container.inactivityMs).toBeGreaterThan(10 * MINUTE));
  });

  test('removes everything, also when nothing exists or it is repeated', async () => {
    const sandbox = start();
    expect(await sandbox.destroy()).toEqual({ ok: true });
    await sandbox.open(request());
    await sandbox.writeFile('new.txt', bytes('x'));
    expect(await sandbox.destroy()).toEqual({ ok: true });
    expect(container.running).toBe(false);
    expect([...storage.data.keys()]).toEqual([]);
    expect(storage.alarm).toBeNull();
    expect(await sandbox.destroy()).toEqual({ ok: true });
    expect(await content(sandbox, 'new.txt')).toBe('sandbox_unavailable');
  });

  test('ends the running command when it is destroyed', async () => {
    const sandbox = start();
    await sandbox.open(request());
    const running = sandbox.exec(command(['sleep', '30']));
    const queued = sandbox.writeFile('late.txt', bytes('x'));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await sandbox.destroy()).toEqual({ ok: true });
    expect(await running).toMatchObject({ error: { code: 'sandbox_unavailable' } });
    expect(await queued).toMatchObject({ error: { code: 'sandbox_unavailable' } });
    expect([...storage.data.keys()]).toEqual([]);
    expect(storage.alarm).toBeNull();
  });

  test('finishes an interrupted cleanup from its alarm after a restart', async () => {
    const sandbox = start(SNAPSHOTS_ON);
    await sandbox.open(request());
    await sandbox.snapshot();
    await sandbox.snapshot();
    container.before.destroy = () => Promise.reject(new Error('platform error'));
    expect(await sandbox.destroy()).toMatchObject({ error: { code: 'sandbox_unavailable', retryable: true } });
    expect(storage.alarm).toBe(Date.now() + MINUTE);

    const restarted = start(SNAPSHOTS_ON);
    expect(await restarted.open(request())).toMatchObject({ error: { code: 'sandbox_unavailable' } });
    container.answerAgain();
    restarted.refusals = 2;
    vi.advanceTimersByTime(MINUTE);
    await restarted.alarm();
    expect(container.running).toBe(false);
    expect(storage.alarm).toBe(Date.now() + MINUTE);
    vi.advanceTimersByTime(MINUTE);
    await restarted.alarm();
    expect(restarted.deleted).toEqual(['snapshot-2', 'snapshot-1']);
    expect([...storage.data.keys()]).toEqual([]);
  });

  test('removes a workspace that nobody used for two weeks', async () => {
    const sandbox = start();
    await sandbox.open(request());
    await sandbox.stop();
    vi.advanceTimersByTime(10 * MINUTE);
    await sandbox.alarm();
    expect(storage.data.size).toBeGreaterThan(0);
    vi.setSystemTime(storage.alarm ?? 0);
    await sandbox.alarm();
    expect([...storage.data.keys()]).toEqual([]);
  });
});

describe.skipIf(process.platform !== 'linux')('native snapshots', () => {
  test('are off by default and without the means to delete them', async () => {
    for (const env of [{}, { NATIVE_SNAPSHOTS: 'on' }, { ...SNAPSHOTS_ON, NATIVE_SNAPSHOTS: 'off' }]) {
      const sandbox = start(env);
      await sandbox.open(request());
      expect(await sandbox.snapshot()).toEqual({ ok: true, snapshotId: null });
    }
    expect(container.snapshots.size).toBe(0);
  });

  test.each([
    ['deletes', false],
    ['deletes at once, when the workspace is gone,', true],
  ])('%s a snapshot whose id came too late', async (_, destroyedBefore) => {
    const sandbox = start(SNAPSHOTS_ON);
    await sandbox.open(request());
    fakeWaits();
    container.before.snapshotContainer = after(6 * MINUTE);
    const taken = sandbox.snapshot();
    expect(await settled(taken, 5 * MINUTE - 5_000)).toBe('still waiting');
    expect(await settled(taken, 10_000)).toEqual({ ok: true, snapshotId: null });
    const destroy = async () => expect(await settled(sandbox.destroy(), MINUTE)).toEqual({ ok: true });
    if (destroyedBefore) await destroy();
    await settled(never(), 2 * MINUTE);
    if (!destroyedBefore) await destroy();
    expect(sandbox.deleted).toEqual(['snapshot-1']);
    expect([...storage.data.keys()]).toEqual([]);
  });

  test('retries the deletion of a snapshot that came after the workspace was gone', async () => {
    const sandbox = start(SNAPSHOTS_ON);
    await sandbox.open(request());
    fakeWaits();
    container.before.snapshotContainer = after(6 * MINUTE);
    expect(await settled(sandbox.snapshot(), 6 * MINUTE)).toMatchObject({ snapshotId: null });
    expect(await settled(sandbox.destroy(), MINUTE)).toEqual({ ok: true });
    sandbox.refusals = 1;
    await settled(never(), 2 * MINUTE);
    expect(sandbox.deleted).toEqual([]);
    expect(storage.alarm).not.toBeNull();
    await sandbox.alarm();
    expect(sandbox.deleted).toEqual(['snapshot-1']);
    expect([...storage.data.keys()]).toEqual([]);
    expect(storage.alarm).toBeNull();
  });

  test('deletes a late snapshot also when a newer one builds on it', async () => {
    const sandbox = start(SNAPSHOTS_ON);
    sandbox.basis['snapshot-2'] = 'snapshot-1';
    await sandbox.open(request());
    fakeWaits();
    container.before.snapshotContainer = after(6 * MINUTE);
    expect(await settled(sandbox.snapshot(), 6 * MINUTE)).toMatchObject({ snapshotId: null });
    // The late id comes while the next snapshot is being taken, which must not drop it.
    container.before.snapshotContainer = after(2 * MINUTE);
    expect(await settled(sandbox.snapshot(), 3 * MINUTE)).toMatchObject({ snapshotId: 'snapshot-2' });
    vi.useRealTimers();
    await sandbox.destroy();
    await sandbox.alarm();
    expect(sandbox.deleted).toEqual(['snapshot-2', 'snapshot-1']);
    expect([...storage.data.keys()]).toEqual([]);
    expect(storage.alarm).toBeNull();
  });

  test('restore only when they are known, of this image and equal to the patch', async () => {
    const sandbox = start(SNAPSHOTS_ON);
    await sandbox.open(request());
    await sandbox.writeFile('kept.txt', bytes('changed\n'));
    const patch = await change(sandbox);
    const { snapshotId } = (await sandbox.snapshot()) as { snapshotId: string };
    const reopen = async (overrides: Partial<Checkpoint>, content = patch) => {
      container.lose();
      const result = await sandbox.open(request(saved(content, { snapshotId, ...overrides })));
      return result.ok ? result.origin : result.error.code;
    };
    expect(await reopen({})).toBe('snapshot');
    expect(await reopen({ snapshotId: 'someone-elses' })).toBe('patch');
    expect(await reopen({ imageDigest: `sha256:${'b'.repeat(64)}` })).toBe('patch');
    expect(await reopen({ imageDigest: null })).toBe('patch');
    expect(await reopen({ baseSha: 'b'.repeat(40) })).toBe('checkpoint_invalid');
    expect(await reopen({ patch: null })).toBe('fresh');

    container.images.workspace = `registry.invalid/workspace@sha256:${'c'.repeat(64)}`;
    expect(await reopen({})).toBe('patch');
    container.images.workspace = `registry.invalid/workspace@${DIGEST}`;
    container.snapshots.clear();
    expect(await reopen({})).toBe('patch');
    expect(await content(sandbox, 'kept.txt')).toBe('changed\n');
  });
});
