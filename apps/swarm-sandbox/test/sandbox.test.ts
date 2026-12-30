import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Checkpoint, OutputCursor } from '@agentkit-mcp/swarm';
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
  container.cleanUp();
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

/** What a destroyed workspace leaves: how long it ran, for two weeks. */
function expectOnlyReceipt(): void {
  expect([...storage.data.keys()]).toEqual(['meter']);
  expect(storage.data.get('meter')).toMatchObject({ final: true, startedAt: null });
  expect(storage.alarm).toBeGreaterThan(Date.now());
  expect(storage.alarm).toBeLessThanOrEqual(Date.now() + 14 * 24 * 60 * MINUTE);
}

const after = (milliseconds: number) => () => new Promise<void>((resolve) => setTimeout(resolve, milliseconds));

const command = (argv: string[], commandId = 'command-1') => ({
  commandId,
  argv,
  timeoutMs: 10_000,
  maxOutputBytes: 1_000,
});

const sh = (program: string, overrides: { commandId?: string; maxOutputBytes?: number } = {}) => ({
  ...command(['sh', '-c', program]),
  ...overrides,
});

/** What somebody who watches sees. */
async function watch(sandbox: SwarmSandbox, cursor: OutputCursor | null = null) {
  const result = await sandbox.output(cursor);
  if (!result.ok) throw new Error(result.error.message);
  return result.output;
}

// The scripts need GNU tools, as the image has them.
describe.skipIf(process.platform !== 'linux')('the output of a workspace', () => {
  test('is visible while the command still runs, and its end and result after that', async () => {
    const sandbox = start();
    await sandbox.open(request());
    expect(await watch(sandbox)).toBeNull();
    const go = join(container.root, 'go');
    const running = sandbox.exec(sh(`echo first; while [ ! -e ${go} ]; do sleep 0.02; done; exit 3`));
    await vi.waitFor(async () => expect((await watch(sandbox))?.text).toBe('first\n'));
    const during = await watch(sandbox);
    expect(during?.command).toEqual({
      number: 1,
      startedAt: expect.any(Number),
      lastOutputAt: expect.any(Number),
      endedAt: null,
      exitCode: null,
    });
    writeFileSync(go, '');
    expect(await running).toMatchObject({ ok: true, exitCode: 3 });
    const { epoch = '', next = 0 } = during ?? {};
    expect(await watch(sandbox, { epoch, after: next })).toMatchObject({
      text: '',
      missed: false,
      command: { number: 1, endedAt: expect.any(Number), exitCode: 3 },
    });
  });

  test('never shows what was run, nor what the workspace runs for itself', async () => {
    const sandbox = start();
    await sandbox.open(request());
    await sandbox.writeFile('note.txt', bytes('content-of-the-file\n'));
    await sandbox.exec({ ...sh('true; # the-argument'), cwd: '.' });
    expect(await content(sandbox, 'note.txt')).toBe('content-of-the-file\n');
    await change(sandbox);
    await sandbox.stop();
    expect(await watch(sandbox)).toMatchObject({ text: '', command: { number: 1, lastOutputAt: null, exitCode: 0 } });
    expect(JSON.stringify([await watch(sandbox), storage.data.get('live')])).not.toMatch(/argument|content|note/);
  });

  test('is cleaned before it is shown or stored, and the result of the command stays as it is', async () => {
    const secret = `ghp_${'a1B2'.repeat(10)}`;
    const sandbox = start();
    await sandbox.open(request());
    // In two parts with a colour between them, as a program could print it.
    const program = `printf 'token ${secret.slice(0, 9)}'; sleep 0.1; printf '\\033[1m${secret.slice(9)} end\\n'`;
    const result = await sandbox.exec(sh(program));
    expect(result).toMatchObject({ output: `token ${secret.slice(0, 9)}\x1b[1m${secret.slice(9)} end\n` });
    expect(await watch(sandbox)).toMatchObject({ text: 'token [secret removed] end\n' });
    expect(JSON.stringify([...storage.data])).not.toContain('a1B2');
  });

  test('changes no result and stays small when a command prints without end', async () => {
    const sandbox = start();
    await sandbox.open(request());
    const program = 'yes "some words of output" | head -c 10000000; echo; echo last words';
    const result = await sandbox.exec(sh(program, { maxOutputBytes: 5_000 }));
    expect(result).toMatchObject({ ok: true, exitCode: 0, truncated: true, timedOut: false });
    expect(result).toHaveProperty('output', 'some words of output\n'.repeat(239).slice(0, 5_000));
    const seen = await watch(sandbox);
    expect(seen?.text).toMatch(/some words of output\n.*\nlast words\n$/);
    expect(seen?.text.length).toBeLessThanOrEqual(64 * 1024);
    expect((storage.data.get('live') as { text: string }).text.length).toBeLessThanOrEqual(32 * 1024);
  });

  test('is read without waiting, without counting as use and without a container', async () => {
    const sandbox = start();
    await sandbox.open(request());
    await sandbox.exec(sh('echo done'));
    await sandbox.stop();
    await vi.waitFor(() => expect(storage.data.has('live')).toBe(true));
    vi.setSystemTime(Date.now() + MINUTE);
    const before = structuredClone([...storage.data]);
    const { alarm } = storage;
    const calls = container.calls.length;
    expect(await watch(sandbox)).toMatchObject({ text: 'done\n' });
    expect(await watch(start())).toMatchObject({ text: 'done\n' });
    expect([...storage.data]).toEqual(before);
    expect(storage.alarm).toBe(alarm);
    expect(container.calls).toHaveLength(calls);
    expect(container.started).toHaveLength(1);
  });

  test('goes on with the stored end after the object was replaced', async () => {
    const first = start();
    await first.open(request());
    await first.exec(sh('echo before'));
    const old = await watch(first);
    const second = start();
    const cursor = { epoch: old?.epoch ?? '', after: old?.next ?? 0 };
    const seen = await watch(second, cursor);
    expect(seen).toMatchObject({ from: 0, text: 'before\n', missed: true, command: old?.command });
    expect(seen?.epoch).not.toBe(old?.epoch);
    await second.exec(sh('echo after', { commandId: 'command-2' }));
    const next = { epoch: seen?.epoch ?? '', after: seen?.next ?? 0 };
    expect(await watch(second, next)).toMatchObject({ text: 'after\n', missed: false, command: { number: 2 } });
  });

  test('says that the result of a command is not known when its container was lost', async () => {
    fakeWaits();
    const sandbox = start();
    await sandbox.open(request());
    const running = sandbox.exec(sh('echo working; exec sleep 60'));
    await vi.waitFor(async () => expect((await watch(sandbox))?.text).toBe('working\n'));
    container.lose();
    expect(await settled(running, 5 * MINUTE)).toMatchObject({ ok: false, error: { code: 'sandbox_unavailable' } });
    const seen = await watch(sandbox);
    expect(seen).toMatchObject({ text: 'working\n', command: { exitCode: null } });
    expect(seen?.command?.endedAt).not.toBeNull();
  });

  test('does not fail a command when it cannot be stored', async () => {
    const sandbox = start();
    await sandbox.open(request());
    const put = storage.put.bind(storage);
    vi.spyOn(storage, 'put').mockImplementation(async (key, value) => {
      if (key === 'live') throw new Error('the storage is full');
      await put(key, value);
    });
    expect(await sandbox.exec(sh('echo done'))).toMatchObject({ ok: true, exitCode: 0, output: 'done\n' });
    expect(await watch(sandbox)).toMatchObject({ text: 'done\n' });
  });

  test('is gone with the workspace, also that of a command that still runs', async () => {
    const sandbox = start();
    await sandbox.open(request());
    await sandbox.exec(sh('echo old'));
    const running = sandbox.exec(sh('echo new; exec sleep 60', { commandId: 'command-2' }));
    await vi.waitFor(async () => expect((await watch(sandbox))?.text).toBe('old\nnew\n'));
    const destroying = sandbox.destroy();
    expect(await watch(sandbox)).toBeNull();
    expect(await destroying).toEqual({ ok: true });
    expect(await running).toMatchObject({ ok: false });
    expect(await watch(sandbox)).toBeNull();
    expectOnlyReceipt();
    expect(await watch(start())).toBeNull();
  });

  test('is gone at once although the rest of the cleanup has to wait', async () => {
    const sandbox = start(SNAPSHOTS_ON);
    await sandbox.open(request());
    await sandbox.exec(sh('echo done'));
    await sandbox.snapshot();
    (sandbox as TestSandbox).refusals = 1;
    const running = sandbox.exec(sh('echo more; exec sleep 60', { commandId: 'command-2' }));
    await vi.waitFor(async () => expect((await watch(sandbox))?.text).toBe('done\nmore\n'));
    container.before.destroy = async () => {
      expect(storage.data.has('live')).toBe(false);
    };
    expect(await sandbox.destroy()).toMatchObject({ ok: false });
    await running;
    expect(storage.data.has('ledger')).toBe(true);
    expect(storage.data.has('live')).toBe(false);
    expect(await watch(start())).toBeNull();
  });

  test('is not shown again when the object was lost while it began to remove everything', async () => {
    const sandbox = start();
    await sandbox.open(request());
    await sandbox.exec(sh('echo done'));
    storage.data.set('destroying', true);
    expect(storage.data.has('live')).toBe(true);
    expect(await watch(start())).toBeNull();
  });

  test('ends with its command, also when a lost one still prints', async () => {
    fakeWaits();
    const sandbox = start();
    await sandbox.open(request());
    const [go, printed] = ['go', 'printed'].map((name) => join(container.root, name));
    const late = `while [ ! -e ${go} ]; do sleep 0.02; done; echo late; echo > ${printed}`;
    const running = sandbox.exec(sh(`echo working; ${late}`));
    await vi.waitFor(async () => expect((await watch(sandbox))?.text).toBe('working\n'));
    container.letCommandSurvive();
    container.lose();
    expect(await settled(running, 5 * MINUTE)).toMatchObject({ ok: false });
    writeFileSync(go ?? '', '');
    await vi.waitFor(() => expect(existsSync(printed ?? '')).toBe(true));
    await new Promise((resolve) => setImmediate(resolve));
    expect((await watch(sandbox))?.text).toBe('working\n');
  });
});

