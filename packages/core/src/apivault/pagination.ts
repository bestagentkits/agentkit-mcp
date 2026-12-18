import * as z from 'zod/v4';
import { MAX_UPSTREAM_MAX_RESULT_BYTES } from '../config.js';
import { revealsSecret } from '../upstream/upstream-error.js';
import { type CompiledProjection, compileProjection, isProjectionError } from './projection.js';

/**
 * Pagination of REST responses, as pure functions: a validated spec says how an API pages, and
 * {@link nextPage} reads one response and answers the query parameters of the next request, or why
 * there is none.
 *
 * - `cursor`: a response field (a JMESPath expression) holds the cursor, sent back in a query param.
 * - `page`: a page number and a page size param; a short or empty page is the last.
 * - `offset`: an offset and a limit param; a short or empty page is the last, and an optional total
 *   field stops at the end.
 * - `link`: the RFC 8288 `Link` header's `rel="next"` target. Only a target on the same origin as the
 *   original request, under its path prefix, without credentials, is followed, and the caller gets
 *   its query parameters (and its validated path) only, never a URL to fetch.
 *
 * Every style stops at `maxPages` pages and `maxItems` items, on a non-2xx status, and when the
 * next request would repeat the current one.
 */

/** Hard ceilings a spec may not raise. */
export const MAX_PAGINATION_PAGES = 100;
export const MAX_PAGINATION_ITEMS = 100_000;
export const DEFAULT_PAGINATION_PAGES = 10;
export const DEFAULT_PAGINATION_ITEMS = 1_000;
/** Longest cursor, query param name and value accepted from a response. */
export const MAX_CURSOR_LENGTH = 2048;
export const MAX_PARAM_NAME_LENGTH = 128;
export const MAX_PARAM_VALUE_LENGTH = 2048;
/** Most query params a next link may carry. */
export const MAX_LINK_PARAMS = 50;
/** Longest `Link` header read; a longer one is not followed. */
export const MAX_LINK_HEADER_LENGTH = 8192;
/** Most link values read from one `Link` header. */
export const MAX_LINK_VALUES = 32;

/** Projection limits for the small paths a spec names: a response field, not a query. */
const PATH_LIMITS = {
  maxExpressionLength: 256,
  maxVisits: 10_000,
  maxOutputBytes: MAX_UPSTREAM_MAX_RESULT_BYTES,
} as const;

const ParamName = z
  .string()
  .min(1)
  .max(MAX_PARAM_NAME_LENGTH)
  .regex(/^[A-Za-z0-9_.\-[\]]+$/, 'query param names use letters, digits, _ . - [ ]');

const ResponsePath = z
  .string()
  .min(1)
  .max(PATH_LIMITS.maxExpressionLength)
  .superRefine((path, ctx) => {
    try {
      compileProjection('jmespath', path, PATH_LIMITS);
    } catch (error) {
      if (!isProjectionError(error)) throw error;
      ctx.addIssue({ code: 'custom', message: `not a valid JMESPath expression: ${error.message}` });
    }
  });

const Caps = {
  /** Pages read, the first included. */
  maxPages: z.number().int().min(1).max(MAX_PAGINATION_PAGES).default(DEFAULT_PAGINATION_PAGES),
  /** Items read across pages; counted through `itemsPath`. */
  maxItems: z.number().int().min(1).max(MAX_PAGINATION_ITEMS).default(DEFAULT_PAGINATION_ITEMS),
  /** Where the page's items are (JMESPath); absent means the body itself is the item array. */
  itemsPath: ResponsePath.optional(),
};

const PageSize = z.number().int().min(1).max(1000);

