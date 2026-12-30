import { DurableObject } from 'cloudflare:workers';
import {
  type ArtifactRef,
  type AttemptExecutor,
  type AttemptRef,
  DEEPSEEK_PRICE_VERSION,
  DOCUMENTS,
  type OutputCursor,
  type PreviewCommand,
  type PurgeEvidence,
  patchFiles,
  type Result,
  type RunAccess,
  type RunCommand,
  type RunInput,
  type RunOutput,
  type RunPrincipal,
  type RunRequest,
  type RunSnapshot,
  refuse,
  SwarmCoordinator,
  type SwarmError,
  type SwarmEvent,
  type SyncSql,
  WEB_PRICE_VERSION,
  WORKSPACE_PRICE_VERSION,
  workspaceProfile,
} from '@agentkit-mcp/swarm';
import { canKeepPatch } from '@agentkit-mcp/swarm/credentials';
import type { PreviewAddress } from '@agentkit-mcp/swarm-preview/runtime';
import type { SwarmAgent } from './agent-object.js';
import { ContentStore, describeArtifact, sha256, TooLarge } from './artifacts.js';
import { destroyWorkspace, type Env, fundWorkspace, readOutput } from './env.js';
import { InputStore } from './inputs.js';
import { resolveModel } from './models.js';
import { type PreviewOwner, Previews } from './previews.js';
import { CI_TIMING, type CiTiming, PUBLISH_WAIT_MS, Publisher } from './publisher.js';
import { type Findings, type Register, SourceRegister } from './web/sources.js';

const EXPIRES_KEY = 'expiresAt';
const RUN_KEY = 'run';
/** With the attempt id: an attempt that bought workspace time which is not settled for good. */
const TIME_KEY = 'workspaceTime:';
/**
 * All charge the same for models. Later ones also count the time of the workspaces, then paid searches. A new
 * version is added.
 */
const PRICE_VERSIONS = [DEEPSEEK_PRICE_VERSION, WORKSPACE_PRICE_VERSION, WEB_PRICE_VERSION];
const DELIVERY_TIMEOUT_MS = 60_000;
/** Well below the time that the gateway waits for its answer. */
const OUTPUT_TIMEOUT_MS = 3_000;
/** For all readers of a run together: enough for three console pages at their full pace. */
const OUTPUT_READS_PER_SECOND = 6;
/** Attempts renew their lease every 10 seconds, so a shorter lease would lose healthy ones. */
const MIN_LEASE_MS = 30_000;

/** What can still be said about a run once its content is gone. */
interface RunFacts {
  profile: RunRequest['profile'];
  /** Absent on standard runs from before private work was supported. */
  privacy?: RunRequest['privacy'];
  hadFiles: boolean;
  erased: boolean;
}