// The scripts need GNU tools, as the image has them.
describe.skipIf(process.platform !== 'linux')('bounded range reads', () => {
  async function opened() {
    const box = start();
    const result = await box.open(request({ readRanges: true }));
    if (!result.ok || !result.readSession) throw Error('ranged open failed');
    return { box, session: result.readSession };
  }
  const file = (path: string, offset = 0) => ({ path, offset });
  test('compares three legacy reads with one batch for the same three files', async () => {
    const { box, session } = await opened();
    const items = ['one', 'two', 'three'].map((name) => file(name));
    for (const { path } of items) writeFileSync(join(container.directory, path), Buffer.alloc(1024 * 1024, 65));
    for (const batch of [false, true]) {
      const times: number[] = [];
      let transferred = 0,
        largest = 0;
      for (let pass = 0; pass < 5; pass++) {
        const start = performance.now();
        if (batch) {
          const result = await box.readRanges(session, items);
          if (!result.ok) throw Error(result.error.message);
          const n = Buffer.byteLength(JSON.stringify(result));
          transferred += n;
          largest = Math.max(largest, n);
        } else {
          for (const item of items) {
            const result = await box.readFile(item.path);
            if (!result.ok) throw Error(result.error.message);
            transferred += result.content.byteLength;
            largest = Math.max(largest, result.content.byteLength);
            expect(new TextDecoder().decode(result.content).slice(0, 16000)).toHaveLength(16000);
          }
        }
        times.push(performance.now() - start);
      }
      // Peak resident set in a fresh client decoding the largest transfer. No DO memory telemetry in local workerd.
      const peakKiB = Number(
        execFileSync(process.execPath, [
          '-e',
          `
        const b=Buffer.alloc(${largest},65);
        const text=new TextDecoder().decode(b);
        console.log(process.resourceUsage().maxRSS);
      `,
        ]),
      );
      console.info(
        'Local read fixture',
        JSON.stringify({
          batch,
          samples: times.length,
          items: 3,
          rpc: batch ? 1 : 3,
          tools: 3,
          transferred: transferred / 5,
          largest,
          peakKiB,
          p95Ms: Math.ceil(Math.max(...times)),
        }),
      );
      expect(largest).toBeLessThanOrEqual(batch ? 256 * 1024 : 1024 * 1024);
    }
  }, 30000);
  test('slices at source through a UTF-8 chunk boundary at 16 MiB, ordered within one RPC', async () => {
    const { box, session } = await opened();
    const max = 16 * 1024 * 1024;
    const large = join(container.directory, 'large');
    writeFileSync(large, Buffer.concat([Buffer.alloc(65535, 65), Buffer.from('🧰'), Buffer.alloc(max - 65539, 66)]));
    const before = container.calls.filter((x) => x === 'exec').length;
    const read = await box.readRanges(session, [file('removed.txt'), file('large', 65536), file('kept.txt')]);
    if (!read.ok) throw Error(read.error.message);
    expect(container.calls.filter((x) => x === 'exec')).toHaveLength(before + 1);
    expect(read.pages.map((x) => x.text.slice(0, 2))).toEqual(['re', '🧰', 'ke']);
    expect(read.pages[1]).toMatchObject({ start: 65535, next: 81535, truncated: true });
    expect(Buffer.byteLength(JSON.stringify(read))).toBeLessThan(256 * 1024);
    expect(await box.readRanges(session, [file('large', max - 4)], read.revision)).toMatchObject({
      pages: [{ text: 'BB', truncated: false }],
    });
    writeFileSync(large, Buffer.alloc(max + 1, 65));
    expect((await box.readRanges(session, [file('large')])).ok).toBe(false);
  });
  test('denies a mixed batch without partial results, including invalid UTF-8 and binary data after the page', async () => {
    const { box, session } = await opened();
    for (const byte of [0, 255]) {
      writeFileSync(join(container.directory, 'bad'), Buffer.concat([Buffer.alloc(70000, 65), Buffer.of(byte)]));
      const result = await box.readRanges(session, [file('kept.txt'), file('bad')]);
      expect(result.ok).toBe(false);
      expect(result).not.toHaveProperty('pages');
    }
    expect((await box.readRanges(session, [file('kept.txt'), file('../secret')])).ok).toBe(false);
    expect((await box.readRanges('another tenant', [file('kept.txt')])).ok).toBe(false);
    expect((await box.readRanges(session, Array(4).fill(file('kept.txt')))).ok).toBe(false);
  });
  test('retries only the same revision and rejects a queued read racing a write or a restart', async () => {
    const { box, session } = await opened();
    const items = [file('kept.txt'), file('removed.txt')];
    const previous = await box.readRanges(session, items);
    if (!previous.ok) throw Error(previous.error.message);
    expect(await box.readRanges(session, items, previous.revision)).toEqual(previous);
    const [write, read] = await Promise.all([
      box.writeFile('kept.txt', bytes('modified')),
      box.readRanges(session, items),
    ]);
    expect(write.ok).toBe(true);
    expect(read).toMatchObject({ ok: false, error: { code: 'state_conflict' } });
    expect((await box.readRanges(session, items, previous.revision)).ok).toBe(false);
    expect(await box.readRanges(session, items)).toMatchObject({
      pages: [{ text: 'modified' }, { text: 'removed\n' }],
    });
    expect((await start().readRanges(session, items)).ok).toBe(false);
  });
  test('pages a large screened diff at source', async () => {
    const { box, session } = await opened();
    await box.writeFile('kept.txt', bytes('a repeated line\n'.repeat(12500)));
    const result = await box.readRanges(session, [{ path: null, offset: 0 }]);
    if (!result.ok) throw Error(result.error.message);
    expect(result.pages[0]).toMatchObject({ next: 48000, truncated: true });
    expect(await box.readRanges(session, [{ path: null, offset: 48000 }], result.revision)).toMatchObject({
      pages: [{ start: 48000, next: 96000, truncated: true }],
    });
  });
});

