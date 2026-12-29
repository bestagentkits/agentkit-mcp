import {
  type Checkpoint,
  type LiveOutput,
  type OutputCursor,
  type ReadBatch,
  type ReadRange,
  type Result,
  type Sandbox,
  type SandboxCommand,
  type SandboxCommandResult,
  type SandboxSpec,
  type SwarmError,
  type SwarmErrorCode,
  swarmError,
  type WorkspaceJob,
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
  priceVersion?: string;
  /** Total paid running time. Zero permits unmetered legacy work only without a pinned profile. */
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

/** Why a preview ended, or why it did not start. */
export type PreviewCloseReason =
  | 'stopped'
  | 'publishing'
  | 'exited'
  | 'no_listener'
  | 'loopback_only'
  | 'no_http'
  | 'left_session'
  | 'capture'
  | 'workspace_stopped'
  | 'idle'
  | 'paid_time'
  | 'destroyed'
  | 'container_lost'
  | 'interrupted';

export type PreviewState =
  | { state: 'none' }
  | {
      state: 'starting' | 'ready';
      port: number;
      startedAt: number;
      /** Set while a ready server is not listening; the preview is closed only if that lasts. */
      hint?: string;
    }
  | {
      state: 'closed';
      /** Null once the workspace is removed, and when a start was stopped before it had begun. */
      port: number | null;
      reason: PreviewCloseReason;
      /** What happened and what to do about it. */
      message: string;
      /** The end of the server's output, cleaned, when it did not start or ended by itself; else empty. */
      output: string;
    };

/**
 * A visit to the preview server of a workspace is an HTTP request to the service, which these headers address:
 * the key of the workspace and the `startedAt` of the server. The service is reached by binding only, and the
 * caller has checked who visits. The headers, and the ones of the preview Worker, never reach the server.
 */
export const PREVIEW_VISIT_HEADERS = { key: 'swarm-workspace-key', since: 'swarm-workspace-since' } as const;

export interface PreviewRequest {
  argv: readonly string[];
  /** A directory of the workspace; its root without one. */
  cwd?: string;
  /** From 1024 to 65535. The server has to answer plain HTTP on it, on all addresses. */
  port: number;
}

/** One workspace. Failures are values, because an error class does not survive a service binding. */
export type JobCommand =
  // A V1 controller must never mistake a new start for a request it can safely execute.
  | { action: 'start-v2'; id: string; command: Omit<SandboxCommand, 'signal'>; authorityUntil: number }
  | { action: 'status' | 'cancel'; id: string };
export interface WorkspaceRpc {
  job(request: JobCommand): Promise<Result<{ job: WorkspaceJob }>>;
  jobLogs(id: string, cursor: OutputCursor | null): Promise<Result<{ output: LiveOutput }>>;
  open(request: OpenRequest): Promise<
    Result<
      Pick<Sandbox, 'origin' | 'imageDigest' | 'verificationV1'> & {
        readSession?: string;
        offlineCheckout?: true;
        priceVersion?: string;
        jobsV2?: true;
      }
    >
  >;
  exec(request: ExecRequest): Promise<Result<SandboxCommandResult>>;
  cancel(commandId: string): Promise<void>;
  readRanges(session: string, items: readonly ReadRange[], revision?: string): Promise<Result<ReadBatch>>;
  readFile(path: string): Promise<Result<{ content: Uint8Array }>>;
  writeFile(path: string, content: Uint8Array): Promise<Result<object>>;
  diff(): Promise<Result<{ patch: Uint8Array }>>;
  snapshot(): Promise<Result<{ snapshotId: string | null }>>;
  stop(): Promise<Result<object>>;
  destroy(): Promise<Result<object>>;
  /**
   * Raises the paid running time to `paidMs` in total. Zero without a version only reads.
   * Zero with a version registers a tariff before any reservation and cannot start a workspace.
   * It does not count as use. Shortly before the paid time ends the
   * workspace saves its change and stops, also while a command runs, which then answers `budget_exhausted`.
   * `not_found` when there is no record.
   */
  fund(paidMs: number, priceVersion?: string): Promise<Result<{ meter: WorkspaceMeter }>>;
  /**
   * The latest output of the commands, or null when there is none or it is gone. Like `fund` it neither waits
   * nor counts as use, and it never starts a container.
   */
  output(cursor: OutputCursor | null): Promise<Result<{ output: LiveOutput | null }>>;
  /**
   * Starts the one preview server of the workspace, in place of one that runs, and waits up to 60 seconds for any
   * HTTP answer on its port. Then everything outside the server's session is ended and it has to answer once
   * more. A server that does not is ended and the state says why.
   */
  startPreview(request: PreviewRequest): Promise<Result<{ preview: PreviewState }>>;
  /**
   * Closes the preview and ends its server, also one that is still starting. It does not wait for a running
   * command or other operation: the close is recorded and the server's session ended at once, and what had left
   * the session follows with the end of that operation. While a change is being captured the server stays
   * paused and is ended right after. Use `publishing` before the final change of a run is saved.
   */
  stopPreview(reason: 'stopped' | 'publishing'): Promise<Result<{ preview: PreviewState }>>;
  /**
   * Like `output` it neither waits nor counts as use, and it never starts a container. A server that is found to
   * have ended, or not to have listened for a minute, is closed.
   */
  previewStatus(): Promise<Result<{ preview: PreviewState }>>;
}

type Addressed<Rpc> = {
  [Name in keyof Rpc]: Rpc[Name] extends (...input: infer Input) => infer Answer
    ? (key: string, ...input: Input) => Answer
    : never;
};

/** The same operations as the service binding offers them: addressed by workspace key. */
export type SandboxServiceRpc = Addressed<
  Omit<WorkspaceRpc, 'fund' | 'output' | keyof PreviewRpc | 'job' | 'jobLogs' | 'readRanges'>
> &
  Partial<Addressed<Pick<WorkspaceRpc, 'job' | 'jobLogs' | 'readRanges'>>>;

type PreviewRpc = Pick<WorkspaceRpc, 'startPreview' | 'stopPreview' | 'previewStatus'>;

/** Apart from the rest, because a sandbox Worker of an earlier release does not offer it. */
export type WorkspaceTimeRpc = Addressed<Pick<WorkspaceRpc, 'fund'>>;

/** Apart from the rest for the same reason. */
export type WorkspaceOutputRpc = Addressed<Pick<WorkspaceRpc, 'output'>>;

/** Apart from the rest for the same reason. */
export type WorkspacePreviewRpc = Addressed<PreviewRpc>;
