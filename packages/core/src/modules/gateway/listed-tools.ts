import type { McpServer, ServerContext } from '@modelcontextprotocol/server';
import type { Context, Hono } from 'hono';
import * as z from 'zod/v4';
import { hasScope, SCOPES } from '../../auth/scopes.js';
import type { Principal } from '../../auth/verifier.js';
import type { GatewayConfig } from '../../config.js';
import type { SqlDatabase } from '../../store/sql.js';
import { jsonResult } from '../../tools/tool-results.js';
import type { UnlistedGroup } from '../module.js';
import type { GatewayContext } from './context.js';
import { guarded } from './meta-shared.js';
import { consumeToolCall } from './rate-limit.js';
import { type ApiEnv, readBody, refuseServicePrincipal } from './rest-helpers.js';

/**
 * Which of the gateway's own tools a person's agent sees in `tools/list` (ADR 0086). A tool left out
 * here is still registered and callable, and every scope and policy check applies to it exactly as
 * before: listing is never authorization. A tool named in no group below is always listed, so a new
 * tool shows up until somebody decides otherwise.
 */

/** Something the owner has set up, read by {@link readListing}. */
export type SetupFact =
  | 'connections'
  | 'collections'
  | 'functions'
  | 'approvals'
  | 'incidents'
  | 'shares'
  | 'decisions';

interface ToolGroup {
  group: string;
  /** What lists the group, as `server_info` words it. */
  unlockedBy: string;
  /** Any one of these lists the group; none means that only "show all tools" (or `served`) does. */
  facts: readonly SetupFact[];
  /** Lists the group when this instance's settings make its tools work. */
  served?: (config: GatewayConfig) => boolean;
  tools: readonly string[];
}

/**
 * The groups. A group keeps together the tools that are useful only once the same thing exists.
 *
 * Many hosts can only call a tool their list holds, and read that list once per chat. So a tool is
 * grouped only if nothing a listed tool, answer or prompt says can send the agent to it, and it
 * follows nothing that is set up from chat in one sitting: workflows, functions awaiting undo, Swarm
 * channels, SSH hosts, subscriptions, files and Build with AK listings stay listed for any token that
 * may use them.
 */
export const TOOL_GROUPS: readonly ToolGroup[] = [
  {
    group: 'connected_tools',
    unlockedBy: 'connecting a server or API',
    facts: ['connections', 'functions', 'decisions'],
    tools: [
      'capabilities_search',
      'decisions_route',
      // `decisions_route` says which config it follows.
      'decisions_get_config',
      // Searching reaches every tool; browsing one server needs a server.
      'mcp_list_tools',
      'mcp_refresh_catalog',
      'mcp_code_types',
      'mcp_run_code',
      // Proposing a function, running it once approved and undoing it: one path, listed together.
      'mcp_list_functions',
      'mcp_describe_function',
      'mcp_call_function',
      'mcp_propose_function',
      'mcp_rollback_function',
      'observability_get_run_summary',
    ],
  },
  {
    group: 'api_collections',
    unlockedBy: 'adding an API collection',
    facts: ['collections'],
    tools: [
      'api_call_batch',
      'api_history_search',
      'api_history_replay',
      'api_history',
      'api_versions',
      'api_webhooks',
      'api_sync',
      'api_devices',
      'observability_get_api_latency',
      'observability_get_api_chain',
    ],
  },
  {
    group: 'function_management',
    unlockedBy: 'adding an API collection or saving a function',
    facts: ['collections', 'functions'],
    tools: ['api_functions'],
  },
  {
    group: 'decision_layer',
    unlockedBy: 'saving a decision config or model provider',
    facts: ['decisions'],
    tools: ['decisions_test'],
  },
  {
    group: 'artifact_transfer',
    unlockedBy: 'allowing transfer hosts on this instance',
    facts: [],
    served: (config) => config.artifactTransferHosts.length > 0,
    // Without an allowed host it refuses every address.
    tools: ['artifact_pull'],
  },
  {
    group: 'approval_detail',
    unlockedBy: 'the first call that waits for approval',
    facts: ['approvals'],
    tools: ['observability_get_approval'],
  },
  {
    group: 'incidents',
    unlockedBy: 'a first incident',
    facts: ['incidents'],
    tools: [
      'observability_list_incidents',
      'observability_get_incident',
      'observability_list_attention_rules',
      'observability_search_audit',
      'observability_get_telemetry_status',
    ],
  },
  {
    group: 'diagnostic_shares',
    unlockedBy: 'a diagnostic share',
    facts: ['shares'],
    tools: ['observability_list_shares', 'observability_get_share'],
  },
  {
    group: 'diagnostic_detail',
    unlockedBy: 'showing all tools',
    facts: [],
    // Single records and traces (`observability_get_log`, `_search_traces`, `_get_trace`) stay
    // listed: error lists and call details send the agent to them.
    tools: [
      // An agent that got an answer already knows the gateway is serving.
      'server_health',
      'observability_get_telemetry_controls',
      'observability_get_health_snapshot',
      'observability_get_usage',
      'observability_list_usage_tools',
      'observability_export_usage',
      'observability_get_usage_dictionary',
    ],
  },
];

