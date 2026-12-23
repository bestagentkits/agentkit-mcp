import type { Context, Hono } from 'hono';
import * as z from 'zod/v4';
import { ArtifactError, type ArtifactService, contentDisposition } from '../../artifacts/artifact-service.js';
import { findOwnedArtifact, listArtifacts } from '../../artifacts/artifact-store.js';
import { ARTIFACT_MIME_TYPES } from '../../artifacts/content-inspection.js';
import { STOPPED_BY_OWNER, STOPPED_MESSAGE } from '../../policy/owner-stop.js';
import type { ModuleServices } from '../module.js';
import { type GatewayContext, GatewayUnavailableError } from './context.js';
import { hiddenDiagnostics, hidesDiagnostics } from './diagnostics-visibility.js';
import { refuseStopped } from './owner-stop.js';
import { type ApiContext, type ApiEnv, apiError, pageParams, readBody } from './rest-helpers.js';
import { budgetScope } from './service-tenants.js';

const Filename = z.string().min(1).max(255).describe('File name shown on download; no path separators');
const MimeType = z.enum(ARTIFACT_MIME_TYPES).describe('Declared type; the bytes are checked against it');
const TtlSeconds = z
  .number()
  .int()
  .describe('Retention after finalize, 300 to 604800 seconds; defaults to 86400 (24 hours)');

export const NewArtifactBody = z
  .object({
    filename: Filename,
    mimeType: MimeType,
    size: z.number().int().min(0).describe('Exact size in bytes of the upload'),
    sha256: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional()
      .describe('Lowercase hex SHA-256 of the bytes; checked on upload and again on finalize'),
    ttlSeconds: TtlSeconds.optional(),
    connectionId: z.string().min(1).max(64).optional().describe('One of your connections this artifact relates to'),
  })
  .strict();

export const PullArtifactBody = z
  .object({
    url: z.string().min(1).max(2048).describe('https URL on an allowed transfer host (ARTIFACTS_TRANSFER_HOSTS)'),
    filename: Filename.optional(),
    mimeType: MimeType.optional(),
    ttlSeconds: TtlSeconds.optional(),
  })
  .strict();

/** The error envelope of a refused artifact operation. */
export function artifactErrorResponse(c: Context, error: ArtifactError): Response {
  if (error.retryAfter === undefined) return c.json({ error: error.code, message: error.message }, error.status);
  c.header('Retry-After', String(error.retryAfter));
  return c.json({ error: error.code, message: error.message, retryAfter: error.retryAfter }, error.status);
}

/** Run an artifact operation, answering its refusal as the error envelope. */
async function answer(c: Context, run: () => Promise<Response>): Promise<Response> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof ArtifactError) return artifactErrorResponse(c, error);
    throw error;
  }
}

function service(c: ApiContext): ArtifactService | Response {
  const { gateway, principal } = c.var;
  // The route gate already requires mcp:manage, which an enterprise principal never holds; artifacts
  // are outside what an organization's policy can narrow, so it is refused here explicitly too.
  if (principal.kind === 'enterprise') {
    return apiError(
      c,
      403,
      'principal_not_allowed',
      'Artifacts are not available to an enterprise-managed token; use an AgentKit access token',
    );
  }
  if (!gateway.config.artifactsEnabled || !gateway.artifacts) {
    return apiError(
      c,
      404,
      'artifacts_unavailable',
      'Artifacts are not enabled on this instance (ARTIFACTS_ENABLED and a storage binding)',
    );
  }
  return gateway.artifacts;
}

async function ownedArtifact(c: ApiContext) {
  const { gateway, principal } = c.var;
  const record = await findOwnedArtifact(gateway.db, principal.subject, c.req.param('id') ?? '', gateway.now());
  return record && !hiddenDiagnostics(principal, record) ? record : apiError(c, 404, 'not_found', 'No such artifact');
}

/**
 * The artifact management routes; mounted behind the `mcp:manage` gate. A manager sees every live
 * artifact of the token subject, whichever client created it; changes need a token without
 * `mcp:invoke`. Every route answers `artifacts_unavailable` while the feature is off.
 */
