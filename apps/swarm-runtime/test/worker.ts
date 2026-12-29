import { WorkerEntrypoint } from 'cloudflare:workers';
import type {
  AttemptDispatch,
  AttemptRef,
  Checkpoint,
  OutputBuffer,
  OutputCursor,
  Result,
  SandboxCommand,
  SandboxCommandResult,
  ToolAnswer,
  ToolCall,
  WorkspaceMeter,
} from '@agentkit-mcp/swarm';
import { refuse, swarmError, WORKSPACE_SLICE_MS } from '@agentkit-mcp/swarm';
import type {
  CheckResult,
  Delivered,
  DeliverRequest,
  DeliveryFailure,
  FailureReason,
  GitHubDeliveryRpc,
  InspectRequest,
  ReadPinnedRequest,
  ReconcileRequest,
  UpdateRequest,
} from '@agentkit-mcp/swarm-github/client';
import {
  type WorkspaceMeter as Counted,
  type PreviewCloseReason,
  type PreviewRequest,
  SandboxError,
  type SandboxServiceRpc,
  type WorkspaceOutputRpc,
  type WorkspacePreviewRpc,
  type WorkspaceTimeRpc,
} from '@agentkit-mcp/swarm-sandbox/client';
import type { AssistantMessage, Provider, TranscriptContext } from '@earendil-works/pi-ai';
import { fauxProvider } from '@earendil-works/pi-ai';
import { SwarmAgent } from '../src/agent-object.js';
import type { Env } from '../src/env.js';
import type { CatalogModel } from '../src/models.js';
import { SwarmRun } from '../src/run-object.js';
import type { WebProvider } from '../src/web/provider.js';

export { default, PreviewGate } from '../src/index.js';