/** One run: its coordinator, its money, its events and its files. */
export class SwarmRun extends DurableObject<Env> {
  private readonly coordinator: SwarmCoordinator;
  private readonly content: ContentStore;
  private readonly inputs: InputStore;
  private readonly sources: SourceRegister;
  private readonly publisher: Publisher;
  private readonly previews: Previews;
  /** How often something asked for the alarm at once. */
  private wakes = 0;
  /** When the output was read last. Only in memory, as reading must store nothing. */
  private outputReads: number[] = [];

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.content = new ContentStore(ctx.storage);
    this.inputs = new InputStore(ctx.storage.kv, this.content);
    this.sources = new SourceRegister(ctx.storage);
    this.coordinator = new SwarmCoordinator({
      sql: durableSql(ctx.storage),
      executor: agentExecutor(
        env,
        () => this.facts()?.profile === 'coding',
        async (ref) => {
          await this.publisher.lookAfter(ref);
          await this.settleTime(ref);
        },
      ),
      // Written in the same turn as the change itself, so neither is stored without the other.
      onWork: () => void this.wake(),
    });
    this.publisher = new Publisher(
      ctx.storage,
      this.coordinator,
      this.content,
      () => this.env.GITHUB,
      () => this.publishWaitMs(),
      () => this.ciTiming(),
    );
    this.previews = new Previews(ctx.storage, env, this.coordinator);
  }

  private wake(): Promise<void> {
    this.wakes += 1;
    return this.ctx.storage.setAlarm(Date.now());
  }

  override async alarm(): Promise<void> {
    const { wakes } = this;
    let next: number | null;
    try {
      next = await this.coordinator.tick();
    } catch {
      console.error('swarm run: a scheduling pass failed and will be repeated');
      next = Date.now() + 5_000;
    }
    const expiresAt = this.ctx.storage.kv.get<number>(EXPIRES_KEY);
    if (expiresAt !== undefined && expiresAt <= Date.now()) this.erase();
    const unusedUntil = this.endUnusedInputs();
    if (unusedUntil !== null) next = Math.min(next ?? unusedUntil, unusedUntil);
    const stopAt = await this.previews.sweep();
    if (stopAt !== null) next = Math.min(next ?? stopAt, stopAt);
    // Work that arrived since the pass began must not wait until `next`. Asking the storage for the alarm it
    // set would leave time for more to arrive, whose alarm would then be replaced by a later one.
    if (this.wakes !== wakes) next = Date.now();
    if (next !== null) await this.ctx.storage.setAlarm(next);
  }

  // ---------------------------------------------------------------- gateway side

  async submit(request: RunRequest): Promise<Result<{ run: RunSnapshot; created: boolean }>> {
    const known = await this.coordinator.inspect({ as: 'client', principal: request.principal }, request.runId);
    if (!known.ok && known.error.code === 'not_found') {
      const refusal = this.refusal(request);
      if (refusal) return { ok: false, error: refusal };
      this.endUnusedInputs();
      const received = this.inputs.check(request);
      if (!received.ok) return received;
    }
    const result = await this.coordinator.submit(request);
    if (result.ok && result.created) {
      const { kv } = this.ctx.storage;
      kv.put(EXPIRES_KEY, request.expiresAt);
      kv.put(RUN_KEY, {
        profile: request.profile,
        privacy: request.privacy,
        hadFiles: false,
        erased: false,
      } satisfies RunFacts);
      this.inputs.attach();
    }
    return result;
  }

  inspect(access: RunAccess, runId: string): Promise<Result<{ run: RunSnapshot }>> {
    return this.coordinator.inspect(access, runId);
  }

  events(
    access: RunAccess,
    runId: string,
    page: { after: number; limit: number },
  ): Promise<Result<{ events: SwarmEvent[]; lastSeq: number }>> {
    return this.coordinator.events(access, runId, page);
  }

  command(access: RunAccess, runId: string, command: RunCommand): Promise<Result<{ run: RunSnapshot }>> {
    return this.coordinator.command(access, runId, command);
  }

  async putInput(
    principal: RunPrincipal,
    runId: string,
    input: RunInput,
    content: Uint8Array,
  ): Promise<Result<object>> {
    if (input.source) {
      const source = input.source;
      if (
        this.env.SWARM_DOCUMENTS !== 'on' ||
        !this.env.GATEWAY ||
        principal.owner !== source.owner ||
        source.runId !== runId ||
        source.expiresAt <= Date.now() ||
        input.id !== `in:${source.artifactId}` ||
        input.mediaType !== 'text/plain' ||
        input.kind ||
        content.byteLength > DOCUMENTS.transcriptBytes
      )
        return refuse('capability_denied', 'Invalid document input');
      try {
        new TextDecoder('utf-8', { fatal: true }).decode(content);
      } catch {
        return refuse('invalid_request', 'Invalid document transcript');
      }
    }
    if (content.byteLength !== input.bytes || (await sha256(content)) !== input.sha256) {
      return refuse('invalid_request', 'The file does not match its description');
    }
    const run = this.facts();
    if (run?.erased) return refuse('expired', 'The run was deleted');
    this.endUnusedInputs();
    const stored = this.ctx.storage.transactionSync(() =>
      this.inputs.put(principal, input, content, run !== undefined),
    );
    // The alarm then waits for the time at which an unused file has to go.
    if (stored.ok && !run) await this.wake();
    return stored;
  }

  async readFile(access: RunAccess, runId: string, artifactId: string): Promise<Result<{ content: Uint8Array }>> {
    const gone = refuse('not_found', 'No such file');
    const read = await this.coordinator.inspect(access, runId);
    if (!read.ok) return read.error.code === 'expired' ? gone : read;
    const known = read.run.assignments.flatMap((a) => [...a.artifacts, a.checkpoint?.patch]);
    const ref = known.find((artifact) => artifact?.id === artifactId);
    const content = ref ? await this.content.get(ref.id, ref.sha256) : null;
    if (!content) return gone;
    // The gateway records this permanent refusal without retrying or receiving any of the patch.
    if (ref?.kind === 'patch' && !canKeepPatch(content)) {
      return refuse('checkpoint_invalid', 'The saved change may contain credentials');
    }
    return { ok: true, content };
  }

  /** Asks the sandbox directly, so that neither the agent nor its container notices. */
  async output(
    access: RunAccess,
    runId: string,
    assignmentId: string,
    cursor: OutputCursor | null,
  ): Promise<Result<RunOutput>> {
    // The sandbox does not check who asks, so nothing reaches it before the run has.
    const found = this.coordinator.workspace(access, runId, assignmentId);
    if (!found.ok) return found;
    const now = Date.now();
    this.outputReads = this.outputReads.filter((at) => Math.abs(now - at) < 1_000);
    if (this.outputReads.length >= OUTPUT_READS_PER_SECOND) {
      return refuse('limit_reached', 'The output of this run was read a moment ago. Read it again in a second');
    }
    this.outputReads.push(now);
    const { key } = found;
    if (key === null) return { ok: true, state: found.state, output: null };
    const output = await inTime(readOutput(this.env, key, cursor), OUTPUT_TIMEOUT_MS).catch(() => undefined);
    // Meanwhile the run may have been deleted, or the attempt may have ended.
    const current = this.coordinator.workspace(access, runId, assignmentId);
    if (!current.ok) return current;
    if (current.key !== key) return { ok: true, state: current.state, output: null };
    return output === undefined
      ? { ok: true, state: 'unavailable', output: null }
      : { ok: true, state: current.state, output };
  }

  /** For the owner; agents read theirs with `readMessages`. */
  messagesOf(access: RunAccess, runId: string, assignmentId: string, after: number) {
    return this.coordinator.mail.messages(access, runId, assignmentId, after);
  }

  /** For the owner; agents write theirs with `transcript`. */
  transcriptOf(access: RunAccess, runId: string, after: number) {
    return this.coordinator.readTranscript(access, runId, after);
  }

  act(access: RunAccess, runId: string, assignmentId: string, command: PreviewCommand) {
    return this.previews.act(access, runId, assignmentId, command);
  }

  previewStarting(owner: PreviewOwner) {
    return this.previews.starting(owner);
  }
  previewReady(owner: PreviewOwner, server: { port: number; since: number }) {
    return this.previews.ready(owner, server);
  }
  previewEnded(...args: Parameters<Previews['ended']>) {
    this.previews.ended(...args);
  }
  previewExchange(preview: PreviewAddress, grant: string) {
    return this.previews.exchange(preview, grant);
  }
  previewCheck(preview: PreviewAddress, session: string) {
    return this.previews.check(preview, session);
  }
  previewReserve(preview: PreviewAddress, capability: string, bytes: number) {
    return this.previews.reserve(preview, capability, bytes);
  }
  previewTarget(preview: PreviewAddress, capability: string) {
    return this.previews.target(preview, capability);
  }

  /**
   * Delete everything here at once. What agents hold elsewhere, their workspaces, snapshots and
   * conversations, is removed through the outbox. Until all of it is confirmed those parts count as
   * failed, and the same call later says how it went.
   */
  async purge(access: RunAccess, runId: string): Promise<Result<{ evidence: PurgeEvidence }>> {
    return this.ctx.storage.transactionSync((): Result<{ evidence: PurgeEvidence }> => {
      const run = this.facts();
      if (!run && !this.inputs.permits(access)) return refuse('not_found', 'No such run');
      const forgotten = this.coordinator.forget(access, runId);
      if (!forgotten.ok) return forgotten;
      const hadFiles = this.erase();
      const { attempts, terminations } = this.coordinator.remains(runId);
      const isGone = terminations === 0;
      const area = (existed: boolean, gone: boolean) => ({
        state: existed ? (gone ? ('deleted' as const) : ('failed' as const)) : ('absent' as const),
        until: null,
      });
      const hadWorkspace = run?.profile === 'coding' && attempts > 0;
      const areas = {
        workspace: area(hadWorkspace, isGone),
        snapshots: area(hadWorkspace && run?.privacy !== 'private', isGone),
        files: area(hadFiles, true),
        history: area(run !== undefined, isGone),
      };
      return { ok: true, evidence: { at: Date.now(), areas } };
    });
  }

  private facts(): RunFacts | undefined {
    return this.ctx.storage.kv.get<RunFacts>(RUN_KEY);
  }

  /** Delete every file. Whether the run ever had one, also when it was deleted before. */
  private erase(): boolean {
    const { kv } = this.ctx.storage;
    const run = this.facts();
    const hadFiles = this.content.clear() || run?.hadFiles === true;
    this.inputs.clear();
    this.sources.clear();
    this.publisher.clear();
    this.previews.clear();
    kv.delete(EXPIRES_KEY);
    if (run) kv.put(RUN_KEY, { ...run, hadFiles, erased: true } satisfies RunFacts);
    return hadFiles;
  }

  /**
   * Settle what the destroyed workspace of this attempt used. Throws until that worked, so that the removal
   * of the attempt is repeated: nothing else gives back the time that was bought and not used.
   */
  private async settleTime(ref: AttemptRef): Promise<void> {
    const { kv } = this.ctx.storage;
    const key = TIME_KEY + ref.attemptId;
    if (!kv.get(key)) return;
    try {
      const meter = await inTime(fundWorkspace(this.env, ref.attemptId, 0));
      if (!meter.final) throw new Error('The workspace is not gone yet');
      const settled = this.settleWorkspace(ref, meter);
      if (!settled.ok) throw new Error(settled.error.message);
    } catch (error) {
      console.error('swarm run: the time of a workspace could not be settled, which will be repeated');
      throw error;
    }
    kv.delete(key);
  }

  /** Delete files whose run never came. When those that still wait have to go, or null. */
  private endUnusedInputs(): number | null {
    const expiresAt = this.inputs.expiry();
    if (expiresAt === null || expiresAt > Date.now()) return expiresAt;
    this.erase();
    return null;
  }

  /** What this deployment cannot honour, said before anything starts. */
  private refusal(request: RunRequest): SwarmError | null {
    const model = resolveModel(request.model, request.principal.owner, this.env, request.privacy);
    if (!model.ok) return model.error;
    if (
      request.inputs?.some(
        ({ source }) =>
          source && (this.env.SWARM_DOCUMENTS !== 'on' || !this.env.GATEWAY || source.expiresAt <= Date.now()),
      )
    )
      return refuse('capability_denied', 'Document extraction is unavailable').error;
    const allocation = workspaceProfile(request.budget.priceVersion);
    if (
      allocation &&
      (request.profile !== 'coding' ||
        request.tools ||
        !this.env.SANDBOX ||
        allocation.image !== this.env.SWARM_WORKSPACE_IMAGE)
    ) {
      return refuse('sandbox_unavailable', 'The approved workspace size or image is unavailable').error;
    }
    if (!allocation && !PRICE_VERSIONS.includes(request.budget.priceVersion)) {
      const message = `budget.priceVersion: this runtime charges by ${PRICE_VERSIONS.join(' or ')}`;
      return refuse('invalid_request', message).error;
    }
    if (request.privacy === 'private' && request.assignments.some(({ checkpoint }) => checkpoint?.snapshotId)) {
      return refuse('checkpoint_invalid', 'A private run cannot restore a native snapshot').error;
    }
    if (request.profile === 'coding' && !this.env.SANDBOX) {
      return refuse('sandbox_unavailable', 'This runtime has no sandbox for coding runs').error;
    }
    if (request.toolPolicy && this.env.SWARM_EXTENDED_READS !== 'on')
      return refuse('capability_denied', 'Expanded connected reads are unavailable').error;
    if (request.tools && !this.env.GATEWAY) {
      return refuse('runtime_unavailable', 'This Swarm runtime cannot use connected tools yet').error;
    }
    if (request.agentkitMcp && !this.env.GATEWAY) {
      return refuse('runtime_unavailable', 'This Swarm runtime cannot reach AgentKit MCP').error;
    }
    if (request.capabilities.includes('repo.publish_draft') && !(this.env.GITHUB && request.github)) {
      const message = 'This Swarm runtime cannot open pull requests yet. Ask its operator to connect the GitHub Worker';
      // Not `capability_denied`, which people read as something the agent did.
      return refuse('invalid_request', message).error;
    }
    if (request.limits.attemptLeaseMs < MIN_LEASE_MS) {
      return refuse('invalid_request', `limits.attemptLeaseMs: must be at least ${MIN_LEASE_MS}`).error;
    }
    return null;
  }

  // ---------------------------------------------------------------- agent side

  transcript(...args: Parameters<SwarmCoordinator['transcript']>) {
    return this.coordinator.transcript(...args);
  }
  heartbeat(...args: Parameters<SwarmCoordinator['heartbeat']>) {
    return this.coordinator.heartbeat(...args);
  }
  sendMessage(...args: Parameters<SwarmCoordinator['sendMessage']>) {
    return this.coordinator.sendMessage(...args);
  }
  readMessages(...args: Parameters<SwarmCoordinator['readMessages']>) {
    return this.coordinator.readMessages(...args);
  }
  authorize(...args: Parameters<SwarmCoordinator['authorize']>) {
    return this.coordinator.authorize(...args);
  }
  activity(...args: Parameters<SwarmCoordinator['activity']>) {
    return this.coordinator.activity(...args);
  }
  recordStage(...args: Parameters<SwarmCoordinator['recordStage']>) {
    this.coordinator.recordStage(...args);
  }
  observe(...args: Parameters<SwarmCoordinator['observe']>) {
    return this.coordinator.observe(...args);
  }
  beginCall(...args: Parameters<SwarmCoordinator['beginCall']>) {
    const granted = this.coordinator.beginCall(...args);
    const [{ attemptId }, { kind }] = args;
    // In the same turn as the reservation, and kept when the content of the run is deleted.
    if (granted.ok && kind === 'compute') this.ctx.storage.kv.put(TIME_KEY + attemptId, true);
    return granted;
  }
  settleWorkspace(...args: Parameters<SwarmCoordinator['settleWorkspace']>) {
    return this.coordinator.settleWorkspace(...args);
  }
  countConnectedRead(...args: Parameters<SwarmCoordinator['countConnectedRead']>) {
    return this.coordinator.countConnectedRead(...args);
  }
  countToolCall(...args: Parameters<SwarmCoordinator['countToolCall']>) {
    return this.coordinator.countToolCall(...args);
  }

  settleCall(...args: Parameters<SwarmCoordinator['settleCall']>) {
    return this.coordinator.settleCall(...args);
  }
  heard(...args: Parameters<SwarmCoordinator['heard']>) {
    return this.coordinator.heard(...args);
  }
  saveCheckpoint(...args: Parameters<SwarmCoordinator['saveCheckpoint']>) {
    if (args[1].snapshotId && this.facts()?.privacy === 'private') {
      return refuse('checkpoint_invalid', 'A private run cannot save a native snapshot');
    }
    return this.coordinator.saveCheckpoint(...args);
  }
  requestApproval(...args: Parameters<SwarmCoordinator['requestApproval']>) {
    return this.coordinator.requestApproval(...args);
  }
  park(...args: Parameters<SwarmCoordinator['park']>) {
    return this.coordinator.park(...args);
  }
  finish(...args: Parameters<SwarmCoordinator['finish']>) {
    return this.coordinator.finish(...args);
  }

  /** Add what a web tool of this attempt returned to the sources of the run. */
  noteSources(ref: AttemptRef, findings: Findings): Result<{ ids: (string | null)[] }> {
    const writer = this.coordinator.heartbeat(ref);
    return writer.ok ? { ok: true, ids: this.sources.note(findings, Date.now()) } : writer;
  }

  listSources(ref: AttemptRef): Result<{ register: Register }> {
    const writer = this.coordinator.heartbeat(ref);
    return writer.ok ? { ok: true, register: this.sources.list() } : writer;
  }

  /** How long to wait before a pull request is tried again. Tests make it short. */
  protected publishWaitMs(): number {
    return PUBLISH_WAIT_MS;
  }

  /** How long the checks of a draft are waited for. Tests make it short. */
  protected ciTiming(): CiTiming {
    return CI_TIMING;
  }

  publish(...args: Parameters<Publisher['publish']>) {
    return this.publisher.publish(...args);
  }
  unpublished(...args: Parameters<Publisher['unpublished']>) {
    return this.publisher.unpublished(...args);
  }

  async putArtifact(
    ref: AttemptRef,
    artifact: { kind: ArtifactRef['kind']; mediaType: string; content: Uint8Array; isAutomatic?: boolean },
  ): Promise<Result<{ artifact: ArtifactRef }>> {
    // A refusal cannot replace the last good checkpoint or register any paths from this diff.
    if (artifact.kind === 'patch' && !canKeepPatch(artifact.content)) {
      return refuse('invalid_request', 'The patch could not be cleared of possible credentials. Check your changes');
    }
    const stored = await describeArtifact(ref.attemptId, artifact);
    const paths = artifact.kind === 'patch' ? patchFiles(artifact.content) : [];
    try {
      // The run may have been deleted meanwhile, so its consent and the bytes are one step.
      return this.ctx.storage.transactionSync((): Result<{ artifact: ArtifactRef }> => {
        const saved = this.coordinator.saveArtifact(ref, stored, paths);
        if (!saved.ok) return saved;
        this.content.put(stored.id, artifact.content, artifact.isAutomatic);
        return { ok: true, artifact: stored };
      });
    } catch (error) {
      if (error instanceof TooLarge) return refuse('invalid_request', 'The output is too large to store');
      throw error;
    }
  }

  async getArtifact(ref: AttemptRef, artifact: ArtifactRef): Promise<Result<{ content: Uint8Array }>> {
    const writer = this.coordinator.heartbeat(ref);
    if (!writer.ok) return writer;
    const content = await this.content.get(artifact.id, artifact.sha256);
    if (!content || (artifact.kind === 'patch' && !canKeepPatch(content))) {
      return refuse('checkpoint_invalid', 'The saved work is missing or unsafe to restore');
    }
    return { ok: true, content };
  }

  /** A file the owner attached, for an attempt that may work now. */
  async readInput(ref: AttemptRef, name: string): Promise<Result<{ content: Uint8Array }>> {
    const allowed = this.coordinator.authorizeInput(ref, name);
    if (!allowed.ok) return allowed;
    const source = allowed.input.source;
    if (source && (source.expiresAt <= Date.now() || this.env.SWARM_DOCUMENTS !== 'on'))
      return refuse('access_revoked', 'Document access expired');
    const content = await this.inputs.read(allowed.input);
    if (source && !this.coordinator.authorizeInput(ref, name).ok)
      return refuse('access_revoked', 'Document access ended');
    return content ? { ok: true, content } : refuse('invalid_request', 'This file is no longer available');
  }

  /** A file from the result of other work, for an attempt that was given it and may work now. */
  async readResultFile(ref: AttemptRef, artifactId: string): Promise<Result<{ content: Uint8Array }>> {
    const allowed = this.coordinator.authorizeResult(ref, artifactId);
    if (!allowed.ok) return allowed;
    const content = await this.content.get(allowed.file.id, allowed.file.sha256);
    if (!content || (allowed.file.kind === 'patch' && !canKeepPatch(content))) {
      return refuse('invalid_request', 'This file is no longer available');
    }
    return { ok: true, content };
  }
}

