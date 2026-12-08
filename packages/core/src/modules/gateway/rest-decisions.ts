import type { Hono } from 'hono';
import * as z from 'zod/v4';
import { DecisionConfig } from '../../decisions/decision-config.js';
import type { ModuleServices } from '../module.js';
import { managementAccess } from './capability-candidates.js';
import {
  chargeDecisionQuery,
  type DecisionCaller,
  DecisionTestInput,
  RouteInput,
  routeDecision,
  SearchInput,
  searchCapabilities,
  testDecision,
} from './decision-service.js';
import { DECISION_CONFIG_UPDATE_ACTION, readDecisionConfig, writeDecisionConfig } from './decision-store.js';
import { rateLimitMessage } from './rate-limit.js';
import { type ApiContext, type ApiEnv, apiError, readBody, refuseServicePrincipal } from './rest-helpers.js';

export const DecisionConfigUpdateBody = DecisionConfig.extend({
  revision: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe('The revision last read (0 while the defaults apply); refused with 409 `conflict` when it changed since'),
}).strict();

/** Query parameters that are numbers on the wire, and those that are comma-separated lists. */
const NUMERIC = new Set(['limit']);
const LISTS = new Set(['kinds']);

/** The query string validated against the MCP tool's own input schema; messages name fields only. */
function parseQuery<T extends z.ZodType>(c: ApiContext, schema: T): z.infer<T> | Response {
  const raw: Record<string, unknown> = {};
  for (const [key, value] of new URL(c.req.url).searchParams) {
    if (key in raw) return apiError(c, 400, 'invalid_request', `Invalid or missing fields: ${key}`);
    if (NUMERIC.has(key) && /^\d{1,9}$/.test(value)) raw[key] = Number(value);
    else if (LISTS.has(key)) raw[key] = value.split(',');
    else raw[key] = value;
  }
  const parsed = schema.safeParse(raw);
  if (parsed.success) return parsed.data;
  const fields = [
    ...new Set(
      parsed.error.issues.map(
        (issue) => issue.path.join('.') || (issue.code === 'unrecognized_keys' ? issue.keys.join(', ') : '(query)'),
      ),
    ),
  ];
  return apiError(c, 400, 'invalid_request', `Invalid or missing fields: ${fields.join(', ')}`);
}

/**
 * Unified capability search and the Decision Layer over REST, behind the management API's
 * `mcp:manage` gate. Search and routing preview what the owner's MCP sessions may use (see
 * `managementAccess`) and count against `decision_query`; the dry run is a POST, so it is also a
 * management request (no `mcp:invoke`, charged to `api_mutation`). Changing the config is a
 * management change committed with its durable audit record.
 */
export function registerDecisionRoutes(api: Hono<ApiEnv>, services: ModuleServices): void {
  const callerOf = (c: ApiContext): DecisionCaller => ({
    ctx: c.var.gateway,
    principal: c.var.principal,
    skills: services.skills,
    access: managementAccess(c.var.principal),
  });

  /** Charge the caller's `decision_query` limit: the 429 answer, or null. */
  async function limited(c: ApiContext, action: string): Promise<Response | null> {
    const refusal = await chargeDecisionQuery(c.var.gateway, c.var.principal, action);
    if (!refusal) return null;
    c.header('Retry-After', String(refusal.retryAfter));
    return c.json({ error: refusal.error, message: rateLimitMessage(refusal), retryAfter: refusal.retryAfter }, 429);
  }

  api.get('/capability-search', async (c) => {
    const input = parseQuery(c, SearchInput);
    if (input instanceof Response) return input;
    const refused = await limited(c, 'gateway.decisions.search');
    if (refused) return refused;
    return c.json(await searchCapabilities(callerOf(c), input));
  });

  api.get('/decisions/route', async (c) => {
    const input = parseQuery(c, RouteInput);
    if (input instanceof Response) return input;
    const refused = await limited(c, 'gateway.decisions.route');
    if (refused) return refused;
    return c.json(await routeDecision(callerOf(c), input));
  });

  api.post('/decisions/test', async (c) => {
    const input = await readBody(c, DecisionTestInput);
    if (input instanceof Response) return input;
    const refused = await limited(c, 'gateway.decisions.test');
    if (refused) return refused;
    return c.json(await testDecision(callerOf(c), input));
  });

  api.get('/decisions/config', async (c) =>
    c.json(await readDecisionConfig(c.var.gateway.db, c.var.principal.subject)),
  );

  api.put('/decisions/config', async (c) => {
    const { gateway, principal } = c.var;
    // A service tenant's rows are deleted with the tenant by the scheduled run, whose budget this
    // table is not part of, so a service principal keeps the defaults rather than leave a row behind.
    if (principal.kind === 'service') {
      return refuseServicePrincipal(
        c,
        DECISION_CONFIG_UPDATE_ACTION,
        'A service principal routes with the default decision config; change it as a person or delegated actor',
      );
    }
    const body = await readBody(c, DecisionConfigUpdateBody);
    if (body instanceof Response) return body;
    const { revision, ...config } = body;
    const result = await writeDecisionConfig(gateway.db, gateway.audit, principal, config, revision, gateway.now());
    if (!result.ok) {
      return apiError(c, 409, 'conflict', 'The decision config changed since that revision; read it again and retry');
    }
    return c.json(result.view);
  });
}