describe.skipIf(process.platform !== 'linux')('a workspace', () => {
  test('starts at the pinned commit, without internet and with its own policy', async () => {
    const sandbox = start();
    expect(await sandbox.open(request())).toEqual({
      ok: true,
      origin: 'fresh',
      imageDigest: DIGEST,
      verificationV1: true,
    });
    expect(container.started).toEqual([
      expect.objectContaining({ image: container.images.workspace, enableInternet: false }),
    ]);
    expect([...container.policies.keys()]).toEqual([
      'github.com',
      'registry.npmjs.org',
      'registry.yarnpkg.com',
      'pypi.org',
      'files.pythonhosted.org',
    ]);
    const repository = { repositoryId: 1, repository: 'example/fixture', installationId: null };
    expect(container.policies.get('registry.npmjs.org')).toEqual({ repository, packages: false });
    const head = await sandbox.exec(command(['git', 'rev-parse', 'HEAD']));
    expect(head).toMatchObject({ ok: true, output: `${baseSha}\n` });
  });

  test('a connected coding checkout loses repository and package routes before any agent command, including after attach', async () => {
    const sandbox = start();
    const open = request({ capabilities: ['repo.read', 'sandbox.exec', 'tools.read'] });
    for (const attachOnly of [false, true]) {
      expect(await sandbox.open({ ...open, attachOnly })).toMatchObject({ ok: true });
      expect(container.policies.get('github.com')).toEqual({ repository: null, packages: false });
      expect(container.policies.get('registry.npmjs.org')).toEqual({ repository: null, packages: false });
      expect(await sandbox.exec(command(['git', 'rev-parse', 'HEAD']))).toMatchObject({
        ok: true,
        output: baseSha + '\n',
      });
    }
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
    // Attaching can also resume normal work with prepaid time, so it needs the same check.
    expect(await code(start(), { installationId: 501, attachOnly: true })).toBe('sandbox_unavailable');
    expect(await code(start(), { installationId: 501 })).toBe('sandbox_unavailable');
    expect(await code(start(bound), { installationId: 501 })).toBe('sandbox_unavailable');
  });

  test.each([false, true])('rechecks installation access before recovery, native snapshot %s', async (native) => {
    const mayRestore = vi.fn(async () => true);
    const token = vi.fn(async () => 'unused');
    const env = { ...(native && SNAPSHOTS_ON), REPOSITORY_CREDENTIALS: { mayRestore, token } };
    const sandbox = start(env);
    const installationId = 501;
    expect(await sandbox.open(request({ installationId }))).toMatchObject({ origin: 'fresh' });
    await sandbox.writeFile('kept.txt', bytes('preserved\n'));
    const patch = await change(sandbox);
    const snapshotId = native ? ((await sandbox.snapshot()) as { snapshotId: string }).snapshotId : null;
    if (native) expect(snapshotId).toBeTruthy();
    const resume = request({ installationId, ...saved(patch, { snapshotId }) });
    expect(await sandbox.open({ ...resume, attachOnly: true })).toMatchObject({ origin: 'attached' });
    mayRestore.mockResolvedValueOnce(false).mockResolvedValueOnce(false);
    expect(await sandbox.open({ ...resume, attachOnly: true })).toMatchObject({ error: { code: 'access_revoked' } });
    expect(await sandbox.open(resume)).toMatchObject({ error: { code: 'access_revoked' } });
    container.lose();
    const restarting = start(env);
    mayRestore.mockRejectedValueOnce(new Error('upstream detail')).mockResolvedValueOnce(false);
    const unavailable = await restarting.open(resume);
    expect(unavailable).toMatchObject({ error: { code: 'sandbox_unavailable', retryable: true } });
    expect(JSON.stringify(unavailable)).not.toContain('upstream detail');
    expect(await restarting.open(resume)).toMatchObject({ error: { code: 'access_revoked' } });
    expect(container.started).toHaveLength(1);
    expect(mayRestore).toHaveBeenCalledWith({ installationId, repositoryId: 1 }, 'example/fixture');
    expect(await restarting.open(resume)).toMatchObject({ origin: native ? 'snapshot' : 'patch' });
    expect(await content(restarting, 'kept.txt')).toBe('preserved\n');
    expect(token).not.toHaveBeenCalled();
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
    await container.commandEnded();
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

  test('an automatic install never receives repository authority and private command output stays out of the live stream', async () => {
    const sandbox = start();
    await sandbox.open(request({ capabilities: ['repo.read', 'sandbox.exec', 'sandbox.packages'] }));
    const history: unknown[] = [];
    const capture = container.interceptOutboundHttps.bind(container);
    vi.spyOn(container, 'interceptOutboundHttps').mockImplementation(async (host, handler) => {
      if (host === 'github.com') history.push(handler.props);
      await capture(host, handler);
    });
    const result = await sandbox.exec({ ...sh('printf synthetic_private_manifest'), verification: { packages: true } });
    expect(result).toMatchObject({ ok: true, output: 'synthetic_private_manifest' });
    expect(JSON.stringify(await watch(sandbox))).not.toContain('synthetic_private_manifest');
    expect(history).toMatchObject([
      { repository: null, packages: true },
      { repository: { repositoryId: 1 }, packages: true },
    ]);
    await sandbox.open(request({ capabilities: ['repo.read', 'sandbox.exec'] }));
    await sandbox.exec({ ...sh('true'), verification: { packages: true } });
    expect(history.at(-2)).toMatchObject({ repository: null, packages: false });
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

  test('says that a command was cancelled when its start was cut off by the cleanup', async () => {
    const sandbox = start();
    await sandbox.open(request());
    let cut: () => void = () => {};
    const waiting = new Promise<void>((asked) => {
      container.before.exec = () => {
        delete container.before.exec;
        return new Promise<void>((_, reject) => {
          cut = () => reject(new Error('the process ended before it started'));
          asked();
        });
      };
    });
    const running = sandbox.exec(command(['sleep', '30']));
    await waiting;
    const cancelled = sandbox.cancel('command-1');
    cut();
    await cancelled;
    expect(await running).toMatchObject({ error: { code: 'cancelled' } });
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

  test('verifies an empty save and removes every stale chunk after a shorter save', async () => {
    const sandbox = start();
    await sandbox.open(request());
    await sandbox.writeFile('kept.txt', bytes('x'.repeat(1_100_000)));
    await sandbox.stop();
    expect(storage.data.has('patch:1')).toBe(true);
    const restarted = start();
    expect(await restarted.open(request())).toMatchObject({ origin: 'parked' });
    await restarted.writeFile('kept.txt', bytes('kept\n'));
    await restarted.stop();
    expect([...storage.data.keys()].filter((key) => key.startsWith('patch:'))).toEqual([]);
    expect(storage.data.get('ledger')).toMatchObject({
      parked: { chunks: 0, bytes: 0, sha256: createHash('sha256').digest('hex') },
    });
    expect(await start().open(request())).toMatchObject({ origin: 'parked' });
  });

  test.each([
    'missing',
    'altered',
    'truncated',
    'wrong type',
    'bad count',
    'missing hash',
    'missing size',
    'lost integrity data',
  ])('refuses a %s parked copy after a restart and can use a verified earlier checkpoint', async (damage) => {
    const sandbox = start();
    await sandbox.open(request());
    await sandbox.writeFile('kept.txt', bytes('earlier\n'));
    const earlier = saved(await change(sandbox));
    await sandbox.writeFile('kept.txt', bytes('parked\n'));
    await sandbox.stop();
    const { parked } = storage.data.get('ledger') as { parked: Record<string, unknown> };
    const part = storage.data.get('patch:0') as Uint8Array;
    if (damage === 'missing') storage.data.delete('patch:0');
    if (damage === 'altered')
      storage.data.set('patch:0', bytes(new TextDecoder().decode(part).replace('+parked', '+forged')));
    if (damage === 'truncated') storage.data.set('patch:0', part.slice(0, -1));
    if (damage === 'wrong type') storage.data.set('patch:0', 'wrong');
    if (damage === 'bad count') parked.chunks = 0;
    if (damage === 'missing hash') delete parked.sha256;
    if (damage === 'missing size') delete parked.bytes;
    if (damage === 'lost integrity data') {
      delete parked.bytes;
      delete parked.sha256;
    }
    const restarted = start();
    const refused = { ok: false, error: { code: 'checkpoint_invalid' } };
    expect(await restarted.open(request())).toMatchObject(refused);
    expect(await restarted.open(request({ ...earlier, patch: part }))).toMatchObject(refused);
    expect(container.started).toHaveLength(1);
    expect(await restarted.open(request(earlier))).toMatchObject({ origin: 'patch' });
    expect(await content(restarted, 'kept.txt')).toBe('earlier\n');
  });

  test('will not skip a missing part of a large patch, including a legacy one', async () => {
    const sandbox = start();
    await sandbox.open(request());
    await sandbox.writeFile('kept.txt', bytes('x'.repeat(2_200_000)));
    await sandbox.stop();
    storage.data.delete('patch:1');
    expect(await start().open(request())).toMatchObject({ error: { code: 'checkpoint_invalid' } });
    const { parked } = storage.data.get('ledger') as { parked: Record<string, unknown> };
    delete parked.version;
    delete parked.sha256;
    delete parked.bytes;
    expect(await start().open(request())).toMatchObject({ error: { code: 'checkpoint_invalid' } });
    expect(container.started).toHaveLength(1);
  });

  test('opens an older save as a patch without claiming verified recovery', async () => {
    const sandbox = start();
    await sandbox.open(request());
    await sandbox.writeFile('kept.txt', bytes('legacy\n'));
    await sandbox.stop();
    const { parked } = storage.data.get('ledger') as { parked: Record<string, unknown> };
    delete parked.version;
    delete parked.sha256;
    delete parked.bytes;
    const restarted = start();
    expect(await restarted.open(request())).toMatchObject({ origin: 'patch' });
    expect(await content(restarted, 'kept.txt')).toBe('legacy\n');
    await restarted.stop();
    expect(await start().open(request())).toMatchObject({ origin: 'parked' });
  });

  test('blocks a credential before saving or taking a snapshot and keeps the previous clean patch', async () => {
    const sandbox = start(SNAPSHOTS_ON);
    await sandbox.open(request());
    await sandbox.writeFile('kept.txt', bytes('safe\n'));
    await sandbox.stop();
    const clean = storage.data.get('patch:0');
    await sandbox.open(request());
    const token = ['ghp', 's'.repeat(24)].join('_');
    await sandbox.writeFile('kept.txt', bytes(`${token}\n`));
    expect(await sandbox.snapshot()).toMatchObject({ snapshotId: null });
    expect(container.snapshots.size).toBe(0);
    for (const result of [await sandbox.diff(), await sandbox.stop()]) {
      expect(result).toMatchObject({ ok: false, error: { code: 'invalid_request' } });
      expect(JSON.stringify(result).includes(token)).toBe(false);
    }
    expect(storage.data.get('patch:0')).toEqual(clean);
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls).includes(token)).toBe(false);
    container.lose();
    const restarted = start();
    expect(await restarted.open(request())).toMatchObject({ origin: 'patch' });
    expect(await content(restarted, 'kept.txt')).toBe('safe\n');
  });

  test('checks old and supplied patches for credentials before starting a container', async () => {
    const sandbox = start();
    await sandbox.open(request());
    await sandbox.writeFile('kept.txt', bytes('ordinary\n'));
    await sandbox.stop();
    const { parked } = storage.data.get('ledger') as { parked: Record<string, unknown> };
    delete parked.version;
    delete parked.sha256;
    delete parked.bytes;
    const token = ['npm', 't'.repeat(36)].join('_');
    const bad = bytes(
      new TextDecoder().decode(storage.data.get('patch:0') as Uint8Array).replace('+ordinary', `+${token}`),
    );
    storage.data.set('patch:0', bad);
    const result = await start().open(request(saved(bad)));
    expect(result).toMatchObject({ error: { code: 'checkpoint_invalid' } });
    expect(JSON.stringify(result).includes(token)).toBe(false);
    expect(container.started).toHaveLength(1);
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
    expectOnlyReceipt();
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
    expectOnlyReceipt();

    await sandbox.alarm();
    expectOnlyReceipt();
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
    expectOnlyReceipt();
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
    expectOnlyReceipt();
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
    expectOnlyReceipt();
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
    expectOnlyReceipt();
    vi.setSystemTime(storage.alarm ?? 0);
    await sandbox.alarm();
    expect([...storage.data.keys()]).toEqual([]);
    expect(storage.alarm).toBeNull();
  });
});

describe.skipIf(process.platform !== 'linux')('the time of a workspace', () => {
  const DAY = 24 * 60 * MINUTE;
  const meter = async (sandbox: SwarmSandbox, paidMs = 0) => {
    const answer = await sandbox.fund(paidMs);
    if (!answer.ok) throw new Error(answer.error.code);
    return answer.meter;
  };
  const NONE = { paidMs: 0, usedMs: 0, platformMs: 0, startedAt: null, seenAt: null, final: false, complete: true };

  test('adds up over every start, and an answer includes the time that still runs', async () => {
    const sandbox = start();
    expect(await meter(sandbox, 60 * MINUTE)).toEqual({ ...NONE, paidMs: 60 * MINUTE });
    vi.advanceTimersByTime(MINUTE);
    await sandbox.open(request());
    const startedAt = Date.now();
    vi.advanceTimersByTime(2 * MINUTE);
    expect(await meter(sandbox)).toMatchObject({ usedMs: 2 * MINUTE, startedAt, final: false });
    await sandbox.stop();
    vi.advanceTimersByTime(5 * MINUTE);
    expect(await meter(sandbox)).toMatchObject({ usedMs: 2 * MINUTE, startedAt: null });
    await sandbox.open(request());
    vi.advanceTimersByTime(3 * MINUTE);
    // A restart of the object changes nothing.
    expect(await meter(start())).toMatchObject({ usedMs: 5 * MINUTE, platformMs: 0, complete: true });
  });

  test('keeps the highest paid total, and refuses one that is not a time', async () => {
    const sandbox = start();
    await meter(sandbox, 20 * MINUTE);
    expect(await meter(sandbox, 10 * MINUTE)).toMatchObject({ paidMs: 20 * MINUTE });
    expect(await meter(start(), 0)).toMatchObject({ paidMs: 20 * MINUTE });
    for (const paidMs of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '5'] as number[]) {
      expect(await sandbox.fund(paidMs), String(paidMs)).toMatchObject({ error: { code: 'invalid_request' } });
    }
  });

  test('says that it knows nothing about a workspace without a record, and stores nothing for the question', async () => {
    expect(await start().fund(0)).toMatchObject({ error: { code: 'not_found' } });
    expect(storage.data.size).toBe(0);
    expect(storage.alarm).toBeNull();
  });

  test('forgets a workspace that was paid for but never used', async () => {
    await meter(start(), 20 * MINUTE);
    expect(storage.alarm).toBe(Date.now() + 14 * DAY);
    vi.setSystemTime(storage.alarm ?? 0);
    await start().alarm();
    expect(storage.data.size).toBe(0);
  });

  test('says that the time is incomplete when a container ran before it was counted', async () => {
    await start().open(request());
    storage.data.delete('meter');
    vi.advanceTimersByTime(5 * MINUTE);
    const sandbox = start();
    expect(await meter(sandbox)).toMatchObject({ usedMs: 0, startedAt: Date.now(), complete: false });
    vi.advanceTimersByTime(MINUTE);
    await sandbox.destroy();
    expect(await meter(sandbox)).toMatchObject({ usedMs: MINUTE, final: true, complete: false });
  });

  test('counts a lost container until the loss is noticed, and the time after its last answer as ours', async () => {
    const sandbox = start();
    await meter(sandbox, 60 * MINUTE);
    await sandbox.open(request());
    vi.advanceTimersByTime(2 * MINUTE);
    await sandbox.exec(command(['true']));
    vi.advanceTimersByTime(3 * MINUTE);
    container.lose();
    vi.advanceTimersByTime(MINUTE);
    expect(await meter(start())).toMatchObject({ usedMs: 6 * MINUTE, platformMs: 4 * MINUTE, startedAt: null });
  });

  test('counts a container that is lost just while it is opened again', async () => {
    const sandbox = start();
    await meter(sandbox, 60 * MINUTE);
    await sandbox.open(request());
    vi.advanceTimersByTime(5 * MINUTE);
    container.before.exec = async () => {
      container.answerAgain();
      container.lose();
    };
    expect(await sandbox.open(request())).toMatchObject({ origin: 'fresh' });
    vi.advanceTimersByTime(MINUTE);
    expect(await meter(sandbox)).toMatchObject({ usedMs: 6 * MINUTE, platformMs: 5 * MINUTE });
  });

  test('does not call the time of an earlier container a failed setup', async () => {
    const sandbox = start();
    await meter(sandbox, 60 * MINUTE);
    await sandbox.open(request());
    vi.advanceTimersByTime(5 * MINUTE);
    container.before.exec = () => Promise.reject(new Error('platform error'));
    container.before.destroy = async () => {
      container.answerAgain();
      throw new Error('platform error');
    };
    expect(await sandbox.open(request())).toMatchObject({ ok: false });
    expect(container.running).toBe(false);
    expect(await meter(sandbox)).toMatchObject({ usedMs: 5 * MINUTE, platformMs: 0 });
  });

  test('counts from before the start, so a crash at that moment hides nothing', async () => {
    const sandbox = start();
    await meter(sandbox, 60 * MINUTE);
    let stored: unknown;
    const begin = container.start.bind(container);
    container.start = (options) => {
      stored = structuredClone(storage.data.get('meter'));
      begin(options);
    };
    await sandbox.open(request());
    expect(stored).toMatchObject({ startedAt: Date.now() });
  });

  test('counts a failed setup and calls it ours', async () => {
    const sandbox = start();
    await meter(sandbox, 60 * MINUTE);
    container.before.exec = async () => {
      vi.setSystemTime(Date.now() + MINUTE);
      throw new Error('platform error');
    };
    expect(await sandbox.open(request())).toMatchObject({ ok: false });
    expect(await meter(sandbox)).toMatchObject({ usedMs: MINUTE, platformMs: MINUTE, startedAt: null });
  });

  test('counts on while a container does not end', async () => {
    const sandbox = start();
    await sandbox.open(request());
    vi.advanceTimersByTime(MINUTE);
    container.before.destroy = () => Promise.reject(new Error('platform error'));
    expect(await sandbox.destroy()).toMatchObject({ ok: false });
    vi.advanceTimersByTime(MINUTE);
    expect(await meter(sandbox)).toMatchObject({ usedMs: 2 * MINUTE, final: false });
    container.answerAgain();
    await start().alarm();
    expect(await meter(start())).toMatchObject({ usedMs: 2 * MINUTE, final: true });
  });

  test('keeps the receipt over a repeated removal for two weeks, and refuses to start or pay again', async () => {
    const sandbox = start();
    await meter(sandbox, 60 * MINUTE);
    await sandbox.open(request());
    await sandbox.writeFile('kept.txt', bytes('changed\n'));
    vi.advanceTimersByTime(MINUTE);
    await sandbox.destroy();
    const removed = Date.now();
    const receipt = { ...NONE, paidMs: 60 * MINUTE, usedMs: MINUTE, seenAt: expect.any(Number), final: true };
    expect(await meter(sandbox)).toEqual(receipt);
    expectOnlyReceipt();

    vi.advanceTimersByTime(DAY);
    const later = start();
    expect(await later.destroy()).toEqual({ ok: true });
    expect(await later.open(request())).toMatchObject({ error: { code: 'state_conflict', retryable: false } });
    expect(await later.fund(90 * MINUTE)).toMatchObject({ error: { code: 'state_conflict' } });
    expect(await meter(later, 60 * MINUTE)).toEqual(receipt);
    expect(container.started).toHaveLength(1);
    // The refused calls do not move its end.
    vi.setSystemTime(storage.alarm ?? 0);
    await start().alarm();
    expect(storage.alarm).toBe(removed + 14 * DAY);
    vi.setSystemTime(removed + 14 * DAY);
    await start().alarm();
    expect(storage.data.size).toBe(0);
    expect(storage.alarm).toBeNull();
  });

  test('refuses the payment that comes after the removal of a workspace that never ran', async () => {
    expect(await start().destroy()).toEqual({ ok: true });
    expect(await start().fund(10 * MINUTE)).toMatchObject({ error: { code: 'state_conflict' } });
    // Nothing shows whether it ran before.
    expect(await meter(start())).toMatchObject({ usedMs: 0, final: true, complete: false });
  });

  test('starts again after a removal when nobody ever paid, as before', async () => {
    const sandbox = start();
    await sandbox.open(request());
    vi.advanceTimersByTime(MINUTE);
    await sandbox.destroy();
    expect(await sandbox.open(request())).toMatchObject({ origin: 'fresh' });
    vi.advanceTimersByTime(MINUTE);
    expect(await meter(sandbox)).toMatchObject({ usedMs: 2 * MINUTE, final: false });
  });

  test('has no limit when nobody pays', async () => {
    const sandbox = start();
    await sandbox.open(request());
    for (let round = 0; round < 30; round++) {
      vi.advanceTimersByTime(9 * MINUTE);
      await sandbox.exec(command(['true']));
      expect(storage.alarm).toBe(Date.now() + 10 * MINUTE);
    }
    expect(container.running).toBe(true);
  });

  test('is not used by paying for it', async () => {
    const sandbox = start();
    await sandbox.open(request());
    vi.advanceTimersByTime(9 * MINUTE);
    await meter(sandbox, 60 * MINUTE);
    vi.advanceTimersByTime(MINUTE);
    await sandbox.alarm();
    expect(container.running).toBe(false);
  });

  test('answers a payment while a command runs', async () => {
    const sandbox = start();
    await sandbox.open(request());
    const running = sandbox.exec(command(['sleep', '30']));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await meter(sandbox, 60 * MINUTE)).toMatchObject({ paidMs: 60 * MINUTE });
    await sandbox.cancel('command-1');
    await running;
  });

  test('cancels the command, saves and stops before the paid time ends', async () => {
    const sandbox = start();
    await meter(sandbox, 20 * MINUTE);
    await sandbox.open(request());
    const opened = Date.now();
    await sandbox.writeFile('new.txt', bytes('new\n'));
    expect(storage.alarm).toBe(opened + 10 * MINUTE);
    const running = sandbox.exec({ ...command(['sleep', '3000']), timeoutMs: 50 * MINUTE });
    const queued = sandbox.exec(command(['true'], 'command-2'));
    await new Promise((resolve) => setTimeout(resolve, 200));
    vi.setSystemTime(opened + 10 * MINUTE);
    await sandbox.alarm();
    expect(container.running).toBe(true);
    vi.setSystemTime(opened + 15 * MINUTE);
    await sandbox.alarm();
    // Never later than the save, although a running command is asked for only now and then.
    expect(storage.alarm).toBe(opened + 16 * MINUTE);
    vi.setSystemTime(opened + 16 * MINUTE);
    await sandbox.alarm();
    // Not `cancelled`: nobody asked for that.
    expect(await running).toMatchObject({ error: { code: 'budget_exhausted' } });
    expect(await queued).toMatchObject({ error: { code: 'budget_exhausted' } });
    expect(container.running).toBe(false);
    expect(await meter(sandbox)).toMatchObject({ usedMs: 16 * MINUTE, platformMs: 0, startedAt: null });
    expect(storage.alarm).toBeGreaterThan(opened + 13 * DAY);

    // Nothing starts for the few minutes that are left; paid time brings the work back.
    expect(await sandbox.open(request())).toMatchObject({ error: { code: 'budget_exhausted' } });
    expect(container.started).toHaveLength(1);
    await meter(sandbox, 40 * MINUTE);
    expect(await sandbox.open(request())).toMatchObject({ origin: 'parked' });
    expect(await content(sandbox, 'new.txt')).toBe('new\n');
  });

  test('goes on when more time is paid before the end', async () => {
    const sandbox = start();
    await meter(sandbox, 12 * MINUTE);
    await sandbox.open(request());
    vi.advanceTimersByTime(7 * MINUTE);
    await sandbox.exec(command(['true']));
    await meter(sandbox, 30 * MINUTE);
    vi.advanceTimersByTime(MINUTE);
    await sandbox.alarm();
    expect(container.running).toBe(true);
    expect(storage.alarm).toBeGreaterThan(Date.now());
  });

  test('stops at the paid end also when the limit comes after the start', async () => {
    const sandbox = start();
    await sandbox.open(request());
    await meter(sandbox, 9 * MINUTE);
    expect(storage.alarm).toBe(Date.now() + 5 * MINUTE);
  });

  test('a use at the moment of the save does not put it off', async () => {
    const sandbox = start();
    await meter(sandbox, 12 * MINUTE);
    await sandbox.open(request());
    await sandbox.writeFile('new.txt', bytes('new\n'));
    vi.advanceTimersByTime(8 * MINUTE + 1);
    await sandbox.exec(command(['true']));
    expect(storage.alarm).toBe(Date.now());
    await sandbox.alarm();
    expect(container.running).toBe(false);
    await meter(sandbox, 30 * MINUTE);
    expect(await sandbox.open(request())).toMatchObject({ origin: 'parked' });
  });

  test.each([
    ['ignores that it is cancelled', { reap: after(1) }],
    ['leaves every call but the last unanswered', { reap: never, exec: never }],
    ['cannot be cancelled', { reap: () => Promise.reject(new Error('platform error')) }],
  ])('ends a container before the paid time ends when its command %s', async (_, before) => {
    const sandbox = start();
    await meter(sandbox, 20 * MINUTE);
    await sandbox.open(request());
    const opened = Date.now();
    const running = sandbox.exec({ ...command(['sleep', '3000']), timeoutMs: 50 * MINUTE });
    void running.catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 200));
    fakeWaits();
    container.letCommandSurvive();
    Object.assign(container.before, before);
    let ended = 0;
    container.before.destroy = async () => {
      ended ||= Date.now();
    };
    // The object that ran the command is silent; its alarm comes to a new one after it ended itself.
    let current = sandbox;
    while (Date.now() < opened + 22 * MINUTE) {
      if (storage.alarm !== null && storage.alarm <= Date.now()) {
        storage.alarm = null;
        const aborts = container.aborts;
        await settled(current.alarm(), 5 * MINUTE);
        if (container.aborts > aborts) current = start();
      }
      await settled(never(), 1_000);
    }
    expect(container.running).toBe(false);
    expect(ended).toBeGreaterThan(opened + 15 * MINUTE);
    expect(ended).toBeLessThanOrEqual(opened + 19 * MINUTE + 2_000);
    const { usedMs, platformMs } = await meter(start());
    expect(usedMs).toBeGreaterThanOrEqual(ended - opened);
    expect(usedMs).toBeLessThan(20 * MINUTE);
    expect(platformMs).toBe(0);
  });

  test('ends a container that hangs while its idle work is saved', async () => {
    const sandbox = start();
    await meter(sandbox, 15 * MINUTE);
    await sandbox.open(request());
    const opened = Date.now();
    vi.advanceTimersByTime(10 * MINUTE + 59_000);
    fakeWaits();
    container.before.exec = after(20 * MINUTE);
    // Each call may take its time; here it is the whole save that would last too long.
    Object.assign(sandbox, { answerMs: 30 * MINUTE });
    expect(await settled(sandbox.alarm(), 10 * MINUTE)).toBeUndefined();
    expect(container.running).toBe(false);
    expect(Date.now()).toBeLessThanOrEqual(opened + 14 * MINUTE + 3_000);
  });

  test('counts the time after the paid end in full, and calls it ours', async () => {
    const sandbox = start();
    await meter(sandbox, 20 * MINUTE);
    await sandbox.open(request());
    vi.advanceTimersByTime(23 * MINUTE);
    // The platform delivered the alarm late.
    await start().alarm();
    expect(container.running).toBe(false);
    expect(await meter(start())).toMatchObject({ usedMs: 23 * MINUTE, platformMs: 3 * MINUTE });
  });

  test('tries to save once and then stops, when the work cannot be saved', async () => {
    const sandbox = start();
    await meter(sandbox, 12 * MINUTE);
    await sandbox.open(request());
    rmSync(join(container.directory, '.git'), { recursive: true });
    vi.advanceTimersByTime(8 * MINUTE);
    await sandbox.alarm();
    expect(container.running).toBe(false);
  });

  test('says that the paid time is over also when nobody reports the end of the command', async () => {
    const sandbox = start();
    await meter(sandbox, 20 * MINUTE);
    await sandbox.open(request());
    fakeWaits();
    const running = sandbox.exec({ ...command(['sleep', '3000']), timeoutMs: 50 * MINUTE });
    expect(await settled(running, 2_000)).toBe('still waiting');
    // Its output stays open and no exit code comes, although the container is gone.
    container.letCommandSurvive();
    container.before.reap = () => Promise.reject(new Error('platform error'));
    vi.setSystemTime(Date.now() + 16 * MINUTE);
    await settled(sandbox.alarm(), 5 * MINUTE);
    expect(container.running).toBe(false);
    expect(await settled(running, 5 * MINUTE)).toMatchObject({ error: { code: 'budget_exhausted' } });
  });

  test('still says `cancelled` when the caller cancelled before the paid time ended', async () => {
    const sandbox = start();
    await meter(sandbox, 12 * MINUTE);
    await sandbox.open(request());
    const running = sandbox.exec({ ...command(['sleep', '3000']), timeoutMs: 50 * MINUTE });
    await new Promise((resolve) => setTimeout(resolve, 200));
    let reap = () => {};
    container.before.reap = () => new Promise((resolve) => (reap = resolve));
    const cancelled = sandbox.cancel('command-1');
    vi.advanceTimersByTime(8 * MINUTE);
    const stopping = sandbox.alarm();
    await new Promise((resolve) => setTimeout(resolve, 50));
    container.answerAgain();
    reap();
    await Promise.all([cancelled, stopping]);
    expect(await running).toMatchObject({ error: { code: 'cancelled' } });
  });

  test('does not start a command whose folder is still looked up when the paid time ends', async () => {
    const sandbox = start();
    await meter(sandbox, 12 * MINUTE);
    await sandbox.open(request());
    vi.advanceTimersByTime(8 * MINUTE);
    let stopping: Promise<void> | undefined;
    container.before.exec = async () => {
      container.answerAgain();
      stopping = sandbox.alarm();
      await new Promise((resolve) => setTimeout(resolve, 50));
    };
    const calls = container.calls.length;
    const result = await sandbox.exec({ ...command(['sleep', '2']), cwd: '.' });
    expect(result).toMatchObject({ error: { code: 'budget_exhausted' } });
    await stopping;
    // The folder and the save, but not the command.
    expect(container.calls.slice(calls)).toEqual(['exec', 'exec', 'destroy']);
  });

  test('stops before the paid time ends also when the setup is slow', async () => {
    const sandbox = start();
    await meter(sandbox, 5 * MINUTE);
    fakeWaits();
    const opened = Date.now();
    container.before.exec = after(4.5 * MINUTE);
    let ended = 0;
    container.before.destroy = async () => {
      ended ||= Date.now();
    };
    const opening = sandbox.open(request());
    while (Date.now() < opened + 5 * MINUTE) {
      if (storage.alarm !== null && storage.alarm <= Date.now()) {
        storage.alarm = null;
        void sandbox.alarm();
      }
      await settled(never(), 1_000);
    }
    expect(await opening).toMatchObject({ ok: false });
    expect(container.running).toBe(false);
    expect(ended).toBeGreaterThan(opened);
    expect(ended).toBeLessThanOrEqual(opened + 4 * MINUTE + 3_000);
    expect((await meter(sandbox)).usedMs).toBe(ended - opened);
  });

  test('stops before the paid time ends also when the object dies during the setup', async () => {
    const sandbox = start();
    await meter(sandbox, 5 * MINUTE);
    fakeWaits();
    container.before.exec = never;
    void sandbox.open(request()).catch(() => {});
    await settled(never(), 1_000);
    expect(container.running).toBe(true);
    await pass(4 * MINUTE);
    expect(container.running).toBe(false);
    expect((await meter(start())).usedMs).toBeLessThanOrEqual(4 * MINUTE);
  });

  test('starts nothing when the removal comes just before the start', async () => {
    const sandbox = start();
    let removing: Promise<unknown> | undefined;
    storage.sync = async () => {
      removing ??= sandbox.destroy();
      await new Promise((resolve) => setImmediate(resolve));
    };
    expect(await sandbox.open(request())).toMatchObject({ error: { code: 'sandbox_unavailable' } });
    expect(await removing).toEqual({ ok: true });
    expect(container.started).toHaveLength(0);
    expectOnlyReceipt();
    expect(await meter(sandbox)).toMatchObject({ usedMs: 0, platformMs: 0, seenAt: null, final: true });
  });

  test('keeps a final receipt as it is, also when the first removal never got its answer', async () => {
    const sandbox = start();
    await sandbox.open(request());
    vi.advanceTimersByTime(MINUTE);
    container.before.destroy = () => {
      container.lose();
      return never();
    };
    void sandbox.destroy().catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await sandbox.destroy()).toEqual({ ok: true });
    expectOnlyReceipt();
    const receipt = await meter(sandbox);
    expect(receipt).toMatchObject({ usedMs: MINUTE, platformMs: 0, final: true, complete: true });
    vi.advanceTimersByTime(3 * DAY);
    expect(await meter(sandbox)).toEqual(receipt);
    expect(await meter(start())).toEqual(receipt);
  });

  test('never goes below the last answer when the clock goes back, and says that time is missing', async () => {
    const sandbox = start();
    await meter(sandbox, 60 * MINUTE);
    await sandbox.open(request());
    vi.advanceTimersByTime(10 * MINUTE);
    await sandbox.exec(command(['true']));
    const answered = Date.now();
    vi.setSystemTime(answered - 5 * MINUTE);
    expect(await meter(sandbox)).toMatchObject({ usedMs: 10 * MINUTE, complete: false });
    await sandbox.exec(command(['true']));
    expect(await meter(start())).toMatchObject({ usedMs: 10 * MINUTE, seenAt: answered });
    // It stays so once the clock has caught up.
    vi.setSystemTime(answered + MINUTE);
    await sandbox.stop();
    expect(await meter(start())).toMatchObject({ usedMs: 11 * MINUTE, complete: false });
  });

  test('remembers over a restart when the container answered during a long command', async () => {
    const sandbox = start();
    await sandbox.open(request());
    vi.advanceTimersByTime(50 * MINUTE);
    const running = sandbox.exec({ ...command(['sleep', '30']), timeoutMs: 50 * MINUTE });
    void running.catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 200));
    // What the command printed long after it began.
    vi.advanceTimersByTime(20 * MINUTE);
    (sandbox as unknown as { seen(): void }).seen();
    await sandbox.alarm();
    vi.advanceTimersByTime(MINUTE);
    container.lose();
    expect(await meter(start())).toMatchObject({ usedMs: 71 * MINUTE, platformMs: MINUTE });
  });

  test('takes the first answer to a restarted object as an answer', async () => {
    await start().open(request());
    vi.advanceTimersByTime(5 * MINUTE);
    const restarted = start();
    expect(await meter(restarted)).toMatchObject({ seenAt: Date.now() });
    vi.advanceTimersByTime(MINUTE);
    container.lose();
    expect(await meter(restarted)).toMatchObject({ usedMs: 6 * MINUTE, platformMs: MINUTE });
  });

  test('keeps the container when more is paid during a save that fails', async () => {
    const sandbox = start();
    await meter(sandbox, 12 * MINUTE);
    await sandbox.open(request());
    await sandbox.writeFile('new.txt', bytes('new\n'));
    vi.advanceTimersByTime(8 * MINUTE);
    container.before.exec = async () => {
      container.answerAgain();
      await meter(sandbox, 60 * MINUTE);
      throw new Error('platform error');
    };
    await sandbox.alarm();
    expect(container.running).toBe(true);
    expect(storage.alarm).toBe(Date.now() + 2 * MINUTE);
    expect(await content(sandbox, 'new.txt')).toBe('new\n');
  });

  test('keeps the record of an unused workspace for two weeks after the last payment', async () => {
    await meter(start(), 10 * MINUTE);
    vi.advanceTimersByTime(14 * DAY - 1_000);
    await meter(start(), 20 * MINUTE);
    const paid = Date.now();
    vi.setSystemTime(storage.alarm ?? 0);
    await start().alarm();
    expect(await meter(start())).toMatchObject({ paidMs: 20 * MINUTE });
    expect(storage.alarm).toBe(paid + 14 * DAY);
  });
});

