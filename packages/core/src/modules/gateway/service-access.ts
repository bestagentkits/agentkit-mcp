import type { Principal } from '../../auth/principal.js';
import type { GatewayContext } from './context.js';

/**
 * The context a service client with a host limit runs with (ADR 0052): every upstream request, each
 * redirect of it, and every destination it stores must be one of the hosts its owner named. The call
 * paths refuse earlier with a clearer answer; this is the limit none of them can miss. Any other
 * caller gets the context unchanged.
 */
export function serviceScopedContext(ctx: GatewayContext, principal: Principal): GatewayContext {
  const onlyHosts = principal.kind === 'service' ? principal.agentAccess?.hosts : undefined;
  if (!onlyHosts) return ctx;
  return {
    ...ctx,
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
