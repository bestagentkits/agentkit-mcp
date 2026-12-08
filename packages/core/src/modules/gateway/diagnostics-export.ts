import * as z from 'zod/v4';
import { ArtifactError, type ArtifactView, sha256Hex } from '../../artifacts/artifact-service.js';
import { findOwnedArtifact } from '../../artifacts/artifact-store.js';
import type { ArtifactMimeType } from '../../artifacts/content-inspection.js';
import type { Principal } from '../../auth/verifier.js';
import { DIAGNOSTICS_SCHEMA } from '../../observability/envelope.js';
import {
  appliedFilters,
  type ExportRead,
  exportFilename,
  exportMediaType,
  fitSnapshot,
  toSnapshot,
} from '../../observability/export-format.js';
import {
  AuditExportFilters,
  type DiagnosticsExportArtifact,
  DiagnosticsSnapshot,
  EXPORT_ARTIFACT_TTL_S,
  EXPORT_FORMATS,
  EXPORT_MAX_RECORDS,
  EXPORT_PAGE_RECORDS,
  type ExportFormat,
  type TraceExportFilters,
} from '../../observability/sharing-views.js';
import { JobDeferred, type JobKind } from '../../tasks/job-runner.js';
import type { GatewayContext } from './context.js';
import type { ShareRow } from './diagnostic-shares.js';
import { observabilityFor, type RetentionWindows, tracesFor } from './observability-tools.js';
import { budgetScope } from './service-tenants.js';

/**
 * Diagnostics export and share snapshots on the gateway: reading the owner's records through the
 * explorers' queries, writing a generated export into the owner's artifacts (quota, expiry and
 * download intents unchanged), and the job kind that does so for a window too large to answer
 * inline.
 */

/** The job kind of a large diagnostics export. */
export const DIAGNOSTICS_EXPORT_JOB = 'observability_export';
/** Suggested wait between status polls of a running export. */
export const EXPORT_POLL_INTERVAL_MS = 2_000;
/** Deadline of one export attempt: at most six record reads and one artifact write. */
const EXPORT_JOB_TIMEOUT_MS = 55_000;

/** What an export reads: the source and its filters, the window included. */
export type ExportQuery =
  | { source: 'audit'; filters: AuditExportFilters }
  | { source: 'traces'; filters: TraceExportFilters };

/** Read up to `limit` records of the owner through the explorer query of the export's source. */
export async function readExport(
  gateway: GatewayContext,
  retention: RetentionWindows,
  owner: string,
  query: ExportQuery,
  limit: number,
  pageSize: number,
): Promise<ExportRead> {
  if (query.source === 'traces') {
    return { source: 'traces', read: await tracesFor(gateway).exportTraces(owner, query.filters, limit) };
  }
  return {
    source: 'audit',
    read: await observabilityFor(gateway, retention).exportAudit(owner, query.filters, { limit, pageSize }),
  };
}

/**
 * Store bytes the gateway generated as an artifact of `principal`: created, received and finalized
 * through the artifact service, so the owner's quota, the size limit, content inspection, expiry and
 * audit apply as to any upload. Refused (and released) unless it settles `ready`.
 */
export async function storeGeneratedArtifact(
  gateway: GatewayContext,
  principal: Principal,
  file: { filename: string; mimeType: ArtifactMimeType; bytes: Uint8Array; ttlSeconds: number },
): Promise<ArtifactView> {
  const artifacts = gateway.config.artifactsEnabled ? gateway.artifacts : undefined;
  if (!artifacts) throw new ArtifactError('storage_unavailable', 'Artifacts are not enabled on this instance');
  const created = await artifacts.createUpload(
    principal,
    budgetScope(principal),
    {
      filename: file.filename,
      mimeType: file.mimeType,
      size: file.bytes.byteLength,
      sha256: await sha256Hex(file.bytes),
      ttlSeconds: file.ttlSeconds,
    },
    { origin: 'diagnostics' },
  );
  const owner = principal.subject;
  const pending = await findOwnedArtifact(gateway.db, owner, created.artifact.id, gateway.now());
  if (!pending) throw new ArtifactError('artifact_not_found', 'The export artifact was removed before it was stored');
  await artifacts.receiveInline(principal, pending, file.bytes);
  const uploaded = await findOwnedArtifact(gateway.db, owner, created.artifact.id, gateway.now());
  if (!uploaded) throw new ArtifactError('artifact_not_found', 'The export artifact was removed before it was stored');
  const { artifact } = await artifacts.finalize(principal, uploaded);
  if (artifact.status !== 'ready') {
    const settled = await findOwnedArtifact(gateway.db, owner, artifact.id, gateway.now());
    if (settled) await artifacts.delete(principal, settled).catch(() => undefined);
    throw new ArtifactError('artifact_refused', 'The generated export did not pass content inspection');
  }
  return artifact;
}

