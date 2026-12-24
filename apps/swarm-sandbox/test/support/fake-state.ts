import { type ChildProcess, spawn } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import type { EgressPolicy } from '../../src/egress.js';
import { CONTROL, PREVIEW, PREVIEW_EXIT } from '../../src/preview-scripts.js';
import { REAP, REAP_SPARING, RUN, RUN_SPARING } from '../../src/scripts.js';

/** Durable storage that survives a restart of the object. */
export class FakeStorage {
  readonly data = new Map<string, unknown>();
  alarm: number | null = null;

  async get(key: string | string[]): Promise<unknown> {
    if (typeof key === 'string') return structuredClone(this.data.get(key));
    return new Map(key.filter((name) => this.data.has(name)).map((name) => [name, this.data.get(name)]));
  }
  async put(key: string | Record<string, unknown>, value?: unknown): Promise<void> {
    const entries = typeof key === 'string' ? { [key]: value } : key;
    for (const [name, content] of Object.entries(entries)) this.data.set(name, structuredClone(content));
  }
  async setAlarm(time: number): Promise<void> {
    this.alarm = time;
  }
  async getAlarm(): Promise<number | null> {
    return this.alarm;
  }
  async delete(key: string | string[]): Promise<boolean | number> {
    if (typeof key === 'string') return this.data.delete(key);
    return key.filter((name) => this.data.delete(name)).length;
  }
  async list(): Promise<Map<string, unknown>> {
    return new Map(this.data);
  }
  async sync(): Promise<void> {}
  async deleteAlarm(): Promise<void> {
    this.alarm = null;
  }
  async deleteAll(): Promise<void> {
    this.data.clear();
  }
}

export type Call =
  | 'exec'
  | 'reap'
  | 'destroy'
  | 'setInactivityTimeout'
  | 'interceptOutboundHttps'
  | 'snapshotContainer';

export const never = () => new Promise<never>(() => {});

/**
 * What the preview programs would find in the container. They signal every process of their user, so the fake
 * never runs them; the Docker tests do.
 */
export interface FakeServer {
  /** Whether the port answers HTTP. */
  answers: boolean;
  alive: boolean;
  listeners: 'open' | 'loopback' | 'none';
  log: string;
  freeze: number;
  resume: number;
  kill: number;
  /** How many processes had left the server's session at its start. */
  strangers: number;
}

/** A container whose workspace is a directory of this machine. Git finds `github.com` in `upstream`. */
export class FakeContainer {
  running = false;
  readonly images: Record<string, string> = { workspace: `registry.invalid/workspace@sha256:${'a'.repeat(64)}` };
  readonly started: { image?: string; containerSnapshot?: { id: string }; enableInternet: boolean }[] = [];
  readonly snapshots = new Map<string, string>();
  readonly root = realpathSync(mkdtempSync(join(tmpdir(), 'swarm-container-')));
  readonly upstream = join(this.root, 'upstream');
  policies = new Map<string, EgressPolicy>();
  inactivityMs = 0;
  directory = '';
  /** Lets a test delay, refuse or lose the answers to a call. It holds until the test changes it. */
  readonly before: Partial<Record<Call, () => Promise<void>>> = {};
  /** As in local workerd: a call waits until the earlier ones of the same object are answered. */
  oneByOne = false;
  /** Every call that reached the container, answered or not. */
  readonly calls: Call[] = [];
  /** How many objects ended themselves. */
  aborts = 0;
  readonly server: FakeServer = {
    answers: true,
    alive: true,
    listeners: 'open',
    log: 'listening\n',
    freeze: 0,
    resume: 0,
    kill: 0,
    strangers: 0,
  };
  /** The preview programs that were asked for, in order. */
  readonly programs: string[] = [];
  /** For each command: the session its cleanup spared, or null. */
  readonly spared: (string | null)[] = [];
  /** Each request that reached a port. */
  readonly visits: { port: number; url: string }[] = [];
  /** The server processes that were started. */
  readonly servers: { argv: string[]; user: string; environment: Record<string, string> }[] = [];
  private child: ChildProcess | undefined;
  private childEnd: Promise<unknown> = Promise.resolve();
  private readonly survivors: ChildProcess[] = [];

