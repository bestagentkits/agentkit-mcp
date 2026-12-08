import type { Context, Hono } from 'hono';
import type * as z from 'zod/v4';
import { ArtifactError } from '../../artifacts/artifact-service.js';
import { findOwnedArtifact } from '../../artifacts/artifact-store.js';
import { recordDurably } from '../../audit/audit.js';
import { hasScope, SCOPES } from '../../auth/scopes.js';
import { DIAGNOSTICS_SCHEMA } from '../../observability/envelope.js';
import {
  appliedFilters,
  exportFilename,
  exportMediaType,
  exportUnits,
  fitSnapshot,
  serializeSnapshot,
  toSnapshot,
} from '../../observability/export-format.js';
import { logFailure } from '../../observability/log-line.js';
import { ObservabilityQueryError, resolveWindow } from '../../observability/query-service.js';
import {
  DEFAULT_SHARE_TTL_S,
  type DiagnosticsExport,
  type DiagnosticsExportJob,
  DiagnosticsExportRequest,
  DiagnosticsShareRequest,
  EXPORT_INLINE_MAX_RECORDS,
  MAX_ACTIVE_SHARES_PER_OWNER,
  SHARE_MAX_RECORDS,
  ShareListQuery,
} from '../../observability/sharing-views.js';
import { createJob } from '../../tasks/job-store.js';
import {
  gatewayJobRunner,
  JOB_TTL_MS,
  jobPrincipal,
  MAX_ACTIVE_JOBS_PER_OWNER,
  startJob,
} from './catalog-refresh-jobs.js';
import { listSharePage, readShare, type ShareReadError } from './diagnostic-share-reads.js';
import {
  activeShareCount,
  findShareFor,
  insertShare,
  newShareId,
  revokeShare,
  SHARE_CREATE_ACTION,
  SHARE_REVOKE_ACTION,
  shareView,
} from './diagnostic-shares.js';
import {
  DIAGNOSTICS_EXPORT_JOB,
  EXPORT_POLL_INTERVAL_MS,
  type ExportJobParams,
  type ExportQuery,
  readExport,
  storeGeneratedArtifact,
} from './diagnostics-export.js';
import { consumeObservabilityQuery, type RetentionWindows } from './observability-tools.js';
import { rateLimitMessage } from './rate-limit.js';
import { artifactErrorResponse } from './rest-artifacts.js';
import { apiError, readBody, refuseServicePrincipal } from './rest-helpers.js';
import { keepAlive } from './rest-jobs.js';
import type { ObservabilityEnv } from './rest-observability.js';

/**
 * Diagnostics export and sharing under `/api/v1/observability`, behind that API's gate. Exporting,
 * sharing and revoking are management changes that also need `observability:read` (the gate requires
 * both scopes on these paths, refuses a token that can invoke tools and charges `api_mutation`), and
 * only a person signed in directly may make them. Each is additionally charged to the caller's
 * `observability_query` limit in proportion to the window it reads. Listing and reading shares are
 * reads (`observability:read`).
 */

export const EXPORT_ACTION = 'gateway.observability.export';
/** Write paths of this module, whose gate needs `mcp:manage` and `observability:read` together. */
export const SHARING_WRITE_PATH = /^\/api\/v1\/observability\/(exports|shares)(\/|$)/;

const iso = (ms: number) => new Date(ms).toISOString();

type SharingContext = Context<ObservabilityEnv>;

/**
 * The 403 answer unless the caller holds both `mcp:manage` and `observability:read`. The API gate
 * checks this too; each handler repeats it so no spelling of the path can reach a handler with less.
 */
function missingSharingScopes(c: SharingContext): Response | null {
  const required = [SCOPES.mcpManage, SCOPES.observabilityRead];
  if (required.every((scope) => hasScope(c.var.principal, scope))) return null;
  c.header('WWW-Authenticate', `Bearer error="insufficient_scope", scope="${required.join(' ')}"`);
  return apiError(c, 403, 'insufficient_scope', 'This change requires the mcp:manage and observability:read scopes');
}

