/**
 * Build with AK authoring contracts: the input schemas of the `build_with_ak_*` tools and the local
 * draft validation, kept identical to the standalone Build with AK MCP so existing clients keep
 * working. The Build with AK API stays authoritative for every rule; these schemas only shape tool
 * input and the local `build_with_ak_validate_listing` check.
 *
 * Adapted from bestagentkits/build-with-ak-toolkits (commit 53c1d241, `src/contracts/`), ported to
 * Zod 4 without changing the accepted shapes. Copyright (c) 2026 AgentKit (agentkit.best), MIT
 * License: see ./LICENSE-MIT.
 */
import * as z from 'zod/v4';
import { classifyIp } from '../../net/ip.js';

// ─── Constants ────────────────────────────────────────────────────────────────

export const CATEGORIES = [
  'developer_tools',
  'ai_agents',
  'saas',
  'productivity',
  'ecommerce',
  'marketing_sales',
  'education',
  'other',
] as const;

export const BLOCK_TYPES = [
  'hero_banner',
  'columns',
  'agentkit_story',
  'tech_stack',
  'screenshot_gallery',
  'image_full',
  'carousel_gallery',
  'maker_quote',
  'outbound_cta',
  'video',
  'activities',
  'pulse',
] as const;

// biome-ignore format: keep the reserved slug list compact, as in the source contract.
const RESERVED_DIRECTORY_SLUGS: ReadonlySet<string> = new Set([
  'admin', 'api', 'auth', 'login', 'logout', 'register', 'signin', 'signup',
  'account', 'dashboard', 'settings', 'billing', 'checkout',
  'new', 'edit', 'submit', 'create', 'preview', 'category', 'search', 'filter',
  'featured', 'promoted', 'sponsor', 'promo', 'all', 'top', 'popular', 'latest',
  'sitemap', 'rss', 'feed', 'blog', 'docs', 'pricing', 'changelog', 'leaderboard',
  'terms', 'privacy', 'assets', 'static', 'images', 'media', 'cdn',
  'instructions', 'guide', 'guides', 'tutorial', 'tutorials', 'help',
]);

export const SLUG_REGEX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const SLUG_MIN_LENGTH = 3;
export const SLUG_MAX_LENGTH = 64;
export const TAGLINE_MAX_LENGTH = 160;
export const MEDIA_LIMITS = { logo: 2 * 1024 * 1024, cover: 5 * 1024 * 1024, screenshot: 5 * 1024 * 1024 } as const;
export const ALLOWED_IMAGE_MIME = ['image/png', 'image/jpeg', 'image/webp'] as const;
export const MAX_SCREENSHOTS = 5;

const categoryEnum = z.enum(CATEGORIES);

// ─── Blocks ───────────────────────────────────────────────────────────────────

/** Media in blocks references a finalized asset by id, never a raw URL. */
const assetId = z.string().uuid();

/** Markup and script vectors are refused in every text field. */
const UNSAFE = /<\s*\/?\s*(script|iframe|object|embed|style|form|svg)\b|javascript:|data:text\/html|on\w+\s*=/i;
const safeText = (max: number) =>
  z
    .string()
    .max(max)
    .refine((s) => !UNSAFE.test(s), { message: 'Content contains disallowed markup' });

/** Activities are links, never fetch targets: a public HTTPS URL without credentials. */
export function isActivityHttpsUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password) return false;
    const host = url.hostname
      .replace(/^\[|\]$/g, '')
      .replace(/\.$/, '')
      .toLowerCase();
    const literal = classifyIp(host);
    if (literal !== null) return literal === 'public';
    return host.includes('.') && !/(^|\.)(localhost|local|internal|test|invalid)$/.test(host);
  } catch {
    return false;
  }
}

export function parseYouTubeVideoId(url: string): string | null {
  if (!url || typeof url !== 'string') return null;
  const match =
    /(?:^|\/\/)(?:www\.|m\.)?(?:youtube\.com\/(?:watch\?v=|embed\/|shorts\/)|youtu\.be\/)([a-zA-Z0-9_-]{11})(?:[?&/]|$)/i.exec(
      url.trim(),
    );
  return match?.[1] ?? null;
}

const claimEvidence = z.object({ kind: z.enum(['url', 'note']), value: safeText(500) }).optional();

const heroBanner = z.object({
  type: z.literal('hero_banner'),
  title: safeText(120),
  tagline: safeText(200),
  badges: z.array(safeText(40)).max(5).default([]),
});

