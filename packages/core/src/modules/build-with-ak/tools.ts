import type { CallToolResult, McpServer, ServerContext } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { hasScope, SCOPES, type Scope } from '../../auth/scopes.js';
import type { Principal } from '../../auth/verifier.js';
import { toolEffect } from '../../policy/risk.js';
import { apiError } from './api-client.js';
import {
  analyticsQuerySchema,
  authoringDraftSchema,
  blockContentSchema,
  blocksSchema,
  mediaKindSchema,
  mediaMimeSchema,
  patchBlockSchema,
  submissionReadinessSchema,
  upsertListingDraftSchema,
} from './contracts.js';
import {
  type BuildWithAkContext,
  type DelegatedSession,
  type DelegationFailure,
  describeDelegationFailure,
  withDelegation,
} from './delegation.js';
import { BUILD_WITH_AK_TEMPLATES, instantiateTemplate, isTemplateId } from './templates.js';

/**
 * The `build_with_ak_*` tools: the names, input schemas and descriptions of the standalone Build
 * with AK MCP (bestagentkits/build-with-ak-toolkits, MIT), served by the gateway, plus the gateway's
 * own tools to add, delete and replace draft blocks. Remote tools
 * exchange the caller's token for a Build with AK API token with exactly the scope the tool needs;
 * the local ones (validate, templates) call nothing. The local-only `build_with_ak_upload_media_file`
 * reads the caller's disk and stays in the stdio package.
 */

/**
 * Largest decoded `build_with_ak_upload_media_payload` image. The MCP request body is capped at
 * 4 MiB, so the base64 form (4/3 of the bytes) plus the JSON-RPC envelope must fit under it; larger
 * files go through `build_with_ak_create_upload_intent` instead.
 */
export const MAX_PAYLOAD_BYTES = 3_000_000;
/** Longest base64 text that can decode to `MAX_PAYLOAD_BYTES`. */
export const MAX_PAYLOAD_BASE64_CHARS = Math.ceil(MAX_PAYLOAD_BYTES / 3) * 4;

/** The scope each tool needs; the authorization policy, independent of the advisory annotations. */
export const TOOL_SCOPES: Readonly<Record<string, Scope>> = {
  build_with_ak_get_analytics: SCOPES.buildWithAkRead,
  build_with_ak_list_listings: SCOPES.buildWithAkRead,
  build_with_ak_get_listing: SCOPES.buildWithAkRead,
  build_with_ak_create_listing: SCOPES.buildWithAkWrite,
  build_with_ak_update_listing: SCOPES.buildWithAkWrite,
  build_with_ak_submit_listing: SCOPES.buildWithAkWrite,
  build_with_ak_validate_listing: SCOPES.buildWithAkRead,
  build_with_ak_list_templates: SCOPES.buildWithAkRead,
  build_with_ak_apply_template: SCOPES.buildWithAkRead,
  build_with_ak_check_slug_availability: SCOPES.buildWithAkRead,
  build_with_ak_list_media_assets: SCOPES.buildWithAkRead,
  build_with_ak_get_blocks: SCOPES.buildWithAkRead,
  build_with_ak_patch_block: SCOPES.buildWithAkWrite,
  build_with_ak_reorder_blocks: SCOPES.buildWithAkWrite,
  build_with_ak_add_block: SCOPES.buildWithAkWrite,
  build_with_ak_delete_block: SCOPES.buildWithAkWrite,
  build_with_ak_replace_blocks: SCOPES.buildWithAkWrite,
  build_with_ak_create_upload_intent: SCOPES.buildWithAkWrite,
  build_with_ak_finalize_media: SCOPES.buildWithAkWrite,
  build_with_ak_upload_media_payload: SCOPES.buildWithAkWrite,
};

const listingIdSchema = z
  .string()
  .uuid()
  .optional()
  .describe('Owned listing UUID from build_with_ak_list_listings. Omitted targets your oldest active listing.');
