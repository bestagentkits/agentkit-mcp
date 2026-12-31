import type { CallToolResult } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import type { GatewayConfig } from '../../config.js';
import { logFailure } from '../../observability/log-line.js';
import { toolError } from '../../tools/tool-results.js';
import type { UpstreamConnection } from '../../upstream/connection-model.js';
import { type GatewayContext, GatewayUnavailableError } from './context.js';
import { type ExposureProfile, profileAllowsConnection } from './profile-store.js';

export const ServerRef = z.string().min(1).max(32).describe('Name from mcp_list_servers');
export const ToolRef = z.string().min(1).max(128).describe('Upstream tool name');
export const DISCOVERY_ANNOTATIONS = { readOnlyHint: true, idempotentHint: true, openWorldHint: false } as const;

/** A console page of this instance, or null when it serves no console. */
export function consoleLink(config: Pick<GatewayConfig, 'consoleEnabled' | 'resourceUrl'>, path = ''): string | null {
  return config.consoleEnabled ? `${new URL(config.resourceUrl).origin}/console${path}` : null;
}

/** Run a tool handler, turning an unusable gateway (keyring) or an unexpected error into a tool error. */
export async function guarded(run: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof GatewayUnavailableError) return toolError('gateway_unavailable', error.message);
    logFailure('gateway.tool', 'tool_failed', error);
    return toolError('internal_error', 'The gateway could not complete this call');
  }
}

/**
 * The owner's enabled connection with this name, or a ready tool error. With `profile`, a connection
 * the profile excludes answers the same `server_not_found`.
 */
export async function enabledServer(
  ctx: GatewayContext,
  owner: string,
  name: string,
  profile?: ExposureProfile,
): Promise<UpstreamConnection | CallToolResult> {
  const connection = await ctx.connections.getByName(owner, name);
  if (!connection?.enabled || (profile && !profileAllowsConnection(profile, connection.id))) {
    return toolError('server_not_found', `No enabled server named "${name}"`, 'List servers with mcp_list_servers.');
  }
  return connection;
}

export function isToolResult(value: UpstreamConnection | CallToolResult): value is CallToolResult {
  return 'content' in value;
}
