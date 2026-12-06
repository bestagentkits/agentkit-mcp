import type { CallToolResult, McpServer, ServerContext } from '@modelcontextprotocol/server';
import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { FINALIZE_WINDOW_MS, principalDigest } from '../../artifacts/artifact-intents.js';
import { ArtifactError, artifactPrincipal, validFilename } from '../../artifacts/artifact-service.js';
import { findArtifactForPrincipal } from '../../artifacts/artifact-store.js';
import { ARTIFACT_MIME_TYPES, type ArtifactMimeType } from '../../artifacts/content-inspection.js';
import { rateLimitKey } from '../../auth/principal.js';
import { hasScope, SCOPES } from '../../auth/scopes.js';
import type { Principal } from '../../auth/verifier.js';
import { logFailure } from '../../observability/log-line.js';
import { canonicalJson } from '../../policy/canonical-json.js';
import { toolError } from '../../tools/tool-results.js';
import type { EncryptedCredential } from '../../upstream/credential-vault.js';
import { clientFileCapabilities, FILES_EXTENSION_ID, MAX_INLINE_BYTES } from './artifact-file-meta.js';
import { artifactResult, artifactServiceOf, artifactsUnavailable, artifactToolError } from './artifact-tools.js';
import { type GatewayContext, GatewayUnavailableError } from './context.js';
import { auditRateLimited, rateLimitedToolResult } from './rate-limit.js';
import { budgetScope } from './service-tenants.js';

/**
 * The draft MCP File Transfer extension (`io.modelcontextprotocol/files`, protocol revision
 * 2026-07-28 and later), served only when `MCP_FILE_TRANSFER_ENABLED` is on. The extension is a
 * Draft whose wire shape may change; this follows the draft specification as published in
 * `modelcontextprotocol/experimental-ext-file-uploads` (specification/draft/file-uploads.md):
 *
 * - the server advertises `{upload: {}, maxInlineBytes}` under `capabilities.extensions` (the extension
 *   registry attaches that advertisement, see `registerFileTransferExtension`);
 * - `artifact_upload` takes a `FileInput` argument whose schema carries the `x-mcp-file` annotation;
 * - a FileInput with inline `data` (up to `maxInlineBytes`) is stored at once, and so is a file of
 *   `size` 0 without `data` (or with empty `data`): an empty file never gets an upload target;
 * - without `data`, a client that declared `upload` gets `resultType: "upload_required"` with one
 *   upload target (the transfer URL and its `Artifact-Intent` header, `credentials: "omit"`) and a
 *   sealed `requestState`; its retry with that state finalizes the artifact. A client that did not
 *   declare `upload` gets -32021.
 * - errors follow the draft's table: a file the tool cannot accept (type, size, name, digest, or
 *   inline data that is oversized, undecodable or fails its size or digest check) and bytes that
 *   have not arrived or fail a check are tool results with `isError: true`; only a `requestState`
 *   that fails verification or does not match the call is JSON-RPC -32602.
 * - `artifact_get` adds `_meta["io.modelcontextprotocol/files"].downloads` only for a client that
 *   declared `download`.
 *
 * One file per call, `url` targets only: the draft's several files per call and `form` targets are
 * not served (no tool needs them).
 */

const STATE_PURPOSE = 'artifact.upload_state';
const STATE_BINDING = 'artifact-upload';
const TOOL = 'artifact_upload';

const Base64Url = /^[A-Za-z0-9_-]+$/;
/** Longest inline `data` string that can decode to at most `MAX_INLINE_BYTES`. */
const MAX_INLINE_DATA_LENGTH = Math.ceil((MAX_INLINE_BYTES * 4) / 3) + 4;

/** The extension's `FileInput`. */
export const FileInput = z
  .object({
    id: z.string().min(1).max(128).describe('Client-chosen id of this file within the call'),
    name: z.string().min(1).max(255).optional(),
    mimeType: z.string().min(1).max(127),
    size: z.number().int().min(0),
    digest: z
      .object({ algorithm: z.literal('sha-256'), value: z.string().regex(Base64Url) })
      .optional()
      .describe('SHA-256 of the bytes, base64url without padding'),
    // Not length-capped or non-null here: oversized or null inline data is the draft's tool error,
    // checked by the handler, not a schema failure.
    data: z.string().nullable().optional().describe('Inline base64 bytes; omitted for an empty file'),
  })
  .describe('A file, sent inline or uploaded to the target the server answers with');

function base64UrlToHex(value: string): string | null {
  try {
    const padded = value.replace(/-/g, '+').replace(/_/g, '/');
    const binary = atob(padded + '='.repeat((4 - (padded.length % 4)) % 4));
    if (binary.length !== 32) return null;
    return Array.from(binary, (char) => char.charCodeAt(0).toString(16).padStart(2, '0')).join('');
  } catch {
    return null;
  }
}

