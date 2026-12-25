import type {
  ArtifactRef,
  Capability,
  Checkpoint,
  MessageDraft,
  PurgeEvidence,
  RunAccess,
  RunInput,
  RunOutput,
  RunPrincipal,
  RunRequest,
} from './contracts.js';
import { SwarmCoordinator } from './coordinator.js';
import { type Result, refuse, type SwarmErrorCode, swarmError } from './errors.js';
import { OutputBuffer, type OutputCursor } from './live-output.js';
import type { Micros } from './money.js';
import type {
  ArtifactStore,
  AttemptDispatch,
  AttemptExecutor,
  AttemptRef,
  BudgetHold,
  OwnerWord,
  RunFiles,
  RunLive,
  Sandbox,
  SandboxCommand,
  SandboxCommandResult,
  SandboxProvider,
  SandboxSpec,
  SwarmBilling,
  SyncSql,
} from './ports.js';
import type { ResourceTariff } from './tariff.js';

/**
 * In-memory adapters for tests and local demos. They follow the same rules as real ones but never
 * reach a provider, a container or a payment system.
 */

/**
 * The tariff of someone who runs Swarm on their own machines: their own price for workspace time, no
 * margin, and a web provider of their own whose cost the ledger does not hold. The values are examples.
 */
export const SELF_HOST_TARIFF: ResourceTariff = {
  version: 'self-host-example',
  priceVersion: 'self-host-example',
  workspaceSliceMicros: 1_000,
  factorPercent: 100,
  countsTools: false,
};

/** What a scripted model call reserves of a token limit unless its step says otherwise. */
const SCRIPTED_TOKENS = 10_000;

/** One move of a scripted agent. The coordinator still decides whether each is allowed. */
export type ScriptStep =
  | { do: 'say'; text: string }
  | { do: 'send'; message: MessageDraft }
  /** `worstTokens` is what the call reserves of a token limit; a scripted call reports no usage. */
  | { do: 'model'; worstMicros: Micros; actualMicros: Micros; worstTokens?: number }
  | { do: 'use'; capability: Capability }
  | { do: 'effect'; key: string; capability: Capability; kind: string; target: string; receipt: string }
  | { do: 'artifact'; artifact: ArtifactRef; changedPaths?: string[] }
  | { do: 'checkpoint'; checkpoint: Checkpoint }
  /** The end was accepted, and what follows only publishes it. */
  | { do: 'deliver' }
  | { do: 'approval'; requestId: string; action: string }
  | { do: 'sleep'; ms: number }
  /** Keep working without an end, until stopped, lost or released with {@link ScriptedExecutor.resume}. */
  | { do: 'hang' }
  | { do: 'finish'; summary: string }
  | { do: 'fail'; code: SwarmErrorCode; message: string };

interface ScriptedAttempt {
  dispatch: AttemptDispatch;
  script: readonly ScriptStep[];
  position: number;
  working: boolean;
  sleptAt: number | null;
}

/** Runs scripts instead of agents. An attempt that replaces a lost one starts its script again. */
export class ScriptedExecutor implements AttemptExecutor {
  readonly dispatched: AttemptDispatch[] = [];
  readonly terminated: string[] = [];
  readonly steered: { attemptId: string; text: string }[] = [];
  /** Effects really performed, to prove that none happens twice. */
  readonly performed: { key: string; target: string }[] = [];
  /** Paid calls really sent. */
  readonly sent: string[] = [];
  /** Set to false to model an agent that ignores a stop. */
  cooperative = true;
  coordinator: SwarmCoordinator | undefined;
  private readonly script: (attempt: AttemptDispatch) => readonly ScriptStep[];
  private readonly now: () => number;
  private readonly attempts = new Map<string, ScriptedAttempt>();
  private readonly seen = new Set<string>();
  private readonly destroyed = new Set<string>();

  constructor(script: (attempt: AttemptDispatch) => readonly ScriptStep[], now: () => number = Date.now) {
    this.script = script;
    this.now = now;
  }

  async dispatch(dispatch: AttemptDispatch): Promise<void> {
    if (this.destroyed.has(dispatch.attemptId)) throw new Error('This attempt was terminated');
    if (this.seen.has(dispatch.dispatchId)) return;
    this.seen.add(dispatch.dispatchId);
    this.dispatched.push(dispatch);
    const known = this.attempts.get(dispatch.attemptId);
    const attempt = known ?? { dispatch, script: this.script(dispatch), position: 0, working: true, sleptAt: null };
    attempt.dispatch = dispatch;
    attempt.working = true;
    this.attempts.set(dispatch.attemptId, attempt);
    this.owner().heard(
      dispatch,
      dispatch.fromOwner.map((word) => word.id),
    );
    this.run(attempt);
  }