/** The window a request names, or its 400 answer. */
function windowOf(c: SharingContext, filters: { since?: string | undefined; until?: string | undefined }) {
  try {
    return resolveWindow(filters, c.var.gateway.now());
  } catch (error) {
    if (error instanceof ObservabilityQueryError) return apiError(c, 400, error.code, error.message);
    throw error;
  }
}

/** Charge `units` to the caller's `observability_query` limit: the 429 answer, or null. */
async function charge(c: SharingContext, units: number): Promise<Response | null> {
  const limited = await consumeObservabilityQuery(c.var.gateway, c.var.principal, units);
  if (!limited) return null;
  c.header('Retry-After', String(limited.retryAfter));
  return c.json({ error: limited.error, message: rateLimitMessage(limited), retryAfter: limited.retryAfter }, 429);
}

function readError(c: SharingContext, result: ShareReadError): Response {
  const status = result.error === 'invalid_request' ? 400 : result.error === 'share_unavailable' ? 410 : 404;
  return apiError(c, status, result.error, result.message);
}

/** Whether a read of the export source turned into a query refusal: its 400 answer. */
async function guardedRead<T>(c: SharingContext, read: () => Promise<T>): Promise<T | Response> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof ObservabilityQueryError) return apiError(c, 400, error.code, error.message);
    throw error;
  }
}

/** Remove the owner's snapshot artifact, best effort: one left behind still expires with its TTL. */
async function deleteArtifact(c: SharingContext, artifactId: string): Promise<void> {
  const { gateway, principal } = c.var;
  const artifacts = gateway.config.artifactsEnabled ? gateway.artifacts : undefined;
  if (!artifacts) return;
  try {
    const record = await findOwnedArtifact(gateway.db, principal.subject, artifactId, gateway.now());
    if (record) await artifacts.delete(principal, record);
  } catch (error) {
    logFailure('gateway.observability', 'share_artifact_release_failed', error);
  }
}

/** The query-string parser of the observability API, shared so every route accepts filters alike. */
export type QueryParser = <T extends z.ZodType>(c: Context, schema: T) => z.infer<T> | Response;

