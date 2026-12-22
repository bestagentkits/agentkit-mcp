import type { ArtifactRef, Result, SandboxProvider } from '@agentkit-mcp/swarm';
import { SandboxError, type SandboxServiceRpc } from './protocol.js';

export { SandboxError, type SandboxServiceRpc } from './protocol.js';

/**
 * The sandbox Worker as a {@link SandboxProvider}. `service` is a service binding to its
 * `SandboxService` entrypoint; `loadPatch` reads the artifact store, which only the caller can reach.
 */
export function createSandboxProvider(options: {
  service: SandboxServiceRpc;
  loadPatch: (patch: ArtifactRef) => Promise<Uint8Array | null>;
}): SandboxProvider {
  const { service, loadPatch } = options;
  return {
    async open({ key, target, capabilities }, checkpoint) {
      const patch = checkpoint?.patch ? await loadPatch(checkpoint.patch) : null;
      const { origin, imageDigest } = unwrap(
        await service.open(key, { target, capabilities: [...capabilities], checkpoint, patch }),
      );
      return {
        origin,
        imageDigest,
        async exec({ signal, ...command }) {
          signal?.throwIfAborted();
          const commandId = crypto.randomUUID();
          const cancel = () => void service.cancel(key, commandId).catch(() => {});
          signal?.addEventListener('abort', cancel, { once: true });
          try {
            const result = await service.exec(key, { ...command, argv: [...command.argv], commandId });
            signal?.throwIfAborted();
            const { exitCode, output, truncated, timedOut } = unwrap(result);
            return { exitCode, output, truncated, timedOut };
          } finally {
            signal?.removeEventListener('abort', cancel);
          }
        },
        readFile: async (path) => unwrap(await service.readFile(key, path)).content,
        writeFile: async (path, content) => {
          unwrap(await service.writeFile(key, path, content));
        },
        diff: async () => unwrap(await service.diff(key)).patch,
        snapshot: async () => unwrap(await service.snapshot(key)).snapshotId,
        stop: async () => {
          unwrap(await service.stop(key));
        },
      };
    },
    async destroy(key) {
      unwrap(await service.destroy(key));
    },
  };
}

function unwrap<T>(result: Result<T>): T {
  if (!result.ok) throw new SandboxError(result.error.code, result.error.message);
  return result;
}
