import { WorkerEntrypoint } from 'cloudflare:workers';
import type {
  AttemptDispatch,
  AttemptRef,
  Checkpoint,
  Result,
  SandboxCommand,
  SandboxCommandResult,
} from '@agentkit-mcp/swarm';
import { refuse } from '@agentkit-mcp/swarm';
import { SandboxError, type SandboxServiceRpc } from '@agentkit-mcp/swarm-sandbox/client';
import type { AssistantMessage, Provider, TranscriptContext } from '@earendil-works/pi-ai';
import { fauxProvider } from '@earendil-works/pi-ai';
import { SwarmAgent } from '../src/agent-object.js';
import type { Env } from '../src/env.js';
import type { CatalogModel } from '../src/models.js';
import { SwarmRun } from '../src/run-object.js';

export { default } from '../src/index.js';

/** Scripts the outside world. It lives outside the objects, so it survives their restarts. */
export interface World {
  /** Set to answer instead of the real DeepSeek adapter. */
  model: ((context: TranscriptContext) => AssistantMessage | Promise<AssistantMessage>) | null;
  /** Used by the real DeepSeek adapter in place of the network. */
  fetch: typeof fetch;
  modelTimeoutMs: number;
  /**
   * As in production, so that no early heartbeat hides a lost stop or wake-up. Only a test that waits
   * for the heartbeat after a restart sets `SOON`.
   */
  heartbeatMs: number;
  /** What each model request was shown. */
  requests: TranscriptContext[];
  providerKey: boolean;
  exec: (
    command: Omit<SandboxCommand, 'signal'>,
    files: Map<string, string>,
    commandId: string,
  ) => Promise<SandboxCommandResult>;
  onCancel: (commandId: string) => void;
  /** Run inside the matching sandbox call, before (open, diff) or after (destroy) it takes effect. */
  onOpen: () => Promise<void>;
  /** Run after the workspace was opened and before the agent hears of it. */
  onOpened: () => Promise<void>;
  onDiff: () => Promise<void>;
  /** Run after the diff was read and before it is handed over. */
  onDiffRead: () => Promise<void>;
  onWrite: (path: string) => Promise<void>;
  /** Run once the file is in the workspace. */
  onWritten: (path: string) => void;
  /** Run before the agent hears that it has to stop. */
  onStop: () => Promise<void>;
  /** Run before the run hears an approval request, and before the agent hears that it was stored. */
  onApproval: () => Promise<void>;
  onApprovalStored: () => Promise<void>;
  onDestroy: () => Promise<void>;
  onSandboxStop: () => Promise<void>;
  openTimeoutMs: number;
  stopSaveMs: number;
  saveAgainMs: number[];
  /** Run before the run hears that the agent read something. */
  onHeard: () => Promise<void>;
  /** How long a write that a reset cut loose may still run, instead of its full limit. */
  looseWriteMs: number | null;
  /** How many deliveries of a dispatch fail before one arrives. */
  failedDispatches: number;
  /** How many deliveries of a dispatch arrive although the run hears that they failed. */
  unconfirmedDispatches: number;
  /** How many times another agent holds what a tool needs. */
  busy: number;
  commands: string[];
  opened: { key: string; checkpoint: Checkpoint | null; patch: string | null }[];
  workspaces: Map<string, Map<string, string>>;
  /** The files of workspaces that were stopped, until they are opened again. */
  parked: Map<string, Map<string, string>>;
  stopped: string[];
  destroyed: string[];
}

const gates = new Set<{ open(): void }>();

/** Holds work until it is opened. It polls, as a bare promise would be taken for a hung request. */
export function gate() {
  let open = false;
  const made = {
    open: () => {
      open = true;
    },
    async wait(): Promise<void> {
      while (!open) await scheduler.wait(20);
    },
  };
  gates.add(made);
  return made;
}

/** Lets go of all work a test still holds, also when it failed before it did so itself. */
export function openGates(): void {
  for (const made of gates) made.open();
  gates.clear();
}

