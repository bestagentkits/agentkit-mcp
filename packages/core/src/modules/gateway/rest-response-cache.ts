import type { Context, Hono } from 'hono';
import * as z from 'zod/v4';
import { durableCommit } from '../../audit/audit.js';
import { logFailure } from '../../observability/log-line.js';
import { batchChanges } from '../../store/sql.js';
import {
  ALL_CONNECTIONS,
  type CacheRule,
  deleteCacheRule,
  forgetConnectionStatements,
  getCacheRule,
  listCacheRules,
  MAX_CACHE_RULES_PER_OWNER,
  MAX_CACHE_TTL_SECONDS,
  purgeEntries,
  purgeStatements,
  putCacheRule,
  readStats,
} from './response-cache-store.js';
import { notFound, ownedConnection } from './rest-connections.js';
import { type ApiEnv, apiError, readBody, refuseServicePrincipal } from './rest-helpers.js';

const timestamp = () => z.number().int().describe('Unix time in milliseconds');

/** The owner's review of one read-only tool for caching. */
export const CacheRuleBody = z
  .object({
    fingerprint: z
      .string()
      .min(1)
      .max(80)
      .describe('The tool fingerprint you reviewed; a changed tool disables the rule'),
    ttlSeconds: z.number().int().min(1).max(MAX_CACHE_TTL_SECONDS).describe('How long a result may be served'),
  })
  .strict();

export const CacheRuleView = z.object({
  connectionId: z.string(),
  tool: z.string(),
  fingerprint: z.string().describe('The fingerprint the rule was reviewed at'),
  ttlSeconds: z.number().int(),
  active: z
    .boolean()
    .describe(
      'The tool still has the reviewed fingerprint and the gateway classifies it read-only, so the rule applies',
    ),
  createdAt: timestamp(),
  updatedAt: timestamp(),
});
export const CacheRuleEnvelope = z.object({ rule: CacheRuleView });

export const ResponseCacheStats = z.object({
  hits: z.number().int().describe('Calls answered from the cache: upstream calls avoided'),
  misses: z.number().int().describe('Calls a rule applied to that went upstream with no usable entry'),
  bypasses: z.number().int().describe('Fresh reads that skipped the cache and refreshed it'),
  stores: z.number().int().describe('Results stored'),
  hitRate: z.number().describe('hits / (hits + misses), or 0 before the first such call'),
  upstreamCallsAvoided: z.number().int(),
  upstreamMsSaved: z.number().int().describe('Upstream latency the hits stood for, in milliseconds'),
  averageHitMs: z.number().nullable().describe('Mean time to serve a hit, in milliseconds'),
  averageUpstreamMs: z.number().nullable().describe('Mean upstream latency of misses and fresh reads, in milliseconds'),
  entries: z.number().int().describe('Unexpired entries held now'),
  bytes: z.number().int().describe('Their serialized size before sealing'),
});
export const ResponseCacheView = z.object({
  stats: ResponseCacheStats,
  rules: z.array(CacheRuleView).describe(`Every rule of the caller, at most ${MAX_CACHE_RULES_PER_OWNER}`),
});
export const ResponseCachePurgeResult = z.object({
  purged: z.number().int().describe('Entries deleted'),
});

export const CACHE_RULE_FAILURES = {
  not_read_only: [409, 'Only a tool the gateway classifies read-only can be cached'],
  fingerprint_mismatch: [409, 'The tool changed since you reviewed it; review the current definition'],
  limit_reached: [409, `You already have ${MAX_CACHE_RULES_PER_OWNER} cache rules, the most allowed`],
} as const;

const PurgeQuery = z.object({ connectionId: z.string().min(1).max(64).optional() }).strict();

function ruleView(rule: CacheRule, tool: { fingerprint: string; risk: string } | null) {
  return {
    connectionId: rule.connectionId,
    tool: rule.toolName,
    fingerprint: rule.fingerprint,
    ttlSeconds: rule.ttlSeconds,
    active: tool !== null && tool.fingerprint === rule.fingerprint && tool.risk === 'read',
    createdAt: rule.createdAt,
    updatedAt: rule.updatedAt,
  };
}