  async stop(ref: AttemptRef): Promise<void> {
    const attempt = this.attempts.get(ref.attemptId);
    if (!attempt?.working || !this.cooperative) return;
    attempt.working = false;
    this.owner().park(ref, { for: 'stop' });
  }

  async terminate(ref: AttemptRef): Promise<void> {
    this.destroyed.add(ref.attemptId);
    this.attempts.delete(ref.attemptId);
    this.terminated.push(ref.attemptId);
  }

  async steer(ref: AttemptRef, word: OwnerWord): Promise<void> {
    if (!this.attempts.has(ref.attemptId)) throw new Error('This attempt is not here');
    const delivery = `${ref.attemptId}:${word.id}`;
    if (this.seen.has(delivery)) return;
    this.seen.add(delivery);
    this.steered.push({ attemptId: ref.attemptId, text: word.kind === 'message' ? word.text : word.decision });
    this.owner().heard(ref, [word.id]);
  }

  /** Let every hanging attempt go on with its next step. */
  resume(): void {
    for (const attempt of this.attempts.values()) {
      if (!attempt.working || attempt.script[attempt.position]?.do !== 'hang') continue;
      attempt.position += 1;
      this.run(attempt);
    }
  }

  private owner(): SwarmCoordinator {
    if (!this.coordinator) throw new Error('Connect the executor to a coordinator first');
    return this.coordinator;
  }

  private run(attempt: ScriptedAttempt): void {
    while (attempt.working) {
      const step = attempt.script[attempt.position];
      if (!step || step.do === 'hang') return;
      if (this.perform(attempt, step)) attempt.position += 1;
    }
  }

  /** Whether the step is done. A refusal parks the attempt or ends it. */
  private perform(attempt: ScriptedAttempt, step: ScriptStep): boolean {
    const coordinator = this.owner();
    const ref: AttemptRef = attempt.dispatch;
    const settle = (result: Result<object>, needMicros = 0): boolean => {
      if (result.ok) return true;
      attempt.working = false;
      const { code } = result.error;
      // Without an amount to wait for, another agent is at work on the same thing: look again soon.
      if ('needTokens' in result && typeof result.needTokens === 'number') {
        coordinator.park(ref, { for: 'tokens', needTokens: result.needTokens });
      } else if (code === 'limit_reached' && needMicros === 0) {
        coordinator.park(ref, { for: 'timer', until: this.now() + 1_000 });
      } else if (code === 'budget_exhausted' || code === 'limit_reached')
        coordinator.park(ref, { for: 'budget', needMicros });
      else if (['paused', 'cancelled', 'authority_lapsed', 'deadline_exceeded'].includes(code)) {
        coordinator.park(ref, { for: 'stop' });
      } else if (code !== 'stale_writer') coordinator.finish(ref, { status: 'failed', error: result.error });
      return false;
    };
    switch (step.do) {
      case 'say':
        return settle(coordinator.activity(ref, step.text));
      case 'send':
        return settle(coordinator.sendMessage(ref, step.message));
      case 'use':
        return settle(coordinator.authorize(ref, step.capability));
      case 'artifact':
        return settle(coordinator.saveArtifact(ref, step.artifact, step.changedPaths));
      case 'deliver':
        return settle(coordinator.markDelivering(ref));
      case 'checkpoint':
        return settle(coordinator.saveCheckpoint(ref, step.checkpoint));
      case 'model': {
        const callId = `${ref.attemptId}:${attempt.position}`;
        const { worstMicros, worstTokens = SCRIPTED_TOKENS } = step;
        const granted = coordinator.beginCall(ref, { callId, kind: 'model', worstMicros, worstTokens });
        if (!settle(granted, step.worstMicros)) return false;
        this.sent.push(callId);
        return settle(coordinator.settleCall(ref, callId, { status: 'settled', actualMicros: step.actualMicros }));
      }
      case 'effect': {
        const { key, capability, kind, target, receipt } = step;
        const grant = coordinator.beginEffect(ref, { key, capability, kind, target, digest: receipt });
        if (!grant.ok) return settle(grant);
        if (grant.effect === 'applied') return true;
        const happened = this.performed.some((effect) => effect.key === key);
        if (grant.effect === 'unknown' && !happened) {
          // Once that is accepted, the same step asks again and may proceed.
          settle(coordinator.settleEffect(ref, key, { status: 'absent' }));
          return false;
        }
        if (!happened) this.performed.push({ key, target });
        return settle(coordinator.settleEffect(ref, key, { status: 'applied', receipt }));
      }
      case 'approval': {
        const { requestId, action } = step;
        const answer = coordinator.requestApproval(ref, { requestId, action });
        if (!answer.ok) return settle(answer);
        if (answer.decision === 'approved') return true;
        if (answer.decision === 'denied') return settle(refuse('approval_denied', 'The owner denied this action'));
        attempt.working = false;
        coordinator.park(ref, { for: 'approval', requestId });
        return false;
      }
      case 'sleep':
        if (attempt.sleptAt === attempt.position) return true;
        attempt.sleptAt = attempt.position;
        attempt.working = false;
        coordinator.park(ref, { for: 'timer', until: this.now() + step.ms });
        return false;
      case 'finish':
        attempt.working = false;
        coordinator.finish(ref, { status: 'succeeded', summary: step.summary });
        return true;
      case 'fail':
        attempt.working = false;
        coordinator.finish(ref, { status: 'failed', error: swarmError(step.code, step.message) });
        return true;
      default:
        return true;
    }
  }
}

