import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createSandboxProvider } from '../src/client.js';
import { CONTROL } from '../src/preview-scripts.js';
import type { OpenRequest, PreviewState } from '../src/protocol.js';
import { SwarmSandbox } from '../src/sandbox.js';
import { FakeContainer, FakeStorage, startObject } from './support/fake-state.js';

const MINUTE = 60_000;

let container: FakeContainer;
let storage: FakeStorage;
let baseSha: string;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: 1_000_000_000_000 });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  container = new FakeContainer();
  storage = new FakeStorage();
  const repository = join(container.upstream, 'example/fixture.git');
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args], {
      cwd: repository,
      encoding: 'utf8',
    }).trim();
  mkdirSync(repository, { recursive: true });
  git('init', '-q');
  writeFileSync(join(repository, 'kept.txt'), 'kept\n');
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

const start = () => startObject(container, storage, (ctx) => new SwarmSandbox(ctx, {}));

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

const SERVER = { argv: ['npm', 'run', 'dev'], port: 3000 };
const command = { commandId: 'command-1', argv: ['true'], timeoutMs: 10_000, maxOutputBytes: 1_000 };

async function opened(): Promise<SwarmSandbox> {
  const sandbox = start();
  expect(await sandbox.open(request())).toMatchObject({ ok: true });
  return sandbox;
}

async function withServer(): Promise<SwarmSandbox> {
  const sandbox = await opened();
  expect(await sandbox.startPreview(SERVER)).toMatchObject({ ok: true, preview: { state: 'ready', port: 3000 } });
  container.programs.length = 0;
  container.spared.length = 0;
  return sandbox;
}

/** Holds the next command in the container; answers, once it waits there, with what lets it go on. */
function holdNextCall(): Promise<() => void> {
  return new Promise((waiting) => {
    container.before.exec = () => {
      delete container.before.exec;
      return new Promise<void>((free) => waiting(free));
    };
  });
}

/** Lets a test answer for one mode of the control program, or delay it. */
function onControl(mode: string, answer: { after?: number; code?: number }): () => void {
  const exec = container.exec.bind(container);
  container.exec = async (argv, options) => {
    if (!argv.includes(CONTROL) || argv[argv.indexOf('--') + 1] !== mode) return exec(argv, options);
    if (answer.after) await new Promise((resolve) => setTimeout(resolve, answer.after));
    const real = await exec(argv, options);
    return answer.code === undefined ? real : { ...real, exitCode: Promise.resolve(answer.code) };
  };
  return () => {
    container.exec = exec;
  };
}

async function state(sandbox: SwarmSandbox): Promise<PreviewState> {
  const result = await sandbox.previewStatus();
  if (!result.ok) throw new Error(result.error.message);
  return result.preview;
}

const closed = (reason: string) => ({ state: 'closed', reason, message: expect.any(String) });

/** Only `advance` lets time pass from here on. */
function fakeWaits(): void {
  const now = Date.now();
  vi.useRealTimers();
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'], now });
}

