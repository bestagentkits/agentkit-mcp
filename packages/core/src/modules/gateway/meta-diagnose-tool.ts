import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import type { Principal } from '../../auth/verifier.js';
import { jsonResult, toolError } from '../../tools/tool-results.js';
import { type ConnectionHealth, connectionHealth } from './connection-health.js';
import type { GatewayContext } from './context.js';
import { DISCOVERY_ANNOTATIONS, guarded, ServerRef } from './meta-shared.js';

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
 * `mcp_diagnose`: the caller's own connection health, the secret-free view of
 * `GET /api/v1/connections/:id/health` without its free-text `lastError` (which may quote the
 * upstream) and with only the number of OAuth scopes (the scope text comes from the authorization
 * server and may carry anything a scope allows), including the error code and the next-step hint
 * naming the exact REST route.
 * Read-only, so it sits under `mcp:discover` without touching separation of duties: it contacts no
 * upstream, refreshes no token and changes nothing. Disabled connections are included, because
 * "it is disabled" is itself a diagnosis.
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
      title: 'Diagnose a connected MCP server',
      description:
        'Show the health of one of your upstream MCP servers: status, last success, last error code and what to do next. ' +
        'Read-only; it does not contact the server. Fixes (authorize, replace a credential, test) are made by a person through the management API.',
      inputSchema: z.object({ server: ServerRef }).strict(),
      outputSchema: z.object({ server: z.string(), id: z.string(), health: Health }),
      annotations: DISCOVERY_ANNOTATIONS,
    },
    ({ server: name }) =>
      guarded(async () => {
        const ctx = await load();
        const connection = await ctx.connections.getByName(owner, name);
        if (!connection) {
          return toolError('server_not_found', `No server named "${name}"`, 'List servers with mcp_list_servers.');
        }
        // The free-text last error can carry upstream-authored text, so the model gets only the
        // gateway's code and fixed hint; the owner reads the full message through the REST route.
        const { lastError: _upstreamText, auth, ...health } = await connectionHealth(ctx, connection);
        return jsonResult({ server: connection.name, id: connection.id, health: { ...health, auth: modelAuth(auth) } });
      }),
  );
}
