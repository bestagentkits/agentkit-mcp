import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import type { Principal } from '../../auth/verifier.js';
import { jsonResult, toolError } from '../../tools/tool-results.js';
import type { UpstreamConnection } from '../../upstream/connection-model.js';
import { type ConnectionHealth, connectionHealth } from './connection-health.js';
import type { GatewayContext } from './context.js';
import { DISCOVERY_ANNOTATIONS, guarded, ServerRef } from './meta-shared.js';
import { checkSetup, leastCalls, MAX_CHECKED_TOOLS, parseTarget, SetupReport, workflowTargets } from './run-setup.js';
import { getWorkflowByName } from './workflow-store.js';

const OAuthSummary = z.object({
  issuer: z.string(),
  resource: z.string(),
  /** How many scopes the grant holds; the scope text itself is the authorization server's. */
  scopeCount: z.number(),
  expiresAt: z.number().nullable(),
  refreshable: z.boolean(),
  registration: z.string(),
  obtainedAt: z.number(),
});

const Health = z.object({
  status: z.string(),
  enabled: z.boolean(),
  lastSuccessAt: z.number().nullable(),
  lastErrorAt: z.number().nullable(),
  lastErrorCode: z.string().nullable(),
  lastRefreshedAt: z.number().nullable(),
  negotiatedVersion: z.string().nullable(),
  auth: z.object({ type: z.string(), oauth: OAuthSummary.optional() }),
  hint: z.string().nullable(),
});

/** The auth summary for the model: the OAuth scope text replaced by its token count. */
function modelAuth({ oauth, ...auth }: ConnectionHealth['auth']) {
  if (!oauth) return auth;
  const { scope, ...rest } = oauth;
  return { ...auth, oauth: { ...rest, scopeCount: scope ? scope.split(' ').filter(Boolean).length : 0 } };
}

/**
 * One connection's diagnosis as the model sees it, shared by `mcp_diagnose` and the diagnostics
 * resource: the health view without the free-text last error (which can carry upstream-authored
 * text), so the model gets only the gateway's code and fixed hint, and with the OAuth scope text
 * replaced by its count. The owner reads the full message through the REST route.
 */
export async function diagnosisView(ctx: GatewayContext, connection: UpstreamConnection) {
  const { lastError: _upstreamText, auth, ...health } = await connectionHealth(ctx, connection);
  return { server: connection.name, id: connection.id, health: { ...health, auth: modelAuth(auth) } };
}

/** One tool, two answers: a server's health, or the setup report of a run (ADR 0058). */
const DiagnoseAnswer = z.object({
  server: z.string().optional(),
  id: z.string().optional(),
  health: Health.optional(),
  ...SetupReport.partial().shape,
});

/**
 * `mcp_diagnose` with `server`: the caller's own connection health, the secret-free view of
 * `GET /api/v1/connections/:id/health` without its free-text `lastError` (which may quote the
 * upstream) and with only the number of OAuth scopes (the scope text comes from the authorization
 * server and may carry anything a scope allows), including the error code and the next-step hint
 * naming the exact REST route.
 * Read-only, so it sits under `mcp:discover` without touching separation of duties: it contacts no
 * upstream, refreshes no token and changes nothing. Disabled connections are included, because
 * "it is disabled" is itself a diagnosis.
 *
 * Without `server` it answers whether a run can start: what `tools`, a saved `workflow` or, with
 * neither, every enabled server still needs, with one link for the owner. A caller that may call tools
 * also gets the sign-ins that end soon renewed, as its calls would.
 */
export function registerDiagnoseTool(
  server: McpServer,
  principal: Principal,
  load: () => Promise<GatewayContext>,
): void {
  const owner = principal.subject;
  server.registerTool(
    'mcp_diagnose',
    {
      title: 'Check a run',
      description:
        'Before a run, find everything it still needs, with one link for the owner. With server: its health.\n\n' +
        'Pass the tools the run will call, or a workflow; with neither, every enabled server is checked. If `ready` is false, ask the owner once to open `setupUrl`, then check again. Expired sign-ins, missing keys, changed tools and used-up calls are found here instead of in the middle of the run; sign-ins that end soon are renewed.\n\n' +
        'With `server` it answers its status, last success and last error code, and does not contact it. A person makes the fixes (sign in, replace a key, test).',
      inputSchema: z
        .object({
          server: ServerRef.optional(),
          tools: z
            .array(z.string().min(1).max(200))
            .min(1)
            .max(MAX_CHECKED_TOOLS)
            .optional()
            .describe('"server/tool" or "server"'),
          workflow: z.string().min(1).max(128).optional(),
        })
        .strict(),
      outputSchema: DiagnoseAnswer,
      annotations: DISCOVERY_ANNOTATIONS,
    },
    ({ server: name, tools, workflow }) =>
      guarded(async () => {
        const ctx = await load();
        if (name === undefined) {
          let targets = tools?.map(parseTarget) ?? null;
          let calls = 1;
          if (workflow !== undefined) {
            const saved = ctx.config.gatewayWorkflowsEnabled ? await getWorkflowByName(ctx.db, owner, workflow) : null;
            if (!saved) {
              return toolError(
                'workflow_not_found',
                `No workflow named "${workflow}"`,
                'List workflows with mcp_list_workflows.',
              );
            }
            const steps = workflowTargets(saved.definition);
            calls = leastCalls(steps);
            targets = [...steps, ...(targets ?? [])];
          }
          return jsonResult(await checkSetup(ctx, principal, targets, { calls }));
        }
        if (tools !== undefined || workflow !== undefined) {
          return toolError('invalid_arguments', 'server is checked on its own', 'Name it in tools instead.');
        }
        const connection = await ctx.connections.getByName(owner, name);
        if (!connection) {
          return toolError('server_not_found', `No server named "${name}"`, 'List servers with mcp_list_servers.');
        }
        return jsonResult(await diagnosisView(ctx, connection));
      }),
  );
}