export const PaginationSpec = z.discriminatedUnion('style', [
  z
    .object({
      style: z.literal('cursor'),
      /** Where the next cursor is in the response body (JMESPath). */
      cursorPath: ResponsePath,
      /** The query param the cursor is sent in. */
      cursorParam: ParamName,
      ...Caps,
    })
    .strict(),
  z
    .object({
      style: z.literal('page'),
      pageParam: ParamName.default('page'),
      perPageParam: ParamName.default('per_page'),
      perPage: PageSize,
      /** The number of the first page: 1 for most APIs, 0 for some. */
      firstPage: z.number().int().min(0).max(1).default(1),
      ...Caps,
    })
    .strict(),
  z
    .object({
      style: z.literal('offset'),
      offsetParam: ParamName.default('offset'),
      limitParam: ParamName.default('limit'),
      limit: PageSize,
      /** Where the total item count is, when the API reports one (JMESPath). */
      totalPath: ResponsePath.optional(),
      ...Caps,
    })
    .strict(),
  z
    .object({
      style: z.literal('link'),
      /**
       * Path prefix a next link must stay under; it must itself be a prefix of the original
       * request's path. Absent means the original request's path.
       */
      pathPrefix: z
        .string()
        .min(1)
        .max(1024)
        .regex(/^\/[A-Za-z0-9\-._~!$&'()*+,;=:@/]*$/, 'pathPrefix must be a path of URL path characters, not encoded')
        .refine(
          (prefix) => prefix.split('/').every((segment) => segment !== '.' && segment !== '..'),
          'pathPrefix must not hold a dot segment',
        )
        .optional(),
      ...Caps,
    })
    .strict(),
]);
export type PaginationSpec = z.output<typeof PaginationSpec>;
export type PaginationSpecInput = z.input<typeof PaginationSpec>;

/** Validate a spec; throws a `ZodError` naming each problem. */
export function parsePaginationSpec(input: unknown): PaginationSpec {
  return PaginationSpec.parse(input);
}

/** Query params as a null-prototype record, so no name reaches a prototype. */
export type QueryParams = Readonly<Record<string, string>>;

export interface PageRequest {
  /** The original (first) request URL; the base of relative links and their origin and path bound. */
  url: string;
  /** The query params of the request whose response is being read. */
  params: QueryParams;
  /** The path of that request, when a previous link moved it; defaults to the original path. */
  path?: string;
  /** What a next link must never hand back (see {@link NextLinkOmissions}). */
  omit?: NextLinkOmissions;
}

/**
 * What {@link safeNextLink} drops from a next link's query, so it never travels back to a caller:
 * the parameter the credential is sent in (by every spelling an upstream framework may read as the
 * same name, see {@link queryParamKey}), and any parameter whose value holds a form of a secret.
 */
export interface NextLinkOmissions {
  credentialParam?: string | null;
  secrets?: readonly string[];
}

/**
 * The name an upstream framework may read a query parameter as: case-folded (ASP.NET merges names
 * case-insensitively) with `.`, space, `+` and brackets as `_` (PHP rewrites them). Two names with
 * the same key could address the same value, so a credential's parameter shares its key with none.
 */
export function queryParamKey(name: string): string {
  return name.toLowerCase().replace(/[. +[\]]/g, '_');
}

export interface PageResponse {
  status: number;
  headers: Headers | Readonly<Record<string, string>>;
  /** The parsed JSON body. */
  body: unknown;
}

export interface PaginationState {
  /** Pages read so far. */
  pages: number;
  /** Items read so far. */
  items: number;
}

export type StopReason =
  | 'no_next'
  | 'last_page'
  | 'max_pages'
  | 'max_items'
  | 'error_status'
  | 'items_not_found'
  | 'invalid_cursor'
  | 'repeated_request'
  | 'unsafe_next_link';

export interface PaginationStep {
  /** The next request's query params (and, for a link, its validated path), or null to stop. */
  next: { params: QueryParams; path?: string } | null;
  /** Counters after this response; pass them to the next call. */
  state: PaginationState;
  /** Why pagination stopped, when `next` is null. */
  stop?: StopReason;
  /** Items on this page, when they could be counted. */
  pageItems?: number;
}

export const INITIAL_PAGINATION_STATE: PaginationState = Object.freeze({ pages: 0, items: 0 });

const compiled = new WeakMap<PaginationSpec, Map<string, CompiledProjection>>();
function readPath(spec: PaginationSpec, path: string, body: unknown): unknown {
  let cache = compiled.get(spec);
  if (!cache) {
    cache = new Map();
    compiled.set(spec, cache);
  }
  let projection = cache.get(path);
  if (!projection) {
    projection = compileProjection('jmespath', path, PATH_LIMITS);
    cache.set(path, projection);
  }
  try {
    return projection.evaluate(body);
  } catch (error) {
    if (isProjectionError(error)) return null;
    throw error;
  }
}

function newParams(entries: Iterable<readonly [string, string]>): Record<string, string> {
  const params = Object.create(null) as Record<string, string>;
  for (const [key, value] of entries) {
    Object.defineProperty(params, key, { value, enumerable: true, writable: true, configurable: true });
  }
  return params;
}

function withParams(params: QueryParams, updates: Record<string, string>): Record<string, string> {
  return newParams([...Object.entries(params), ...Object.entries(updates)]);
}

function sameParams(a: QueryParams, b: QueryParams): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && a[key] === b[key]);
}