/** Scripts the outside world. It lives outside the objects, so it survives their restarts. */
export interface World {
  /** Set to answer instead of the real DeepSeek adapter. */
  model: ((context: TranscriptContext) => AssistantMessage | Promise<AssistantMessage>) | null;
  /** Used by the real DeepSeek adapter in place of the network. */
  fetch: typeof fetch;
  /** The public web of the agents; null while the operator configured none. */
  web: WebProvider | null;
  modelTimeoutMs: number;
  /**
   * As in production, so that no early heartbeat hides a lost stop or wake-up. Only a test that waits
   * for the heartbeat after a restart sets `SOON`.
   */
  heartbeatMs: number;
  /** What each model request was shown. */
  requests: TranscriptContext[];
  verify: boolean;
  compact: boolean;
  ranges: boolean;
  providerKey: boolean;
  /** The subscription of one person: their key, and the owner id the operator named. */
  openCode: { key: string | undefined; owner: string | undefined };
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
  /** Handed over instead of the files. */
  diffText: string | null;
  /** Run after the diff was read and before it is handed over. */
  onDiffRead: () => Promise<void>;
  onWrite: (path: string) => Promise<void>;
  /** Run once the file is in the workspace. */
  onWritten: (path: string) => void;
  /** Run before the agent hears that it has to stop. */
  onStop: () => Promise<void>;
  onTerminate: (() => Promise<void>) | undefined;
  /** Run before the run hears an approval request, and before the agent hears that it was stored. */
  onApproval: () => Promise<void>;
  onApprovalStored: () => Promise<void>;
  onDestroy: () => Promise<void>;
  onSandboxStop: () => Promise<void>;
  /** How old the last save may get before the runtime saves by itself. */
  autosaveMs: number;
  autosaveLimitMs: number;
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
  opened: { key: string; installationId: number | null; checkpoint: Checkpoint | null; patch: string | null }[];
  workspaces: Map<string, Map<string, string>>;
  /** The files of workspaces that were stopped, until they are opened again. */
  parked: Map<string, Map<string, string>>;
  stopped: string[];
  destroyed: string[];
  snapshots: number;
  /** The gateway that calls connected tools; `bound` false is a runtime without the binding. */
  modelCredential: NonNullable<NonNullable<Env['GATEWAY']>['swarmModelCredential']>;
  gateway: {
    documents?: NonNullable<Env['GATEWAY']>['swarmDocuments'];
    bound: boolean;
    calls: ToolCall[];
    answer: (call: ToolCall) => ToolAnswer;
    mcp?: NonNullable<Env['GATEWAY']>['swarmMcp'];
    channel?: NonNullable<Env['GATEWAY']>['swarmChannel'];
  };
  github: {
    connected: boolean;
    reads: ReadPinnedRequest[];
    onRead: (request: ReadPinnedRequest) => Promise<Delivered<{ text: string }>>;
    /** Every request to publish, also one that failed, and every look. */
    delivered: DeliverRequest[];
    looks: ReconcileRequest[];
    /** The addresses of the pull requests by run and assignment, and how many were opened. */
    pulls: Map<string, string>;
    opened: number;
    /** Run before the last question whether to publish. An answer is a refusal. */
    onDeliver: () => Promise<DeliveryFailure | undefined>;
    /** Run once the pull request is there, before the run hears of it. */
    onPublished: () => Promise<void>;
    onLook: () => Promise<DeliveryFailure | undefined>;
    /** The commits added to drafts, and every look at their checks. */
    updates: UpdateRequest[];
    inspections: number;
    review: (request: InspectRequest) => { id: number; sha256: string; text: string } | undefined;
    /** What CI says about the current head of a draft. `head` moves as commits are added. */
    head: string;
    draft: boolean;
    checks: () => CheckResult[];
    /** Run before a commit is added. An answer is a refusal. */
    onUpdate: () => Promise<DeliveryFailure | undefined>;
    /** Run once the commit is there, before the run hears of it. */
    onUpdated: () => Promise<void>;
  };
  preview: {
    /** The preview server of each workspace, while it runs. */
    servers: Map<string, { port: number; startedAt: number }>;
    /** The starts and stops of servers, in order. */
    log: string[];
    /** Set to make the next starts fail. */
    fails: boolean;
    visits: { url: string; headers: [string, string][] }[];
  };
  publishWaitMs: number;
  ciTiming: { pollMs: number; graceMs: number; waitMs: number };
  /** The run does not take the result of any paid call. */
  settlementsFail: boolean;
  /** Run before the run takes the end of an attempt. */
  onFinish: () => Promise<void>;
  time: {
    /** False for a sandbox from before workspace time was sold. */
    isSold: boolean;
    /** What was paid and used, which outlives the workspace. A test moves `usedMs` in place of the clock. */
    meters: Map<string, Pick<Counted, 'paidMs' | 'usedMs' | 'final' | 'complete' | 'priceVersion'>>;
    /** What happened, in order: `ask 1 ok`, `pay 1`, `open`, `stop`, `model`. */
    log: string[];
    /** Run before the sandbox takes a payment, and once the run granted a slice. One that throws loses the answer. */
    onPay: () => Promise<void>;
    onGranted: () => void;
    /** Run before the run settles workspace time. */
    onSettle: (meter: WorkspaceMeter) => void;
    meterEveryMs: number;
  };
  output: {
    /** False for a sandbox from before output could be watched. */
    isShown: boolean;
    /** What each workspace printed, by key. */
    buffers: Map<string, OutputBuffer>;
    /** The key of every read that reached the sandbox. */
    reads: string[];
    /** Run before the sandbox answers a read. */
    onRead: () => Promise<void>;
  };
}

