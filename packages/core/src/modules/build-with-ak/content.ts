import type { GetPromptResult, Prompt, ReadResourceResult, Resource } from '@modelcontextprotocol/server';
import { hasScope, SCOPES, type Scope } from '../../auth/scopes.js';
import type { Principal } from '../../auth/verifier.js';
import { gatewayError, insufficientScope, promptNotFound, resourceNotFound } from '../gateway/content-errors.js';
import type { DynamicContentSource, ScopeChallenge, ScopeChallengeContext } from '../module.js';
import {
  ALLOWED_IMAGE_MIME,
  BLOCK_TYPES,
  CATEGORIES,
  MAX_SCREENSHOTS,
  MEDIA_LIMITS,
  SLUG_MAX_LENGTH,
  SLUG_MIN_LENGTH,
  SLUG_REGEX,
  TAGLINE_MAX_LENGTH,
} from './contracts.js';
import {
  type BuildWithAkContext,
  type DelegatedSession,
  describeDelegationFailure,
  withDelegation,
} from './delegation.js';
import { BUILD_WITH_AK_TEMPLATES } from './templates.js';
import { TOOL_SCOPES } from './tools.js';

/**
 * The standalone Build with AK MCP's remote resources (same `build-with-ak://` URIs) and prompts
 * (same names and arguments), served next to the tools. Lists are shown to a caller holding
 * `build-with-ak:read`; reading a resource or getting a prompt needs it too. The local-only
 * `build-with-ak://workspace/draft` resource reads the caller's disk and stays in the stdio package.
 *
 * Resource and prompt text adapted from bestagentkits/build-with-ak-toolkits (commit 53c1d241,
 * `src/mcp/resources.ts`, `src/mcp/prompts.ts`). Copyright (c) 2026 AgentKit (agentkit.best), MIT
 * License: see ./LICENSE-MIT.
 */

export const URI_PREFIX = 'build-with-ak://';
const READ: Scope = SCOPES.buildWithAkRead;

interface ResourceSpec extends Resource {
  /** Static JSON, or a delegated API read. */
  load:
    | { kind: 'static'; value: () => unknown }
    | { kind: 'remote'; read: (session: DelegatedSession) => Promise<unknown> };
}

const RESOURCES: readonly ResourceSpec[] = [
  {
    uri: 'build-with-ak://remote/analytics',
    name: 'remote-analytics',
    title: 'Product Page Analytics',
    description:
      'Authenticated active listing analytics for the last 30 UTC days. Use build_with_ak_get_analytics for other dates or an owned listing UUID.',
    mimeType: 'application/json',
    load: { kind: 'remote', read: (session) => session.call({ method: 'GET', path: '/listing/analytics' }) },
  },
  {
    uri: 'build-with-ak://schemas/listing',
    name: 'listing-schema',
    title: 'Listing Metadata Schema',
    description: 'Field rules for listing metadata (name, slug, tagline, category, URLs, media).',
    mimeType: 'application/json',
    load: {
      kind: 'static',
      value: () => ({
        categories: CATEGORIES,
        slug: { pattern: SLUG_REGEX.source, minLength: SLUG_MIN_LENGTH, maxLength: SLUG_MAX_LENGTH },
        taglineMaxLength: TAGLINE_MAX_LENGTH,
        requiredHttps: ['websiteUrl', 'demoUrl', 'githubUrl', 'twitterUrl'],
        logoAssetId: 'required (finalized asset UUID)',
      }),
    },
  },
  {
    uri: 'build-with-ak://schemas/blocks',
    name: 'blocks-schema',
    title: 'Block Layout Schema',
    description: 'The 12 supported block types, including Activities, Pulse and video, with media/text constraints.',
    mimeType: 'application/json',
    load: {
      kind: 'static',
      value: () => ({
        blockTypes: BLOCK_TYPES,
        columnsVariants: ['two', 'three', 'bento'],
        maxScreenshots: MAX_SCREENSHOTS,
        mediaFields: 'require finalized asset UUID (never raw URLs)',
        allowedImageMime: ALLOWED_IMAGE_MIME,
        mediaLimits: MEDIA_LIMITS,
        activities: {
          title: { default: 'Activities', maxLength: 120 },
          items: {
            default: [],
            maxItems: 50,
            required: ['title', 'description', 'date'],
            titleMaxLength: 120,
            descriptionMaxLength: 2000,
            date: 'valid YYYY-MM-DD calendar date',
            url: 'optional public HTTPS URL, no credentials/private IP/internal host, max 2000 characters',
          },
          order: 'Rendered newest date first. Only include real product updates.',
        },
        pulse: {
          title: { default: 'Pulse', maxLength: 120 },
          target: 'Published listing websiteUrl',
          monitoring:
            'Server-managed after publication; no client-provided target or history. Local preview has no samples.',
        },
        video: { url: 'YouTube URL, max 500 characters', titleMaxLength: 120, captionMaxLength: 400 },
      }),
    },
  },
  {
    uri: 'build-with-ak://templates/catalog',
    name: 'templates-catalog',
    title: 'Template Catalog',
    description: 'The 5 curated layout template blueprints.',
    mimeType: 'application/json',
    load: { kind: 'static', value: () => BUILD_WITH_AK_TEMPLATES },
  },
  {
    uri: 'build-with-ak://remote/listing',
    name: 'remote-listing',
    title: 'Remote Listing Snapshot',
    description: 'The authenticated remote listing and current draft revision.',
    mimeType: 'application/json',
    load: { kind: 'remote', read: (session) => session.call({ method: 'GET', path: '/listing' }) },
  },
];

