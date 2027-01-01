import type { Context } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import type * as z from 'zod/v4';
import { AuditWriteError } from '../../audit/audit.js';
import { rateLimitKey } from '../../auth/principal.js';
import { hasScope, SCOPES } from '../../auth/scopes.js';
import type { Principal } from '../../auth/verifier.js';
import type { GatewayContext } from './context.js';
import { REFUSAL_AUDIT_WINDOW_MS } from './limits.js';
import { consoleLink } from './meta-shared.js';
import { auditRateLimited, rateLimitMessage } from './rate-limit.js';

/** Hono environment of the management API: the authenticated principal and the gateway context. */
export interface ApiEnv {
  Variables: { principal: Principal; gateway: GatewayContext };
}

export type ApiContext = Context<ApiEnv>;

/** Largest request body the management API reads. */
export const MAX_BODY_BYTES = 64 * 1024;
const MAX_PAGE = 100;

/** Error envelope `{error, message}`. Messages are gateway-written and never carry credentials. */
/**
 * What a refusal's audit detail adds for a dry run (`?dryRun=true`, ADR 0038 §4): `{dryRun: true}`,
 * so a refused preview is told apart from a refused change; nothing for any other request. Only the
 * query is read; a malformed value is refused before any audit.
 */
export function dryRunMarker(c: Context): { dryRun?: true } {
  const raw = c.req.query('dryRun');
  return raw === 'true' || raw === '1' ? { dryRun: true } : {};
}

export function apiError(
  c: Context,
  status: ContentfulStatusCode,
  error: string,
  message: string,
  extra: { remediation?: string; details?: Record<string, unknown> } = {},
): Response {
  return c.json({ error, message, ...extra }, status);
}

/** A refused request body, before it is turned into a Response. */
export interface BodyRefusal {
  status: ContentfulStatusCode;
  error: string;
  message: string;
}

/**
 * Read the request body as text, refusing (null) a body over `limit` bytes as soon as that is known:
 * from a larger `Content-Length` before reading anything, else once the streamed bytes pass the cap.
 */
export async function readCappedText(request: Request, limit: number): Promise<string | null> {
  const bytes = await readCappedBytes(request, limit);
  return bytes === null ? null : new TextDecoder().decode(bytes);
}

/** {@link readCappedText} without decoding: the raw bytes, for a parser that judges the encoding itself. */
export async function readCappedBytes(request: Request, limit: number): Promise<Uint8Array | null> {
  const declared = request.headers.get('content-length');
  if (declared !== null && /^\d+$/.test(declared) && Number(declared) > limit) {
    await request.body?.cancel().catch(() => undefined);
    return null;
  }
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/** Parse a bounded JSON body against a zod schema, or describe why it was refused. */
export async function parseBody<T extends z.ZodType>(
  c: Context,
  schema: T,
  maxBytes = MAX_BODY_BYTES,
): Promise<{ ok: true; data: z.infer<T> } | ({ ok: false } & BodyRefusal)> {
  const text = await readCappedText(c.req.raw, maxBytes);
  if (text === null) {
    return {
      ok: false,
      status: 413,
      error: 'payload_too_large',
      message: `Request body exceeds ${maxBytes} bytes`,
    };
  }
  let raw: unknown;
  try {
    raw = text.length === 0 ? {} : JSON.parse(text);
  } catch {
    return { ok: false, status: 400, error: 'invalid_request', message: 'Request body must be JSON' };
  }
  return validateBody(schema, raw);
}

/** Check an already parsed JSON body against a zod schema, or describe why it was refused. */
export function validateBody<T extends z.ZodType>(
  schema: T,
  raw: unknown,
): { ok: true; data: z.infer<T> } | ({ ok: false } & BodyRefusal) {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    // Paths only: issue messages can echo submitted values, which may be credentials.
    const fields = [...new Set(parsed.error.issues.map((issue) => issue.path.join('.') || '(body)'))];
    return {
      ok: false,
      status: 400,
      error: 'invalid_request',
      message: `Invalid or missing fields: ${fields.join(', ')}`,
    };
  }
  return { ok: true, data: parsed.data };
}

/** Parse a bounded JSON body against a zod schema, or return a 400/413 Response. */
export async function readBody<T extends z.ZodType>(
  c: Context,
  schema: T,
  maxBytes?: number,
): Promise<z.infer<T> | Response> {
  const body = await parseBody(c, schema, maxBytes);
  return body.ok ? body.data : apiError(c, body.status, body.error, body.message);
}

/**
 * Separation of duties: a management change is refused when the caller's token can also invoke
 * tools, so an agent cannot lift or undo the controls on its own calls. The first refusal per
 * subject, client, HTTP method and minute is audited.
 * Returns null when the caller may proceed.
 */
