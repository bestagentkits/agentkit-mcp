import * as z from 'zod/v4';
import { ENVIRONMENT_NAME } from './model.js';
import { MAX_CURSOR_LENGTH, type PaginationSpec } from './pagination.js';
import { PROJECTION_SYNTAXES } from './projection.js';

/**
 * Per-call controls of a REST operation call (ADR 0034): which environment it is sent in, how its
 * answer is filtered, and which page it reads. They are never part of a tool's generated input
 * schema, so an operation's arguments stay exactly its parameters. `mcp_call_tool` takes them as
 * optional top-level fields (`environment`, `projection`, `page`), listed only while
 * `API_VAULT_ENABLED` is on; a directly listed tool takes them in the request's `_meta` under the
 * keys below. A control on a call of an MCP tool is refused, and every control joins the digest an
 * approval and a cached result are bound to, so a decision about one environment, page or filter is
 * never reused for another.
 */

export const META_ENVIRONMENT = 'best.agentkit/environment';
export const META_PROJECTION = 'best.agentkit/projection';
export const META_PAGE = 'best.agentkit/page';

/**
 * Most extra pages one call may follow. A call may make at most four upstream requests (the
 * gateway's per-call request budget), so at most three pages past the first.
 */
export const MAX_FOLLOW_PAGES = 3;

export const ProjectionControl = z
  .object({
    syntax: z.enum(PROJECTION_SYNTAXES).describe('`jsonpath` (a subset) or `jmespath` (a subset)'),
    // Longer than the compiler's own limit, so an over-long expression is refused by it as
    // `projection_too_complex` with the same message as an over-deep one.
    expression: z.string().min(1).max(2048).describe('Applied to the response body before it is returned'),
  })
  .strict()
  .describe(
    'REST only: {syntax: jsonpath|jmespath, expression} filtering the response body\n\nThe projected value replaces `body`.',
  );

export const PageControl = z
  .object({
    cursor: z.string().min(1).max(MAX_CURSOR_LENGTH).optional().describe('`cursor` pagination: the cursor to send'),
    page: z.number().int().min(0).max(1_000_000).optional().describe('`page` pagination: the page number'),
    offset: z.number().int().min(0).max(1_000_000_000).optional().describe('`offset` pagination: the offset'),
    follow: z
      .number()
      .int()
      .min(1)
      .max(MAX_FOLLOW_PAGES)
      .optional()
      .describe(`Also read up to this many following pages (at most ${MAX_FOLLOW_PAGES}), merging their items`),
  })
  .strict()
  .refine(
    (page) => [page.cursor, page.page, page.offset].filter((value) => value !== undefined).length <= 1,
    'give at most one of cursor, page and offset',
  )
  .refine((page) => Object.values(page).some((value) => value !== undefined), 'give a page position or follow')
  .describe(
    'REST paginated reads: {cursor|page|offset, follow}\n\nReads a page of a read operation with a pagination spec; follow also reads the following pages.',
  );

export const EnvironmentControl = z
  .string()
  .regex(ENVIRONMENT_NAME)
  .describe("REST only: the environment to call\n\nDefault: the connection's active one.");

export const RestCallControls = z
  .object({
    environment: EnvironmentControl.optional(),
    projection: ProjectionControl.optional(),
    page: PageControl.optional(),
  })
  .strict();
export type RestCallControls = z.infer<typeof RestCallControls>;

/** The controls of `input`, or undefined when it names none. */
export function controlsOf(input: RestCallControls | undefined): RestCallControls | undefined {
  if (!input) return undefined;
  const { environment, projection, page } = input;
  if (environment === undefined && projection === undefined && page === undefined) return undefined;
  return {
    ...(environment === undefined ? {} : { environment }),
    ...(projection === undefined ? {} : { projection }),
    ...(page === undefined ? {} : { page }),
  };
}

/**
 * The controls a direct tool call carries in its `_meta`, or a refusal message when a key holds
 * something that is not a valid control (the call is then refused, never sent without it).
 */
export function controlsFromMeta(
  meta: Record<string, unknown> | undefined,
): { ok: true; controls: RestCallControls | undefined } | { ok: false; message: string } {
  if (!meta) return { ok: true, controls: undefined };
  const raw: Record<string, unknown> = {};
  if (Object.hasOwn(meta, META_ENVIRONMENT)) raw.environment = meta[META_ENVIRONMENT];
  if (Object.hasOwn(meta, META_PROJECTION)) raw.projection = meta[META_PROJECTION];
  if (Object.hasOwn(meta, META_PAGE)) raw.page = meta[META_PAGE];
  if (Object.keys(raw).length === 0) return { ok: true, controls: undefined };
  const parsed = RestCallControls.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return {
      ok: false,
      message: `_meta control ${issue?.path.join('.') || '(root)'} is invalid: ${issue?.message ?? 'invalid'}`,
    };
  }
  return { ok: true, controls: controlsOf(parsed.data) };
}

/**
 * The query parameters of the page a call asks for, under the operation's spec, or a refusal
 * message: the position must be the spec's own kind (`cursor` for `cursor`, `page` for `page`,
 * `offset` for `offset`; a `link` API only follows). Values are the caller's and are sent as query
 * values only, after the request builder's control-character check.
 */
export function pageParams(
  spec: PaginationSpec,
  page: NonNullable<RestCallControls['page']>,
): { ok: true; params: Record<string, string> } | { ok: false; message: string } {
  const position =
    page.cursor !== undefined
      ? 'cursor'
      : page.page !== undefined
        ? 'page'
        : page.offset !== undefined
          ? 'offset'
          : null;
  if (position === null) return { ok: true, params: {} };
  if (position !== spec.style) {
    return {
      ok: false,
      message:
        spec.style === 'link'
          ? 'This operation pages through Link headers; use page.follow instead of a position'
          : `This operation pages by ${spec.style}; give page.${spec.style} instead of page.${position}`,
    };
  }
  switch (spec.style) {
    case 'cursor':
      return { ok: true, params: { [spec.cursorParam]: page.cursor as string } };
    case 'page':
      return {
        ok: true,
        params: { [spec.pageParam]: String(page.page), [spec.perPageParam]: String(spec.perPage) },
      };
    case 'offset':
      return {
        ok: true,
        params: { [spec.offsetParam]: String(page.offset), [spec.limitParam]: String(spec.limit) },
      };
    default:
      return { ok: true, params: {} };
  }
}
