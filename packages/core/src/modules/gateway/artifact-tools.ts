import type { CallToolResult, McpServer, ReadResourceResult } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import {
  ArtifactError,
  type ArtifactService,
  type ArtifactView,
  artifactPrincipal,
} from '../../artifacts/artifact-service.js';
import { ARTIFACT_ID, findArtifactForPrincipal, listArtifacts } from '../../artifacts/artifact-store.js';
import { ARTIFACT_MIME_TYPES } from '../../artifacts/content-inspection.js';
import { hasScope, SCOPES } from '../../auth/scopes.js';
import type { Principal } from '../../auth/verifier.js';
import { jsonResult, toolError } from '../../tools/tool-results.js';
import { downloadMeta, FILE_TRANSFER_COMPAT_TOOL_NAMES } from './artifact-file-meta.js';
import type { GatewayContext } from './context.js';
import { hiddenDiagnostics, hidesDiagnostics } from './diagnostics-visibility.js';
import { DISCOVERY_ANNOTATIONS, guarded } from './meta-shared.js';
import { refuseStopped } from './owner-stop.js';
import { consumeToolCall } from './rate-limit.js';
import { FIRST_PARTY_URI_PREFIX } from './resource-uris.js';
import { budgetScope } from './service-tenants.js';

const [CREATE_UPLOAD_TOOL, FINALIZE_TOOL] = FILE_TRANSFER_COMPAT_TOOL_NAMES;

/**
 * MCP tools over the artifact gateway. They return metadata and a `resource_link` to
 * `agentkit-mcp://gateway/artifacts/{id}`, never file bytes: bytes move over the HTTP transfer
 * routes, authorized by a short-lived intent. An agent sees only artifacts its own client and grant
 * created; a person's management API sees all of the owner's.
 */

const ARTIFACT_URI_PREFIX = `${FIRST_PARTY_URI_PREFIX}artifacts/`;

export function artifactUri(id: string): string {
  return `${ARTIFACT_URI_PREFIX}${id}`;
}

/** The artifact id a first-party URI names, or undefined when it names no artifact. */
export function artifactIdOfUri(uri: string): string | undefined {
  if (!uri.startsWith(ARTIFACT_URI_PREFIX)) return undefined;
  const id = uri.slice(ARTIFACT_URI_PREFIX.length);
  return ARTIFACT_ID.test(id) ? id : undefined;
}

export const ArtifactIdArg = z.string().regex(ARTIFACT_ID).describe('Artifact id from artifact_list');
const Filename = z.string().min(1).max(255).describe('File name, without any path');
const MimeType = z.enum(ARTIFACT_MIME_TYPES).describe('Declared type; the bytes are checked against it');
const TtlSeconds = z.number().int().min(300).max(604_800).describe('Retention after finalize; defaults to 24 hours');

/** The tool result of an artifact: its metadata as JSON plus a link to its first-party resource. */
export function artifactResult(view: ArtifactView, extra: Record<string, unknown> = {}): CallToolResult {
  const result = jsonResult({ artifact: view, ...extra });
  result.content.push({
    type: 'resource_link',
    uri: artifactUri(view.id),
    name: view.filename,
    mimeType: view.mimeType,
    size: view.size,
    description: `Artifact (${view.status}); read the resource for its metadata`,
  });
  return result;
}

export function artifactToolError(error: ArtifactError): CallToolResult {
  return toolError(error.code, error.message);
}

/** Run an artifact tool, answering an artifact refusal as a tool error. */
async function guardedArtifact(run: () => Promise<CallToolResult>): Promise<CallToolResult> {
  return guarded(async () => {
    try {
      return await run();
    } catch (error) {
      if (error instanceof ArtifactError) return artifactToolError(error);
      throw error;
    }
  });
}

/** The artifact service when the feature is on and storage is bound. */
export function artifactServiceOf(gateway: GatewayContext): ArtifactService | undefined {
  return gateway.config.artifactsEnabled ? gateway.artifacts : undefined;
}