/** The listing switch and every setup fact of one person. */
export interface Listing {
  /** The owner's own choice, or null while the instance's default applies. */
  showAll: boolean | null;
  facts: ReadonlySet<SetupFact>;
}

/** One existence check per fact, each on an index; `?` count matches `params`. */
function factQueries(owner: string): ReadonlyArray<[SetupFact, string, string[]]> {
  const exists = (from: string) => `EXISTS (SELECT 1 FROM ${from})`;
  // A collection a workspace shares with this person is as good as one of their own. Membership of a
  // workspace that shares nothing gives them nothing to call.
  const shared = exists(
    'api_workspace_members m JOIN api_workspace_shares s ON s.workspace_id = m.workspace_id WHERE m.subject = ?',
  );
  return [
    ['connections', `${exists('upstream_connections WHERE owner = ?')} OR ${shared}`, [owner, owner]],
    ['collections', `${exists("upstream_connections WHERE owner = ? AND kind = 'rest'")} OR ${shared}`, [owner, owner]],
    ['functions', exists('gateway_functions WHERE owner = ?'), [owner]],
    ['approvals', exists('approvals WHERE owner = ?'), [owner]],
    ['incidents', exists('attention_incidents WHERE owner = ?'), [owner]],
    [
      'shares',
      `${exists('diagnostic_shares WHERE owner = ?')} OR ${exists('diagnostic_share_recipients WHERE recipient = ?')}`,
      [owner, owner],
    ],
    [
      'decisions',
      `${exists('decision_configs WHERE owner = ?')} OR ${exists('decision_providers WHERE owner = ?')}`,
      [owner, owner],
    ],
  ];
}

/** The listing switch and the setup facts of one person, in one query. */
export async function readListing(db: SqlDatabase, owner: string): Promise<Listing> {
  const queries = factQueries(owner);
  const row = await db
    .prepare(
      `SELECT (SELECT show_all FROM tool_listing_preferences WHERE owner = ?) AS show_all, ${queries
        .map(([fact, sql]) => `(${sql}) AS ${fact}`)
        .join(', ')}`,
    )
    .bind(owner, ...queries.flatMap(([, , params]) => params))
    .first<Record<string, number | null>>();
  const chosen = row?.show_all;
  return {
    showAll: chosen === 0 || chosen === 1 ? chosen === 1 : null,
    facts: new Set(queries.map(([fact]) => fact).filter((fact) => row?.[fact] === 1)),
  };
}

export async function writeShowAll(db: SqlDatabase, owner: string, showAll: boolean, at: number): Promise<void> {
  await db
    .prepare(
      `INSERT INTO tool_listing_preferences (owner, show_all, updated_at) VALUES (?, ?, ?)
       ON CONFLICT (owner) DO UPDATE SET show_all = excluded.show_all, updated_at = excluded.updated_at`,
    )
    .bind(owner, showAll ? 1 : 0, at)
    .run();
}

