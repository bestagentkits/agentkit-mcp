import type { UpstreamConnection } from '../../upstream/connection-model.js';
import { describeOAuthGrant, type OAuthGrantDescription } from '../../upstream/oauth-grant.js';
import type { GatewayContext } from './context.js';

/**
 * The secret-free health view of one connection, shared by `GET /api/v1/connections/:id/health`,
 * the test action and the `mcp_diagnose` meta-tool. Reading it never contacts an upstream and never
 * changes state: an OAuth grant is decrypted only to summarize it, without refreshing.
 */
/** What to do next for a connection's state, naming the exact route when one applies. */
export function diagnosticHint(connection: UpstreamConnection): string | null {
  const base = `/api/v1/connections/${connection.id}`;
  if (!connection.enabled) return `The connection is disabled; enable it with PATCH ${base} {"enabled": true}`;
  // A scheduled limit keeps the status (connected or pending) and records why the cron could not
  // read the catalog, so it outranks the status-only hints.
  const scheduledLimit =
    connection.lastError !== null && ['budget_exceeded', 'too_large'].includes(connection.lastErrorCode ?? '');
  if (scheduledLimit && (connection.status === 'connected' || connection.status === 'pending')) {
    return `The scheduled refresh cannot read this upstream within its limits; refresh it manually with POST ${base}/refresh`;
  }
  if (connection.status === 'connected') return null;
  if (connection.status === 'pending') return `The connection has not been checked yet; run POST ${base}/test`;
  switch (connection.lastErrorCode ?? connection.status) {
    case 'auth_required':
    case 'authorization_denied':
    case 'issuer_mismatch':
    case 'invalid_grant':
    case 'invalid_client':
    case 'unauthorized_client':
    case 'token_request_failed':
      if (connection.kind === 'rest' && connection.authType !== 'oauth') {
        return `The active environment has no credential its host accepts (none is stored, it was entered for another host, or the upstream rejected it); set one with PATCH ${base} {"credential": ...}, or PUT ${base}/environments/{environmentId}/credential when the environment keeps its own`;
      }
      return connection.authType === 'oauth' || connection.authType === 'none'
        ? `The upstream needs authorization; start it with POST ${base}/oauth/start and open the returned URL, or set an API key or header credential with PATCH ${base}`
        : `The upstream rejected the stored credential; replace it with PATCH ${base} {"credential": ...}`;
    case 'blocked_destination':
      return 'The upstream URL or a redirect target is not an allowed destination; check the URL, then delete and re-add the connection';
    case 'timeout':
    case 'transport_error':
      return `The upstream did not answer; check that it is running and reachable, then run POST ${base}/test`;
    case 'protocol_error':
      return 'The upstream did not answer as an MCP Streamable HTTP server; check that the URL points at its MCP endpoint';
    case 'too_large':
      return 'The upstream tool list exceeds the gateway limits; ask its operator to reduce it';
    default:
      return `Run POST ${base}/test to check the connection again`;
  }
}

/** Connection health for its owner: timestamps, codes and the auth summary, never a secret. */
export function healthView(connection: UpstreamConnection, oauth: OAuthGrantDescription | null) {
  return {
    status: connection.status,
    enabled: connection.enabled,
    lastSuccessAt: connection.lastSuccessAt,
    lastErrorAt: connection.lastErrorAt,
    lastErrorCode: connection.lastErrorCode,
    lastError: connection.lastError,
    lastRefreshedAt: connection.lastRefreshedAt,
    negotiatedVersion: connection.negotiatedVersion,
    auth: { type: connection.authType, ...(oauth ? { oauth } : {}) },
    hint: diagnosticHint(connection),
  };
}

async function oauthSummary(
  gateway: GatewayContext,
  connection: UpstreamConnection,
): Promise<OAuthGrantDescription | null> {
  if (connection.authType !== 'oauth') return null;
  try {
    const grant = (await gateway.connections.peekCredential(connection.owner, connection.id))?.oauth;
    return grant ? describeOAuthGrant(grant) : null;
  } catch {
    return null;
  }
}

export type ConnectionHealth = ReturnType<typeof healthView>;

export async function connectionHealth(
  gateway: GatewayContext,
  connection: UpstreamConnection,
): Promise<ConnectionHealth> {
  return healthView(connection, await oauthSummary(gateway, connection));
}
