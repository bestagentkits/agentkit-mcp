import type { ArtifactRef, AttemptRef, Result, SwarmCoordinator } from '@agentkit-mcp/swarm';
import type { Env } from './env.js';
import type { PreviewOwner, Previews } from './previews.js';
import type { Publisher } from './publisher.js';
import type { Findings, Register } from './web/sources.js';

type AgentSide =
  | 'heartbeat'
  | 'authorize'
  | 'activity'
  | 'observe'
  | 'transcript'
  | 'recordStage'
  | 'beginCall'
  | 'countToolCall'
  | 'countConnectedRead'
  | 'settleCall'
  | 'settleWorkspace'
  | 'heard'
  | 'sendMessage'
  | 'readMessages'
  | 'saveCheckpoint'
  | 'requestApproval'
  | 'park'
  | 'finish';

/** What an attempt may ask of its run. Every call names the attempt, and the run decides. */
export type RunPort = {
  [K in AgentSide]: (...args: Parameters<SwarmCoordinator[K]>) => Promise<ReturnType<SwarmCoordinator[K]>>;
} & {
  /** An automatic save leaves a part of the run's storage free for everything else. */
  putArtifact(
    ref: AttemptRef,
    artifact: { kind: ArtifactRef['kind']; mediaType: string; content: Uint8Array; isAutomatic?: boolean },
  ): Promise<Result<{ artifact: ArtifactRef }>>;
  readInput(ref: AttemptRef, name: string): Promise<Result<{ content: Uint8Array }>>;
  readResultFile(ref: AttemptRef, artifactId: string): Promise<Result<{ content: Uint8Array }>>;
  getArtifact(ref: AttemptRef, artifact: ArtifactRef): Promise<Result<{ content: Uint8Array }>>;
  noteSources(ref: AttemptRef, findings: Findings): Promise<Result<{ ids: (string | null)[] }>>;
  listSources(ref: AttemptRef): Promise<Result<{ register: Register }>>;
  publish: Publisher['publish'];
  previewStarting(owner: PreviewOwner): Promise<Result<object>>;
  previewReady(owner: PreviewOwner, server: { port: number; since: number }): Promise<Result<object>>;
  previewEnded(...args: Parameters<Previews['ended']>): Promise<void>;
  unpublished(...args: Parameters<Publisher['unpublished']>): Promise<ReturnType<Publisher['unpublished']>>;
};

const RETRY_DELAYS_MS = [250, 1_000, 3_000];

/**
 * Reaches the run across restarts and deployments of its object. Everything but a reservation is
 * safe to repeat; the caller of `beginCall` handles a lost answer itself.
 */
export function runPort(env: Env, runId: string): RunPort {
  const call = async (name: string, args: unknown[]): Promise<unknown> => {
    for (let tries = 0; ; tries += 1) {
      try {
        const stub = env.SWARM_RUN.getByName(runId) as unknown as Record<string, (...a: unknown[]) => unknown>;
        return await stub[name]?.(...args);
      } catch (error) {
        const delay = RETRY_DELAYS_MS[tries];
        if (
          name === 'beginCall' ||
          name === 'countConnectedRead' ||
          name === 'observe' ||
          name === 'recordStage' ||
          // Only what the owner reads, so it never holds the work back.
          name === 'transcript' ||
          delay === undefined
        )
          throw error;
        await scheduler.wait(delay);
      }
    }
  };
  return new Proxy({} as RunPort, {
    get:
      (_target, name: string) =>
      (...args: unknown[]) =>
        call(name, args),
  });
}