/**
 * Whether this caller's listing follows their setup: a person's own agent (or a client acting for
 * them) that can reach `mcp_get_tool`, the same callers whose listing is compact. A narrower token,
 * an automation or an organization's client is listed everything it may call, as before.
 */
export const listingFollowsSetup = (principal: Principal | undefined): principal is Principal =>
  hasScope(principal, SCOPES.mcpDiscover) && (principal.kind === 'user' || principal.kind === 'delegated');

/** The groups this person has not set up yet: nothing when they, or the instance, list everything. */
export async function unlistedGroups(ctx: GatewayContext, owner: string): Promise<UnlistedGroup[]> {
  const { showAll, facts } = await readListing(ctx.db, owner);
  if (showAll ?? ctx.config.gatewayListAllTools) return [];
  return TOOL_GROUPS.filter((group) => !group.facts.some((fact) => facts.has(fact)) && !group.served?.(ctx.config)).map(
    ({ group, unlockedBy, tools }) => ({ group, unlockedBy, tools }),
  );
}

/** The switch as the API and `tool_listing` answer it. */
async function choiceOf(ctx: GatewayContext, owner: string) {
  const { showAll } = await readListing(ctx.db, owner);
  return {
    showAll: showAll ?? ctx.config.gatewayListAllTools,
    source: showAll === null ? ('default' as const) : ('owner' as const),
  };
}

const SET_ACTION = 'gateway.tool_listing.set';

async function setShowAll(ctx: GatewayContext, principal: Principal, showAll: boolean): Promise<void> {
  await writeShowAll(ctx.db, principal.subject, showAll, ctx.now());
  await ctx.audit.record(principal, { action: SET_ACTION, outcome: 'success', detail: { showAll } });
}

export const ToolListingBody = z.object({ showAll: z.boolean() }).strict();

/** `GET`/`PUT /api/v1/tool-listing`: the same switch from the management API. */
export function registerToolListingRoutes(api: Hono<ApiEnv>): void {
  const path = '/tool-listing';
  const answer = async (c: Context<ApiEnv>) => c.json(await choiceOf(c.var.gateway, c.var.principal.subject));
  api.get(path, answer);
  api.put(path, async (c) => {
    const { gateway, principal } = c.var;
    const body = await readBody(c, ToolListingBody);
    if (body instanceof Response) return body;
    // A service client is always listed everything, so it has nothing to switch.
    if (principal.kind === 'service') {
      return refuseServicePrincipal(c, SET_ACTION, 'A service client is always listed every tool it may call');
    }
    await setShowAll(gateway, principal, body.showAll);
    return answer(c);
  });
}

export const TOOL_LISTING = 'tool_listing';
export const ToolListingInput = z
  .object({ showAll: z.boolean().optional() })
  .strict();

/** `tool_listing`: the owner's "show all tools" switch, from chat. It changes what is listed, nothing else. */
export function registerToolListingTool(
  server: McpServer,
  principal: Principal,
  load: () => Promise<GatewayContext>,
): void {
  server.registerTool(
    TOOL_LISTING,
    {
      title: 'Listed tools',
      description:
        'showAll: list every tool, not only what is set up.\n\n' +
        'With no argument it reads the choice; showAll false lists only what the user has set up. It changes only the list, never what may be called or approved. ' +
        'A tool left out stays callable by name, and server_info names them. After a change, list tools again or reconnect.',
      inputSchema: ToolListingInput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (input: z.infer<typeof ToolListingInput>, request: ServerContext) =>
      guarded(async () => {
        const ctx = await load();
        const set = input.showAll;
        if (set !== undefined) {
          const limited = await consumeToolCall(ctx, principal, { action: SET_ACTION, signal: request.mcpReq.signal });
          if (limited) return limited;
          await setShowAll(ctx, principal, set);
        }
        const { showAll } = await choiceOf(ctx, principal.subject);
        return jsonResult({
          showAll,
          ...(set === undefined ? {} : { next: 'List tools again, or reconnect, to see the change.' }),
        });
      }),
  );
}