/** A real coordinator over scripted agents: the whole run lifecycle without one provider call. */
export function createFakeRuntime(options: {
  sql: SyncSql;
  script: (attempt: AttemptDispatch) => readonly ScriptStep[];
  now?: () => number;
  newId?: () => string;
  onWork?: () => void;
}): { runtime: SwarmCoordinator; executor: ScriptedExecutor; settle(): Promise<void> } {
  const { sql, script, now = Date.now, newId, onWork } = options;
  const executor = new ScriptedExecutor(script, now);
  const runtime = new SwarmCoordinator({ sql, executor, now, onWork, ...(newId ? { newId } : {}) });
  executor.coordinator = runtime;
  return {
    runtime,
    executor,
    /** Work until nothing is due at the current time. */
    async settle() {
      for (let next: number | null = now(); next !== null && next <= now(); ) next = await runtime.tick();
    },
  };
}

/** A valid coding run with one assignment. Override what a test is about. */
export function exampleRun(overrides: Partial<RunRequest> & { createdAt: number }): RunRequest {
  const { createdAt } = overrides;
  return {
    version: 1,
    runId: 'swr_0123456789abcdef',
    principal: { owner: 'owner-1', clientId: 'client-1', grantId: 'grant-1' },
    goal: 'Fix the reported issue',
    profile: 'coding',
    capabilities: ['sandbox.exec', 'repo.read', 'repo.publish_draft'],
    model: { provider: 'deepseek', model: 'deepseek-flash' },
    privacy: 'standard',
    assignments: [exampleAssignment('issue-1')],
    limits: { maxConcurrent: 1, maxAttempts: 2, maxTurns: 50, attemptLeaseMs: 60_000, stopGraceMs: 10_000 },
    budget: { capMicros: 1_000_000, priceVersion: 'test-1', approvalId: null },
    authorityUntil: createdAt + 3_600_000,
    deadlineAt: createdAt + 7_200_000,
    expiresAt: createdAt + 86_400_000,
    ...overrides,
  };
}

export function exampleAssignment(id: string, dependsOn: string[] = []): RunRequest['assignments'][number] {
  return {
    id,
    title: `Assignment ${id}`,
    instructions: 'Make the failing test pass',
    target: {
      provider: 'github',
      repositoryId: 1,
      repository: 'example/fixture',
      issue: 1,
      baseBranch: 'main',
      baseSha: 'a'.repeat(40),
    },
    dependsOn,
    checkpoint: null,
  };
}

async function sha256(content: Uint8Array): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(content)));
  return [...hash].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Content-addressed, so storing the same output twice gives the same reference. */
export class MemoryArtifactStore implements ArtifactStore {
  private readonly runs = new Map<string, Map<string, Uint8Array>>();

  async put(
    scope: { runId: string; assignmentId: string },
    artifact: { kind: ArtifactRef['kind']; mediaType: string; content: Uint8Array },
  ): Promise<ArtifactRef> {
    const { kind, mediaType, content } = artifact;
    const digest = await sha256(content);
    const id = `${scope.assignmentId}.${kind}.${digest.slice(0, 16)}`;
    const run = this.runs.get(scope.runId) ?? new Map<string, Uint8Array>();
    this.runs.set(scope.runId, run.set(id, content.slice()));
    return { id, kind, mediaType, bytes: content.byteLength, sha256: digest };
  }

  async get(scope: { runId: string }, ref: ArtifactRef): Promise<Uint8Array | null> {
    const content = this.runs.get(scope.runId)?.get(ref.id);
    return content && (await sha256(content)) === ref.sha256 ? content.slice() : null;
  }