interface PromptSpec extends Prompt {
  arguments: { name: string; description: string; required: boolean }[];
  build: (args: Record<string, string | undefined>) => string;
}

const PROMPTS: readonly PromptSpec[] = [
  {
    name: 'review_product_analytics',
    title: 'Review Product Analytics',
    description: 'Retrieve and explain owner product page analytics using first-party evidence.',
    arguments: [
      { name: 'listingId', description: 'Optional owned listing UUID', required: false },
      { name: 'from', description: 'Inclusive UTC start date, YYYY-MM-DD', required: false },
      { name: 'to', description: 'Inclusive UTC end date, YYYY-MM-DD', required: false },
    ],
    build: (args) =>
      `Call build_with_ak_get_analytics with ${JSON.stringify({ listingId: args.listingId, from: args.from, to: args.to })}. ` +
      'Report the returned listing, UTC period, source, generatedAt, totals, and daily trends. The default is 30 days; the maximum is 366 days. ' +
      'Views are deduplicated per IP + user agent per day, not unique people across the period. Outbound clicks are redirect requests, not unique visitors. ' +
      "Referral conversions are null in totals and every daily row because conversion tracking is not instrumented. Report unavailable, never zero; do not infer conversions or conversion rates. These metrics are not sales on the product owner's external website. " +
      'Never invent missing data or claim external revenue. Report auth, ownership, date-range, and rate-limit failures clearly.',
  },
  {
    name: 'draft_product_showcase',
    title: 'Draft Product Showcase',
    description: 'Interview the developer and seed a template into a build-with-ak draft.',
    arguments: [
      { name: 'productName', description: 'The product name', required: false },
      { name: 'repoPath', description: 'Local repository path to inspect for evidence', required: false },
    ],
    build: (args) =>
      `You are drafting a "Build with AK" product showcase${args.productName ? ` for "${args.productName}"` : ''}.\n` +
      `${args.repoPath ? `Inspect the repository at ${args.repoPath}: read README, package manifests, git tags, and screenshot assets.\n` : ''}` +
      '1. Extract real product evidence — never invent testimonials, metrics, or unfinalized asset URLs.\n' +
      '2. Call build_with_ak_list_templates and choose the best-fitting layout.\n' +
      '3. Call build_with_ak_apply_template with real name/tagline seeded from evidence.\n' +
      '4. Call build_with_ak_validate_listing and resolve any draft errors before proceeding.',
  },
  {
    name: 'curate_layout_blocks',
    title: 'Curate Layout Blocks',
    description: 'Optimize the block sequence and verify quantitative claim evidence.',
    arguments: [],
    build: () =>
      'Review the current draft blocks (build_with_ak_get_blocks). Improve the narrative order for conversion, ' +
      'ensure every quantitative or superlative claim carries claimEvidence, and confirm each maker_quote has a real ' +
      'attribution and quoteSource. Activities must describe real dated updates with optional public HTTPS links. ' +
      'Pulse has only type and title; the server monitors the published website, and local preview has no samples. ' +
      'Read build-with-ak://schemas/blocks for limits. Use build_with_ak_patch_block and build_with_ak_reorder_blocks. Do not fabricate data.',
  },
  {
    name: 'prepare_submission',
    title: 'Prepare Submission',
    description: 'Validate readiness, resolve media UUIDs, and request explicit submission approval.',
    arguments: [],
    build: () =>
      'Prepare the draft for submission:\n' +
      '1. Call build_with_ak_validate_listing; ensure isSubmissionReady is true.\n' +
      '2. Confirm all media fields reference finalized asset UUIDs (upload any local files first).\n' +
      '3. Push the draft (build_with_ak_update_listing) with the current expectedDraftRevisionId.\n' +
      '4. STOP and request explicit developer approval before calling build_with_ak_submit_listing — submission is frozen and moderated.',
  },
];