/** A refusal of the GitHub Worker. */
export function noDelivery(
  reason: FailureReason,
  message: string,
  retryAt: number | null = null,
  branch: string | null = null,
): DeliveryFailure {
  return { ok: false, reason, retryAt, branch, offerPatch: true, error: swarmError('provider_denied', message) };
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
    web: {
      name: 'Fake search',
      search: async () => ({ ok: true, hits: [] }),
      fetch: async () => ({ ok: false, reason: 'the server did not answer' }),
    },
    modelTimeoutMs: 30_000,
    heartbeatMs: 10_000,
    requests: [],
    verify: false,
    compact: false,
    ranges: false,
    providerKey: true,
    openCode: { key: ['synthetic', 'subscription', 'key'].join('-'), owner: undefined },
    exec: async () => ({ exitCode: 0, output: 'ok', truncated: false, timedOut: false }),
    onOpen: async () => {},
    onOpened: async () => {},
    onDiff: async () => {},
    diffText: null,
    onDiffRead: async () => {},
    onWrite: async () => {},
    onWritten: () => {},
    onStop: async () => {},
    onTerminate: undefined,
    onApproval: async () => {},
    onApprovalStored: async () => {},
    onDestroy: async () => {},
    onSandboxStop: async () => {},
    autosaveMs: 300_000,
    autosaveLimitMs: 30_000,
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
    snapshots: 0,
    modelCredential: async () => null,
    gateway: { bound: true, calls: [], answer: ({ alias }) => ({ text: `answer of ${alias}`, isError: false }) },
    github: {
      connected: true,
      reads: [],
      onRead: async () => ({
        ...noDelivery('file_missing', 'No such file'),
        error: swarmError('not_found', 'No such file'),
        offerPatch: false,
      }),
      delivered: [],
      looks: [],
      pulls: new Map(),
      opened: 0,
      onDeliver: async () => undefined,
      onPublished: async () => {},
      onLook: async () => undefined,
      updates: [],
      inspections: 0,
      review: () => undefined,
      head: 'b'.repeat(40),
      draft: true,
      checks: () => [],
      onUpdate: async () => undefined,
      onUpdated: async () => {},
    },
    publishWaitMs: 50,
    ciTiming: { pollMs: 50, graceMs: 100, waitMs: 3_000 },
    preview: { servers: new Map(), log: [], fails: false, visits: [] },
    settlementsFail: false,
    onFinish: async () => {},
    time: {
      isSold: true,
      meters: new Map(),
      log: [],
      onPay: async () => {},
      onGranted: () => {},
      onSettle: () => {},
      meterEveryMs: 20,
    },
    output: { isShown: true, buffers: new Map(), reads: [], onRead: async () => {} },
  };
}

const shared = globalThis as unknown as { swarmWorld?: World };
shared.swarmWorld ??= freshWorld();
export const world: World = shared.swarmWorld;