export function durableSql(storage: DurableObjectStorage): SyncSql {
  return {
    all: <T>(sql: string, ...params: (string | number | null)[]) => storage.sql.exec(sql, ...params).toArray() as T[],
    transaction: (fn) => storage.transactionSync(fn),
  };
}

/** Each attempt is its own object, addressed by the attempt id. */
function agentExecutor(
  env: Env,
  hasWorkspaces: () => boolean,
  removed: (ref: AttemptRef) => Promise<void>,
): AttemptExecutor {
  const agent = (ref: AttemptRef) =>
    env.SWARM_AGENT.getByName(ref.attemptId) as unknown as Pick<
      SwarmAgent,
      'dispatch' | 'stop' | 'steer' | 'terminate' | 'halt'
    > & { isEmpty(): Promise<boolean> };
  return {
    dispatch: (attempt) => inTime(agent(attempt).dispatch(attempt)),
    stop: (ref) => inTime(agent(ref).stop(ref)),
    steer: (ref, word) => inTime(agent(ref).steer(ref, word)),
    async terminate(ref) {
      await inTime(agent(ref).terminate(ref)).catch(stillOpen);
      // Resetting the object rejects this call by design, so ask the new one whether the deletion held.
      await inTime(agent(ref).halt()).catch(() => {});
      if (!(await inTime(agent(ref).isEmpty()).catch(stillOpen))) {
        console.error('swarm run: an agent still holds something after its deletion, which will be repeated');
        throw new Error('The agent still holds something');
      }
      // Without the binding nothing was destroyed: keep asking instead of calling it deleted.
      if (!env.SANDBOX && hasWorkspaces()) {
        console.error('swarm run: a workspace cannot be removed while the SANDBOX binding is missing');
        throw new Error('The sandbox binding is missing');
      }
      // An opening that was under way may have landed after the first destruction.
      await inTime(destroyWorkspace(env, ref.attemptId)).catch(stillOpen);
      await removed(ref);
    },
  };
}

/** Leaves out the error itself, which may quote something of the run. */
function stillOpen(error: unknown): never {
  console.error('swarm run: an agent or its workspace could not be deleted, which will be repeated');
  throw error;
}

async function inTime<T>(call: Promise<T>, ms = DELIVERY_TIMEOUT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('There was no answer in time')), ms);
  });
  try {
    return await Promise.race([call, late]);
  } finally {
    clearTimeout(timer);
  }
}