/** The frozen snapshot behind a share, or null when its artifact is gone or does not hold one. */
export async function readShareSnapshot(gateway: GatewayContext, row: ShareRow): Promise<DiagnosticsSnapshot | null> {
  const artifacts = gateway.config.artifactsEnabled ? gateway.artifacts : undefined;
  if (!artifacts) return null;
  const record = await findOwnedArtifact(gateway.db, row.owner, row.artifact_id, gateway.now());
  if (record?.status !== 'ready' || record.storageKey === null) return null;
  const bytes = await artifacts.deps.storage.read(record.storageKey);
  if (!bytes) return null;
  try {
    const parsed = DiagnosticsSnapshot.safeParse(JSON.parse(new TextDecoder().decode(bytes)));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** A large export's frozen query and settings, as its job carries them. */
const ExportJobParams = z
  .object({
    source: z.literal('audit'),
    format: z.enum(EXPORT_FORMATS),
    filters: AuditExportFilters,
    auditRetentionDays: z.number().int().positive(),
    diagnosticRetentionDays: z.number().int().positive(),
  })
  .strict();
export type ExportJobParams = z.infer<typeof ExportJobParams>;

/** The principal a job's artifact belongs to: the gateway acting for its owner, through its client and grant. */
function jobOwnerPrincipal(job: { owner: string; clientId: string; grantId: string | null }): Principal {
  return {
    subject: job.owner,
    clientId: job.clientId,
    scopes: [],
    expiresAt: 0,
    kind: 'system',
    ...(job.grantId ? { grantId: job.grantId } : {}),
  };
}

const refusal = (error: string, message: string) => ({ schema: DIAGNOSTICS_SCHEMA, error, message });

/**
 * Export the snapshot of a read as an artifact of `principal`, fitted to the artifact size limit.
 * The artifact answer a completed export job returns.
 */
export async function exportToArtifact(
  gateway: GatewayContext,
  principal: Principal,
  read: ExportRead,
  filters: object,
  format: ExportFormat,
): Promise<DiagnosticsExportArtifact> {
  const snapshot = toSnapshot(read, appliedFilters(filters), EXPORT_MAX_RECORDS, gateway.now());
  const fitted = fitSnapshot(snapshot, format, gateway.config.artifactsMaxBytes);
  const artifact = await storeGeneratedArtifact(gateway, principal, {
    filename: exportFilename(fitted.snapshot, format),
    mimeType: exportMediaType(format),
    bytes: fitted.bytes,
    ttlSeconds: EXPORT_ARTIFACT_TTL_S,
  });
  return {
    schema: DIAGNOSTICS_SCHEMA,
    delivery: 'artifact',
    source: fitted.snapshot.source,
    format,
    window: fitted.snapshot.window,
    recordCount: fitted.snapshot.recordCount,
    partial: fitted.snapshot.partial,
    partialReasons: fitted.snapshot.partialReasons,
    artifact: {
      id: artifact.id,
      filename: artifact.filename,
      mimeType: artifact.mimeType,
      size: artifact.size,
      sha256: artifact.sha256,
      expiresAt: artifact.expiresAt,
    },
    download: `POST /api/v1/artifacts/${artifact.id}/download`,
  };
}

/**
 * A large audit export as a job kind. It reads at most {@link EXPORT_MAX_RECORDS} records in pages
 * and writes one artifact, so it runs only from the request that created it or a status poll: a
 * single attempt (`maxAttempts` 1) means a scheduled run's bounded recovery, which takes only jobs
 * before their last attempt, never selects it, and an attempt that were bounded anyway gives the job
 * back before any query. An interrupted attempt is not retried; the owner exports again.
 */
export function diagnosticsExportKind(gateway: GatewayContext): JobKind {
  return {
    kind: DIAGNOSTICS_EXPORT_JOB,
    idempotent: true,
    maxAttempts: 1,
    timeoutMs: EXPORT_JOB_TIMEOUT_MS,
    async visible() {
      return true;
    },
    async run(job, signal, { bounded }) {
      if (bounded) throw new JobDeferred('A diagnostics export never runs inside a scheduled run');
      const params = ExportJobParams.safeParse(job.params);
      if (!params.success) return refusal('invalid_request', 'The export job carries unreadable parameters');
      if (!gateway.config.observabilityEnabled) {
        return refusal('observability_disabled', 'Observability was turned off before the export ran');
      }
      const { filters, format, auditRetentionDays, diagnosticRetentionDays } = params.data;
      const read = await readExport(
        gateway,
        { auditRetentionDays, diagnosticRetentionDays },
        job.owner,
        { source: 'audit', filters },
        EXPORT_MAX_RECORDS,
        EXPORT_PAGE_RECORDS,
      );
      signal.throwIfAborted();
      try {
        return await exportToArtifact(gateway, jobOwnerPrincipal(job), read, filters, format);
      } catch (error) {
        if (error instanceof ArtifactError) return refusal(error.code, error.message);
        throw error;
      }
    },
  };
}
