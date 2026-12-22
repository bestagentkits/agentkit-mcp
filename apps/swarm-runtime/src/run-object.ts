import { DurableObject } from 'cloudflare:workers';
import {
  type ArtifactRef,
  type AttemptExecutor,
  type AttemptRef,
  DEEPSEEK_PRICE_VERSION,
  type Result,
  type RunAccess,
  type RunCommand,
  type RunRequest,
  type RunSnapshot,
  refuse,
  SwarmCoordinator,
  type SwarmError,
  type SwarmEvent,
  type SyncSql,
} from '@agentkit-mcp/swarm';
import type { SwarmAgent } from './agent-object.js';
import { SqlArtifactStore } from './artifacts.js';
import { destroyWorkspace, type Env } from './env.js';
import { resolveModel } from './models.js';

const EXPIRES_KEY = 'expiresAt';
const DELIVERY_TIMEOUT_MS = 60_000;
/** Attempts renew their lease every 10 seconds, so a shorter lease would lose healthy ones. */
const MIN_LEASE_MS = 30_000;

/** One run: its coordinator, its money, its events and its outputs. */
export class SwarmRun extends DurableObject<Env> {
  private readonly coordinator: SwarmCoordinator;
  private readonly artifacts: SqlArtifactStore;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.artifacts = new SqlArtifactStore(ctx.storage);
    this.coordinator = new SwarmCoordinator({
      sql: durableSql(ctx.storage),
      executor: agentExecutor(env),
      // Written in the same turn as the change itself, so neither is stored without the other.
      onWork: () => void ctx.storage.setAlarm(Date.now()),
    });
  }

  override async alarm(): Promise<void> {
    let next: number | null;
    try {
      next = await this.coordinator.tick();
    } catch {
      console.error('swarm run: a scheduling pass failed and will be repeated');
      next = Date.now() + 5_000;
    }
    const expiresAt = this.ctx.storage.kv.get<number>(EXPIRES_KEY);
    if (expiresAt !== undefined && expiresAt <= Date.now()) {
      await this.artifacts.deleteRun();
      this.ctx.storage.kv.delete(EXPIRES_KEY);
    }
    const set = await this.ctx.storage.getAlarm();
    if (next !== null && (set === null || set > next)) await this.ctx.storage.setAlarm(next);
  }

  // ---------------------------------------------------------------- gateway side

  async submit(request: RunRequest): Promise<Result<{ run: RunSnapshot; created: boolean }>> {
    const known = await this.coordinator.inspect({ as: 'client', principal: request.principal }, request.runId);
    if (!known.ok && known.error.code === 'not_found') {
      const refusal = this.refusal(request);
      if (refusal) return { ok: false, error: refusal };
    }
    const result = await this.coordinator.submit(request);
    if (result.ok && result.created) this.ctx.storage.kv.put(EXPIRES_KEY, request.expiresAt);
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

  /** What this deployment cannot honour, said before anything starts. */
  private refusal(request: RunRequest): SwarmError | null {
    const model = resolveModel(request.model, this.env);
    if (!model.ok) return model.error;
    if (request.budget.priceVersion !== DEEPSEEK_PRICE_VERSION) {
      return refuse('invalid_request', `budget.priceVersion: this runtime charges by ${DEEPSEEK_PRICE_VERSION}`).error;
    }
    if (request.privacy === 'private') {
      return refuse('invalid_request', 'privacy: no model of this runtime is approved for private runs').error;
    }
    if (request.profile === 'coding' && !this.env.SANDBOX) {
      return refuse('sandbox_unavailable', 'This runtime has no sandbox for coding runs').error;
    }
    if (request.limits.attemptLeaseMs < MIN_LEASE_MS) {
      return refuse('invalid_request', `limits.attemptLeaseMs: must be at least ${MIN_LEASE_MS}`).error;
    }
    return null;
  }

  // ---------------------------------------------------------------- agent side

  heartbeat(...args: Parameters<SwarmCoordinator['heartbeat']>) {
    return this.coordinator.heartbeat(...args);
  }
  authorize(...args: Parameters<SwarmCoordinator['authorize']>) {
    return this.coordinator.authorize(...args);
  }
  activity(...args: Parameters<SwarmCoordinator['activity']>) {
    return this.coordinator.activity(...args);
  }
  beginCall(...args: Parameters<SwarmCoordinator['beginCall']>) {
    return this.coordinator.beginCall(...args);
  }
  settleCall(...args: Parameters<SwarmCoordinator['settleCall']>) {
    return this.coordinator.settleCall(...args);
  }
  heard(...args: Parameters<SwarmCoordinator['heard']>) {
    return this.coordinator.heard(...args);
  }
  saveCheckpoint(...args: Parameters<SwarmCoordinator['saveCheckpoint']>) {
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

  async putArtifact(
    ref: AttemptRef,
    artifact: { kind: ArtifactRef['kind']; mediaType: string; content: Uint8Array },
  ): Promise<Result<{ artifact: ArtifactRef }>> {
    const writer = this.coordinator.heartbeat(ref);
    if (!writer.ok) return writer;
    let stored: ArtifactRef;
    try {
      stored = await this.artifacts.put({ runId: '', assignmentId: ref.attemptId }, artifact);
    } catch {
      return refuse('invalid_request', 'The output is too large to store');
    }
    const saved = this.coordinator.saveArtifact(ref, stored);
    return saved.ok ? { ok: true, artifact: stored } : saved;
  }

  async getArtifact(ref: AttemptRef, artifact: ArtifactRef): Promise<Result<{ content: Uint8Array }>> {
    const writer = this.coordinator.heartbeat(ref);
    if (!writer.ok) return writer;
    const content = await this.artifacts.get({ runId: '' }, artifact);
    return content ? { ok: true, content } : refuse('checkpoint_invalid', 'The saved work is not in this run');
  }
}

function durableSql(storage: DurableObjectStorage): SyncSql {
  return {
    all: <T>(sql: string, ...params: (string | number | null)[]) => storage.sql.exec(sql, ...params).toArray() as T[],
    transaction: (fn) => storage.transactionSync(fn),
  };
}

/** Each attempt is its own object, addressed by the attempt id. */
function agentExecutor(env: Env): AttemptExecutor {
  const agent = (ref: AttemptRef) =>
    env.SWARM_AGENT.getByName(ref.attemptId) as unknown as Pick<
      SwarmAgent,
      'dispatch' | 'stop' | 'steer' | 'terminate' | 'halt'
    >;
  return {
    dispatch: (attempt) => inTime(agent(attempt).dispatch(attempt)),
    stop: (ref) => inTime(agent(ref).stop(ref)),
    steer: (ref, word) => inTime(agent(ref).steer(ref, word)),
    async terminate(ref) {
      await inTime(agent(ref).terminate(ref));
      // Resetting the object rejects this call by design; its storage is already gone.
      await inTime(agent(ref).halt()).catch(() => {});
      // An opening that was under way may have landed after the first destruction.
      await inTime(destroyWorkspace(env, ref.attemptId));
    },
  };
}

async function inTime(call: Promise<unknown>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('The agent did not answer in time')), DELIVERY_TIMEOUT_MS);
  });
  try {
    await Promise.race([call, late]);
  } finally {
    clearTimeout(timer);
  }
}