const columns = z.object({
  type: z.literal('columns'),
  variant: z.enum(['two', 'three', 'bento']),
  items: z
    .array(z.object({ heading: safeText(120), body: safeText(600), claimEvidence }))
    .min(1)
    .max(6),
});

const agentkitStory = z.object({
  type: z.literal('agentkit_story'),
  body: safeText(5000),
  usedKits: z
    .array(z.enum(['engineer', 'marketing', 'combo', 'app']))
    .max(4)
    .default([]),
  claimEvidence,
});

const techStack = z.object({ type: z.literal('tech_stack'), tags: z.array(safeText(40)).max(20).default([]) });

const screenshotGallery = z.object({
  type: z.literal('screenshot_gallery'),
  images: z.array(z.object({ assetId, alt: safeText(200) })).max(MAX_SCREENSHOTS),
});

const imageFull = z.object({
  type: z.literal('image_full'),
  assetId,
  alt: safeText(200),
  caption: safeText(400).optional(),
});

const carouselGallery = z.object({
  type: z.literal('carousel_gallery'),
  images: z
    .array(z.object({ assetId, alt: safeText(200), caption: safeText(400).optional() }))
    .min(1, 'Carousel must contain at least 1 image')
    .max(MAX_SCREENSHOTS),
});

const makerQuote = z.object({
  type: z.literal('maker_quote'),
  quote: safeText(600),
  attribution: safeText(120),
  quoteSource: safeText(300),
});

const outboundCta = z.object({ type: z.literal('outbound_cta'), label: safeText(60), note: safeText(200).optional() });

const videoBlock = z.object({
  type: z.literal('video'),
  url: z
    .string()
    .max(500)
    .refine((u) => parseYouTubeVideoId(u) !== null, {
      message: 'Must be a valid YouTube video URL (e.g. https://www.youtube.com/watch?v=... or https://youtu.be/...)',
    }),
  title: safeText(120).optional(),
  caption: safeText(400).optional(),
});

const activities = z.object({
  type: z.literal('activities'),
  title: safeText(120).default('Activities'),
  items: z
    .array(
      z.object({
        title: safeText(120),
        description: safeText(2000),
        date: z.iso.date('Use a valid date in YYYY-MM-DD format'),
        url: z.string().max(2000).refine(isActivityHttpsUrl, 'Use a public HTTPS URL without credentials').optional(),
      }),
    )
    .max(50)
    .default([]),
});

const pulse = z.object({ type: z.literal('pulse'), title: safeText(120).default('Pulse') });

export const blockContentSchema = z.discriminatedUnion('type', [
  heroBanner,
  columns,
  agentkitStory,
  techStack,
  screenshotGallery,
  imageFull,
  carouselGallery,
  makerQuote,
  outboundCta,
  videoBlock,
  activities,
  pulse,
]);

export const blockSchema = z.object({
  id: z.string().min(1).max(64),
  order: z.number().int().min(0),
  content: blockContentSchema,
});

export type BuildWithAkBlock = z.infer<typeof blockSchema>;

export const blocksSchema = z
  .array(blockSchema)
  .max(30)
  .superRefine((blocks, ctx) => {
    const seen = new Set<string>();
    for (const [i, block] of blocks.entries()) {
      if (seen.has(block.id)) {
        ctx.addIssue({ code: 'custom', message: `Duplicate block ID: "${block.id}"`, path: [i, 'id'] });
      }
      seen.add(block.id);
    }
  });

export const patchBlockSchema = z.object({
  order: z.number().int().min(0).optional(),
  content: blockContentSchema.optional(),
});

// ─── Listings ─────────────────────────────────────────────────────────────────

export const slugSchema = z
  .string()
  .min(SLUG_MIN_LENGTH, `Slug must be at least ${SLUG_MIN_LENGTH} characters`)
  .max(SLUG_MAX_LENGTH, `Slug cannot exceed ${SLUG_MAX_LENGTH} characters`)
  .regex(SLUG_REGEX, 'Slug must contain only lowercase letters, numbers, and hyphens (e.g. my-saas-tool)')
  .refine((s) => !RESERVED_DIRECTORY_SLUGS.has(s), { message: 'This slug is reserved for system routes' });

const safeHttpsUrl = z
  .string()
  .url('Invalid URL format')
  .refine((u) => u.startsWith('https://'), 'Only https:// URLs are permitted');