export async function refuseIfInvoker<E extends ApiEnv>(
  c: Context<E>,
  action: string,
  target?: string,
): Promise<Response | null> {
  const { gateway, principal } = c.var;
  if (!hasScope(principal, SCOPES.mcpInvoke)) return null;
  // Audited once per client, method and window: a token that keeps retrying cannot flood the audit table.
  const first = await gateway.rateLimiter.firstInWindow(
    principal.subject,
    `refusal:separation_of_duties:${principal.clientId}:${c.req.method}`,
    REFUSAL_AUDIT_WINDOW_MS,
  );
  if (first) {
    await gateway.audit.record(principal, {
      action,
      outcome: 'denied',
      ...(target !== undefined ? { target } : {}),
      detail: { reason: 'separation_of_duties', ...dryRunMarker(c) },
    });
  }
  const consoleUrl = consoleLink(gateway.config);
  // Asking more of an agent is the one change its own token may make, with `permission_mode`.
  const stricter = /\/(permissions|policies)(\/|$)/.test(new URL(c.req.url).pathname)
    ? ' To only ask for more approvals, or deny, call permission_mode.'
    : '';
  return apiError(
    c,
    403,
    'separation_of_duties',
    `A token that holds ${SCOPES.mcpInvoke} cannot change gateway settings; use a management client whose token has ${SCOPES.mcpManage} without ${SCOPES.mcpInvoke}`,
    {
      remediation: `Ask the user to make this change ${consoleUrl ? `in the web console: ${consoleUrl}` : `with a management client whose token lacks ${SCOPES.mcpInvoke}`}.${stricter}`,
      details: { requiredScope: SCOPES.mcpManage, excludedScope: SCOPES.mcpInvoke },
    },
  );
}

/**
 * Charge a management change to the owner's `api_mutation` limit. Returns the 429 answer (the first
 * refusal per window audited) or null when the change may proceed.
 */
export async function refuseIfMutationLimited<E extends ApiEnv>(c: Context<E>): Promise<Response | null> {
  const { gateway, principal } = c.var;
  const limited = await gateway.rateLimiter.checkAndConsume(rateLimitKey(principal), 'api_mutation');
  if (limited.ok) return null;
  const action = `gateway.api.${c.req.method.toLowerCase()}`;
  await auditRateLimited(gateway.audit, principal, action, limited, new URL(c.req.url).pathname);
  c.header('Retry-After', String(limited.retryAfter));
  return c.json({ error: limited.error, message: rateLimitMessage(limited), retryAfter: limited.retryAfter }, 429);
}

/**
 * The 503 answer to a change that needed durable audit evidence and could not commit it (already
 * logged by the audit path), or null for any other error. The batch cannot tell which statement
 * failed, so the answer blames neither.
 */
export function auditUnavailable(c: Context, error: unknown): Response | null {
  if (!(error instanceof AuditWriteError)) return null;
  return apiError(
    c,
    503,
    'audit_unavailable',
    error.applied
      ? 'The change was applied, but its audit record could not be stored; do not repeat it'
      : 'The change and its audit record could not be committed together, so nothing was applied; try again later',
  );
}

/**
 * Refuse a human-review gate to a service principal: it owns its whole tenant and can mint a
 * manage-only token beside its invoke token, so separation of duties cannot stop it vouching for
 * the upstreams it chose itself. The refusal is audited with the reason only, never submitted values.
 */
export async function refuseServicePrincipal<E extends ApiEnv>(
  c: Context<E>,
  action: string,
  message: string,
  audit: { target?: string; detail?: Record<string, unknown> } = {},
): Promise<Response> {
  await c.var.gateway.audit.record(c.var.principal, {
    action,
    outcome: 'denied',
    ...(audit.target !== undefined ? { target: audit.target } : {}),
    detail: { reason: 'principal_not_allowed', ...audit.detail, ...dryRunMarker(c) },
  });
  return apiError(c, 403, 'principal_not_allowed', message);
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

/** Most fields one `fields` selection may name. */
const MAX_FIELDS = 32;

/**
 * The `fields` query parameter (comma-separated top-level field names, as in `fields=name,method`),
 * checked against the fields the view has, or null when absent (every field), or a 400 Response.
 * The answer names the allowed fields, never what was sent.
 */
export function fieldsParam(c: Context, allowed: readonly string[]): ReadonlySet<string> | null | Response {
  const raw = c.req.query('fields');
  if (raw === undefined || raw.trim() === '') return null;
  return parseFields(raw.split(','), allowed) ?? fieldsRefusal(c, allowed);
}

/** A field selection checked against `allowed`, or null when it names an unknown field or too many. */
export function parseFields(names: readonly string[], allowed: readonly string[]): ReadonlySet<string> | null {
  const wanted = names.map((name) => name.trim()).filter((name) => name.length > 0);
  if (wanted.length > MAX_FIELDS || wanted.some((name) => !allowed.includes(name))) return null;
  return new Set(wanted);
}

function fieldsRefusal(c: Context, allowed: readonly string[]): Response {
  return apiError(c, 400, 'invalid_request', `fields may name at most ${MAX_FIELDS} of: ${allowed.join(', ')}`);
}

/** `value` with only the selected top-level fields (all of them when `fields` is null). */
export function selectFields<T extends Record<string, unknown>>(value: T, fields: ReadonlySet<string> | null): T {
  if (!fields) return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => fields.has(key))) as T;
}