export function registerSharingRoutes(
  api: Hono<ObservabilityEnv>,
  retention: RetentionWindows,
  parseQuery: QueryParser,
): void {
  api.post('/exports', async (c) => {
    const scopes = missingSharingScopes(c);
    if (scopes) return scopes;
    const { gateway, principal } = c.var;
    if (principal.kind !== 'user') {
      return refuseServicePrincipal(
        c,
        EXPORT_ACTION,
        'Only a person signed in directly can export diagnostics; a service principal or delegated actor cannot',
      );
    }
    const body = await readBody(c, DiagnosticsExportRequest);
    if (body instanceof Response) return body;
    const format = body.format ?? 'json';
    const window = windowOf(c, body.filters ?? {});
    if (window instanceof Response) return window;
    const limited = await charge(c, exportUnits(body.source, window));
    if (limited) return limited;
    // The window is frozen as resolved, so a job reads exactly what this request named.
    const frozen = { since: iso(window.since), until: iso(window.until) };
    const query: ExportQuery =
      body.source === 'audit'
        ? { source: 'audit', filters: { ...body.filters, ...frozen } }
        : { source: 'traces', filters: { ...body.filters, ...frozen } };
    const read = await guardedRead(c, () =>
      readExport(gateway, retention, principal.subject, query, EXPORT_INLINE_MAX_RECORDS, EXPORT_INLINE_MAX_RECORDS),
    );
    if (read instanceof Response) return read;

    const artifacts = gateway.config.artifactsEnabled && gateway.artifacts !== undefined;
    if (query.source === 'audit' && read.read.more && artifacts) {
      const params: ExportJobParams = { source: 'audit', format, filters: query.filters, ...retention };
      const created = await createJob(
        gateway.db,
        {
          principal: jobPrincipal(principal),
          requiredScope: SCOPES.mcpManage,
          kind: DIAGNOSTICS_EXPORT_JOB,
          target: null,
          params,
          origin: 'rest',
          ttlMs: JOB_TTL_MS,
          pollIntervalMs: EXPORT_POLL_INTERVAL_MS,
          statusMessage: 'Exporting audit records to an artifact',
          maxActivePerOwner: MAX_ACTIVE_JOBS_PER_OWNER,
        },
        gateway.now(),
      );
      if (!created.ok) {
        return apiError(c, 409, 'limit_reached', 'Too many jobs are running; wait for one to finish or cancel one');
      }
      const runner = gatewayJobRunner(gateway);
      try {
        await recordDurably(gateway.db, gateway.audit, principal, {
          action: EXPORT_ACTION,
          outcome: 'success',
          target: created.job.id,
          detail: { source: 'audit', format, delivery: 'job', since: frozen.since, until: frozen.until },
        });
      } catch (error) {
        // No export runs without its record.
        await runner.cancel(created.job.id).catch(() => undefined);
        throw error;
      }
      startJob(runner, created.job, keepAlive(c), undefined);
      const answer: DiagnosticsExportJob = {
        schema: DIAGNOSTICS_SCHEMA,
        delivery: 'job',
        source: 'audit',
        format,
        window: frozen,
        jobId: created.job.id,
        status: created.job.status,
        poll: `/api/v1/jobs/${created.job.id}`,
        pollIntervalMs: EXPORT_POLL_INTERVAL_MS,
      };
      return c.json(answer, 202);
    }

    // Small enough to answer inline (or, without artifacts, the first records, marked partial).
    const snapshot = toSnapshot(read, appliedFilters(query.filters), EXPORT_INLINE_MAX_RECORDS, gateway.now());
    await recordDurably(gateway.db, gateway.audit, principal, {
      action: EXPORT_ACTION,
      outcome: 'success',
      detail: {
        source: snapshot.source,
        format,
        delivery: 'inline',
        records: snapshot.recordCount,
        since: frozen.since,
        until: frozen.until,
      },
    });
    const answer: DiagnosticsExport = {
      schema: DIAGNOSTICS_SCHEMA,
      delivery: 'inline',
      source: snapshot.source,
      format,
      window: snapshot.window,
      recordCount: snapshot.recordCount,
      partial: snapshot.partial,
      partialReasons: snapshot.partialReasons,
      mediaType: exportMediaType(format),
      filename: exportFilename(snapshot, format),
      content: serializeSnapshot(snapshot, format),
    };
    return c.json(answer);
  });

  api.post('/shares', async (c) => {
    const scopes = missingSharingScopes(c);
    if (scopes) return scopes;
    const { gateway, principal } = c.var;
    if (principal.kind !== 'user') {
      return refuseServicePrincipal(
        c,
        SHARE_CREATE_ACTION,
        'Only a person signed in directly can share diagnostics; a service principal or delegated actor cannot',
      );
    }
    const body = await readBody(c, DiagnosticsShareRequest);
    if (body instanceof Response) return body;
    if (!gateway.config.artifactsEnabled || !gateway.artifacts) {
      return apiError(
        c,
        409,
        'artifacts_unavailable',
        'Sharing stores a snapshot as an artifact, and artifacts are not enabled on this instance',
      );
    }
    const recipients = [...new Set(body.recipients)];
    if (recipients.includes(principal.subject)) {
      return apiError(c, 400, 'invalid_request', 'You cannot share with yourself; name other people');
    }
    // Recipients are not looked up: an existence check would tell the caller which subjects use this
    // gateway. A share is read only by a person signed in directly as a named subject, so a subject
    // that is not a person can never read it.
    const now = gateway.now();
    if ((await activeShareCount(gateway.db, principal.subject, now)) >= MAX_ACTIVE_SHARES_PER_OWNER) {
      return apiError(
        c,
        409,
        'limit_reached',
        `At most ${MAX_ACTIVE_SHARES_PER_OWNER} shares can be active at once; revoke one first`,
      );
    }
    const window = windowOf(c, body.filters ?? {});
    if (window instanceof Response) return window;
    const limited = await charge(c, exportUnits(body.source, window));
    if (limited) return limited;
    const frozen = { since: iso(window.since), until: iso(window.until) };
    const query: ExportQuery =
      body.source === 'audit'
        ? { source: 'audit', filters: { ...body.filters, ...frozen } }
        : { source: 'traces', filters: { ...body.filters, ...frozen } };
    const read = await guardedRead(c, () =>
      readExport(gateway, retention, principal.subject, query, SHARE_MAX_RECORDS, SHARE_MAX_RECORDS),
    );
    if (read instanceof Response) return read;
    const filters = appliedFilters(query.filters);
    const ttl = body.expiresInSeconds ?? DEFAULT_SHARE_TTL_S;
    const fitted = fitSnapshot(
      toSnapshot(read, filters, SHARE_MAX_RECORDS, now),
      'json',
      gateway.config.artifactsMaxBytes,
    );
    let artifact: Awaited<ReturnType<typeof storeGeneratedArtifact>>;
    try {
      artifact = await storeGeneratedArtifact(gateway, principal, {
        filename: exportFilename(fitted.snapshot, 'json').replace(/^diagnostics-/, 'diagnostics-share-'),
        mimeType: 'application/json',
        bytes: fitted.bytes,
        ttlSeconds: ttl,
      });
    } catch (error) {
      if (error instanceof ArtifactError) return artifactErrorResponse(c, error);
      throw error;
    }
    const id = newShareId();
    const expiresAt = now + ttl * 1000;
    let stored: boolean;
    try {
      stored = await insertShare(
        gateway.db,
        gateway.audit,
        principal,
        {
          id,
          artifactId: artifact.id,
          source: fitted.snapshot.source,
          window,
          filters,
          recordCount: fitted.snapshot.recordCount,
          partialReasons: fitted.snapshot.partialReasons,
          recipients,
          expiresAt,
        },
        now,
      );
    } catch (error) {
      await deleteArtifact(c, artifact.id);
      throw error;
    }
    if (!stored) {
      await deleteArtifact(c, artifact.id);
      return apiError(
        c,
        409,
        'limit_reached',
        `At most ${MAX_ACTIVE_SHARES_PER_OWNER} shares can be active at once; revoke one first`,
      );
    }
    const created = await findShareFor(gateway.db, principal.subject, id, now);
    if (!created) throw new Error('A stored share could not be read back');
    const view = created.view;
    return c.json({ schema: DIAGNOSTICS_SCHEMA, share: view, snapshot: null }, 201);
  });

  api.get('/shares', async (c) => {
    const query = parseQuery(c, ShareListQuery);
    if (query instanceof Response) return query;
    const page = await listSharePage(c.var.gateway, c.var.principal, query);
    return 'error' in page ? readError(c, page) : c.json(page);
  });

  api.get('/shares/:id', async (c) => {
    const result = await readShare(c.var.gateway, c.var.principal, c.req.param('id'));
    return 'error' in result ? readError(c, result) : c.json(result);
  });

  api.post('/shares/:id/revoke', async (c) => {
    const scopes = missingSharingScopes(c);
    if (scopes) return scopes;
    const { gateway, principal } = c.var;
    const id = c.req.param('id');
    if (principal.kind !== 'user') {
      return refuseServicePrincipal(
        c,
        SHARE_REVOKE_ACTION,
        'Only a person signed in directly can revoke a share; a service principal or delegated actor cannot',
        { target: id },
      );
    }
    const now = gateway.now();
    const result = await revokeShare(gateway.db, gateway.audit, principal, id, now);
    if (!result.ok) {
      return result.error === 'not_found'
        ? apiError(c, 404, 'not_found', 'No such share')
        : apiError(c, 409, 'share_ended', 'The share was already revoked or has expired');
    }
    // The snapshot is no longer needed; a failed removal leaves it to expire with its artifact.
    await deleteArtifact(c, result.row.artifact_id);
    const revoked = await findShareFor(gateway.db, principal.subject, id, now);
    return c.json({
      schema: DIAGNOSTICS_SCHEMA,
      share: revoked?.view ?? shareView(result.row, [], now),
      snapshot: null,
    });
  });
}