const optionalHttpsUrl = safeHttpsUrl.optional().or(z.literal(''));

/** The full draft PUT /listing and POST /listing accept. */
export const upsertListingDraftSchema = z.object({
  name: z.string().trim().min(1, 'Product name is required').max(64, 'Product name cannot exceed 64 characters'),
  slug: slugSchema,
  tagline: z
    .string()
    .trim()
    .max(TAGLINE_MAX_LENGTH, `Tagline cannot exceed ${TAGLINE_MAX_LENGTH} characters`)
    .default(''),
  category: categoryEnum.default('developer_tools'),
  description: z.string().trim().max(5000, 'Description cannot exceed 5000 characters').optional().or(z.literal('')),
  websiteUrl: optionalHttpsUrl,
  demoUrl: optionalHttpsUrl,
  githubUrl: optionalHttpsUrl,
  twitterUrl: optionalHttpsUrl,
  logoAssetId: z.string().uuid().optional().or(z.literal('')),
  coverAssetId: z.string().uuid().optional().or(z.literal('')),
  blocks: blocksSchema.default([]),
  expectedDraftRevisionId: z.string().uuid().optional(),
});

/** Permissive local drafting shape: empty and partial values allowed. */
export const authoringDraftSchema = z.object({
  name: z.string().trim().default(''),
  slug: z.string().trim().default(''),
  tagline: z.string().trim().default(''),
  category: categoryEnum.optional().or(z.literal('')),
  websiteUrl: z.string().trim().default(''),
  demoUrl: z.string().trim().default(''),
  githubUrl: z.string().trim().default(''),
  twitterUrl: z.string().trim().default(''),
  logoAssetId: z.string().uuid().optional(),
  logoMediaRef: z.string().optional(),
  coverAssetId: z.string().uuid().optional(),
  coverMediaRef: z.string().optional(),
  blocks: z.array(z.any()).default([]),
});

const readinessHttpsUrl = (message: string) =>
  z
    .string()
    .url(message)
    .refine((u) => u.startsWith('https://'), 'Only https URLs are permitted');

/**
 * Local completeness before submission. Asset ownership, global slug availability and entitlement
 * are checked by the Build with AK API on submit.
 */
export const submissionReadinessSchema = z.object({
  name: z.string().trim().min(1, 'Product name is required').max(64, 'Product name cannot exceed 64 characters'),
  slug: slugSchema,
  tagline: z
    .string()
    .trim()
    .min(5, 'Tagline is required (min 5 characters)')
    .max(TAGLINE_MAX_LENGTH, `Tagline cannot exceed ${TAGLINE_MAX_LENGTH} characters`),
  category: z.enum(CATEGORIES, { error: () => 'Valid category is required' }),
  websiteUrl: readinessHttpsUrl('Invalid website URL'),
  demoUrl: readinessHttpsUrl('Invalid demo URL').optional().or(z.literal('')),
  githubUrl: readinessHttpsUrl('Invalid GitHub URL').optional().or(z.literal('')),
  twitterUrl: readinessHttpsUrl('Invalid Twitter/X URL').optional().or(z.literal('')),
  logoAssetId: z.string().uuid('Product logo asset is required (must be a finalized asset UUID)'),
  coverAssetId: z.string().uuid().optional(),
  blocks: blocksSchema.refine((b) => Array.isArray(b) && b.length >= 1, {
    message: 'Showcase must contain at least 1 layout block',
  }),
});

// ─── Analytics ────────────────────────────────────────────────────────────────

const analyticsDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((value) => {
    const date = new Date(`${value}T00:00:00.000Z`);
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
  }, 'Expected a real calendar date in YYYY-MM-DD format.');

export const analyticsQuerySchema = z
  .object({
    listingId: z.string().uuid().optional().describe('Owned listing UUID; omitted selects your active listing.'),
    from: analyticsDateSchema.optional().describe('Inclusive UTC date. Defaults to 29 days before to.'),
    to: analyticsDateSchema.optional().describe('Inclusive UTC date. Defaults to today; cannot be in the future.'),
  })
  .strict();

// ─── Media ────────────────────────────────────────────────────────────────────

export const mediaKindSchema = z.enum(['logo', 'cover', 'screenshot']);
export const mediaMimeSchema = z.enum(ALLOWED_IMAGE_MIME);
export type MediaKind = z.infer<typeof mediaKindSchema>;
