import { type ChildProcess, spawn } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import type { EgressPolicy } from '../../src/egress.js';
import { REAP, RUN } from '../../src/scripts.js';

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
  async deleteAlarm(): Promise<void> {
    this.alarm = null;
  }
  async deleteAll(): Promise<void> {
    this.data.clear();
  }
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
  /** Lets a test fail or delay the next destroy. */
  beforeDestroy: () => Promise<void> = async () => {};
  /** As in local workerd: once an answer is lost, no call is answered until the object ends. */
  silent = false;
  aborts = 0;
  private child: ChildProcess | undefined;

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
    if (this.silent) await new Promise(() => {});
    await this.beforeDestroy();
    this.lose();
  }

  /** What a crash of the host looks like. */
  lose(): void {
    this.running = false;
    this.child?.kill('SIGKILL');
    if (this.directory) rmSync(this.directory, { recursive: true, force: true });
  }

  /** The wrapper would end the processes of whoever runs the tests, so only its command runs. */
  async exec(
    argv: string[],
    options: { cwd: string; env: Record<string, string>; stdin?: ReadableStream<Uint8Array>; stderr: string },
  ) {
    if (this.silent) await new Promise(() => {});
    if (!this.running) throw new Error('not running');
    if (argv[2] === REAP) {
      this.child?.kill('SIGKILL');
      return { stdout: null, exitCode: Promise.resolve(0) };
    }
    const wrapped = argv[2] === RUN;
    const [command = '', ...args] = (wrapped ? argv.slice(5) : argv).map((part) => this.onHost(part));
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
    return { stdout: Readable.toWeb(child.stdout as Readable) as unknown as ReadableStream<Uint8Array>, exitCode };
  }

  async setInactivityTimeout(milliseconds: number): Promise<void> {
    if (this.silent) await new Promise(() => {});
    this.inactivityMs = milliseconds;
  }

  async interceptOutboundHttps(host: string, handler: { props: EgressPolicy }): Promise<void> {
    if (this.silent) await new Promise(() => {});
    this.policies.set(host, handler.props);
  }

  async snapshotContainer(): Promise<{ id: string; size: number }> {
    const id = `snapshot-${this.snapshots.size + 1}`;
    const copy = join(this.root, id);
    cpSync(this.directory, copy, { recursive: true });
    this.snapshots.set(id, copy);
    return { id, size: 1 };
  }

  private onHost(path: string): string {
    return path === '/workspace' || path.startsWith('/workspace/') ? path.replace('/workspace', this.directory) : path;
  }
}

export function fakeState(container: FakeContainer, storage: FakeStorage): DurableObjectState {
  return {
    container,
    storage,
    exports: { OutboundGateway: (options: { props: EgressPolicy }) => options },
    id: { toString: () => 'object-1' },
    blockConcurrencyWhile: (work: () => Promise<unknown>) => work(),
    abort: () => {
      container.aborts += 1;
      container.silent = false;
    },
  } as unknown as DurableObjectState;
}