export const artifactsUnavailable = () =>
  toolError('artifacts_unavailable', 'Artifacts are not enabled on this instance');

/** Charge one call of a changing artifact tool to the owner's `tool_call` budget. */
function charge(
  gateway: GatewayContext,
  principal: Principal,
  action: string,
  signal?: AbortSignal,
): Promise<CallToolResult | null> {
  return consumeToolCall(gateway, principal, { action, signal });
}

const notFound = () => toolError('artifact_not_found', 'No such artifact', 'List your artifacts with artifact_list.');

/**
 * Register the artifact tools for a principal: reads with `mcp:discover`, changes with
 * `mcp:invoke`. Registration is synchronous and does no I/O; every call loads the context and
 * re-authorizes against the stored row.
 */
export function registerArtifactTools(
  server: McpServer,
  principal: Principal | undefined,
  load: () => Promise<GatewayContext>,
): void {
  if (!principal) return;
  const binding = artifactPrincipal(principal);

  if (hasScope(principal, SCOPES.mcpDiscover)) {
    server.registerTool(
      'artifact_list',
      {
        title: 'List artifacts',
        description:
          'List the artifacts this client created (uploaded or pulled files), newest first, with status and size. Bytes are never returned here.',
        inputSchema: z
          .object({
            limit: z.number().int().min(1).max(100).default(25),
            offset: z.number().int().min(0).default(0),
          })
          .strict(),
        annotations: DISCOVERY_ANNOTATIONS,
      },
      ({ limit, offset }) =>
        guardedArtifact(async () => {
          const gateway = await load();
          const artifacts = artifactServiceOf(gateway);
          if (!artifacts) return artifactsUnavailable();
          const page = await listArtifacts(gateway.db, principal.subject, { limit, offset }, gateway.now(), binding, {
            hideDiagnostics: hidesDiagnostics(principal),
          });
          return jsonResult({
            artifacts: await Promise.all(page.items.map((record) => artifacts.view(record))),
            total: page.total,
            nextOffset: offset + page.items.length < page.total ? offset + page.items.length : null,
          });
        }),
    );

    server.registerTool(
      'artifact_get',
      {
        title: 'Get an artifact',
        description:
          'Metadata of one artifact and a resource link to it. With includeDownload, also a short-lived download target (URL plus the Artifact-Intent header to send) for a ready artifact; quarantined artifacts are never served.',
        inputSchema: z
          .object({
            artifactId: ArtifactIdArg,
            includeDownload: z
              .boolean()
              .default(false)
              .describe('Also issue a 5-minute download target; it authorizes anyone holding it'),
          })
          .strict(),
        annotations: DISCOVERY_ANNOTATIONS,
      },
      ({ artifactId, includeDownload }, ctx) =>
        guardedArtifact(async () => {
          const gateway = await load();
          const artifacts = artifactServiceOf(gateway);
          if (!artifacts) return artifactsUnavailable();
          const record = await findArtifactForPrincipal(gateway.db, binding, artifactId, gateway.now());
          if (!record || hiddenDiagnostics(principal, record)) return notFound();
          const view = await artifacts.view(record);
          if (!includeDownload) return artifactResult(view);
          const download = await artifacts.downloadTarget(record);
          const result = artifactResult(view, { download });
          // The draft File Transfer extension's download target, for a client that declared it.
          const meta = gateway.config.fileTransferEnabled ? downloadMeta(ctx, view, download) : undefined;
          if (meta) result._meta = meta;
          return result;
        }),
    );
  }

  if (!hasScope(principal, SCOPES.mcpInvoke)) return;

  server.registerTool(
    CREATE_UPLOAD_TOOL,
    {
      title: 'Create an artifact upload',
      description:
        'Reserve an artifact and get a 15-minute upload target: PUT the exact bytes to its URL with its Artifact-Intent header, then call artifact_finalize. Executables are refused; archives, markup and type mismatches are quarantined.',
      inputSchema: z
        .object({
          filename: Filename,
          mimeType: MimeType,
          size: z.number().int().min(0).describe('Exact size in bytes'),
          sha256: z
            .string()
            .regex(/^[0-9a-f]{64}$/)
            .optional()
            .describe('Lowercase hex SHA-256 of the bytes, checked on upload and finalize'),
          ttlSeconds: TtlSeconds.optional(),
        })
        .strict(),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    (input, request) =>
      guardedArtifact(async () => {
        const gateway = await load();
        const artifacts = artifactServiceOf(gateway);
        if (!artifacts) return artifactsUnavailable();
        const limited = await charge(gateway, principal, 'gateway.artifact.create', request.mcpReq.signal);
        if (limited) return limited;
        const created = await artifacts.createUpload(principal, budgetScope(principal), input);
        return artifactResult(created.artifact, { upload: created.upload });
      }),
  );

  server.registerTool(
    FINALIZE_TOOL,
    {
      title: 'Finalize an artifact upload',
      description:
        'Verify an uploaded artifact (size, SHA-256 and content type) and settle it as ready or quarantined. Calling it again answers the settled artifact.',
      inputSchema: z.object({ artifactId: ArtifactIdArg }).strict(),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    ({ artifactId }, request) =>
      guardedArtifact(async () => {
        const gateway = await load();
        const artifacts = artifactServiceOf(gateway);
        if (!artifacts) return artifactsUnavailable();
        const record = await findArtifactForPrincipal(gateway.db, binding, artifactId, gateway.now());
        if (!record || hiddenDiagnostics(principal, record)) return notFound();
        const limited = await charge(gateway, principal, 'gateway.artifact.finalize', request.mcpReq.signal);
        if (limited) return limited;
        const settled = await artifacts.finalize(principal, record);
        return artifactResult(settled.artifact, { alreadyFinalized: settled.alreadyFinalized });
      }),
  );

  server.registerTool(
    'artifact_pull',
    {
      title: 'Pull a file into an artifact',
      description:
        'Fetch an https URL on one of the instance allowed transfer hosts (ARTIFACTS_TRANSFER_HOSTS) into a new artifact, without credentials or redirects and up to the size limit.',
      inputSchema: z
        .object({
          url: z.string().min(1).max(2048).describe('https URL on an allowed transfer host'),
          filename: Filename.optional(),
          mimeType: MimeType.optional(),
          ttlSeconds: TtlSeconds.optional(),
        })
        .strict(),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    (input, request) =>
      guardedArtifact(async () => {
        const gateway = await load();
        const artifacts = artifactServiceOf(gateway);
        if (!artifacts) return artifactsUnavailable();
        const limited = await charge(gateway, principal, 'gateway.artifact.pull', request.mcpReq.signal);
        if (limited) return limited;
        const stopped = await refuseStopped(gateway, principal, { action: 'gateway.artifact.pull' });
        if (stopped) return stopped;
        return artifactResult(await artifacts.pull(principal, budgetScope(principal), input));
      }),
  );
}

/**
 * Read `agentkit-mcp://gateway/artifacts/{id}`: the artifact's metadata as JSON, never its bytes.
 * Null when the URI names no artifact the principal (owner, client and grant) holds.
 */
export async function readArtifactResource(
  gateway: GatewayContext,
  principal: Principal,
  uri: string,
): Promise<ReadResourceResult | null> {
  const id = artifactIdOfUri(uri);
  // Enterprise principals are refused on artifacts, so their reads stop here, before any lookup.
  if (!id || principal.kind === 'enterprise' || !gateway.config.artifactsEnabled || !gateway.artifacts) return null;
  const record = await findArtifactForPrincipal(gateway.db, artifactPrincipal(principal), id, gateway.now());
  if (!record || hiddenDiagnostics(principal, record)) return null;
  const view = await gateway.artifacts.view(record);
  return {
    contents: [
      {
        uri,
        mimeType: 'application/json',
        text: JSON.stringify(
          {
            artifact: view,
            download: 'Call artifact_get with includeDownload for a short-lived download target.',
          },
          null,
          2,
        ),
      },
    ],
  };
}