function header(headers: PageResponse['headers'], name: string): string | null {
  if (headers instanceof Headers) return headers.get(name);
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) if (key.toLowerCase() === wanted) return value;
  return null;
}

/** A non-negative integer query param, or `fallback` when it is absent or not one. */
function intParam(params: QueryParams, name: string, fallback: number): number {
  const raw = Object.hasOwn(params, name) ? params[name] : undefined;
  if (raw === undefined || !/^\d{1,15}$/.test(raw)) return fallback;
  return Number(raw);
}

/**
 * Read one response and answer the next request's params. `state` is what the previous call
 * returned (or {@link INITIAL_PAGINATION_STATE} for the first page).
 */
export function nextPage(
  spec: PaginationSpec,
  request: PageRequest,
  response: PageResponse,
  state: PaginationState = INITIAL_PAGINATION_STATE,
): PaginationStep {
  const stop = (reason: StopReason, after: PaginationState, pageItems?: number): PaginationStep => ({
    next: null,
    state: after,
    stop: reason,
    ...(pageItems === undefined ? {} : { pageItems }),
  });
  if (response.status < 200 || response.status > 299) return stop('error_status', state);

  const items = spec.itemsPath === undefined ? response.body : readPath(spec, spec.itemsPath, response.body);
  const pageItems = Array.isArray(items) ? items.length : undefined;
  const after: PaginationState = { pages: state.pages + 1, items: state.items + (pageItems ?? 0) };
  if (after.pages >= spec.maxPages) return stop('max_pages', after, pageItems);
  if (after.items >= spec.maxItems) return stop('max_items', after, pageItems);

  let next: { params: Record<string, string>; path?: string } | StopReason;
  switch (spec.style) {
    case 'cursor':
      next = cursorNext(spec, request, response);
      break;
    case 'page':
    case 'offset':
      next = numberedNext(spec, request, response, pageItems);
      break;
    case 'link':
      next = linkNext(spec, request, response);
      break;
  }
  if (typeof next === 'string') return stop(next, after, pageItems);
  const currentPath = request.path ?? new URL(request.url).pathname;
  if (sameParams(next.params, request.params) && (next.path ?? currentPath) === currentPath) {
    return stop('repeated_request', after, pageItems);
  }
  return { next, state: after, ...(pageItems === undefined ? {} : { pageItems }) };
}

function cursorNext(
  spec: Extract<PaginationSpec, { style: 'cursor' }>,
  request: PageRequest,
  response: PageResponse,
): { params: Record<string, string> } | StopReason {
  const cursor = readPath(spec, spec.cursorPath, response.body);
  if (cursor === null || cursor === undefined || cursor === '' || cursor === false) return 'no_next';
  let text: string;
  if (typeof cursor === 'string') text = cursor;
  else if (typeof cursor === 'number' && Number.isFinite(cursor)) text = String(cursor);
  else return 'invalid_cursor';
  if (text.length > MAX_CURSOR_LENGTH) return 'invalid_cursor';
  return { params: withParams(request.params, { [spec.cursorParam]: text }) };
}