const PROMPT_NAMES: ReadonlySet<string> = new Set(PROMPTS.map((prompt) => prompt.name));

const str = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);

/** The scope one request served by this module needs, or null when the module does not serve it. */
export function requestScope(method: string, params: Record<string, unknown> | undefined): Scope | null {
  switch (method) {
    case 'tools/call': {
      const name = str(params?.name);
      return name !== undefined && Object.hasOwn(TOOL_SCOPES, name) ? (TOOL_SCOPES[name] ?? null) : null;
    }
    case 'resources/read':
      return str(params?.uri)?.startsWith(URI_PREFIX) ? READ : null;
    case 'prompts/get':
      return PROMPT_NAMES.has(str(params?.name) ?? '') ? READ : null;
    case 'completion/complete': {
      const ref = params?.ref as Record<string, unknown> | undefined;
      return ref?.type === 'ref/prompt' && PROMPT_NAMES.has(str(ref.name) ?? '') ? READ : null;
    }
    default:
      return null;
  }
}

/**
 * The HTTP scope challenge for a Build with AK request whose token lacks the scope it needs, so the
 * host can ask the user to approve it (incremental consent). None for anonymous callers.
 */
export function buildWithAkScopeChallenge(context: ScopeChallengeContext): ScopeChallenge | undefined {
  const { authInfo, request } = context;
  if (!authInfo) return undefined;
  const scope = requestScope(request.method, request.params);
  if (!scope || authInfo.scopes.includes(scope)) return undefined;
  return { scopes: [scope], errorDescription: `This operation requires the ${scope} scope` };
}

function requireRead(principal: Principal | undefined, notFound: () => Error): Principal {
  if (!principal) throw notFound();
  if (!hasScope(principal, READ)) throw insufficientScope([READ]);
  return principal;
}

const entry = ({ load: _load, ...resource }: ResourceSpec): Resource => resource;
const promptEntry = ({ build: _build, ...prompt }: PromptSpec): Prompt => prompt;

/** The module's resources, prompts and completions for one request. */
export function buildWithAkContentSource(
  principal: Principal | undefined,
  load: () => BuildWithAkContext,
): DynamicContentSource {
  const reads = hasScope(principal, READ);
  return {
    async listResources() {
      return { resources: reads ? RESOURCES.map(entry) : [] };
    },
    async listResourceTemplates() {
      return { resourceTemplates: [] };
    },
    async readResource(uri, request): Promise<ReadResourceResult | undefined> {
      if (!uri.startsWith(URI_PREFIX)) return undefined;
      const spec = RESOURCES.find((resource) => resource.uri === uri);
      const caller = requireRead(principal, () => resourceNotFound(uri));
      if (!spec) throw resourceNotFound(uri);
      let value: unknown;
      if (spec.load.kind === 'static') {
        value = spec.load.value();
      } else {
        const read = spec.load.read;
        try {
          value = await withDelegation(
            load(),
            caller,
            request,
            { action: 'build_with_ak.resource.read', target: uri, detail: { effect: 'read' } },
            READ,
            read,
          );
        } catch (error) {
          const failure = describeDelegationFailure(error);
          const extra = Object.fromEntries(
            Object.entries(failure.extra).filter(
              (pair): pair is [string, string | number | boolean] =>
                typeof pair[1] === 'string' || typeof pair[1] === 'number' || typeof pair[1] === 'boolean',
            ),
          );
          throw gatewayError(failure.code, failure.message, failure.remediation, extra);
        }
      }
      return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(value ?? null, null, 2) }] };
    },
    async listPrompts() {
      return { prompts: reads ? PROMPTS.map(promptEntry) : [] };
    },
    async getPrompt(name, args): Promise<GetPromptResult | undefined> {
      if (!PROMPT_NAMES.has(name)) return undefined;
      requireRead(principal, () => promptNotFound(name));
      const spec = PROMPTS.find((prompt) => prompt.name === name);
      if (!spec) throw promptNotFound(name);
      const known = new Set(spec.arguments.map((argument) => argument.name));
      const values: Record<string, string | undefined> = {};
      for (const [key, value] of Object.entries(args ?? {})) if (known.has(key)) values[key] = value;
      return {
        description: spec.description,
        messages: [{ role: 'user', content: { type: 'text', text: spec.build(values) } }],
      };
    },
    async complete(params) {
      const { ref } = params;
      if (ref.type !== 'ref/prompt' || !PROMPT_NAMES.has(ref.name)) return undefined;
      requireRead(principal, () => promptNotFound(ref.name));
      // Arguments are free text or the caller's own ids; nothing is completed without an API call.
      return { completion: { values: [], total: 0, hasMore: false } };
    },
  };
}