export function registerArtifactRoutes(api: Hono<ApiEnv>): void {
  api.get('/artifacts', async (c) => {
    const artifacts = service(c);
    if (artifacts instanceof Response) return artifacts;
    const page = pageParams(c);
    if (page instanceof Response) return page;
    const { gateway, principal } = c.var;
    const { items, total } = await listArtifacts(gateway.db, principal.subject, page, gateway.now(), undefined, {
      hideDiagnostics: hidesDiagnostics(principal),
    });
    const usage = await artifacts.usage(budgetScope(principal));
    return c.json({
      items: await Promise.all(items.map((record) => artifacts.view(record))),
      total,
      nextOffset: page.offset + items.length < total ? page.offset + items.length : null,
      usage: { ...usage, maxCount: artifacts.quota.maxCount, maxBytes: artifacts.quota.maxBytes },
    });
  });

  api.post('/artifacts', async (c) => {
    const artifacts = service(c);
    if (artifacts instanceof Response) return artifacts;
    const body = await readBody(c, NewArtifactBody);
    if (body instanceof Response) return body;
    const { principal } = c.var;
    return answer(c, async () => c.json(await artifacts.createUpload(principal, budgetScope(principal), body), 201));
  });

  api.post('/artifacts/pull', async (c) => {
    const artifacts = service(c);
    if (artifacts instanceof Response) return artifacts;
    const body = await readBody(c, PullArtifactBody);
    if (body instanceof Response) return body;
    const { gateway, principal } = c.var;
    if (await refuseStopped(gateway, principal, { action: 'gateway.artifact.pull' })) {
      return apiError(c, 403, STOPPED_BY_OWNER, STOPPED_MESSAGE);
    }
    return answer(c, async () =>
      c.json({ artifact: await artifacts.pull(principal, budgetScope(principal), body) }, 201),
    );
  });

  api.get('/artifacts/:id', async (c) => {
    const artifacts = service(c);
    if (artifacts instanceof Response) return artifacts;
    const record = await ownedArtifact(c);
    if (record instanceof Response) return record;
    return c.json({ artifact: await artifacts.view(record) });
  });

  api.delete('/artifacts/:id', async (c) => {
    const artifacts = service(c);
    if (artifacts instanceof Response) return artifacts;
    const record = await ownedArtifact(c);
    if (record instanceof Response) return record;
    return answer(c, async () => {
      await artifacts.delete(c.var.principal, record);
      return c.body(null, 204);
    });
  });

  api.post('/artifacts/:id/finalize', async (c) => {
    const artifacts = service(c);
    if (artifacts instanceof Response) return artifacts;
    const record = await ownedArtifact(c);
    if (record instanceof Response) return record;
    return answer(c, async () => c.json(await artifacts.finalize(c.var.principal, record)));
  });

  api.post('/artifacts/:id/download', async (c) => {
    const artifacts = service(c);
    if (artifacts instanceof Response) return artifacts;
    const record = await ownedArtifact(c);
    if (record instanceof Response) return record;
    return answer(c, async () => c.json({ download: await artifacts.downloadTarget(record) }));
  });
}

/** CORS for the transfer routes: no cookie is ever involved (the intent header authorizes), so any origin may call. */
const TRANSFER_CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, PUT',
  'Access-Control-Allow-Headers': 'Artifact-Intent, Content-Type',
  'Access-Control-Max-Age': '600',
};

/**
 * The byte transfer routes, `PUT` (upload) and `GET` (download) on `/api/v1/artifact-transfers/:id`.
 * They take no bearer token: the `Artifact-Intent` header alone authorizes one artifact for one
 * action, and is checked against the stored row on every request. Mounted ahead of the
 * authenticated sub-app, like the OAuth callback.
 */
export function registerArtifactTransferRoutes(
  app: Hono,
  services: ModuleServices,
  load: (services: ModuleServices) => Promise<GatewayContext>,
): void {
  const path = '/api/v1/artifact-transfers/:id';

  async function available(c: Context): Promise<ArtifactService | Response> {
    if (!services.config.artifactsEnabled || !services.artifactStorage) {
      return apiError(c, 404, 'artifacts_unavailable', 'Artifacts are not enabled on this instance');
    }
    try {
      const gateway = await load(services);
      if (!gateway.artifacts) return apiError(c, 404, 'artifacts_unavailable', 'Artifacts are not enabled');
      return gateway.artifacts;
    } catch (error) {
      if (error instanceof GatewayUnavailableError) return apiError(c, 503, 'gateway_unavailable', error.message);
      throw error;
    }
  }

  // Preflight only: registered for every method, so it is not a route of its own.
  app.use('/api/v1/artifact-transfers/*', async (c, next) => {
    if (c.req.method === 'OPTIONS') return new Response(null, { status: 204, headers: TRANSFER_CORS });
    await next();
    for (const [name, value] of Object.entries(TRANSFER_CORS)) c.header(name, value);
    c.header('Cache-Control', 'private, no-store');
    c.header('Referrer-Policy', 'no-referrer');
  });

  app.put(path, async (c) => {
    const artifacts = await available(c);
    if (artifacts instanceof Response) return artifacts;
    return answer(c, async () => c.json({ artifact: await artifacts.receiveUpload(c.req.param('id'), c.req.raw) }));
  });

  app.get(path, async (c) => {
    const artifacts = await available(c);
    if (artifacts instanceof Response) return artifacts;
    return answer(c, async () => {
      const download = await artifacts.openDownload(c.req.param('id'), c.req.raw);
      const { record } = download;
      return new Response(download.body, {
        status: 200,
        headers: {
          // Served as an opaque attachment whatever was declared: never rendered by a browser.
          'Content-Type': record.mimeType,
          'Content-Length': String(download.size),
          'Content-Disposition': contentDisposition(download.filename),
          'Content-Security-Policy': "default-src 'none'; sandbox",
          'X-Content-Type-Options': 'nosniff',
          'Cross-Origin-Resource-Policy': 'cross-origin',
          ...(record.sha256 ? { ETag: `"${record.sha256}"`, 'Repr-Digest': reprDigest(record.sha256) } : {}),
        },
      });
    });
  });
}

/** RFC 9530 `Repr-Digest` of a hex SHA-256. */
function reprDigest(hex: string): string {
  const bytes = new Uint8Array(hex.match(/../g)?.map((pair) => Number.parseInt(pair, 16)) ?? []);
  return `sha-256=:${btoa(String.fromCharCode(...bytes))}:`;
}