describe.skipIf(process.platform !== 'linux')('native snapshots', () => {
  test.each([
    ['default', {}, 1],
    ['production', { DEPLOY_ENV: 'production', SWARM_G2_LIMITS_ENABLED: 'true' }, 1],
    ['staging G2', { DEPLOY_ENV: 'staging', SWARM_G2_LIMITS_ENABLED: 'true' }, 3],
  ] as const)(
    '%s snapshot expiry survives restart, rejects restore and removes the chain without deleting the patch',
    async (_name, flags, days) => {
      const env = { ...SNAPSHOTS_ON, ...flags };
      const sandbox = start(env);
      await sandbox.open(request());
      await sandbox.writeFile('kept.txt', bytes('changed\n'));
      const patch = await change(sandbox);
      const expiry = Date.now() + days * 24 * 60 * MINUTE;
      expect(await sandbox.snapshot()).toMatchObject({ snapshotId: 'snapshot-1' });
      vi.setSystemTime(Date.now() + MINUTE);
      const { snapshotId } = (await sandbox.snapshot()) as { snapshotId: string };
      container.lose();
      const restarted = start(env);
      await restarted.alarm();
      expect(storage.alarm).toBe(expiry);
      vi.setSystemTime(expiry);
      const restored = await restarted.open(request(saved(patch, { snapshotId })));
      expect(restored).toMatchObject({ origin: 'patch' });
      expect(await restarted.snapshot()).toMatchObject({ snapshotId: null });
      restarted.basis['snapshot-2'] = 'snapshot-1';
      restarted.refusals = 1;
      await restarted.alarm();
      expect(restarted.deleted).toEqual([]);
      expect(storage.alarm).toBe(expiry + MINUTE);
      vi.setSystemTime(expiry + MINUTE);
      await restarted.alarm();
      expect(restarted.deleted).toEqual(['snapshot-2', 'snapshot-1']);
      expect(await content(restarted, 'kept.txt')).toBe('changed\n');
    },
  );

  test('a failed parent deletion cannot revive its longer G2 deadline after a shorter-lived child is gone', async () => {
    const stage = start({ ...SNAPSHOTS_ON, DEPLOY_ENV: 'staging', SWARM_G2_LIMITS_ENABLED: 'true' });
    await stage.open(request());
    await stage.writeFile('kept.txt', bytes('changed\n'));
    const patch = await change(stage);
    const { snapshotId } = (await stage.snapshot()) as { snapshotId: string };
    vi.setSystemTime(Date.now() + MINUTE);
    const fallback = start(SNAPSHOTS_ON);
    expect(await fallback.snapshot()).toMatchObject({ snapshotId: 'snapshot-2' });
    fallback.basis['unremoved-child'] = 'snapshot-1';
    container.lose();
    vi.setSystemTime(Date.now() + 24 * 60 * MINUTE);
    await fallback.alarm();
    expect(fallback.deleted).toEqual(['snapshot-2']);
    expect(storage.alarm).toBe(Date.now() + MINUTE);
    const restarted = start(SNAPSHOTS_ON);
    expect(await restarted.open(request(saved(patch, { snapshotId })))).toMatchObject({ origin: 'patch' });
    await restarted.alarm();
    expect(restarted.deleted).toEqual(['snapshot-1']);
  });

  test('are off by default and without the means to delete them', async () => {
    for (const env of [{}, { NATIVE_SNAPSHOTS: 'on' }, { ...SNAPSHOTS_ON, NATIVE_SNAPSHOTS: 'off' }]) {
      const sandbox = start(env);
      await sandbox.open(request());
      expect(await sandbox.snapshot()).toEqual({ ok: true, snapshotId: null });
    }
    expect(container.snapshots.size).toBe(0);
  });

  /** Start the timeout clock after the preflight Git diff, which takes real time. */
  async function delayedSnapshot(sandbox: SwarmSandbox, delay: number) {
    const taking = vi.fn(after(delay));
    container.before.snapshotContainer = taking;
    const taken = sandbox.snapshot();
    await vi.waitFor(() => expect(taking).toHaveBeenCalledOnce());
    return { taken };
  }

  test.each([
    ['deletes', false],
    ['deletes at once, when the workspace is gone,', true],
  ])('%s a snapshot whose id came too late', async (_, destroyedBefore) => {
    const sandbox = start(SNAPSHOTS_ON);
    await sandbox.open(request());
    fakeWaits();
    const { taken } = await delayedSnapshot(sandbox, 6 * MINUTE);
    expect(await settled(taken, 5 * MINUTE - 5_000)).toBe('still waiting');
    expect(await settled(taken, 10_000)).toEqual({ ok: true, snapshotId: null });
    const destroy = async () => expect(await settled(sandbox.destroy(), MINUTE)).toEqual({ ok: true });
    if (destroyedBefore) await destroy();
    await settled(never(), 2 * MINUTE);
    if (!destroyedBefore) await destroy();
    expect(sandbox.deleted).toEqual(['snapshot-1']);
    expectOnlyReceipt();
  });

  test('retries the deletion of a snapshot that came after the workspace was gone', async () => {
    const sandbox = start(SNAPSHOTS_ON);
    await sandbox.open(request());
    fakeWaits();
    const { taken } = await delayedSnapshot(sandbox, 6 * MINUTE);
    expect(await settled(taken, 6 * MINUTE)).toMatchObject({ snapshotId: null });
    expect(await settled(sandbox.destroy(), MINUTE)).toEqual({ ok: true });
    sandbox.refusals = 1;
    await settled(never(), 2 * MINUTE);
    expect(sandbox.deleted).toEqual([]);
    expect(storage.alarm).not.toBeNull();
    await sandbox.alarm();
    expect(sandbox.deleted).toEqual(['snapshot-1']);
    expectOnlyReceipt();
  });

  test('deletes a late snapshot also when a newer one builds on it', async () => {
    const sandbox = start(SNAPSHOTS_ON);
    sandbox.basis['snapshot-2'] = 'snapshot-1';
    await sandbox.open(request());
    fakeWaits();
    const { taken } = await delayedSnapshot(sandbox, 6 * MINUTE);
    expect(await settled(taken, 6 * MINUTE)).toMatchObject({ snapshotId: null });
    // The late id comes while the next snapshot is being taken, which must not drop it.
    const newer = await delayedSnapshot(sandbox, 2 * MINUTE);
    expect(await settled(newer.taken, 3 * MINUTE)).toMatchObject({ snapshotId: 'snapshot-2' });
    vi.useRealTimers();
    await sandbox.destroy();
    await sandbox.alarm();
    expect(sandbox.deleted).toEqual(['snapshot-2', 'snapshot-1']);
    expectOnlyReceipt();
  });

  test('restarts a test with the saved lockfile and new files when the snapshot is stale', async () => {
    const sandbox = start(SNAPSHOTS_ON);
    await sandbox.open(request());
    await sandbox.writeFile('package-lock.json', bytes('{"lockfileVersion":2}\n'));
    const taken = await sandbox.snapshot();
    if (!taken.ok || !taken.snapshotId) throw new Error('The test needs a snapshot');

    // Only the patch has the new lockfile and test. The interrupted command leaves an unsaved marker.
    const lock = '{"lockfileVersion":3,"packages":{}}\n';
    await sandbox.writeFile('package-lock.json', bytes(lock));
    await sandbox.writeFile(
      'test/check.cjs',
      bytes(`
      const fs = require('node:fs');
      if (require('../package-lock.json').lockfileVersion !== 3 || fs.existsSync('running')) process.exit(1);
      if (process.argv.includes('--wait')) {
        fs.writeFileSync('running', 'yes');
        setTimeout(() => {}, 60_000);
      }
    `),
    );
    const patch = await change(sandbox);
    const checkpoint = saved(patch, { snapshotId: taken.snapshotId });
    const check = ['node', 'test/check.cjs'];
    const running = sandbox.exec(command([...check, '--wait']));
    await vi.waitFor(() => expect(existsSync(join(container.directory, 'running'))).toBe(true));
    container.lose();
    await container.commandEnded();
    expect(await running).toMatchObject({ ok: false, error: { code: 'sandbox_unavailable' } });

    const next = start(SNAPSHOTS_ON);
    expect(await next.open(request(checkpoint))).toMatchObject({ origin: 'patch' });
    expect(container.started.at(-2)).toMatchObject({ containerSnapshot: { id: taken.snapshotId } });
    expect(await content(next, 'package-lock.json')).toBe(lock);
    expect(await next.exec(command(check))).toMatchObject({ ok: true, exitCode: 0 });
    expect(await change(next)).toEqual(patch);
  });

  test('a restored coding snapshot never receives a repository route, even temporarily', async () => {
    const sandbox = start(SNAPSHOTS_ON);
    const capabilities = ['repo.read', 'sandbox.exec', 'tools.read'] as const;
    await sandbox.open(request({ capabilities: [...capabilities] }));
    await sandbox.writeFile('kept.txt', bytes('changed\n'));
    const patch = await change(sandbox);
    const { snapshotId } = (await sandbox.snapshot()) as { snapshotId: string };
    container.lose();
    const policies = vi.spyOn(container, 'interceptOutboundHttps');
    const restored = await sandbox.open(request({ ...saved(patch, { snapshotId }), capabilities: [...capabilities] }));
    expect(restored).toMatchObject({ origin: 'snapshot', offlineCheckout: true });
    expect(policies.mock.calls.length).toBeGreaterThan(0);
    for (const [, handler] of policies.mock.calls) expect(handler.props).toEqual({ repository: null, packages: false });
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
