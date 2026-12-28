import type { Context } from 'hono';
import type * as z from 'zod/v4';
import type { Principal } from '../../auth/verifier.js';
import type { GatewayContext } from './context.js';
import { apiError } from './rest-helpers.js';
import { failureMessage, SUBSCRIPTION_ERRORS, type SurfaceResult } from './subscription-surface.js';

/** What the subscription routes share: their variables, query parsing and the answer of an operation. */

export interface SubscriptionEnv {
  Variables: { principal: Principal; gateway: GatewayContext };
}

/** Query parameters that are integers on the wire, and those that are comma-separated lists. */
const NUMERIC = new Set(['limit', 'offset', 'maxAgeSeconds', 'days', 'after']);
const LISTS = new Set(['accountIds', 'groups']);

/**
 * The query string validated against the schema the MCP tool takes. Unknown or repeated parameters
 * are refused; messages name fields only.
 */
export function parseQuery<T extends z.ZodType>(c: Context, schema: T): z.infer<T> | Response {
  const raw: Record<string, unknown> = {};
  for (const [key, value] of new URL(c.req.url).searchParams) {
    if (key in raw) return apiError(c, 400, 'invalid_request', `Invalid or missing fields: ${key}`);
    if (NUMERIC.has(key) && /^\d{1,10}$/.test(value)) raw[key] = Number(value);
    else if (LISTS.has(key)) raw[key] = value.split(',');
    else raw[key] = value;
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const fields = [
      ...new Set(
        parsed.error.issues.map(
          (issue) =>
            (issue.path[0] as string | undefined) ??
            (issue.code === 'unrecognized_keys' ? issue.keys.join(', ') : '(query)'),
        ),
      ),
    ];
    return apiError(c, 400, 'invalid_request', `Invalid or missing fields: ${fields.join(', ')}`);
  }
  return parsed.data;
}

/** The answer of an operation: its value with `status`, or its refusal with the mapped status. */
export function reply<T extends Record<string, unknown>>(
  c: Context,
  result: SurfaceResult<T>,
  status: 200 | 201 = 200,
) {
  if (result.ok) return c.json(result.value, status);
  if (result.code === 'insufficient_scope' && result.scopes?.length) {
    c.header('WWW-Authenticate', `Bearer error="insufficient_scope", scope="${result.scopes.join(' ')}"`);
  }
  return apiError(c, SUBSCRIPTION_ERRORS[result.code].status, result.code, failureMessage(result));
}