function testEnv(env: Env): Env {
  return Object.create(env, {
    SWARM_DOCUMENTS: { get: () => (world.gateway.documents ? 'on' : undefined) },
    SWARM_COMPACTION: { get: () => (world.compact ? 'on' : undefined) },
    SWARM_READ_RANGES: { get: () => (world.ranges ? 'on' : undefined) },
    SWARM_VERIFY: { get: () => (world.verify ? 'on' : undefined) },
    SWARM_WORKSPACE_IMAGE: { get: () => (world.verify ? 'sha256:' + 'b'.repeat(64) : undefined) },
    DEEPSEEK_API_KEY: { get: () => (world.providerKey ? env.DEEPSEEK_API_KEY : undefined) },
    OPENCODE_API_KEY: { get: () => world.openCode.key },
    SWARM_OPENCODE_OWNER: { get: () => world.openCode.owner },
    GITHUB: { get: () => (world.github.connected ? env.GITHUB : undefined) },
    GATEWAY: { get: () => (world.gateway.bound ? env.GATEWAY : undefined) },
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
  override settleCall(...args: Parameters<SwarmRun['settleCall']>): ReturnType<SwarmRun['settleCall']> {
    if (world.settlementsFail) throw new Error('The run is out of reach');
    return super.settleCall(...args);
  }
  override beginCall(...args: Parameters<SwarmRun['beginCall']>): ReturnType<SwarmRun['beginCall']> {
    const answer = super.beginCall(...args);
    const { kind, callId } = args[1];
    if (kind !== 'compute') return answer;
    world.time.log.push(`ask ${callId.split(':').at(-1)} ${answer.ok ? 'ok' : answer.error.code}`);
    if (answer.ok) world.time.onGranted();
    return answer;
  }
  override settleWorkspace(...args: Parameters<SwarmRun['settleWorkspace']>): ReturnType<SwarmRun['settleWorkspace']> {
    world.time.onSettle(args[1]);
    return super.settleWorkspace(...args);
  }
  override finish(...args: Parameters<SwarmRun['finish']>): ReturnType<SwarmRun['finish']> {
    return world.onFinish().then(() => super.finish(...args)) as unknown as ReturnType<SwarmRun['finish']>;
  }
  protected override ciTiming() {
    return world.ciTiming;
  }
  protected override publishWaitMs(): number {
    return world.publishWaitMs;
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
  override async terminate(ref: AttemptRef): Promise<void> {
    if (world.onTerminate) await world.onTerminate();
    return super.terminate(ref);
  }
  protected override web(): WebProvider | null {
    return world.web;
  }
  protected override provider(entry: CatalogModel, apiKey: string): Provider {
    if (!world.model) return super.provider(entry, apiKey);
    const faux = fauxProvider({ provider: entry.model.provider, models: [{ id: entry.model.id }] });
    faux.setResponses(
      Array.from({ length: 100 }, () => (context: TranscriptContext) => {
        world.requests.push(context);
        world.time.log.push('model');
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
  protected override autosaveMs(): number {
    return world.autosaveMs;
  }
  protected override autosaveLimitMs(): number {
    return world.autosaveLimitMs;
  }
  protected override openTimeoutMs(): number {
    return world.openTimeoutMs;
  }
  protected override modelTimeoutMs(): number {
    return world.modelTimeoutMs;
  }
  protected override meterEveryMs(): number {
    return world.time.meterEveryMs;
  }
}

/** The sandbox Worker with files in memory. A hook that throws breaks the connection, but a `SandboxError` is an answer. */
const closed = (reason: PreviewCloseReason, port: number | null, message: string, output: string) => ({
  state: 'closed' as const,
  port,
  reason,
  message,
  output,
});

export class FakeSandbox
  extends WorkerEntrypoint
  implements SandboxServiceRpc, WorkspaceTimeRpc, WorkspaceOutputRpc, WorkspacePreviewRpc
{
  private files(key: string): Map<string, string> {
    const files = world.workspaces.get(key);
    if (!files) throw new SandboxError('sandbox_unavailable', 'The workspace is not running; open it again');
    return files;
  }
  fund(key: string, paidMs: number, priceVersion?: string) {
    return answer(async () => {
      const { isSold, meters, log, onPay } = world.time;
      // As the runtime answers for a method that is not there.
      if (!isSold) throw new TypeError('The RPC receiver does not implement the method "fund".');
      const known = meters.get(key);
      if (!known && priceVersion && !paidMs)
        meters.set(key, { paidMs: 0, usedMs: 0, final: false, complete: true, priceVersion });
      if (paidMs > 0) await onPay();
      if (paidMs > (known?.paidMs ?? 0)) {
        if (known?.final) throw new SandboxError('state_conflict', 'The workspace is gone');
        meters.set(key, {
          usedMs: 0,
          final: false,
          complete: true,
          ...known,
          paidMs,
          ...(priceVersion && { priceVersion }),
        });
        log.push(`pay ${paidMs / WORKSPACE_SLICE_MS}`);
      }
      const meter = meters.get(key);
      if (!meter) throw new SandboxError('not_found', 'No time was counted for this workspace');
      const startedAt = world.workspaces.has(key) ? 1 : null;
      return { meter: { ...meter, platformMs: 0, startedAt, seenAt: null } };
    });
  }
  output(key: string, cursor: OutputCursor | null) {
    return answer(async () => {
      const { isShown, buffers, reads, onRead } = world.output;
      reads.push(key);
      if (!isShown) throw new TypeError('The RPC receiver does not implement the method "output".');
      await onRead();
      return { output: buffers.get(key)?.read(cursor, Date.now()) ?? null };
    });
  }
  open(key: string, { installationId, checkpoint, patch, attachOnly }: Parameters<SandboxServiceRpc['open']>[1]) {
    return answer(async () => {
      await world.onOpen();
      if (attachOnly) this.files(key);
      const isAttached = world.workspaces.has(key);
      const time = world.time.meters.get(key);
      if (time?.paidMs && !isAttached && time.paidMs - time.usedMs <= 4 * 60_000) {
        throw new SandboxError('budget_exhausted', 'Not enough paid time is left to start');
      }
      if (!isAttached) world.time.log.push('open');
      const text = patch && new TextDecoder().decode(patch);
      world.opened.push({ key, installationId, checkpoint, patch: text });
      const parked = isAttached ? undefined : world.parked.get(key);
      if (!isAttached) {
        world.workspaces.set(key, parked ?? new Map(text ? (JSON.parse(text) as [string, string][]) : []));
      }
      world.parked.delete(key);
      await world.onOpened();
      const origin = isAttached ? 'attached' : parked ? 'parked' : text ? 'patch' : 'fresh';
      if (world.verify)
        return {
          origin,
          imageDigest: 'sha256:' + 'b'.repeat(64),
          verificationV1: true,
          ...(time?.priceVersion && { priceVersion: time.priceVersion }),
        } as const;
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
      return { patch: new TextEncoder().encode(world.diffText ?? (files.length ? JSON.stringify(files) : '')) };
    });
  }
  snapshot() {
    world.snapshots += 1;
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
      world.time.log.push('stop');
      return {};
    });
  }
  startPreview(key: string, { port }: PreviewRequest) {
    return answer(async () => {
      this.files(key);
      world.preview.log.push('start');
      if (world.preview.fails) {
        return { preview: closed('no_listener', port, 'Nothing listens', 'the end of the output') };
      }
      const startedAt = Date.now();
      world.preview.servers.set(key, { port, startedAt });
      return { preview: { state: 'ready' as const, port, startedAt } };
    });
  }
  stopPreview(key: string, reason: 'stopped' | 'publishing') {
    return answer(async () => {
      world.preview.log.push(`stop ${reason}`);
      world.preview.servers.delete(key);
      return { preview: closed(reason, null, 'Closed', '') };
    });
  }
  previewStatus(key: string) {
    return answer(async () => {
      const server = world.preview.servers.get(key);
      return {
        preview: server ? { state: 'ready' as const, ...server } : closed('exited', null, 'The command ended', ''),
      };
    });
  }
  override async fetch(request: Request): Promise<Response> {
    world.preview.visits.push({ url: request.url, headers: [...request.headers] });
    return new Response('the page of the app', { headers: { 'set-cookie': 'theme=dark; Domain=other.example' } });
  }
  destroy(key: string) {
    return answer(async () => {
      world.preview.servers.delete(key);
      world.workspaces.delete(key);
      world.parked.delete(key);
      world.output.buffers.delete(key);
      await world.onDestroy();
      world.destroyed.push(key);
      const { meters } = world.time;
      meters.set(key, { paidMs: 0, usedMs: 0, complete: false, ...meters.get(key), final: true });
      return {};
    });
  }
}

/** The gateway's side of connected tools. */
export class FakeGateway extends WorkerEntrypoint {
  swarmDocuments(grant: import('@agentkit-mcp/swarm').DocumentGrant) {
    return world.gateway.documents?.(grant) ?? false;
  }
  async swarmChannel(...args: Parameters<NonNullable<NonNullable<Env['GATEWAY']>['swarmChannel']>>) {
    return world.gateway.channel?.(...args) ?? { ok: true, channels: [] };
  }

  async swarmMcp(request: Parameters<NonNullable<Env['GATEWAY']>['swarmMcp']>[0]) {
    return world.gateway.mcp?.(request) ?? null;
  }

  swarmModelCredential(request: Parameters<typeof world.modelCredential>[0]) {
    return world.modelCredential(request);
  }

  async call(call: ToolCall): Promise<ToolAnswer> {
    world.gateway.calls.push(call);
    return world.gateway.answer(call);
  }
}

/** The GitHub Worker with pull requests in memory. A hook that throws breaks the connection. */
export class FakeGitHubDelivery extends WorkerEntrypoint implements GitHubDeliveryRpc {
  async readPinned(request: ReadPinnedRequest) {
    world.github.reads.push(request);
    return world.github.onRead(request);
  }
  async deliver(request: DeliverRequest, mayPublish: Parameters<GitHubDeliveryRpc['deliver']>[1]) {
    const { github } = world;
    github.delivered.push(request);
    const refusal = await github.onDeliver();
    if (refusal) return refusal;
    if (!(await mayPublish())) return noDelivery('stopped', 'The run no longer allows publishing');
    const key = `${request.runId}/${request.assignmentId}`;
    const created = !github.pulls.has(key);
    if (created) {
      github.opened += 1;
      github.pulls.set(key, `https://github.com/${request.target.repository}/pull/${github.opened}`);
    }
    await github.onPublished();
    return { ok: true as const, created, pullRequest: pullRequest(github.pulls.get(key) ?? '') };
  }
  async reconcile(request: ReconcileRequest) {
    const { github } = world;
    github.looks.push(request);
    const refusal = await github.onLook();
    if (refusal) return refusal;
    const url = github.pulls.get(`${request.runId}/${request.assignmentId}`);
    return url
      ? { ok: true as const, state: 'delivered' as const, pullRequest: pullRequest(url) }
      : { ok: true as const, state: 'nothing' as const, pullRequest: null };
  }
  async resolve() {
    return noDelivery('unavailable', 'Not part of the script');
  }
  async update(request: UpdateRequest, mayPublish: Parameters<GitHubDeliveryRpc['update']>[1]) {
    const { github } = world;
    const refusal = await github.onUpdate();
    if (refusal) return refusal;
    if (!(await mayPublish())) return noDelivery('stopped', 'The run no longer allows publishing');
    // Like the real one, the same commit is not added twice.
    const headSha = request.patchSha256.slice(0, 40);
    if (github.head !== headSha) {
      if (github.head !== request.previousHead) return noDelivery('delivery_conflict', 'Someone else pushed');
      github.updates.push(request);
      github.head = headSha;
    }
    await github.onUpdated();
    return { ok: true as const, headSha, changed: true };
  }
  async inspect(request: InspectRequest) {
    const { github } = world;
    github.inspections += 1;
    const checks = github.checks();
    const has = (outcome: CheckResult['outcome']) => checks.some((check) => check.outcome === outcome);
    const ci = has('failed') ? 'failed' : has('pending') ? 'pending' : has('passed') ? 'passed' : 'none';
    const url = `https://github.com/example/fixture/pull/${request.pullRequest}`;
    const found = { ...pullRequest(url), headSha: github.head, draft: github.draft };
    const review = github.review(request);
    return {
      ok: true as const,
      pullRequest: found,
      ci: ci as 'none' | 'pending' | 'passed' | 'failed',
      checks,
      ...(review && { review }),
    };
  }
}

function pullRequest(url: string) {
  const state = 'open' as const;
  return {
    number: Number(url.split('/').at(-1)),
    url,
    state,
    draft: true,
    branch: 'swarm/x',
    headSha: world.github.head,
  };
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