export function freshWorld(): World {
  return {
    model: null,
    fetch: async () => {
      throw new Error('No network in tests');
    },
    modelTimeoutMs: 30_000,
    heartbeatMs: 10_000,
    requests: [],
    providerKey: true,
    exec: async () => ({ exitCode: 0, output: 'ok', truncated: false, timedOut: false }),
    onOpen: async () => {},
    onOpened: async () => {},
    onDiff: async () => {},
    onDiffRead: async () => {},
    onWrite: async () => {},
    onWritten: () => {},
    onStop: async () => {},
    onApproval: async () => {},
    onApprovalStored: async () => {},
    onDestroy: async () => {},
    onSandboxStop: async () => {},
    openTimeoutMs: 600_000,
    stopSaveMs: 5_000,
    saveAgainMs: [20, 20],
    onCancel: () => {},
    onHeard: async () => {},
    looseWriteMs: null,
    failedDispatches: 0,
    unconfirmedDispatches: 0,
    busy: 0,
    commands: [],
    opened: [],
    workspaces: new Map(),
    parked: new Map(),
    stopped: [],
    destroyed: [],
  };
}

const shared = globalThis as unknown as { swarmWorld?: World };
shared.swarmWorld ??= freshWorld();
export const world: World = shared.swarmWorld;

function testEnv(env: Env): Env {
  return Object.create(env, {
    DEEPSEEK_API_KEY: { get: () => (world.providerKey ? env.DEEPSEEK_API_KEY : undefined) },
  }) as Env;
}

export class TestRun extends SwarmRun {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, testEnv(env));
  }
  override authorize(...args: Parameters<SwarmRun['authorize']>): ReturnType<SwarmRun['authorize']> {
    if (world.busy > 0) {
      world.busy -= 1;
      return refuse('limit_reached', 'Another agent is at work on this');
    }
    return super.authorize(...args);
  }
  override heard(...args: Parameters<SwarmRun['heard']>): ReturnType<SwarmRun['heard']> {
    return world.onHeard().then(() => super.heard(...args)) as unknown as ReturnType<SwarmRun['heard']>;
  }
  override requestApproval(...args: Parameters<SwarmRun['requestApproval']>): ReturnType<SwarmRun['requestApproval']> {
    // Over the network the answer is a promise anyway.
    const answer = world.onApproval().then(async () => {
      const stored = super.requestApproval(...args);
      await world.onApprovalStored();
      return stored;
    });
    return answer as unknown as ReturnType<SwarmRun['requestApproval']>;
  }
}

export class TestAgent extends SwarmAgent {
  protected override heartbeatMs(): number {
    return world.heartbeatMs;
  }

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, testEnv(env));
    const { kv } = ctx.storage;
    const loose = Object.keys(kv.get<Record<string, number>>('writing') ?? {});
    if (world.looseWriteMs === null || loose.length === 0) return;
    const limit = Date.now() + world.looseWriteMs;
    kv.put('writing', Object.fromEntries(loose.map((mark) => [mark, limit])));
  }
  override async dispatch(attempt: AttemptDispatch): Promise<void> {
    if (world.failedDispatches > 0) {
      world.failedDispatches -= 1;
      throw new Error('The delivery failed');
    }
    await super.dispatch(attempt);
    if (world.unconfirmedDispatches === 0) return;
    world.unconfirmedDispatches -= 1;
    throw new Error('The answer was lost');
  }
  override async stop(ref: AttemptRef): Promise<void> {
    await world.onStop();
    return super.stop(ref);
  }
  protected override provider(entry: CatalogModel, apiKey: string): Provider {
    if (!world.model) return super.provider(entry, apiKey);
    const faux = fauxProvider({ provider: entry.model.provider, models: [{ id: entry.model.id }] });
    faux.setResponses(
      Array.from({ length: 100 }, () => (context: TranscriptContext) => {
        world.requests.push(context);
        if (!world.model) throw new Error('No scripted model');
        return world.model(context);
      }),
    );
    return faux.provider;
  }
  protected override modelFetch(): typeof fetch {
    return (...args) => world.fetch(...args);
  }
  protected override stopSaveMs(): number {
    return world.stopSaveMs;
  }
  protected override saveAgainMs(): number[] {
    return world.saveAgainMs;
  }
  protected override openTimeoutMs(): number {
    return world.openTimeoutMs;
  }
  protected override modelTimeoutMs(): number {
    return world.modelTimeoutMs;
  }
}