const listingSelectorSchema = z.object({ listingId: listingIdSchema });
const updateListingInputSchema = upsertListingDraftSchema.extend({ listingId: listingIdSchema });
const listListingsInputSchema = z.object({
  limit: z.number().int().min(1).max(100).optional().describe('Page size, 1-100 (server default 20).'),
  offset: z.number().int().min(0).optional().describe('Rows to skip (default 0).'),
});
const submitListingInputSchema = z.object({
  listingId: z.string().uuid(),
  expectedDraftRevisionId: z.string().uuid().optional(),
});
const validateListingInputSchema = z.object({ draft: z.record(z.string(), z.unknown()) });
const applyTemplateInputSchema = z.object({
  templateId: z.string(),
  metadata: z.object({
    name: z.string(),
    tagline: z.string(),
    category: z.string().optional(),
    websiteUrl: z.string().optional(),
  }),
});
/** A block id as the API stores it; `.` and `..` would change the request path once URL-normalized. */
const blockIdSchema = z
  .string()
  .min(1)
  .max(64)
  .refine((id) => id !== '.' && id !== '..', { message: 'blockId cannot be "." or ".."' });
const patchBlockInputSchema = z.object({ blockId: blockIdSchema, patch: patchBlockSchema, listingId: listingIdSchema });
const reorderBlocksInputSchema = z.object({ blockIds: z.array(blockIdSchema).min(1), listingId: listingIdSchema });
/** No `order`: a new block goes to the end of the draft, and `reorder_blocks` moves it. */
const addBlockInputSchema = z.object({
  content: blockContentSchema,
  id: blockIdSchema.optional().describe('A block id not yet in the draft. Omitted, one is generated.'),
  listingId: listingIdSchema,
});
const deleteBlockInputSchema = z.object({ blockId: blockIdSchema, listingId: listingIdSchema });
const replaceBlocksInputSchema = z.object({ blocks: blocksSchema, listingId: listingIdSchema });
/**
 * Media listing input: the standalone `kind` filter plus the API's paging, an additive extension
 * beyond the standalone schema. Omitting `limit` and `cursor` asks for the API's first page.
 */
const listMediaInputSchema = z.object({
  kind: mediaKindSchema.optional(),
  limit: z.number().int().min(1).max(100).optional().describe('Page size, 1-100 (server default 50).'),
  cursor: z
    .string()
    .min(1)
    .max(128)
    .optional()
    .describe('Opaque pagination.nextCursor from the previous page; omit for the first page.'),
});
const uploadIntentInputSchema = z.object({ kind: mediaKindSchema, mimeType: mediaMimeSchema });
const finalizeMediaInputSchema = z.object({ stagingKey: z.string().min(1), kind: mediaKindSchema });
const uploadPayloadInputSchema = z.object({
  filename: z.string(),
  kind: mediaKindSchema,
  mimeType: mediaMimeSchema,
  base64Content: z
    .string()
    .max(MAX_PAYLOAD_BASE64_CHARS)
    .describe(`Base64 image bytes, at most ${MAX_PAYLOAD_BYTES} bytes decoded.`),
});

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;
const LOCAL = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true } as const;

/** A successful result: the JSON as text, and as structured content when it is an object. */
function okResult(value: unknown): CallToolResult {
  const text = JSON.stringify(value ?? null);
  const structured =
    typeof value === 'object' && value !== null && !Array.isArray(value)
      ? { structuredContent: value as Record<string, unknown> }
      : {};
  return { content: [{ type: 'text', text }], ...structured };
}

/** The gateway's typed error envelope, with the API status, code and details when there are some. */
export function failureResult(failure: DelegationFailure): CallToolResult {
  const body = {
    error: { ...failure.extra, code: failure.code, message: failure.message, remediation: failure.remediation },
  };
  return { content: [{ type: 'text', text: JSON.stringify(body) }], isError: true };
}

function insufficientScope(scope: Scope): CallToolResult {
  return failureResult({
    code: 'insufficient_scope',
    message: `This operation requires the ${scope} scope`,
    remediation: `Sign in again and approve the ${scope} scope.`,
    extra: { scope },
  });
}

