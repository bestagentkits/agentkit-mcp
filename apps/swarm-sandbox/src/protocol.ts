import {
  type Checkpoint,
  type LiveOutput,
  type OutputCursor,
  type Result,
  type Sandbox,
  type SandboxCommand,
  type SandboxCommandResult,
  type SandboxSpec,
  type SwarmError,
  type SwarmErrorCode,
  swarmError,
} from '@agentkit-mcp/swarm';

/** A typed failure. `error.retryable` says whether repeating the call can help. */
export class SandboxError extends Error {
  readonly error: SwarmError;

  constructor(code: SwarmErrorCode, message: string) {
    super(message);
    this.name = 'SandboxError';
    this.error = swarmError(code, message);
  }
}

export type OpenRequest = Omit<SandboxSpec, 'key'> & {
  /** Only attach to a running workspace; without one answer `sandbox_unavailable`. */
  attachOnly?: boolean;
  checkpoint: Checkpoint | null;
  /** The content of `checkpoint.patch`, or null when the artifact store no longer has it. */
  patch: Uint8Array | null;
};
export type ExecRequest = Omit<SandboxCommand, 'signal'> & { commandId: string };

/**
 * How long the containers of one workspace ran, over all their starts. It holds no content, and it is kept
 * for two weeks after `destroy`. Times are in milliseconds.
 */
export interface WorkspaceMeter {
  /** The running time that is paid for in total. 0 means that nobody ever paid, so there is no limit. */
  paidMs: number;
  /** The time used so far, including that of a container that runs now. Never less than what is known. */
  usedMs: number;
  /**
   * The part of `usedMs` that is certainly the platform's failure: a setup that failed, the time after the
   * last answer of a container that was lost, and time after the paid end. When the workspace object restarted
   * before the loss, the last answer may be up to about 10 minutes newer than the one it knows.
   */
  platformMs: number;
  /** Since when a container runs, or null. That time is already part of `usedMs`. */
  startedAt: number | null;
  /** When a container last answered, or null. */
  seenAt: number | null;
  /** The container is gone for good, so nothing changes any more. */
  final: boolean;
  /**
   * False when a container may have run longer than `usedMs` says, because nobody counted at that time or the
   * clock went back.
   */
  complete: boolean;
}

/** One workspace. Failures are values, because an error class does not survive a service binding. */
export interface WorkspaceRpc {
  open(request: OpenRequest): Promise<Result<Pick<Sandbox, 'origin' | 'imageDigest'>>>;
  exec(request: ExecRequest): Promise<Result<SandboxCommandResult>>;
  cancel(commandId: string): Promise<void>;
  readFile(path: string): Promise<Result<{ content: Uint8Array }>>;
  writeFile(path: string, content: Uint8Array): Promise<Result<object>>;
  diff(): Promise<Result<{ patch: Uint8Array }>>;
  snapshot(): Promise<Result<{ snapshotId: string | null }>>;
  stop(): Promise<Result<object>>;
  destroy(): Promise<Result<object>>;
  /**
   * Raises the paid running time to `paidMs` in total; a lower value changes nothing, so 0 only reads. It
   * does not wait for other calls and does not count as use. Shortly before the paid time ends the
   * workspace saves its change and stops, also while a command runs, which then answers `budget_exhausted`.
   * `not_found` when there is no record.
   */
  fund(paidMs: number): Promise<Result<{ meter: WorkspaceMeter }>>;
  /**
   * The latest output of the commands, or null when there is none or it is gone. Like `fund` it neither waits
   * nor counts as use, and it never starts a container.
   */
  output(cursor: OutputCursor | null): Promise<Result<{ output: LiveOutput | null }>>;
}

type Addressed<Rpc> = {
  [Name in keyof Rpc]: Rpc[Name] extends (...input: infer Input) => infer Answer
    ? (key: string, ...input: Input) => Answer
    : never;
};

/** The same operations as the service binding offers them: addressed by workspace key. */
export type SandboxServiceRpc = Addressed<Omit<WorkspaceRpc, 'fund' | 'output'>>;

/** Apart from the rest, because a sandbox Worker of an earlier release does not offer it. */
export type WorkspaceTimeRpc = Addressed<Pick<WorkspaceRpc, 'fund'>>;

/** Apart from the rest for the same reason. */
export type WorkspaceOutputRpc = Addressed<Pick<WorkspaceRpc, 'output'>>;
