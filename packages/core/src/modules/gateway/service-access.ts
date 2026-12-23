import { mayCallHost, type Principal } from '../../auth/principal.js';
import { type ConnectionRow, toConnection, type UpstreamConnection } from '../../upstream/connection-model.js';
import type { GatewayContext } from './context.js';

/**
 * The context a service client with a host limit runs with (ADR 0052): every upstream request, each
 * redirect of it, the sign-in and renewal of an upstream OAuth grant, and every destination it stores
 * must be one of the hosts its owner named. The call paths refuse earlier with a clearer answer. Any
 * other caller gets the context unchanged.
 */
export function serviceScopedContext(ctx: GatewayContext, principal: Principal): GatewayContext {
  return hostLimitedContext(ctx, principal.kind === 'service' ? principal.agentAccess?.hosts : undefined);
}

/**
 * The context for work no request carries a token for (scheduled refreshes and checks, resumed
 * jobs), limited as the last token of the tenant that owns it said: `stored` is its
 * `service_tenants.agent_hosts`. A value that cannot be read allows no host.
 */
export function storedHostContext(ctx: GatewayContext, stored: string | null | undefined): GatewayContext {
  if (stored === null || stored === undefined) return ctx;
  let hosts: string[] = [];
  try {
    const parsed: unknown = JSON.parse(stored);
    if (Array.isArray(parsed)) hosts = parsed.filter((host) => typeof host === 'string');
  } catch {
    // No host.
  }
  return hostLimitedContext(ctx, hosts);
}

/** A connection and the context its tenant's stored host limit gives, in one query. */
export async function storedHostConnection(
  ctx: GatewayContext,
  owner: string,
  id: string,
): Promise<{ gateway: GatewayContext; connection: UpstreamConnection | null }> {
  const row = await ctx.db
    .prepare(
      `SELECT c.*, t.agent_hosts FROM upstream_connections c
       LEFT JOIN service_tenants t ON t.subject = c.owner WHERE c.owner = ? AND c.id = ?`,
    )
    .bind(owner, id)
    .first<ConnectionRow & { agent_hosts: string | null }>();
  return { gateway: storedHostContext(ctx, row?.agent_hosts), connection: row ? toConnection(row) : null };
}

/**
 * Whether the caller may use a connection of its own: one on a host its owner named, or for a REST
 * collection one with an environment there. Costs a query only for a service client with a limit.
 */
export async function reachableConnections(
  ctx: GatewayContext,
  principal: Principal,
): Promise<(connectionId: string) => boolean> {
  if (principal.kind !== 'service' || !principal.agentAccess?.hosts) return () => true;
  const { results } = await ctx.db
    .prepare(
      `SELECT id, url FROM upstream_connections WHERE owner = ? AND kind <> 'rest'
       UNION ALL SELECT connection_id, base_url FROM api_environments WHERE owner = ?`,
    )
    .bind(principal.subject, principal.subject)
    .all<{ id: string; url: string }>();
  const reachable = new Set(results.filter((row) => mayCallHost(principal, row.url)).map((row) => row.id));
  return (connectionId) => reachable.has(connectionId);
}

function hostLimitedContext(ctx: GatewayContext, onlyHosts: readonly string[] | undefined): GatewayContext {
  if (!onlyHosts) return ctx;
  return {
    ...ctx,
    ...ctx.grantsWithin(onlyHosts),
    destinationPolicy: { ...ctx.destinationPolicy, onlyHosts },
    upstreamFetch: (credentialHeaders, options) => ctx.upstreamFetch(credentialHeaders, { ...options, onlyHosts }),
  };
}

/** The account page where the owner sets what a service client may do, or null when this instance has none. */
export function serviceClientsPageUrl(ctx: GatewayContext): string | null {
  const { approvalPageUrl, issuer } = ctx.config;
  return approvalPageUrl === `${issuer}/account/mcp/approvals` ? `${issuer}/account/service-clients` : null;
}

const ownerAt = (ctx: GatewayContext): string => {
  const page = serviceClientsPageUrl(ctx);
  return page ? `at ${page}` : 'where the client was created';
};

/** Why a call to a host outside the owner's limit is refused, and who can change it. */
export function hostRefusal(ctx: GatewayContext, principal: Principal): { message: string; hint: string } {
  return {
    message: `The owner of this service client lets it use only: ${(principal.agentAccess?.hosts ?? []).join(', ')}`,
    hint: `Use one of those servers, or ask the owner to add this one ${ownerAt(ctx)}. A change applies to tokens issued after it.`,
  };
}

/** What a service client's refused call needs next: its owner's setting, or the rule that holds it. */
export function approvalUnavailableHint(ctx: GatewayContext, principal: Principal, reason: string): string {
  if (!reason.startsWith('risk_')) {
    return 'An approval rule covers this call, and nobody can approve for a service client. Use another tool, or have a person make this call with their own token.';
  }
  const unset = principal.agentAccess?.mode === undefined ? ' (it is not set yet)' : '';
  return `To let this client run such calls, its owner sets it to Automatic ${ownerAt(ctx)}${unset}. Until then it can call read-only tools.`;
}