/** Decode standard base64 to bytes, or null when it is not base64. */
function decodeBase64(value: string): Uint8Array | null {
  try {
    const binary = atob(value.replace(/\s+/g, ''));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The three-step upload: intent, PUT the bytes to the presigned URL, finalize. */
async function uploadPayload(session: DelegatedSession, input: z.infer<typeof uploadPayloadInputSchema>) {
  const bytes = decodeBase64(input.base64Content);
  if (!bytes) throw apiError('invalid_arguments', 'base64Content is not valid base64');
  // Defensive only: the schema's `maxLength` (MAX_PAYLOAD_BASE64_CHARS) refuses longer base64 text
  // first, as an MCP input validation error without a `legacyCode`, and text within it never
  // decodes past MAX_PAYLOAD_BYTES. A client never sees this `PAYLOAD_TOO_LARGE`; it guards the limit
  // should the schema and the constant ever drift apart.
  if (bytes.byteLength > MAX_PAYLOAD_BYTES)
    throw apiError('too_large', `Payload exceeds ${MAX_PAYLOAD_BYTES} bytes.`, { legacyCode: 'PAYLOAD_TOO_LARGE' });
  const intent = await session.call({
    method: 'POST',
    path: '/media/upload-intent',
    body: { kind: input.kind, mimeType: input.mimeType },
  });
  if (
    !isObject(intent) ||
    typeof intent.presignedUrl !== 'string' ||
    typeof intent.stagingKey !== 'string' ||
    typeof intent.maxByteSize !== 'number'
  ) {
    throw apiError('protocol_error', 'Build with AK returned an unusable upload intent');
  }
  if (bytes.byteLength > intent.maxByteSize) {
    throw apiError(
      'too_large',
      `File size (${bytes.byteLength} bytes) exceeds maximum allowed size (${intent.maxByteSize} bytes) for ${input.kind}.`,
      { legacyCode: 'FILE_TOO_LARGE' },
    );
  }
  await session.upload(intent.presignedUrl, bytes, input.mimeType);
  const finalized = await session.call({
    method: 'POST',
    path: '/media/finalize',
    body: { stagingKey: intent.stagingKey, kind: input.kind },
  });
  if (!isObject(finalized)) throw apiError('protocol_error', 'Build with AK returned an unusable finalize response');
  return {
    assetId: finalized.assetId,
    assetUrl: finalized.assetUrl,
    mime: finalized.mime,
    width: finalized.width,
    height: finalized.height,
  };
}

type Annotations = typeof READ | typeof LOCAL | typeof WRITE | Record<string, boolean>;

interface ToolSpec<S extends z.ZodObject> {
  name: string;
  title: string;
  description: string;
  inputSchema: S;
  annotations: Annotations;
  /** A local tool computes its result; a remote one runs inside a delegated session. */
  local?: (input: z.infer<S>) => CallToolResult;
  remote?: (session: DelegatedSession, input: z.infer<S>) => Promise<unknown>;
}

const tool = <S extends z.ZodObject>(spec: ToolSpec<S>) => spec;

const TOOLS = [
  tool({
    name: 'build_with_ak_get_analytics',
    title: 'Get Product Page Analytics',
    description:
      'Read owner-only first-party analytics: totals and zero-filled daily view/click counts in UTC (default last 30 days, maximum 366). Optional listingId selects a historical owned listing. Views deduplicate IP + user agent per day; clicks count redirect requests. Referral conversions are null: tracking is not instrumented. Report unavailable; do not infer conversions, conversion rates, or external product sales.',
    inputSchema: analyticsQuerySchema,
    annotations: READ,
    remote: (session, input) => session.call({ method: 'GET', path: '/listing/analytics', query: { ...input } }),
  }),
  tool({
    name: 'build_with_ak_list_listings',
    title: 'List My Listings',
    description:
      'List your active listings (oldest first) with the listing quota: an AgentKit customer gets 1 free listing, each Publisher purchase adds 1, admins are unlimited. Use a returned id as listingId on the other tools.',
    inputSchema: listListingsInputSchema,
    annotations: READ,
    remote: (session, input) =>
      session.call({ method: 'GET', path: '/listings', query: { limit: input.limit, offset: input.offset } }),
  }),
  tool({
    name: 'build_with_ak_get_listing',
    title: 'Get Listing',
    description:
      'Read a remote listing and its current draft revision metadata. Pass listingId to pick one of several listings.',
    inputSchema: listingSelectorSchema,
    annotations: READ,
    remote: (session, input) =>
      session.call({ method: 'GET', path: '/listing', query: { listingId: input.listingId } }),
  }),
  tool({
    name: 'build_with_ak_create_listing',
    title: 'Create Listing',
    description:
      'Create another listing via POST /listing with a full draft (same shape as update_listing, without listingId or expectedDraftRevisionId). Fails with LISTING_QUOTA_EXCEEDED when no slot is free; the error carries quota and purchaseUrl for an extra submission.',
    inputSchema: upsertListingDraftSchema,
    annotations: WRITE,
    remote: (session, input) => session.call({ method: 'POST', path: '/listing', body: input }),
  }),
  tool({
    name: 'build_with_ak_update_listing',
    title: 'Update Listing (CAS)',
    description:
      'Atomic full-draft save via PUT /listing, including Activities and Pulse blocks. Pass listingId to target one of several listings and expectedDraftRevisionId for CAS protection. Activities contain real dated product updates. Pulse accepts only type and title; monitoring is server-managed after publication.',
    inputSchema: updateListingInputSchema,
    annotations: { ...WRITE, idempotentHint: true },
    remote: (session, { listingId, ...draft }) =>
      session.call({ method: 'PUT', path: '/listing', query: { listingId }, body: draft }),
  }),
  tool({
    name: 'build_with_ak_submit_listing',
    title: 'Submit Listing (Frozen)',
    description: 'Frozen submission via POST /submit with { listingId, expectedDraftRevisionId? }.',
    inputSchema: submitListingInputSchema,
    // Submitting freezes a revision for moderation: hosts should confirm it with the user first.
    annotations: { ...WRITE, destructiveHint: true },
    remote: (session, input) => {
      const body: Record<string, string> = { listingId: input.listingId };
      if (input.expectedDraftRevisionId !== undefined) body.expectedDraftRevisionId = input.expectedDraftRevisionId;
      return session.call({ method: 'POST', path: '/listing/submit', body });
    },
  }),
  tool({
    name: 'build_with_ak_validate_listing',
    title: 'Validate Listing',
    description: 'Validate a draft locally. Returns { isDraftValid, isSubmissionReady, errors }.',
    inputSchema: validateListingInputSchema,
    annotations: LOCAL,
    local: ({ draft }) => {
      const draftResult = authoringDraftSchema.safeParse(draft);
      const readyResult = submissionReadinessSchema.safeParse(draft);
      const issues = (scope: string, result: { success: boolean; error?: z.ZodError }) =>
        result.success || !result.error
          ? []
          : result.error.issues.map((issue) => ({
              scope,
              path: issue.path.map(String).join('.'),
              message: issue.message,
            }));
      return okResult({
        isDraftValid: draftResult.success,
        isSubmissionReady: readyResult.success,
        errors: [...issues('draft', draftResult), ...issues('readiness', readyResult)],
      });
    },
  }),
  tool({
    name: 'build_with_ak_list_templates',
    title: 'List Templates',
    description: 'Return all 5 curated layout template blueprints.',
    inputSchema: z.object({}),
    annotations: LOCAL,
    local: () => okResult(BUILD_WITH_AK_TEMPLATES),
  }),
  tool({
    name: 'build_with_ak_apply_template',
    title: 'Apply Template',
    description: 'Instantiate a template into schema-valid blocks with fresh unique IDs.',
    inputSchema: applyTemplateInputSchema,
    annotations: { ...LOCAL, idempotentHint: false },
    local: ({ templateId, metadata }) => {
      if (!isTemplateId(templateId)) {
        return failureResult({
          code: 'invalid_arguments',
          message: `Unknown template "${templateId}".`,
          remediation: 'List the templates with build_with_ak_list_templates.',
          extra: { legacyCode: 'UNKNOWN_TEMPLATE' },
        });
      }
      return okResult({ blocks: instantiateTemplate(templateId, metadata) });
    },
  }),
  tool({
    name: 'build_with_ak_check_slug_availability',
    title: 'Check Slug Availability',
    description: 'Real-time slug availability with suggestions (requires target contract capability).',
    inputSchema: z.object({ slug: z.string() }),
    annotations: READ,
    remote: (session, { slug }) => session.call({ method: 'GET', path: '/slug-availability', query: { slug } }),
  }),
  tool({
    name: 'build_with_ak_list_media_assets',
    title: 'List Media Assets',
    description:
      "Query the customer's finalized asset library (requires target contract capability). Returns { assets, pagination: { hasMore, nextCursor } }. Optional limit and cursor page through it: while pagination.hasMore is true, pass pagination.nextCursor as cursor for the next page.",
    inputSchema: listMediaInputSchema,
    annotations: READ,
    remote: (session, { kind, limit, cursor }) =>
      session.call({ method: 'GET', path: '/media', query: { kind, limit, cursor } }),
  }),
  tool({
    name: 'build_with_ak_get_blocks',
    title: 'Get Blocks',
    description: 'Read the current draft blocks. Pass listingId to pick one of several listings.',
    inputSchema: listingSelectorSchema,
    annotations: READ,
    remote: (session, input) =>
      session.call({ method: 'GET', path: '/listing/blocks', query: { listingId: input.listingId } }),
  }),
  tool({
    name: 'build_with_ak_patch_block',
    title: 'Patch Block',
    description: 'Quick-edit an individual block content or order. Pass listingId to pick one of several listings.',
    inputSchema: patchBlockInputSchema,
    annotations: { ...WRITE, idempotentHint: true },
    remote: (session, { blockId, patch, listingId }) =>
      session.call({
        method: 'PATCH',
        path: `/listing/blocks/${encodeURIComponent(blockId)}`,
        query: { listingId },
        body: patch,
      }),
  }),
  tool({
    name: 'build_with_ak_reorder_blocks',
    title: 'Reorder Blocks',
    description: 'Reorder the block ID sequence. Pass listingId to pick one of several listings.',
    inputSchema: reorderBlocksInputSchema,
    annotations: { ...WRITE, idempotentHint: true },
    remote: (session, { blockIds, listingId }) =>
      session.call({ method: 'POST', path: '/listing/blocks/reorder', query: { listingId }, body: { blockIds } }),
  }),
  tool({
    name: 'build_with_ak_add_block',
    title: 'Add Block',
    description:
      'Add one block at the end of the draft; move it with build_with_ak_reorder_blocks. A draft holds at most 30 blocks. Pass listingId to pick one of several listings.',
    inputSchema: addBlockInputSchema,
    annotations: WRITE,
    remote: (session, { content, id, listingId }) =>
      session.call({ method: 'POST', path: '/listing/blocks', query: { listingId }, body: { id, content } }),
  }),
  tool({
    name: 'build_with_ak_delete_block',
    title: 'Delete Block',
    description: 'Remove one block from the draft. Pass listingId to pick one of several listings.',
    inputSchema: deleteBlockInputSchema,
    annotations: { ...WRITE, destructiveHint: true, idempotentHint: true },
    remote: (session, { blockId, listingId }) =>
      session.call({
        method: 'DELETE',
        path: `/listing/blocks/${encodeURIComponent(blockId)}`,
        query: { listingId },
      }),
  }),
  tool({
    name: 'build_with_ak_replace_blocks',
    title: 'Replace Blocks',
    description:
      'Replace every draft block with this list (at most 30); a block you leave out is removed, so read them first with build_with_ak_get_blocks. Pass listingId to pick one of several listings.',
    inputSchema: replaceBlocksInputSchema,
    annotations: { ...WRITE, destructiveHint: true, idempotentHint: true },
    remote: (session, { blocks, listingId }) =>
      session.call({ method: 'PUT', path: '/listing/blocks', query: { listingId }, body: { blocks } }),
  }),
  tool({
    name: 'build_with_ak_create_upload_intent',
    title: 'Create Media Upload Intent',
    description:
      'Step 1 of a direct upload for files you can PUT yourself (e.g. with curl), avoiding base64 in the tool call. Returns a short-lived presignedUrl and stagingKey. Then PUT the raw bytes to presignedUrl with the same Content-Type and NO auth header, and call build_with_ak_finalize_media. The presignedUrl is a temporary credential: do not log or share it.',
    inputSchema: uploadIntentInputSchema,
    annotations: WRITE,
    remote: async (session, { kind, mimeType }) => {
      const intent = await session.call({ method: 'POST', path: '/media/upload-intent', body: { kind, mimeType } });
      if (!isObject(intent)) throw apiError('protocol_error', 'Build with AK returned an unusable upload intent');
      return { ...intent, method: 'PUT', headers: { 'Content-Type': mimeType }, next: 'build_with_ak_finalize_media' };
    },
  }),
  tool({
    name: 'build_with_ak_finalize_media',
    title: 'Finalize Media Upload',
    description:
      'Step 2 of a direct upload: after the PUT to presignedUrl succeeds, finalize the staged object into an owned asset. Returns assetId for logoAssetId, coverAssetId or gallery blocks.',
    inputSchema: finalizeMediaInputSchema,
    annotations: WRITE,
    remote: (session, { stagingKey, kind }) =>
      session.call({ method: 'POST', path: '/media/finalize', body: { stagingKey, kind } }),
  }),
  tool({
    name: 'build_with_ak_upload_media_payload',
    title: 'Upload Media (Payload)',
    description: `Upload a small base64 image (at most ${MAX_PAYLOAD_BYTES} bytes decoded) via the 3-step pipeline. For a larger file, use build_with_ak_create_upload_intent and PUT the bytes directly.`,
    inputSchema: uploadPayloadInputSchema,
    annotations: WRITE,
    remote: uploadPayload,
  }),
];

/** Every tool name this module serves, in registration order. */
export const TOOL_NAMES: readonly string[] = TOOLS.map((spec) => spec.name);

/**
 * Register the tools a principal holds the scope for. A tool the token lacks the scope for is not
 * listed; calling it anyway answers the HTTP scope challenge before dispatch (see the module's
 * `scopeChallenge`), so a host can ask the user to approve the scope; the handler checks again.
 */
export function registerBuildWithAkTools(
  server: McpServer,
  principal: Principal,
  load: () => BuildWithAkContext,
): void {
  for (const spec of TOOLS as ToolSpec<z.ZodObject>[]) {
    const scope = TOOL_SCOPES[spec.name];
    // Listed only to a caller holding the tool's scope, like the gateway's tools, so the capability
    // registry records the scope each tool needs. Calling an unlisted one still answers the HTTP scope
    // challenge before dispatch; a tool without a scope is never listed.
    if (!scope || !hasScope(principal, scope)) continue;
    server.registerTool(
      spec.name,
      {
        title: spec.title,
        description: spec.description,
        inputSchema: spec.inputSchema,
        annotations: spec.annotations,
      },
      async (input: Record<string, unknown>, request: ServerContext): Promise<CallToolResult> => {
        if (!hasScope(principal, scope)) return insufficientScope(scope);
        if (spec.local) return spec.local(input);
        const remote = spec.remote;
        if (!remote) throw new Error(`build_with_ak tool ${spec.name} has no handler`);
        try {
          const value = await withDelegation(
            load(),
            principal,
            request,
            {
              action: 'build_with_ak.tool.call',
              target: spec.name,
              detail: { effect: toolEffect(spec.annotations) },
            },
            scope,
            (session) => remote(session, input),
          );
          return okResult(value);
        } catch (error) {
          return failureResult(describeDelegationFailure(error));
        }
      },
    );
  }
}
