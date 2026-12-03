import type { Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type * as z from 'zod/v4';
import type { Principal } from '../../auth/verifier.js';
import type { GatewayContext } from './context.js';

/** Hono environment of the management API: the authenticated principal and the gateway context. */
export interface ApiEnv {
  Variables: { principal: Principal; gateway: GatewayContext };
}

export type ApiContext = Context<ApiEnv>;

const MAX_BODY_BYTES = 64 * 1024;
const MAX_PAGE = 100;

/** Error envelope `{error, message}`. Messages are gateway-written and never carry credentials. */
export function apiError(c: Context, status: ContentfulStatusCode, error: string, message: string): Response {
  return c.json({ error, message }, status);
}

/** Parse a bounded JSON body against a zod schema, or return a 400 Response. */
export async function readBody<T extends z.ZodType>(c: Context, schema: T): Promise<z.infer<T> | Response> {
  const text = await c.req.text();
  if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) {
    return apiError(c, 413, 'payload_too_large', `Request body exceeds ${MAX_BODY_BYTES} bytes`);
  }
  let raw: unknown;
  try {
    raw = text.length === 0 ? {} : JSON.parse(text);
  } catch {
    return apiError(c, 400, 'invalid_request', 'Request body must be JSON');
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    // Paths only: issue messages can echo submitted values, which may be credentials.
    const fields = [...new Set(parsed.error.issues.map((issue) => issue.path.join('.') || '(body)'))];
    return apiError(c, 400, 'invalid_request', `Invalid or missing fields: ${fields.join(', ')}`);
  }
  return parsed.data;
}

/** `limit` (1..100, default 50) and `offset` (>= 0) query parameters, or a 400 Response. */
export function pageParams(c: Context): { limit: number; offset: number } | Response {
  const limit = intParam(c.req.query('limit'), 50);
  const offset = intParam(c.req.query('offset'), 0);
  if (limit === null || limit < 1 || limit > MAX_PAGE || offset === null || offset < 0) {
    return apiError(c, 400, 'invalid_request', `limit must be 1..${MAX_PAGE} and offset a non-negative integer`);
  }
  return { limit, offset };
}

function intParam(value: string | undefined, fallback: number): number | null {
  if (value === undefined || value === '') return fallback;
  return /^\d{1,9}$/.test(value) ? Number(value) : null;
}

/** Slice an in-memory list into a page. */
export function paginate<T>(items: readonly T[], page: { limit: number; offset: number }) {
  return {
    items: items.slice(page.offset, page.offset + page.limit),
    nextOffset: page.offset + page.limit < items.length ? page.offset + page.limit : null,
  };
}
