import type { ArtifactRef, LiveOutput, OutputCursor, ReadRange, Result, SandboxProvider } from '@agentkit-mcp/swarm';
import {
  type JobCommand,
  type PreviewRequest,
  type PreviewState,
  SandboxError,
  type SandboxServiceRpc,
  type WorkspaceMeter,
  type WorkspaceOutputRpc,
  type WorkspacePreviewRpc,
  type WorkspaceTimeRpc,
} from './protocol.js';

export {
  PREVIEW_VISIT_HEADERS,
  type PreviewCloseReason,
  type PreviewRequest,
  type PreviewState,
  SandboxError,
  type SandboxServiceRpc,
  type WorkspaceMeter,
  type WorkspaceOutputRpc,
  type WorkspacePreviewRpc,
  type WorkspaceTimeRpc,
} from './protocol.js';

export interface MeteredSandboxProvider extends SandboxProvider {
  /**
   * Pays for running time up to `paidMs` in total and returns the meter. Zero without a version reads it.
   * Zero with a version pins the tariff before payment. A priced workspace needs funding before `open`.
   */
  fund(key: string, paidMs: number, priceVersion?: string): Promise<WorkspaceMeter>;
  /**
   * What the commands printed since `cursor`, or the latest of it without one. Null when there is no output or
   * it is gone.
   */
  output(key: string, cursor?: OutputCursor | null): Promise<LiveOutput | null>;
}

/**
 * The one preview server a workspace can have. It does not reach the outside; who visits it is decided
 * elsewhere.
 */
export interface PreviewSandboxProvider {
  /** Answers with `ready`, or with `closed` and the reason why the server did not start. */
  startPreview(key: string, request: PreviewRequest): Promise<PreviewState>;
  stopPreview(key: string, reason?: 'stopped' | 'publishing'): Promise<PreviewState>;
  previewStatus(key: string): Promise<PreviewState>;
}

/**
 * The sandbox Worker as a {@link SandboxProvider}. `service` is a service binding to its
 * `SandboxService` entrypoint; `loadPatch` reads the artifact store, which only the caller can reach.
 */
export function createSandboxProvider(options: {
  service: SandboxServiceRpc & Partial<WorkspaceTimeRpc & WorkspaceOutputRpc & WorkspacePreviewRpc>;
  loadPatch: (patch: ArtifactRef) => Promise<Uint8Array | null>;
}): MeteredSandboxProvider & PreviewSandboxProvider {
  const { service, loadPatch } = options;
  // A binding to an earlier release offers every name, and the call then fails.
  const preview = async (call: Promise<Result<{ preview: PreviewState }>> | undefined) => {
    const answer = await call?.catch(() => undefined);
    if (!answer) throw new SandboxError('sandbox_unavailable', 'This sandbox could not run a preview');
    return unwrap(answer).preview;
  };
  return {
    async open(
      { key, target, installationId, capabilities, readRanges, priceVersion, deadlineAt },
      checkpoint,
      { attachOnly = false } = {},
    ) {
      const patch = checkpoint?.patch && !attachOnly ? await loadPatch(checkpoint.patch) : null;
      const {
        origin,
        imageDigest,
        verificationV1,
        readSession,
        offlineCheckout,
        priceVersion: actual,
        jobsV2,
      } = unwrap(
        await service.open(key, {
          ...(readRanges && { readRanges }),
          ...(priceVersion && { priceVersion, ...(deadlineAt !== undefined && { deadlineAt }) }),
          target,
          installationId,
          capabilities: [...capabilities],
          checkpoint,
          patch,
          attachOnly,
        }),
      );
      if (actual !== priceVersion)
        throw new SandboxError('sandbox_unavailable', 'The sandbox did not confirm the approved rate');
      if (capabilities.includes('tools.read') && offlineCheckout !== true) {
        throw new SandboxError('sandbox_unavailable', 'The sandbox did not confirm an offline checkout');
      }
      return {
        origin,
        imageDigest,
        verificationV1,
        ...(jobsV2 && priceVersion && service.job && service.jobLogs && { jobs: workspaceJobs(service, key) }),
        async exec({ signal, ...command }) {
          if (signal?.aborted) throw new SandboxError('cancelled', 'The command was not started');
          const commandId = crypto.randomUUID();
          const cancel = () => void service.cancel(key, commandId).catch(() => {});
          signal?.addEventListener('abort', cancel, { once: true });
          try {
            // An answer after an abort still counts: it proves that the command has ended.
            const { exitCode, output, truncated, timedOut } = unwrap(
              await service.exec(key, { ...command, argv: [...command.argv], commandId }),
            );
            return { exitCode, output, truncated, timedOut };
          } finally {
            signal?.removeEventListener('abort', cancel);
          }
        },
        ...(readSession &&
          service.readRanges && {
            readRanges: async (items: readonly ReadRange[], revision?: string) => {
              if (!service.readRanges) throw new SandboxError('sandbox_unavailable', 'The read service is unavailable');
              const { pages, revision: seen } = unwrap(await service.readRanges(key, readSession, items, revision));
              return { pages, revision: seen };
            },
          }),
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
    async fund(key, paidMs, priceVersion) {
      // A binding to an earlier release offers every name, and the call then fails.
      const answer = await (priceVersion
        ? service.fund?.(key, paidMs, priceVersion)
        : service.fund?.(key, paidMs)
      )?.catch(() => undefined);
      if (!answer) throw new SandboxError('sandbox_unavailable', 'This sandbox could not count the workspace time');
      const meter = unwrap(answer).meter;
      if (priceVersion && meter.priceVersion !== priceVersion)
        throw new SandboxError('sandbox_unavailable', 'The meter did not confirm the approved rate');
      return meter;
    },
    async output(key, cursor = null) {
      const answer = await service.output?.(key, cursor).catch(() => undefined);
      if (!answer) throw new SandboxError('sandbox_unavailable', 'This sandbox could not show the output');
      return unwrap(answer).output;
    },
    startPreview: (key, request) => preview(service.startPreview?.(key, { ...request, argv: [...request.argv] })),
    stopPreview: (key, reason = 'stopped') => preview(service.stopPreview?.(key, reason)),
    previewStatus: (key) => preview(service.previewStatus?.(key)),
  };
}

function unwrap<T>(result: Result<T>): T {
  if (!result.ok) throw new SandboxError(result.error.code, result.error.message);
  return result;
}

/** Status, log and cancel never allocate compute. */
export function workspaceJobs(
  service: SandboxServiceRpc,
  key: string,
  authorityUntil?: number,
): import('@agentkit-mcp/swarm').WorkspaceJobs {
  const unavailable = () => new SandboxError('sandbox_unavailable', 'The sandbox did not confirm the build state');
  const control = async (action: JobCommand) => {
    const answer = await service.job?.(key, action).catch(() => undefined);
    if (!answer) throw unavailable();
    return unwrap(answer).job;
  };
  return {
    start: async (id, command) => {
      if (!authorityUntil || !Number.isSafeInteger(authorityUntil) || authorityUntil <= Date.now())
        throw new SandboxError('authority_lapsed', 'The build needs an active grant');
      return control({ action: 'start-v2', id, command, authorityUntil });
    },
    status: (id) => control({ action: 'status', id }),
    cancel: (id) => control({ action: 'cancel', id }),
    logs: async (id, cursor = null) => {
      const answer = await service.jobLogs?.(key, id, cursor).catch(() => undefined);
      if (!answer) throw unavailable();
      return unwrap(answer).output;
    },
  };
}