  async deleteRun(runId: string): Promise<boolean> {
    return this.runs.delete(runId);
  }
}

/** The file port over a coordinator and a store of outputs, both in this process. */
export class MemoryRunFiles implements RunFiles {
  /** Input bytes by run id, then input id. */
  readonly inputs = new Map<string, { principal: RunPrincipal; files: Map<string, Uint8Array> }>();
  private readonly outputs: MemoryArtifactStore;
  private readonly runtime: SwarmCoordinator;
  private readonly now: () => number;

  constructor(options: { runtime: SwarmCoordinator; outputs: MemoryArtifactStore; now?: () => number }) {
    this.runtime = options.runtime;
    this.outputs = options.outputs;
    this.now = options.now ?? Date.now;
  }

  async putInput(
    principal: RunPrincipal,
    runId: string,
    input: RunInput,
    content: Uint8Array,
  ): Promise<Result<object>> {
    if (content.byteLength !== input.bytes || (await sha256(content)) !== input.sha256) {
      return refuse('invalid_request', 'The file does not match its description');
    }
    const kept = this.inputs.get(runId) ?? { principal, files: new Map<string, Uint8Array>() };
    if (JSON.stringify(kept.principal) !== JSON.stringify(principal)) return refuse('not_found', 'No such run');
    const known = kept.files.get(input.id);
    if (known && (await sha256(known)) !== input.sha256) {
      return refuse('idempotency_conflict', 'Another file was sent under this id');
    }
    kept.files.set(input.id, content.slice());
    this.inputs.set(runId, kept);
    return { ok: true };
  }

  async readFile(access: RunAccess, runId: string, artifactId: string): Promise<Result<{ content: Uint8Array }>> {
    const read = await this.runtime.inspect(access, runId);
    if (!read.ok) return read;
    const known = read.run.assignments.flatMap((a) => [...a.artifacts, a.checkpoint?.patch]);
    const ref = known.find((artifact) => artifact?.id === artifactId);
    const content = ref ? await this.outputs.get({ runId }, ref) : null;
    return content ? { ok: true, content } : refuse('not_found', 'No such file');
  }

  async purge(access: RunAccess, runId: string): Promise<Result<{ evidence: PurgeEvidence }>> {
    const forgotten = this.runtime.forget(access, runId);
    if (!forgotten.ok) return forgotten;
    const kept = this.inputs.delete(runId);
    const had = (await this.outputs.deleteRun(runId)) || kept;
    return {
      ok: true,
      evidence: {
        at: this.now(),
        areas: {
          workspace: { state: 'absent', until: null },
          snapshots: { state: 'absent', until: null },
          files: { state: had ? 'deleted' : 'absent', until: null },
          history: { state: forgotten.history, until: null },
        },
      },
    };
  }
}

/** The port for live output over a coordinator, with what a test printed. It does not limit how often one reads. */
export class MemoryRunLive implements RunLive {
  /** False for a sandbox that cannot be reached or has no output to show. */
  isAvailable = true;
  /** By attempt id. */
  private readonly buffers = new Map<string, OutputBuffer>();
  private readonly runtime: SwarmCoordinator;
  private readonly now: () => number;

  constructor(options: { runtime: SwarmCoordinator; now?: () => number }) {
    this.runtime = options.runtime;
    this.now = options.now ?? Date.now;
  }

  /** The buffer of an attempt's workspace: `begin` a command, `write` what it prints, `finish` it. */
  workspace(attemptId: string): OutputBuffer {
    const buffer = this.buffers.get(attemptId) ?? new OutputBuffer();
    this.buffers.set(attemptId, buffer);
    return buffer;
  }

  async output(
    access: RunAccess,
    runId: string,
    assignmentId: string,
    cursor: OutputCursor | null,
  ): Promise<Result<RunOutput>> {
    const found = this.runtime.workspace(access, runId, assignmentId);
    if (!found.ok) return found;
    const { state, key } = found;
    if (key === null) return { ok: true, state, output: null };
    if (!this.isAvailable) return { ok: true, state: 'unavailable', output: null };
    return { ok: true, state, output: this.buffers.get(key)?.read(cursor, this.now()) ?? null };
  }
}

/** Files in memory. `run` stands in for a shell and may change the files. */
export class MemorySandboxProvider implements SandboxProvider {
  readonly live = new Map<string, Map<string, Uint8Array>>();
  private readonly options: {
    base: Readonly<Record<string, string>>;
    run: (command: SandboxCommand, files: Map<string, Uint8Array>) => SandboxCommandResult;
    loadPatch: (patch: ArtifactRef) => Promise<Uint8Array | null>;
  };