function decodeBase64(value: string): Uint8Array | null {
  if (value.length > MAX_INLINE_DATA_LENGTH) return null;
  try {
    const binary = atob(value.replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from(binary, (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
}

interface UploadState {
  v: 2;
  tool: typeof TOOL;
  argsDigest: string;
  artifactId: string;
  /** Digest of the caller's owner, client and grant: fixed-size, however long the claims are. */
  principal: string;
  exp: number;
}

async function argsDigest(args: Record<string, unknown>): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalJson(args));
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

const invalidParams = (message: string) => new ProtocolError(ProtocolErrorCode.InvalidParams, message);

async function sealState(gateway: GatewayContext, owner: string, state: UploadState): Promise<string> {
  const sealed = await gateway.vault.sealData(state, { owner, connectionId: STATE_BINDING }, STATE_PURPOSE);
  return btoa(JSON.stringify(sealed));
}

async function openState(gateway: GatewayContext, owner: string, token: string): Promise<UploadState | null> {
  if (token.length > 4096) return null;
  try {
    const envelope = JSON.parse(atob(token)) as EncryptedCredential;
    const opened = (await gateway.vault.openData(
      envelope,
      { owner, connectionId: STATE_BINDING },
      STATE_PURPOSE,
    )) as Partial<UploadState> | null;
    if (
      opened?.v !== 2 ||
      opened.tool !== TOOL ||
      typeof opened.artifactId !== 'string' ||
      typeof opened.principal !== 'string'
    ) {
      return null;
    }
    return opened as UploadState;
  } catch {
    return null;
  }
}

type UploadArgs = z.infer<ReturnType<typeof uploadArgs>>;

function uploadArgs(maxBytes: number) {
  const file = FileInput.meta({ 'x-mcp-file': { accept: [...ARTIFACT_MIME_TYPES], maxSize: maxBytes } });
  return z
    .object({
      file,
      ttlSeconds: z.number().int().min(300).max(604_800).optional().describe('Retention; defaults to 24 hours'),
    })
    .strict();
}

type ToolsCallHandler = (
  request: { params: { name: string; arguments?: unknown } },
  ctx: ServerContext,
) => Promise<unknown>;

/**
 * `artifact_upload`, the extension's file-taking tool. Needs `mcp:invoke`; spends the owner's
 * `tool_call` budget on the first round only.
 *
 * The extension answers a bad `requestState` (and arguments that do not match the schema) with
 * -32602 and a missing client capability with -32021, JSON-RPC errors the SDK's registered-tool path
 * would turn into tool errors. So the tool is registered for listing (its schema carries `x-mcp-file`) and its calls are
 * served by a wrapper around the SDK's `tools/call` handler, which lets those errors through and
 * hands every other tool to the SDK.
 */
export function registerFileUploadTool(
  server: McpServer,
  principal: Principal | undefined,
  load: () => Promise<GatewayContext>,
  maxBytes: number,
): void {
  if (!principal || !hasScope(principal, SCOPES.mcpInvoke)) return;
  const args = uploadArgs(maxBytes);
  const serve = uploadHandler(principal, load, maxBytes);
  server.registerTool(
    TOOL,
    {
      title: 'Upload a file as an artifact',
      description:
        'Store a file as an artifact through the MCP File Transfer extension (draft). Small files may be sent inline; ' +
        'otherwise the host uploads to the target this tool answers with and retries the call. Executables are refused.',
      inputSchema: args,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    // Not reached: the wrapper below serves every call of this tool.
    (input, ctx) => serve(input, ctx),
  );
  // Justified cast: the accessor is `protected` on the SDK's Protocol class and has no public twin
  // (the same seam the dynamic tools use, pinned with the SDK version).
  const protocol = server.server as unknown as { _getRequestHandler(method: string): ToolsCallHandler | undefined };
  const callStatic = protocol._getRequestHandler('tools/call');
  if (!callStatic) throw new Error('the MCP SDK did not install its tool handlers');
  server.server.setRequestHandler('tools/call', async (request, ctx) => {
    if (request.params.name !== TOOL) return (await callStatic(request, ctx)) as CallToolResult;
    const parsed = args.safeParse(request.params.arguments ?? {});
    if (!parsed.success) {
      // Paths only: issue messages can echo submitted values.
      const fields = [...new Set(parsed.error.issues.map((issue) => issue.path.join('.') || '(arguments)'))];
      throw invalidParams(`Invalid arguments: ${fields.join(', ')}`);
    }
    return server.server.projectCallToolResult(await serve(parsed.data, ctx), undefined);
  });
}

function uploadHandler(principal: Principal, load: () => Promise<GatewayContext>, maxBytes: number) {
  const binding = artifactPrincipal(principal);
  return async (input: UploadArgs, ctx: ServerContext): Promise<CallToolResult> => {
    let gateway: GatewayContext;
    try {
      gateway = await load();
    } catch (error) {
      if (error instanceof GatewayUnavailableError) return toolError('gateway_unavailable', error.message);
      throw error;
    }
    const artifacts = artifactServiceOf(gateway);
    if (!artifacts) return artifactsUnavailable();
    const raw = ctx.mcpReq.requestState();
    const digest = await argsDigest(input as Record<string, unknown>);
    try {
      if (typeof raw === 'string') {
        // The retry after an upload: the state must be ours, for these arguments and this principal.
        const state = await openState(gateway, principal.subject, raw);
        if (
          !state ||
          state.argsDigest !== digest ||
          state.principal !== (await principalDigest(binding)) ||
          state.exp <= gateway.now()
        ) {
          throw invalidParams('Invalid or expired requestState');
        }
        const record = await findArtifactForPrincipal(gateway.db, binding, state.artifactId, gateway.now());
        // From here the state is ours: bytes that did not arrive or fail a check are tool errors.
        if (!record) throw new ArtifactError('artifact_not_found', 'The upload expired; call the tool again');
        if (record.uploadedAt === null) {
          throw new ArtifactError('artifact_not_uploaded', `File "${input.file.id}" was not uploaded`);
        }
        const settled = await artifacts.finalize(principal, record);
        return artifactResult(settled.artifact, { alreadyFinalized: settled.alreadyFinalized });
      }
      const { file: given } = input;
      if (!(ARTIFACT_MIME_TYPES as readonly string[]).includes(given.mimeType)) {
        throw new ArtifactError('invalid_request', `File "${given.id}" has a type this tool does not accept`);
      }
      if (given.size > maxBytes)
        throw new ArtifactError('artifact_too_large', `File "${given.id}" exceeds ${maxBytes} bytes`);
      const name = given.name ?? 'upload';
      if (!validFilename(name)) throw new ArtifactError('invalid_request', `File "${given.id}" has an invalid name`);
      const sha256 = given.digest ? base64UrlToHex(given.digest.value) : undefined;
      if (sha256 === null) throw new ArtifactError('invalid_request', `File "${given.id}" has an invalid digest`);
      // An empty file has no bytes to transfer: it is stored at once, never sent out of band.
      const empty = given.size === 0 && (given.data === undefined || given.data === '');
      if (given.data === undefined && !empty && !clientFileCapabilities(ctx).upload) {
        throw new ProtocolError(
          ProtocolErrorCode.MissingRequiredClientCapability,
          'Missing required client capability',
          {
            requiredCapabilities: { extensions: { [FILES_EXTENSION_ID]: { upload: {} } } },
          },
        );
      }
      const bytes = empty
        ? new Uint8Array(0)
        : given.data === undefined
          ? undefined
          : given.data === null
            ? null
            : decodeBase64(given.data);
      if (bytes === null || (bytes && bytes.byteLength > MAX_INLINE_BYTES)) {
        throw new ArtifactError('invalid_request', `File "${given.id}" has invalid or oversized inline data`);
      }
      const limited = await gateway.rateLimiter.checkAndConsume(rateLimitKey(principal), 'tool_call');
      if (!limited.ok) {
        await auditRateLimited(gateway.audit, principal, 'gateway.artifact.create', limited);
        return rateLimitedToolResult(limited);
      }
      const created = await artifacts.createUpload(principal, budgetScope(principal), {
        filename: name,
        mimeType: given.mimeType as ArtifactMimeType,
        size: given.size,
        sha256,
        ttlSeconds: input.ttlSeconds,
      });
      if (bytes) {
        const record = await findArtifactForPrincipal(gateway.db, binding, created.artifact.id, gateway.now());
        if (!record) throw new ArtifactError('artifact_not_found', 'No such artifact');
        await artifacts.receiveInline(principal, record, bytes);
        const uploaded = await findArtifactForPrincipal(gateway.db, binding, created.artifact.id, gateway.now());
        if (!uploaded) throw new ArtifactError('artifact_not_found', 'No such artifact');
        return artifactResult((await artifacts.finalize(principal, uploaded)).artifact);
      }
      const requestState = await sealState(gateway, principal.subject, {
        v: 2,
        tool: TOOL,
        argsDigest: digest,
        artifactId: created.artifact.id,
        principal: await principalDigest(binding),
        // Valid as long as the artifact can be: the upload's deadline, plus the finalize window an
        // upload that completes by then keeps. The row's own expiry still decides every retry.
        exp: Date.parse(created.upload.expiresAt) + FINALIZE_WINDOW_MS,
      });
      // Justified cast: an `upload_required` result is the extension's, not a `CallToolResult`;
      // the SDK passes a `resultType` other than "complete" through on tools/call.
      return {
        resultType: 'upload_required',
        content: [],
        uploads: [
          {
            fileId: given.id,
            url: created.upload.url,
            method: created.upload.method,
            headers: created.upload.headers,
            credentials: 'omit',
            expiresAt: created.upload.expiresAt,
          },
        ],
        requestState,
      } as unknown as CallToolResult;
    } catch (error) {
      if (error instanceof ProtocolError) throw error;
      if (error instanceof ArtifactError) return artifactToolError(error);
      logFailure('gateway.artifact', 'upload_failed', error);
      return toolError('internal_error', 'The gateway could not complete this call');
    }
  };
}