/**
 * Response cache routes (ADR 0032), mounted behind the `mcp:manage` gate only with
 * `GATEWAY_RESPONSE_CACHE_ENABLED`. Owner-scoped; changes need a token without `mcp:invoke` (the
 * shared separation of duties and management rate limits apply) and commit with their audit record.
 * A rule is a person's review: a service principal cannot create one, though anyone may remove one
 * or purge. Statistics are counters only, never payloads.
 */
export function registerResponseCacheRoutes(api: Hono<ApiEnv>): void {
  api.get('/cache', async (c) => {
    const { gateway, principal } = c.var;
    const owner = principal.subject;
    const stats = await readStats(gateway.db, owner, gateway.now());
    const rules = await listCacheRules(gateway.db, owner);
    const views = await Promise.all(
      rules.map(async (rule) => ruleView(rule, await gateway.catalog.get(owner, rule.connectionId, rule.toolName))),
    );
    const calls = stats.hits + stats.misses;
    const upstreamCalls = stats.misses + stats.bypasses;
    return c.json({
      stats: {
        hits: stats.hits,
        misses: stats.misses,
        bypasses: stats.bypasses,
        stores: stats.stores,
        hitRate: calls === 0 ? 0 : stats.hits / calls,
        upstreamCallsAvoided: stats.hits,
        upstreamMsSaved: stats.upstreamMsSaved,
        averageHitMs: stats.hits === 0 ? null : stats.hitMs / stats.hits,
        averageUpstreamMs: upstreamCalls === 0 ? null : stats.upstreamMs / upstreamCalls,
        entries: stats.entries,
        bytes: stats.bytes,
      },
      rules: views,
    });
  });

  api.delete('/cache', async (c) => {
    const query = PurgeQuery.safeParse(c.req.query());
    if (!query.success) return apiError(c, 400, 'invalid_request', 'connectionId must be 1–64 characters');
    const { gateway, principal } = c.var;
    const connectionId = query.data.connectionId;
    if (connectionId !== undefined && !(await gateway.connections.get(principal.subject, connectionId))) {
      return notFound(c);
    }
    // The purge commits with its audit row (fail closed).
    const results = await durableCommit(gateway.db, gateway.audit, principal, {
      action: 'gateway.cache.purge',
      outcome: 'success',
      ...(connectionId === undefined ? {} : { target: connectionId }),
    })(purgeStatements(gateway.db, principal.subject, connectionId ?? ALL_CONNECTIONS), {
      detail: { scope: connectionId === undefined ? 'all' : 'connection' },
    });
    return c.json({ purged: batchChanges(results[0]) });
  });

  api.get('/connections/:id/tools/:name/cache', async (c) => {
    const { gateway, principal } = c.var;
    const connection = await ownedConnection(c);
    if (!connection) return notFound(c);
    const name = c.req.param('name');
    const rule = await getCacheRule(gateway.db, principal.subject, connection.id, name);
    if (!rule) return apiError(c, 404, 'not_found', 'No cache rule for this tool');
    return c.json({ rule: ruleView(rule, await gateway.catalog.get(principal.subject, connection.id, name)) });
  });

  api.put('/connections/:id/tools/:name/cache', async (c) => {
    const { gateway, principal } = c.var;
    const action = 'gateway.cache_rule.set';
    const target = `${c.req.param('id')}/${c.req.param('name').slice(0, 128)}`;
    // Caching a tool's results is a review of what it returns; a person must make it.
    if (principal.kind === 'service') {
      return refuseServicePrincipal(
        c,
        action,
        'A service principal cannot enable response caching; a person must review the tool',
        { target },
      );
    }
    const body = await readBody(c, CacheRuleBody);
    if (body instanceof Response) return body;
    const connection = await ownedConnection(c);
    if (!connection) return notFound(c);
    const name = c.req.param('name');
    const tool = await gateway.catalog.get(principal.subject, connection.id, name);
    if (!tool) return apiError(c, 404, 'not_found', 'No such tool on this connection');
    // The gateway's own classification, not a request flag: only a `read` tool may be cached.
    const refusal =
      tool.risk !== 'read' ? 'not_read_only' : tool.fingerprint !== body.fingerprint ? 'fingerprint_mismatch' : null;
    if (refusal) return refuseRule(c, action, target, refusal);
    const result = await putCacheRule(
      gateway.db,
      principal.subject,
      { connectionId: connection.id, toolName: tool.name, fingerprint: body.fingerprint, ttlSeconds: body.ttlSeconds },
      gateway.now(),
      durableCommit(gateway.db, gateway.audit, principal, { action, outcome: 'success', target }),
    );
    if (!result.ok) return refuseRule(c, action, target, result.reason);
    return c.json({ rule: ruleView(result.rule, tool) });
  });

  api.delete('/connections/:id/tools/:name/cache', async (c) => {
    const { gateway, principal } = c.var;
    const connection = await ownedConnection(c);
    if (!connection) return notFound(c);
    const name = c.req.param('name');
    const removed = await deleteCacheRule(
      gateway.db,
      principal.subject,
      connection.id,
      name,
      durableCommit(gateway.db, gateway.audit, principal, {
        action: 'gateway.cache_rule.remove',
        outcome: 'success',
        target: `${connection.id}/${name.slice(0, 128)}`,
      }),
    );
    return removed ? c.body(null, 204) : apiError(c, 404, 'not_found', 'No cache rule for this tool');
  });
}