  start(options: { image?: string; containerSnapshot?: { id: string }; enableInternet: boolean }): void {
    if (this.running) throw new Error('already running');
    this.started.push(options);
    this.directory = join(this.root, `run-${this.started.length}`);
    const snapshot = options.containerSnapshot && this.snapshots.get(options.containerSnapshot.id);
    if (snapshot) cpSync(snapshot, this.directory, { recursive: true });
    else mkdirSync(this.directory);
    this.running = !options.containerSnapshot || snapshot !== undefined;
  }

  async destroy(): Promise<void> {
    await this.called('destroy');
    this.lose();
  }

  /** As in local workerd: once an answer is lost, no later call is answered either. */
  silence(): void {
    const controls: Call[] = ['exec', 'reap', 'destroy', 'setInactivityTimeout', 'interceptOutboundHttps'];
    for (const call of controls) this.before[call] = never;
  }

  answerAgain(): void {
    for (const call of Object.keys(this.before)) delete this.before[call as Call];
  }

  private async called(call: Call): Promise<void> {
    this.calls.push(call);
    await this.before[call]?.();
  }

  /** What a crash of the host looks like. */
  lose(): void {
    this.running = false;
    this.child?.kill('SIGKILL');
    if (this.directory) rmSync(this.directory, { recursive: true, force: true });
  }

  /** Once the process of the last command has really ended, which takes a busy machine a while. */
  async commandEnded(): Promise<void> {
    await this.childEnd;
  }

  /** From now on the running command survives its cancellation and the end of the container. */
  letCommandSurvive(): void {
    if (this.child) this.survivors.push(this.child);
    this.child = undefined;
  }

  /** Leaves nothing behind on the machine that runs the tests. */
  cleanUp(): void {
    for (const child of this.survivors) child.kill('SIGKILL');
    rmSync(this.root, { recursive: true, force: true });
  }

  /** The wrapper would end the processes of whoever runs the tests, so only its command runs. */
  async exec(
    argv: string[],
    options: {
      cwd: string;
      user: string;
      env: Record<string, string>;
      stdin?: ReadableStream<Uint8Array>;
      stderr: string;
    },
  ) {
    const reap = argv[2] === REAP || argv[2] === REAP_SPARING;
    await this.called(reap ? 'reap' : 'exec');
    if (!this.running) throw new Error('not running');
    if (reap) {
      this.child?.kill('SIGKILL');
      return { stdout: null, exitCode: Promise.resolve(0) };
    }
    if (argv.includes(PREVIEW) || argv.includes(CONTROL)) return this.program(argv, options);
    const sparing = argv[2] === RUN_SPARING;
    const wrapped = argv[2] === RUN || sparing;
    if (wrapped) this.spared.push(sparing ? `${argv[4]} ${argv[5]}` : null);
    const [command = '', ...args] = (wrapped ? argv.slice(sparing ? 7 : 5) : argv).map((part) => this.onHost(part));
    const child = spawn(command, args, {
      cwd: options.cwd === '/' ? '/' : this.onHost(options.cwd),
      env: {
        PATH: process.env.PATH,
        HOME: this.root,
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: `url.file://${this.upstream}/.insteadOf`,
        GIT_CONFIG_VALUE_0: 'https://github.com/',
      },
      stdio: ['pipe', 'pipe', options.stderr === 'combined' ? 'pipe' : 'ignore'],
    });
    if (wrapped) this.child = child;
    child.stdin?.on('error', () => {});
    if (options.stdin) Readable.fromWeb(options.stdin as never).pipe(child.stdin as never);
    else child.stdin?.end();
    const exitCode = new Promise<number>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code) => resolve(code ?? 137));
    });
    if (wrapped) this.childEnd = exitCode.catch(() => {});
    return { stdout: Readable.toWeb(child.stdout as Readable) as unknown as ReadableStream<Uint8Array>, exitCode };
  }

  getTcpPort(port: number) {
    return {
      fetch: async (input: string) => {
        this.visits.push({ port, url: String(input) });
        if (!this.running || !this.server.answers) throw new Error('connection refused');
        return new Response('hello');
      },
    };
  }

  private program(argv: string[], options: { user: string; env: Record<string, string> }) {
    const [mode = '', ...args] = argv.slice(argv.indexOf('--') + 1);
    this.programs.push(mode);
    const { server } = this;
    const answer = (code: number, text = '') => ({
      stdout: new Blob([text]).stream() as ReadableStream<Uint8Array>,
      exitCode: Promise.resolve(code),
    });
    if (mode === 'launch') {
      server.alive = true;
      this.servers.push({ argv: args.slice(1), user: options.user, environment: options.env });
      return answer(0, `${100 + this.servers.length} 5000`);
    }
    // The arguments after the mode are the session, its start time, the user and whatever the mode takes.
    if (mode === 'alive') {
      if (!server.alive) return answer(PREVIEW_EXIT.gone);
      return answer(args[3] && server.listeners === 'none' ? PREVIEW_EXIT.deaf : 0);
    }
    if (mode === 'spare') return answer(server.alive ? 0 : PREVIEW_EXIT.gone, String(server.strangers));
    if (mode === 'check') return answer(server.resume);
    if (mode === 'end') {
      if (server.kill === 0) server.alive = false;
      return answer(server.kill);
    }
    if (mode === 'freeze') return answer(server.alive ? server.freeze : PREVIEW_EXIT.gone);
    if (mode === 'resume') return answer(server.resume);
    if (mode === 'kill') {
      if (server.kill === 0) server.alive = false;
      return answer(server.kill);
    }
    if (mode === 'listeners') return answer(0, server.listeners);
    if (mode === 'tail') return answer(0, server.log);
    throw new Error(`unknown program ${mode}`);
  }

  async setInactivityTimeout(milliseconds: number): Promise<void> {
    await this.called('setInactivityTimeout');
    this.inactivityMs = milliseconds;
  }

  async interceptOutboundHttps(host: string, handler: { props: EgressPolicy }): Promise<void> {
    await this.called('interceptOutboundHttps');
    this.policies.set(host, handler.props);
  }

  async snapshotContainer(): Promise<{ id: string; size: number }> {
    const id = `snapshot-${this.snapshots.size + 1}`;
    const copy = join(this.root, id);
    cpSync(this.directory, copy, { recursive: true });
    this.snapshots.set(id, copy);
    await this.called('snapshotContainer');
    return { id, size: 1 };
  }

  private onHost(path: string): string {
    return path === '/workspace' || path.startsWith('/workspace/') ? path.replace('/workspace', this.directory) : path;
  }
}