function numberedNext(
  spec: Extract<PaginationSpec, { style: 'page' | 'offset' }>,
  request: PageRequest,
  response: PageResponse,
  pageItems: number | undefined,
): { params: Record<string, string> } | StopReason {
  if (pageItems === undefined) return 'items_not_found';
  if (spec.style === 'page') {
    if (pageItems === 0 || pageItems < spec.perPage) return 'last_page';
    const page = intParam(request.params, spec.pageParam, spec.firstPage);
    return {
      params: withParams(request.params, {
        [spec.pageParam]: String(page + 1),
        [spec.perPageParam]: String(spec.perPage),
      }),
    };
  }
  if (pageItems === 0 || pageItems < spec.limit) return 'last_page';
  const offset = intParam(request.params, spec.offsetParam, 0) + pageItems;
  if (spec.totalPath !== undefined) {
    const total = readPath(spec, spec.totalPath, response.body);
    if (typeof total === 'number' && Number.isFinite(total) && offset >= total) return 'last_page';
  }
  if (!Number.isSafeInteger(offset)) return 'last_page';
  return {
    params: withParams(request.params, {
      [spec.offsetParam]: String(offset),
      [spec.limitParam]: String(spec.limit),
    }),
  };
}

function linkNext(
  spec: Extract<PaginationSpec, { style: 'link' }>,
  request: PageRequest,
  response: PageResponse,
): { params: Record<string, string>; path?: string } | StopReason {
  const value = header(response.headers, 'link');
  if (value === null) return 'no_next';
  if (value.length > MAX_LINK_HEADER_LENGTH) return 'unsafe_next_link';
  const links = parseLinkHeader(value);
  if (links === null) return 'unsafe_next_link';
  const target = links.find((link) => link.rel.includes('next'));
  if (!target) return 'no_next';
  const safe = safeNextLink(target.uri, request.url, spec.pathPrefix, request.omit);
  if (safe === null) return 'unsafe_next_link';
  const originalPath = new URL(request.url).pathname;
  return { params: safe.params, ...(safe.path === originalPath ? {} : { path: safe.path }) };
}

export interface LinkValue {
  uri: string;
  /** Relation types, lower-cased. */
  rel: string[];
}

/**
 * Parse an RFC 8288 `Link` header into its link values and their relation types. A linear scanner,
 * so a hostile header costs time proportional to its length. Null when the header is malformed or
 * holds more than {@link MAX_LINK_VALUES} links.
 */
