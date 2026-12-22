import type {
  ArtifactRef,
  Checkpoint,
  SandboxCommand,
  SandboxCommandResult,
  SandboxProvider,
  SandboxSpec,
} from '@agentkit-mcp/swarm';

/**
 * The service binding to a sandbox Worker: the sandbox port with the workspace key as the first
 * argument, so no remote handle has to outlive a restart. The patch travels with `open`, because
 * the sandbox Worker cannot read artifacts.
 */
export interface SandboxService {
  open(
    spec: SandboxSpec,
    checkpoint: Checkpoint | null,
    patch: Uint8Array | null,
  ): Promise<{ origin: 'attached' | 'snapshot' | 'patch' | 'fresh'; imageDigest: string | null }>;
  exec(key: string, command: Omit<SandboxCommand, 'signal'>): Promise<SandboxCommandResult>;
  readFile(key: string, path: string): Promise<Uint8Array>;
  writeFile(key: string, path: string, content: Uint8Array): Promise<void>;
  diff(key: string): Promise<Uint8Array>;
  snapshot(key: string): Promise<string | null>;
  stop(key: string): Promise<void>;
  /** Called again after an attempt is halted, so an `open` still under way must not outlive it. */
  destroy(key: string): Promise<void>;
}

export function serviceSandboxes(
  service: SandboxService,
  loadPatch: (patch: ArtifactRef) => Promise<Uint8Array | null>,
): SandboxProvider {
  return {
    async open(spec, checkpoint) {
      const patch = checkpoint?.patch ? await loadPatch(checkpoint.patch) : null;
      const { origin, imageDigest } = await service.open(spec, checkpoint, patch);
      const { key } = spec;
      return {
        origin,
        imageDigest,
        exec: ({ signal: _signal, ...command }) => service.exec(key, command),
        readFile: (path) => service.readFile(key, path),
        writeFile: (path, content) => service.writeFile(key, path, content),
        diff: () => service.diff(key),
        snapshot: () => service.snapshot(key),
        stop: () => service.stop(key),
      };
    },
    destroy: (key) => service.destroy(key),
  };
}