/** The sandbox Worker with files in memory. A hook that throws breaks the connection, but a `SandboxError` is an answer. */
export class FakeSandbox extends WorkerEntrypoint implements SandboxServiceRpc {
  private files(key: string): Map<string, string> {
    const files = world.workspaces.get(key);
    if (!files) throw new SandboxError('sandbox_unavailable', 'The workspace is not running; open it again');
    return files;
  }
  open(key: string, { checkpoint, patch, attachOnly }: Parameters<SandboxServiceRpc['open']>[1]) {
    return answer(async () => {
      await world.onOpen();
      if (attachOnly) this.files(key);
      const isAttached = world.workspaces.has(key);
      const text = patch && new TextDecoder().decode(patch);
      world.opened.push({ key, checkpoint, patch: text });
      const parked = isAttached ? undefined : world.parked.get(key);
      if (!isAttached) {
        world.workspaces.set(key, parked ?? new Map(text ? (JSON.parse(text) as [string, string][]) : []));
      }
      world.parked.delete(key);
      await world.onOpened();
      const origin = isAttached ? 'attached' : parked ? 'parked' : text ? 'patch' : 'fresh';
      return { origin, imageDigest: null } as const;
    });
  }
  exec(key: string, { commandId, ...command }: Parameters<SandboxServiceRpc['exec']>[1]) {
    return answer(async () => {
      world.commands.push(command.argv.at(-1) ?? '');
      return world.exec(command, this.files(key), commandId);
    });
  }
  async cancel(_key: string, commandId: string) {
    world.onCancel(commandId);
  }
  readFile(key: string, path: string) {
    return answer(async () => {
      const text = this.files(key).get(path);
      if (text === undefined) throw new SandboxError('not_found', 'No such file or directory');
      return { content: new TextEncoder().encode(text) };
    });
  }
  writeFile(key: string, path: string, content: Uint8Array) {
    return answer(async () => {
      const files = this.files(key);
      await world.onWrite(path);
      // What was under way in a workspace that is gone does not reach the one that replaced it.
      if (this.files(key) !== files) throw new SandboxError('sandbox_unavailable', 'The workspace is gone');
      files.set(path, new TextDecoder().decode(content));
      world.onWritten(path);
      return {};
    });
  }
  diff(key: string) {
    return answer(async () => {
      await world.onDiff();
      const files = [...this.files(key)];
      await world.onDiffRead();
      return { patch: new TextEncoder().encode(files.length ? JSON.stringify(files) : '') };
    });
  }
  snapshot() {
    return answer(async () => ({ snapshotId: null }));
  }
  /** Saves the files and ends the workspace, so what still runs reaches neither. */
  stop(key: string) {
    return answer(async () => {
      await world.onSandboxStop();
      const files = world.workspaces.get(key);
      if (files) world.parked.set(key, new Map(files));
      world.workspaces.delete(key);
      world.stopped.push(key);
      return {};
    });
  }
  destroy(key: string) {
    return answer(async () => {
      world.workspaces.delete(key);
      world.parked.delete(key);
      await world.onDestroy();
      world.destroyed.push(key);
      return {};
    });
  }
}

/** Failures of the sandbox travel as values, as an error class does not survive a service binding. */
async function answer<T extends object>(work: () => Promise<T>): Promise<Result<T>> {
  try {
    return { ok: true, ...(await work()) };
  } catch (error) {
    if (error instanceof SandboxError) return { ok: false, error: error.error };
    throw error;
  }
}