async function refuseRule(
  c: Context<ApiEnv>,
  action: string,
  target: string,
  reason: keyof typeof CACHE_RULE_FAILURES,
): Promise<Response> {
  await c.var.gateway.audit.record(c.var.principal, { action, outcome: 'denied', target, detail: { reason } });
  const [status, message] = CACHE_RULE_FAILURES[reason];
  return apiError(c, status, reason, message);
}

/** Owner-wide changes that can change what any read returns or who may make it. */
const OWNER_WIDE = /^\/api\/v1\/(policies|profiles)(\/|$)/;
const CONNECTION_SCOPED = /^\/api\/v1\/connections\/([^/]+)(\/.*)?$/;

/**
 * After a successful management change (any method but GET or HEAD, answered below 400), drop the
 * cached reads it may have made stale: a change to a connection (its credential, settings, tools,
 * approvals, refresh, quarantine, deletion) purges that connection's entries, and a deleted
 * connection also loses its rules; a policy or profile change purges every entry of the owner.
 * The cache's own routes purge themselves. Correctness never rests on this purge alone: a hit
 * re-checks policy, profile and fingerprint and keys on the credential identity, so it is retention
 * hygiene. A failure is logged and never changes the answer.
 */
export async function purgeAfterManagementChange(c: Context<ApiEnv>): Promise<void> {
  const { method } = c.req;
  if (method === 'GET' || method === 'HEAD' || c.res.status >= 400) return;
  const path = new URL(c.req.url).pathname;
  if (path === '/api/v1/cache' || path.endsWith('/cache')) return;
  const gateway = c.var.gateway;
  const principal = c.var.principal;
  if (!gateway || !principal) return;
  const owner = principal.subject;
  try {
    const scoped = CONNECTION_SCOPED.exec(path);
    // Importing adds connections, which no cached read belongs to yet.
    if (scoped?.[1] && scoped[1] !== 'import') {
      const connectionId = decodeURIComponent(scoped[1]);
      const deleted = method === 'DELETE' && (scoped[2] === undefined || scoped[2] === '');
      await gateway.db.batch(
        deleted
          ? forgetConnectionStatements(gateway.db, owner, connectionId)
          : forgetConnectionStatements(gateway.db, owner, connectionId).slice(1),
      );
    } else if (OWNER_WIDE.test(path)) {
      await purgeEntries(gateway.db, owner, ALL_CONNECTIONS);
    }
  } catch (error) {
    logFailure('gateway.cache', 'cache_purge_failed', error);
  }
}
