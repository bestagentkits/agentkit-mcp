import {
  type Checkpoint,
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
}

/** The same operations as the service binding offers them: addressed by workspace key. */
export type SandboxServiceRpc = {
  [Name in keyof WorkspaceRpc]: (
    key: string,
    ...input: Parameters<WorkspaceRpc[Name]>
  ) => ReturnType<WorkspaceRpc[Name]>;
};
