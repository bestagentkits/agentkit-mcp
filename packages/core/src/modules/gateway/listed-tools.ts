import type { McpServer, ServerContext } from '@modelcontextprotocol/server';
import type { Context, Hono } from 'hono';
import * as z from 'zod/v4';
import { hasScope, SCOPES } from '../../auth/scopes.js';
import type { Principal } from '../../auth/verifier.js';
import type { SqlDatabase } from '../../store/sql.js';
import { CALL_TOOL, READ_TOOL, SEARCH_TOOL } from '../../tools/own-tools.js';
import { jsonResult } from '../../tools/tool-results.js';
import type { GatewayContext } from './context.js';
import { guarded } from './meta-shared.js';
import { consumeToolCall } from './rate-limit.js';
import { type ApiEnv, readBody, refuseServicePrincipal } from './rest-helpers.js';

/**
 * Who is listed the fixed core of `tools/list` (ADR 0091), and the owner's switch to list every tool.
 * A tool left out is still registered and callable, and every scope and policy check applies to it
 * exactly as before: listing is never authorization.
 */

/** The gateway tools every person's agent is listed; see `coreTools` on `GatewayModule`. */
export const GATEWAY_CORE_TOOLS: readonly string[] = [
  SEARCH_TOOL,
  'mcp_get_tool',
  READ_TOOL,
  CALL_TOOL,
  // A call that goes on without its caller, or waits for the owner, sends the agent here.
  'mcp_get_call_result',
  'mcp_list_servers',
  'mcp_add_server',
  // Several calls in one turn.
  'mcp_run_code',
  'memory',
  // The host fills in the file, which it does only for a listed tool.
  'artifact_upload',
];

/** The owner's own choice, or null while the instance's default applies. */
async function readShowAll(db: SqlDatabase, owner: string): Promise<boolean | null> {
  const row = await db
    .prepare('SELECT show_all FROM tool_listing_preferences WHERE owner = ?')
    .bind(owner)
    .first<{ show_all: number }>();
  return row ? row.show_all === 1 : null;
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
 * Whether this caller is listed the core: a person's own agent (or a client acting for them) that can
 * both search and call, so it reaches everything else. A narrower token, an automation or an
 * organization's client is listed everything it may call.
 */
export const listsCore = (principal: Principal | undefined): principal is Principal =>
  hasScope(principal, SCOPES.mcpDiscover) &&
  hasScope(principal, SCOPES.mcpInvoke) &&
  (principal.kind === 'user' || principal.kind === 'delegated');

/** Whether this person, or the instance for them, lists every tool. */
export async function listsEveryTool(ctx: GatewayContext, owner: string): Promise<boolean> {
  return (await readShowAll(ctx.db, owner)) ?? ctx.config.gatewayListAllTools;
}

/** The switch as the API and `tool_listing` answer it. */
async function choiceOf(ctx: GatewayContext, owner: string) {
  const showAll = await readShowAll(ctx.db, owner);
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
export const ToolListingInput = z.object({ showAll: z.boolean().optional() }).strict();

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
        'showAll: list every gateway tool, not only the fixed core.\n\n' +
        'With no argument it reads the choice. It changes only the list, never what may be called or approved: ' +
        'a tool left out is found with mcp_search_tools and called with mcp_read_tool or mcp_call_tool. ' +
        'After a change, list tools again or reconnect.',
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