/**
 * Starts an object the way the runtime does. Calls wait for `blockConcurrencyWhile`. After `abort` they
 * are rejected, and whatever still runs in the object neither reaches nor hears from its container and
 * storage again.
 */
export function startObject<T extends object>(
  container: FakeContainer,
  storage: FakeStorage,
  create: (ctx: DurableObjectState) => T,
): T {
  let ended = false;
  let gate: Promise<unknown> | undefined;
  let end: (reason: Error) => void = () => {};
  const ending = new Promise<never>((_, reject) => (end = reject));
  ending.catch(() => {});
  let turn: Promise<unknown> = Promise.resolve();
  const whileAlive = <P extends object>(target: P): P =>
    new Proxy(target, {
      get(_, key) {
        const value = Reflect.get(target, key, target);
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          if (ended) return never();
          const queued = target === (container as object) && container.oneByOne && key !== 'start';
          const result = queued ? turn.then(() => value.apply(target, args)) : value.apply(target, args);
          if (queued) turn = result.catch(() => {});
          if (!(result instanceof Promise)) return result;
          return result.then(
            (answer) => (ended ? never() : answer),
            (error) => (ended ? never() : Promise.reject(error)),
          );
        };
      },
    });
  const object = create({
    container: whileAlive(container),
    storage: whileAlive(storage),
    exports: { OutboundGateway: (options: { props: EgressPolicy }) => options },
    id: { toString: () => 'object-1' },
    blockConcurrencyWhile: (work: () => Promise<unknown>) => (gate = work()),
    abort: (reason: string) => {
      if (ended) return;
      ended = true;
      container.aborts += 1;
      end(new Error(reason));
    },
  } as unknown as DurableObjectState);
  return new Proxy(object, {
    get(_, key) {
      const value = Reflect.get(object, key, object);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        const call = async () => value.apply(object, args);
        return Promise.race([ending, gate ? gate.then(call) : call()]);
      };
    },
  });
}
