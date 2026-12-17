import type { CallToolResult, McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import type { Principal } from '../../auth/verifier.js';
import { type ApiVaultViews, createApiVaultViews } from '../../observability/api-vault-query.js';
import { ApiChainView, ApiLatencyQuery, ApiLatencyView, ChainTraceId } from '../../observability/api-vault-views.js';
import { ObservabilityQueryError } from '../../observability/query-service.js';
import { jsonResult, toolError } from '../../tools/tool-results.js';
import type { GatewayContext } from './context.js';
import { DISCOVERY_ANNOTATIONS, guarded } from './meta-shared.js';
import { consumeObservabilityQuery } from './observability-tools.js';
import { rateLimitedToolResult } from './rate-limit.js';

/**
 * API Vault latency, error and call-chain views over MCP (ADR 0046); each has a REST twin under
 * `/api/v1/observability/api-vault`. Served with `OBSERVABILITY_ENABLED` and `API_VAULT_ENABLED`, to a
 * caller holding `observability:read`, and charged to its `observability_query` limit.
 */
export const API_VAULT_OBSERVABILITY_TOOL_NAMES = [
  'observability_get_api_latency',
  'observability_get_api_chain',
] as const;

/** The views over this gateway's database. */
export function apiVaultViewsFor(ctx: GatewayContext): ApiVaultViews {
  return createApiVaultViews({ db: ctx.db, now: ctx.now, localTraces: ctx.traceStore !== undefined });
}

const CHAIN_NOT_FOUND =
  'Find trace ids on your history entries (api_history_search) or batch, run and function call answers; history is kept for its retention only.';

export function registerApiVaultObservabilityTools(
  server: McpServer,
  principal: Principal,
  load: () => Promise<GatewayContext>,
): void {
  const subject = principal.subject;
  const run = (query: (views: ApiVaultViews) => Promise<CallToolResult>) =>
    guarded(async () => {
      const ctx = await load();
      const limited = await consumeObservabilityQuery(ctx, principal);
      if (limited) return rateLimitedToolResult(limited);
      try {
        return await query(apiVaultViewsFor(ctx));
      } catch (error) {
        if (error instanceof ObservabilityQueryError) {
          return toolError(error.code, error.message, 'Fix the named argument and repeat the call.');
        }
        throw error;
      }
    });

  server.registerTool(
    'observability_get_api_latency',
    {
      title: 'API Vault latency and errors',
      description:
        'P50, P95 and P99 latency, error rate and error codes of your REST API calls in a window (default 24 hours, at ' +
        'most 7 days), grouped by collection and operation, collection, environment or route (cloud or device). Covers ' +
        'calls of your own collections, workspace members’ calls included, and your own calls of collections shared with ' +
        'you; never another member’s. Computed from the call history, not a trace sample. Follow a failing call with ' +
        'observability_get_api_chain.',
      inputSchema: ApiLatencyQuery,
      outputSchema: ApiLatencyView,
      annotations: DISCOVERY_ANNOTATIONS,
    },
    (input) => run(async (views) => jsonResult(await views.latency(subject, input))),
  );

  server.registerTool(
    'observability_get_api_chain',
    {
      title: 'API Vault call chain',
      description:
        'Every REST call recorded under one trace id, oldest first: the calls of one request, api_call_batch, Code Mode ' +
        'run, function call, workflow run or replay, each with its span and parent span, outcome, error code, duration ' +
        'and route, and whether a stored request trace has the id (read it with observability_get_trace).',
      // Any string is taken, so a malformed id answers `not_found` here as it does over REST.
      inputSchema: z
        .object({
          traceId: z
            .string()
            .max(128)
            .describe(ChainTraceId.description ?? ''),
        })
        .strict(),
      outputSchema: ApiChainView,
      annotations: DISCOVERY_ANNOTATIONS,
    },
    ({ traceId }) =>
      run(async (views) => {
        const parsed = ChainTraceId.safeParse(traceId);
        const view = parsed.success ? await views.chain(subject, parsed.data) : null;
        return view
          ? jsonResult(view)
          : toolError('not_found', 'No calls or stored trace with this id', CHAIN_NOT_FOUND);
      }),
  );
}