  constructor(options: MemorySandboxProvider['options']) {
    this.options = options;
  }

  async open(
    spec: SandboxSpec,
    checkpoint: Checkpoint | null,
    { attachOnly = false }: { attachOnly?: boolean } = {},
  ): Promise<Sandbox> {
    const { base, run, loadPatch } = this.options;
    const encoder = new TextEncoder();
    const attached = this.live.get(spec.key);
    if (!attached && attachOnly) {
      throw Object.assign(new Error('Not running'), { error: swarmError('sandbox_unavailable', 'Not running') });
    }
    const files = attached ?? new Map(Object.entries(base).map(([path, text]) => [path, encoder.encode(text)]));
    if (!attached && checkpoint?.patch) {
      const patch = await loadPatch(checkpoint.patch);
      if (!patch) throw new Error('The checkpoint patch is missing');
      const changed = JSON.parse(new TextDecoder().decode(patch)) as Record<string, string>;
      for (const [path, text] of Object.entries(changed)) files.set(path, encoder.encode(text));
    }
    this.live.set(spec.key, files);
    return {
      origin: attached ? 'attached' : checkpoint?.patch ? 'patch' : 'fresh',
      imageDigest: null,
      exec: async (command) => {
        if (!spec.capabilities.includes('sandbox.exec')) throw new Error('This workspace may not run commands');
        return run(command, files);
      },
      readFile: async (path) => {
        const content = files.get(path);
        if (!content) throw new Error(`No such file: ${path}`);
        return content.slice();
      },
      writeFile: async (path, content) => {
        files.set(path, content.slice());
      },
      diff: async () => {
        const decoder = new TextDecoder();
        const changed = [...files]
          .map(([path, content]) => [path, decoder.decode(content)] as const)
          .filter(([path, text]) => base[path] !== text);
        return encoder.encode(JSON.stringify(Object.fromEntries(changed)));
      },
      snapshot: async () => null,
      stop: async () => {},
    };
  }

  async destroy(key: string): Promise<void> {
    this.live.delete(key);
  }
}

/** Follows the money of a run without moving any. */
export class SimulatedBilling implements SwarmBilling {
  private readonly balances: Map<string, Micros>;
  private readonly holds = new Map<string, { owner: string; hold: BudgetHold; heldMicros: Micros }>();

  constructor(balances: Map<string, Micros>) {
    this.balances = balances;
  }

  async hold(input: Parameters<SwarmBilling['hold']>[0]): Promise<Result<{ hold: BudgetHold }>> {
    const { runId, owner, capMicros } = input;
    const known = this.holds.get(runId);
    if (known) {
      return known.owner === owner && known.hold.capMicros === capMicros
        ? { ok: true, hold: { ...known.hold } }
        : refuse('idempotency_conflict', 'This run already has another hold');
    }
    const balance = this.balances.get(owner) ?? 0;
    const heldMicros = capMicros ?? 0;
    if (balance < heldMicros) return refuse('budget_exhausted', 'The balance does not cover this budget');
    this.balances.set(owner, balance - heldMicros);
    const hold: BudgetHold = { runId, state: 'held', capMicros, chargedMicros: 0, returnedMicros: 0 };
    this.holds.set(runId, { owner, hold, heldMicros });
    return { ok: true, hold: { ...hold } };
  }

  async settle(input: Parameters<SwarmBilling['settle']>[0]): Promise<Result<{ hold: BudgetHold }>> {
    const { runId, actualMicros, unknownMicros } = input;
    const known = this.holds.get(runId);
    if (!known) return refuse('not_found', 'No such hold');
    const { owner, hold } = known;
    // Without a cap the hold is whatever the run turned out to use.
    const held = hold.capMicros ?? Math.max(known.heldMicros, actualMicros + unknownMicros);
    const charged = Math.min(actualMicros, held);
    const open = Math.min(unknownMicros, held - charged);
    if (hold.state === 'settled') {
      return hold.chargedMicros === charged && open === 0
        ? { ok: true, hold: { ...hold } }
        : refuse('state_conflict', 'This hold is already settled');
    }
    const returned = held - charged - open;
    const grown = held - known.heldMicros;
    this.balances.set(owner, (this.balances.get(owner) ?? 0) + returned - hold.returnedMicros - grown);
    known.heldMicros = held;
    hold.chargedMicros = charged;
    hold.returnedMicros = returned;
    hold.state = open > 0 ? 'reconciling' : 'settled';
    return { ok: true, hold: { ...hold } };
  }

  async lookup(runId: string): Promise<BudgetHold | null> {
    const known = this.holds.get(runId);
    return known ? { ...known.hold } : null;
  }
}