export function parseLinkHeader(value: string): LinkValue[] | null {
  const links: LinkValue[] = [];
  let i = 0;
  const space = () => {
    while (i < value.length && (value[i] === ' ' || value[i] === '\t')) i += 1;
  };
  while (i < value.length) {
    space();
    if (value[i] === ',') {
      i += 1;
      continue;
    }
    if (i >= value.length) break;
    if (value[i] !== '<') return null;
    const close = value.indexOf('>', i + 1);
    if (close < 0) return null;
    const uri = value.slice(i + 1, close).trim();
    i = close + 1;
    const rel: string[] = [];
    for (;;) {
      space();
      if (i >= value.length || value[i] === ',') break;
      if (value[i] !== ';') return null;
      i += 1;
      space();
      const nameStart = i;
      while (i < value.length && /[A-Za-z0-9!#$&+\-.^_`|~*]/.test(value[i] as string)) i += 1;
      const name = value.slice(nameStart, i).toLowerCase();
      if (name === '') return null;
      space();
      let param = '';
      if (value[i] === '=') {
        i += 1;
        space();
        if (value[i] === '"') {
          i += 1;
          while (i < value.length && value[i] !== '"') {
            if (value[i] === '\\') i += 1;
            param += value[i] ?? '';
            i += 1;
          }
          if (i >= value.length) return null;
          i += 1;
        } else {
          const start = i;
          while (i < value.length && value[i] !== ';' && value[i] !== ',') i += 1;
          param = value.slice(start, i).trim();
        }
      }
      // The first rel parameter counts (RFC 8288 section 3.3).
      if (name === 'rel' && rel.length === 0) rel.push(...param.toLowerCase().split(/\s+/).filter(Boolean));
    }
    links.push({ uri, rel });
    if (links.length > MAX_LINK_VALUES) return null;
  }
  return links;
}

/**
 * Why a `link` spec's path prefix cannot be used with an environment's base URL, or null when it
 * can: a configured prefix must be the base URL's path or below it, so a next link never takes the
 * credential outside the API the environment names (ADR 0034). Checked when an operation or an
 * environment is saved, and again before a call is sent.
 */
export function linkPrefixProblem(spec: PaginationSpec | undefined, baseUrl: string): string | null {
  if (spec?.style !== 'link' || spec.pathPrefix === undefined) return null;
  let basePath: string;
  try {
    basePath = new URL(baseUrl).pathname.replace(/\/+$/, '') || '/';
  } catch {
    return 'the base URL cannot be read';
  }
  return underPrefix(spec.pathPrefix, basePath) ? null : `pathPrefix must stay under the base path ${basePath}`;
}

/** Whether `path` is `prefix` or below it, on a segment boundary. */
function underPrefix(path: string, prefix: string): boolean {
  if (path === prefix) return true;
  return path.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`);
}

/**
 * The query params and path of a next link, when it is safe to follow: it resolves against the
 * original request URL, stays on its origin (scheme, host and port), carries no credentials, no path
 * segment holds an encoded slash or backslash (which a server may decode into a traversal), and its
 * path stays under the path prefix (the original path by default; a configured prefix must contain
 * the original path). Duplicate, oversized or too many params refuse the link. The credential's
 * parameter and any parameter holding a secret are dropped (see {@link NextLinkOmissions}), never
 * returned. Null when unsafe.
 */
export function safeNextLink(
  uri: string,
  originalUrl: string,
  pathPrefix?: string,
  omit: NextLinkOmissions = {},
): { params: QueryParams; path: string } | null {
  let original: URL;
  let next: URL;
  try {
    original = new URL(originalUrl);
    next = new URL(uri, original);
  } catch {
    return null;
  }
  if (original.protocol !== 'https:' && original.protocol !== 'http:') return null;
  if (next.origin !== original.origin || next.protocol !== original.protocol) return null;
  if (next.username !== '' || next.password !== '') return null;
  // The parser leaves `%2F` and `%5C` encoded, so `/items/..%2F..%2Fadmin` would pass the prefix
  // check below and reach `/admin` on a server that decodes before it routes.
  if (next.pathname.split('/').some((segment) => /%(2f|5c)/i.test(segment) || segment.includes('\\'))) return null;
  const prefix = pathPrefix ?? original.pathname;
  if (!underPrefix(original.pathname, prefix)) return null;
  if (!underPrefix(next.pathname, prefix)) return null;
  const credentialKey =
    omit.credentialParam === undefined || omit.credentialParam === null ? null : queryParamKey(omit.credentialParam);
  const secrets = omit.secrets ?? [];
  const entries: Array<[string, string]> = [];
  const seen = new Set<string>();
  for (const [key, value] of next.searchParams) {
    if (seen.has(key)) return null;
    seen.add(key);
    if (key === '' || key.length > MAX_PARAM_NAME_LENGTH || value.length > MAX_PARAM_VALUE_LENGTH) return null;
    if (credentialKey !== null && queryParamKey(key) === credentialKey) continue;
    if (revealsSecret(key, secrets) || revealsSecret(value, secrets)) continue;
    entries.push([key, value]);
    if (entries.length > MAX_LINK_PARAMS) return null;
  }
  return { params: newParams(entries), path: next.pathname };
}