async function advance<T>(work: Promise<T>, milliseconds: number): Promise<T | 'still waiting'> {
  let result: T | 'still waiting' = 'still waiting';
  void work.then((value) => (result = value));
  for (let passed = 0; passed < milliseconds && result === 'still waiting'; passed += 500) {
    await new Promise((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(500);
  }
  return result;
}

// The scripts of a workspace need GNU tools, as the image has them.
describe.skipIf(process.platform !== 'linux')('starting a preview server', () => {
  test('starts it as the workspace user without any credential and waits for an answer on its port', async () => {
    const sandbox = await opened();
    expect(await state(sandbox)).toEqual({ state: 'none' });
    expect(await sandbox.startPreview(SERVER)).toEqual({
      ok: true,
      preview: { state: 'ready', port: 3000, startedAt: Date.now() },
    });
    expect(container.servers).toHaveLength(1);
    const [server] = container.servers;
    expect(server).toMatchObject({ argv: SERVER.argv, user: 'node' });
    expect(Object.keys(server?.environment ?? {}).join(' ')).not.toMatch(/token|key|secret|authorization/i);
    // Nothing had left its session, so one answer is enough.
    expect(container.visits.map(({ port }) => port)).toEqual([3000]);
    expect(container.programs).toContain('spare');
    // What ran there before is gone first.
    expect(container.programs.slice(0, 2)).toEqual(['kill', 'launch']);
    expect(await state(sandbox)).toMatchObject({ state: 'ready', port: 3000 });
  });

  test.each([
    { port: 80 },
    { port: 1023 },
    { port: 65_536 },
    { port: 3000.5 },
    { argv: [] },
    { argv: ['a\0b'] },
    { cwd: '/etc' },
  ])('refuses %j', async (wrong) => {
    const sandbox = await opened();
    expect(await sandbox.startPreview({ ...SERVER, ...wrong })).toMatchObject({
      ok: false,
      error: { code: 'invalid_request' },
    });
    expect(container.servers).toEqual([]);
  });

  test('needs the right to run commands and a running workspace', async () => {
    const sandbox = start();
    expect(await sandbox.startPreview(SERVER)).toMatchObject({ error: { code: 'sandbox_unavailable' } });
    await sandbox.open(request({ capabilities: ['repo.read'] }));
    expect(await sandbox.startPreview(SERVER)).toMatchObject({ error: { code: 'capability_denied' } });
    expect(container.servers).toEqual([]);
  });

  test.each([
    ['no_listener', 'none', 'foreground'],
    ['no_http', 'open', 'HTTP'],
  ] as const)('gives up after a minute as %s, with the fix and the output', async (reason, listeners, fix) => {
    const sandbox = await opened();
    const secret = `ghp_${'a1B2'.repeat(10)}`;
    Object.assign(container.server, { answers: false, listeners, log: `using ${secret}\n\x1b[31mfailed\x1b[0m\n` });
    fakeWaits();
    const starting = sandbox.startPreview(SERVER);
    expect(await advance(starting, 50_000)).toBe('still waiting');
    expect(await state(sandbox)).toMatchObject({ state: 'starting', port: 3000 });
    const result = await advance(starting, 20_000);
    expect(result).toMatchObject({ ok: true, preview: { ...closed(reason), port: 3000 } });
    expect(result).toMatchObject({ preview: { message: expect.stringContaining(fix) } });
    expect(result).toMatchObject({ preview: { output: 'using [secret removed]\nfailed\n' } });
    expect(container.server.alive).toBe(false);
    expect(await state(start())).toMatchObject(closed(reason));
  });

  test('gives up on a server that stays on the loopback address after a few seconds', async () => {
    const sandbox = await opened();
    Object.assign(container.server, { answers: false, listeners: 'loopback' });
    fakeWaits();
    const starting = sandbox.startPreview(SERVER);
    expect(await advance(starting, 4_000)).toBe('still waiting');
    const result = await advance(starting, 8_000);
    expect(result).toMatchObject({ preview: closed('loopback_only') });
    expect(result).toMatchObject({ preview: { message: expect.stringContaining('--host 0.0.0.0') } });
    expect(container.server.alive).toBe(false);
  });

  test.each(['none', 'open'] as const)('starts counting anew when a look finds %s', async (between) => {
    const sandbox = await opened();
    Object.assign(container.server, { answers: false, listeners: 'loopback' });
    fakeWaits();
    const starting = sandbox.startPreview(SERVER);
    for (let round = 0; round < 3; round++) {
      expect(await advance(starting, 3_500)).toBe('still waiting');
      container.server.listeners = between;
      expect(await advance(starting, 1_500)).toBe('still waiting');
      container.server.listeners = 'loopback';
    }
    expect(await advance(starting, 10_000)).toMatchObject({ preview: closed('loopback_only') });
  });

  test('asks three looks to find the loopback address, however long they take', async () => {
    const sandbox = await opened();
    Object.assign(container.server, { answers: false, listeners: 'loopback' });
    fakeWaits();
    // Each look takes longer than the address has to stay as it is.
    onControl('listeners', { after: 6_000 });
    const starting = sandbox.startPreview(SERVER);
    expect(await advance(starting, 15_000)).toBe('still waiting');
    expect(await advance(starting, 20_000)).toMatchObject({ preview: closed('loopback_only') });
  });

  test('does not give up on a loopback address while the server cannot be asked whether it lives', async () => {
    const sandbox = await opened();
    Object.assign(container.server, { answers: false, listeners: 'loopback' });
    fakeWaits();
    const restore = onControl('alive', { code: 126 });
    const starting = sandbox.startPreview(SERVER);
    expect(await advance(starting, 15_000)).toBe('still waiting');
    restore();
    expect(await advance(starting, 5_000)).toMatchObject({ preview: closed('loopback_only') });
  });

  test('refuses a server that answers but listens only on the loopback address', async () => {
    const sandbox = await opened();
    container.server.listeners = 'loopback';
    expect(await sandbox.startPreview(SERVER)).toMatchObject({ preview: closed('loopback_only') });
    expect(container.server.alive).toBe(false);
  });

  test('gives up at once when the server ends', async () => {
    const sandbox = await opened();
    Object.assign(container.server, { answers: false });
    fakeWaits();
    const starting = sandbox.startPreview(SERVER);
    await advance(starting, 2_000);
    container.server.alive = false;
    expect(await advance(starting, 5_000)).toMatchObject({ preview: closed('exited') });
  });

  test('can be stopped while it still starts', async () => {
    const sandbox = await opened();
    Object.assign(container.server, { answers: false });
    fakeWaits();
    const starting = sandbox.startPreview(SERVER);
    await advance(starting, 2_000);
    const stopping = sandbox.stopPreview();
    expect(await advance(starting, 5_000)).toMatchObject({ preview: closed('stopped') });
    expect(await advance(stopping, 5_000)).toMatchObject({ ok: true, preview: closed('stopped') });
    expect(container.server.alive).toBe(false);
  });

  test('does not ask for a second answer when nothing had left the session', async () => {
    const sandbox = await opened();
    const visit = container.getTcpPort.bind(container);
    container.getTcpPort = (port) => {
      if (container.programs.includes('spare')) container.server.answers = false;
      return visit(port);
    };
    fakeWaits();
    expect(await advance(sandbox.startPreview(SERVER), 90_000)).toMatchObject({ preview: { state: 'ready' } });
  });

  test('gives a slow server the rest of the minute after what had left its session is ended', async () => {
    const sandbox = await opened();
    container.server.strangers = 1;
    fakeWaits();
    let slowUntil: number | undefined;
    const visit = container.getTcpPort.bind(container);
    container.getTcpPort = (port) => {
      if (container.programs.includes('spare')) slowUntil ??= Date.now() + 25_000;
      container.server.answers = slowUntil === undefined || Date.now() >= slowUntil;
      return visit(port);
    };
    expect(await advance(sandbox.startPreview(SERVER), 90_000)).toMatchObject({ preview: { state: 'ready' } });
  });

  test('gives a server at least ten seconds again, also when the minute is nearly over', async () => {
    const sandbox = await opened();
    container.server.strangers = 1;
    fakeWaits();
    const firstAt = Date.now() + 55_000;
    let againAt: number | undefined;
    const visit = container.getTcpPort.bind(container);
    container.getTcpPort = (port) => {
      if (container.programs.includes('spare')) againAt ??= Date.now() + 8_000;
      container.server.answers = Date.now() >= (againAt ?? firstAt);
      return visit(port);
    };
    expect(await advance(sandbox.startPreview(SERVER), 90_000)).toMatchObject({ preview: { state: 'ready' } });
  });

  test('refuses a server that answers only until what left its session is ended', async () => {
    const sandbox = await opened();
    container.server.strangers = 1;
    fakeWaits();
    const visit = container.getTcpPort.bind(container);
    container.getTcpPort = (port) => {
      // Gone with the cleanup.
      if (container.programs.includes('spare')) container.server.answers = false;
      return visit(port);
    };
    const result = await advance(sandbox.startPreview(SERVER), 90_000);
    expect(result).toMatchObject({ preview: closed('left_session') });
    expect(result).toMatchObject({ preview: { message: expect.stringContaining('session') } });
    expect(container.server.alive).toBe(false);
  });

  test('is not started when a stop was asked for while it waited its turn', async () => {
    const sandbox = await opened();
    const held = holdNextCall();
    const running = sandbox.exec(command);
    const free = await held;
    const starting = sandbox.startPreview(SERVER);
    expect(await sandbox.stopPreview()).toMatchObject({ ok: true, preview: closed('stopped') });
    free();
    await running;
    expect(await starting).toMatchObject({ preview: closed('stopped') });
    expect(container.servers).toEqual([]);
  });

  test('replaces the server that ran before', async () => {
    const sandbox = await withServer();
    expect(await sandbox.startPreview({ ...SERVER, port: 4000 })).toMatchObject({ preview: { port: 4000 } });
    expect(container.programs.slice(0, 2)).toEqual(['kill', 'launch']);
    expect(await state(sandbox)).toMatchObject({ state: 'ready', port: 4000 });
  });
});

describe.skipIf(process.platform !== 'linux')('a workspace with a preview server', () => {
  test('spares exactly that session around each command and file, and nothing without one', async () => {
    const sandbox = await opened();
    await sandbox.exec(command);
    expect(container.spared.every((spared) => spared === null)).toBe(true);
    await sandbox.startPreview(SERVER);
    container.spared.length = 0;
    await sandbox.exec({ ...command, commandId: 'command-2' });
    await sandbox.writeFile('new.txt', new TextEncoder().encode('new\n'));
    await sandbox.readFile('new.txt');
    expect(container.spared).toEqual(['101 5000', '101 5000', '101 5000']);
    await sandbox.stopPreview();
    container.spared.length = 0;
    await sandbox.exec({ ...command, commandId: 'command-3' });
    expect(container.spared).toEqual([null]);
  });

  test('pauses it while the change is captured and continues it after', async () => {
    const sandbox = await withServer();
    await sandbox.writeFile('kept.txt', new TextEncoder().encode('changed\n'));
    container.programs.length = 0;
    expect(await sandbox.diff()).toMatchObject({ ok: true });
    expect(container.programs).toEqual(['freeze', 'resume']);
    expect(await state(sandbox)).toMatchObject({ state: 'ready' });
  });

  test('continues it when the capture fails', async () => {
    const sandbox = await withServer();
    await sandbox.exec({ ...command, argv: ['git', 'init', '-q', 'nested'] });
    await sandbox.writeFile('nested/file', new TextEncoder().encode('a\n'));
    container.programs.length = 0;
    expect(await sandbox.diff()).toMatchObject({ ok: false, error: { code: 'invalid_request' } });
    expect(container.programs).toEqual(['freeze', 'resume']);
  });

  test.each([
    ['does not come to rest', { freeze: 45 }, ['freeze', 'kill']],
    ['ran during the capture', { resume: 46 }, ['freeze', 'resume', 'kill']],
  ] as const)('ends the server when it %s, and still answers with the change', async (_, found, programs) => {
    const sandbox = await withServer();
    await sandbox.writeFile('kept.txt', new TextEncoder().encode('changed\n'));
    container.programs.length = 0;
    Object.assign(container.server, found);
    const result = await sandbox.diff();
    expect(result.ok && new TextDecoder().decode(result.patch)).toContain('+changed');
    expect(container.programs).toEqual(programs);
    expect(await state(sandbox)).toMatchObject(closed('capture'));
  });

  test('refuses the capture when the server cannot be ended', async () => {
    const sandbox = await withServer();
    Object.assign(container.server, { freeze: 45, kill: 45 });
    expect(await sandbox.diff()).toMatchObject({ ok: false, error: { code: 'sandbox_unavailable' } });
    // Also later, although the preview is closed by now.
    expect(await sandbox.diff()).toMatchObject({ ok: false, error: { code: 'sandbox_unavailable' } });
    // Everything else goes on, so that the workspace can still be opened again.
    expect(await sandbox.open(request())).toMatchObject({ ok: true });
    container.server.kill = 0;
    expect(await sandbox.diff()).toMatchObject({ ok: true });
  });

  test('is closed and its session ended without waiting for the command that runs', async () => {
    const sandbox = await withServer();
    const held = holdNextCall();
    const running = sandbox.exec(command);
    const free = await held;
    expect(await sandbox.stopPreview()).toMatchObject({ ok: true, preview: closed('stopped') });
    // Only the server: ending everything of the user would end the command too.
    expect(container.programs).toEqual(['end']);
    expect(container.server.alive).toBe(false);
    free();
    expect(await running).toMatchObject({ ok: true });
  });

  test('is left to a capture that runs, which ends it and stays exact', async () => {
    const sandbox = await withServer();
    await sandbox.writeFile('kept.txt', new TextEncoder().encode('changed\n'));
    container.programs.length = 0;
    let stopping: Promise<unknown> = Promise.resolve();
    let during: string[] = [];
    container.before.exec = async () => {
      // The first call after the pause is the capture itself.
      if (!container.programs.includes('freeze')) return;
      delete container.before.exec;
      stopping = sandbox.stopPreview('publishing');
      await stopping;
      during = [...container.programs];
    };
    const result = await sandbox.diff();
    expect(result.ok && new TextDecoder().decode(result.patch)).toContain('+changed');
    expect(await stopping).toMatchObject({ ok: true, preview: closed('publishing') });
    expect(during).toEqual(['freeze']);
    // Still asked whether it ran, and then ended instead of continued.
    expect(container.programs).toEqual(['freeze', 'check', 'kill']);
    expect(await state(sandbox)).toMatchObject(closed('publishing'));
  });

  test('does not claim that it has ended when that could not be proven', async () => {
    const sandbox = await withServer();
    container.server.kill = 45;
    expect(await sandbox.stopPreview()).toMatchObject({
      error: { code: 'sandbox_unavailable', message: expect.stringContaining('Call stopPreview again') },
    });
    expect(await state(sandbox)).toMatchObject({
      message: expect.stringContaining('not confirmed to have ended'),
    });
    container.server.kill = 0;
    expect(await sandbox.stopPreview()).toMatchObject({
      preview: { message: expect.not.stringContaining('not confirmed') },
    });
  });

  const later = (seconds: number) => vi.setSystemTime(Date.now() + seconds * 1_000);
  const notListening = { state: 'ready', hint: expect.stringContaining('not listening') };

  test('is closed when nothing has listened on its port for a minute', async () => {
    const sandbox = await withServer();
    container.server.listeners = 'none';
    expect(await state(sandbox)).toMatchObject(notListening);
    // The look after 59 s is then the third, so only the time limit still keeps the preview open.
    expect(await state(sandbox)).toMatchObject(notListening);
    later(59);
    expect(await state(sandbox)).toMatchObject(notListening);
    later(1);
    expect(await state(sandbox)).toMatchObject(closed('no_listener'));
    expect(container.programs).toEqual(['alive', 'alive', 'alive', 'alive', 'tail', 'end']);
  });

  test('is not closed by fewer than three looks, however far apart', async () => {
    const sandbox = await withServer();
    container.server.listeners = 'none';
    expect(await state(sandbox)).toMatchObject(notListening);
    later(120);
    expect(await state(sandbox)).toMatchObject(notListening);
    expect(await state(sandbox)).toMatchObject(closed('no_listener'));
  });

  test('counts anew for a server that was started again', async () => {
    const sandbox = await withServer();
    container.server.listeners = 'none';
    expect(await state(sandbox)).toMatchObject(notListening);
    later(40);
    expect(await state(sandbox)).toMatchObject(notListening);
    expect(await sandbox.startPreview(SERVER)).toMatchObject({ preview: { state: 'ready' } });
    later(40);
    expect(await state(sandbox)).toMatchObject(notListening);
  });

  test.each([
    [
      'something listened',
      async (sandbox: SwarmSandbox) => {
        container.server.listeners = 'open';
        expect(await state(sandbox)).not.toHaveProperty('hint');
        container.server.listeners = 'none';
        return sandbox;
      },
    ],
    [
      'a change was captured',
      async (sandbox: SwarmSandbox) => {
        expect(await sandbox.diff()).toMatchObject({ ok: true });
        return sandbox;
      },
    ],
    ['the object was replaced', async () => start()],
  ] as const)('counts that minute anew after %s', async (_, between) => {
    const sandbox = await withServer();
    container.server.listeners = 'none';
    expect(await state(sandbox)).toMatchObject(notListening);
    later(40);
    const next = await between(sandbox);
    expect(await state(next)).toMatchObject(notListening);
    later(40);
    expect(await state(next)).toMatchObject(notListening);
  });

  test('does not count a look during which a change was captured', async () => {
    const sandbox = await withServer();
    container.server.listeners = 'none';
    expect(await state(sandbox)).toMatchObject(notListening);
    later(61);
    const held = holdNextCall();
    const looking = state(sandbox);
    const free = await held;
    expect(await sandbox.diff()).toMatchObject({ ok: true });
    free();
    const overlapped = await looking;
    expect(overlapped).toMatchObject({ state: 'ready' });
    expect(overlapped).not.toHaveProperty('hint');
    expect(await state(sandbox)).toMatchObject(notListening);
  });

  test('is not looked at while a change is captured', async () => {
    const sandbox = await withServer();
    let during: unknown;
    let programs: string[] = [];
    container.before.exec = async () => {
      if (!container.programs.includes('freeze')) return;
      delete container.before.exec;
      during = await state(sandbox);
      programs = [...container.programs];
    };
    expect(await sandbox.diff()).toMatchObject({ ok: true });
    expect(during).toMatchObject({ state: 'ready' });
    expect(programs).toEqual(['freeze']);
  });

  test('captures only after an end of the server that is under way', async () => {
    const sandbox = await withServer();
    const commandHeld = holdNextCall();
    const running = sandbox.exec(command);
    const freeCommand = await commandHeld;
    const end = holdNextCall();
    const stopping = sandbox.stopPreview();
    const freeEnd = await end;
    let captured = false;
    const diff = sandbox.diff().then((result) => {
      captured = true;
      return result;
    });
    freeCommand();
    await running;
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(captured).toBe(false);
    freeEnd();
    expect(await diff).toMatchObject({ ok: true });
    expect(await stopping).toMatchObject({ preview: closed('stopped') });
  });

  test('is ended after a capture when the close came as it was being continued', async () => {
    const sandbox = await withServer();
    let calls = 0;
    container.before.exec = async () => {
      // After the pause come the capture and then the call that continues the server.
      if (!container.programs.includes('freeze') || ++calls < 2) return;
      delete container.before.exec;
      await sandbox.stopPreview();
    };
    expect(await sandbox.diff()).toMatchObject({ ok: true });
    expect(container.programs).toEqual(['freeze', 'resume', 'end']);
    expect(container.server.alive).toBe(false);
  });

  test('takes a native snapshot only while it is paused', async () => {
    const env = { NATIVE_SNAPSHOTS: 'on', CLOUDFLARE_ACCOUNT_ID: 'test', SNAPSHOT_API_TOKEN: 'test' };
    const sandbox = startObject(container, storage, (ctx) => new SwarmSandbox(ctx, env));
    await sandbox.open(request());
    await sandbox.startPreview(SERVER);
    container.programs.length = 0;
    let during: string[] = [];
    container.before.snapshotContainer = async () => {
      during = [...container.programs];
    };
    expect(await sandbox.snapshot()).toMatchObject({ ok: true, snapshotId: 'snapshot-1' });
    expect(during).toEqual(['freeze']);
    expect(container.programs).toEqual(['freeze', 'resume']);
  });

  test('continues a server that was left paused when the object was replaced', async () => {
    await withServer();
    storage.data.set('preview', { ...(storage.data.get('preview') as object), paused: true });
    const next = start();
    expect(await state(next)).toMatchObject({ state: 'ready' });
    await next.exec(command);
    expect(container.programs).toContain('resume');
    expect(storage.data.get('preview')).toMatchObject({ paused: false });
  });

  test('is continued by a new object by itself, before any operation asks for something', async () => {
    await withServer();
    storage.data.set('preview', { ...(storage.data.get('preview') as object), paused: true });
    // The command can be observed before its receipt is durable. Wait for the receipt itself
    // without calling an operation on the replacement object or relying on real-time polling.
    const save = storage.put.bind(storage);
    const resumed = new Promise<void>((resolve) => {
      vi.spyOn(storage, 'put').mockImplementation(async (key, value) => {
        await save(key, value);
        if (key === 'preview' && (value as { paused: boolean }).paused === false) resolve();
      });
    });
    start();
    await resumed;
    expect(container.programs).toContain('resume');
    expect(storage.data.get('preview')).toMatchObject({ paused: false });
  });

  test('keeps its state when the object is replaced, but trusts the processes over it', async () => {
    await withServer();
    expect(await state(start())).toMatchObject({ state: 'ready', port: 3000 });
    container.server.alive = false;
    container.server.log = 'crashed\n';
    const next = start();
    expect(await state(next)).toMatchObject({ ...closed('exited'), output: 'crashed\n' });
    // What is left of its session is ended at once, the rest before the next operation.
    expect(container.programs).toContain('end');
    container.programs.length = 0;
    await next.exec(command);
    expect(container.programs).toEqual(['kill']);
  });

  test('says that a start was interrupted when its object was replaced', async () => {
    const sandbox = await withServer();
    storage.data.set('preview', { ...(storage.data.get('preview') as object), state: 'starting' });
    expect(await state(start())).toMatchObject(closed('interrupted'));
    expect(await sandbox.exec(command)).toMatchObject({ ok: true });
    expect(container.server.alive).toBe(false);
  });

  test.each([
    ['stopped', (sandbox: SwarmSandbox) => sandbox.stopPreview()],
    ['publishing', (sandbox: SwarmSandbox) => sandbox.stopPreview('publishing')],
    ['workspace_stopped', (sandbox: SwarmSandbox) => sandbox.stop()],
  ] as const)('ends the server for good: %s', async (reason, end) => {
    const sandbox = await withServer();
    expect(await end(sandbox)).toMatchObject({ ok: true });
    expect(container.server.alive).toBe(false);
    expect(await state(sandbox)).toMatchObject(closed(reason));
    expect(await state(start())).toMatchObject(closed(reason));
  });

  test('says that the server is gone with a destroyed workspace and leaves no record of it', async () => {
    const sandbox = await withServer();
    expect(await sandbox.destroy()).toEqual({ ok: true });
    expect(await state(sandbox)).toMatchObject(closed('destroyed'));
    expect([...storage.data.keys()]).toEqual(['meter']);
  });

  test('says that the server is gone with a lost container', async () => {
    const sandbox = await withServer();
    container.lose();
    expect(await state(sandbox)).toMatchObject(closed('container_lost'));
    await sandbox.open(request());
    expect(await state(sandbox)).toMatchObject(closed('container_lost'));
  });

  test('answers about it without counting as use, so the idle limit ends both', async () => {
    const sandbox = await withServer();
    vi.setSystemTime(Date.now() + 9 * MINUTE);
    const before = structuredClone([...storage.data]);
    const { alarm } = storage;
    expect(await state(sandbox)).toMatchObject({ state: 'ready' });
    expect([...storage.data]).toEqual(before);
    expect(storage.alarm).toBe(alarm);
    vi.setSystemTime(Date.now() + 2 * MINUTE);
    await sandbox.alarm();
    expect(container.running).toBe(false);
    expect(await state(sandbox)).toMatchObject(closed('idle'));
  });

  test('ends it before the paid time ends', async () => {
    const sandbox = start();
    await sandbox.fund(10 * MINUTE);
    await sandbox.open(request());
    await sandbox.startPreview(SERVER);
    vi.setSystemTime(Date.now() + 7 * MINUTE);
    await sandbox.alarm();
    expect(await state(sandbox)).toMatchObject(closed('paid_time'));
    expect(container.running).toBe(false);
  });
});

test('the client says that an earlier sandbox cannot run a preview', async () => {
  const provider = createSandboxProvider({ service: {} as never, loadPatch: async () => null });
  for (const call of [
    () => provider.startPreview('key', SERVER),
    () => provider.stopPreview('key'),
    () => provider.previewStatus('key'),
  ]) {
    await expect(call()).rejects.toMatchObject({ error: { code: 'sandbox_unavailable' } });
  }
});
