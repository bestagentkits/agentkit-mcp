import { SCOPES } from '../../auth/scopes.js';
import type { FirstPartyApiModuleOptions, FirstPartyApiTarget } from '../first-party-api/delegation.js';
import { createFirstPartyApiModule } from '../first-party-api/first-party-module.js';
import type { GatewayModule } from '../module.js';
import { CONTRIBUTOR_TOOLS } from './tools.js';

export type { FirstPartyApiModuleOptions as ContributorModuleOptions } from '../first-party-api/delegation.js';

/** Every `contributor_*` tool name, in registration order. */
export const CONTRIBUTOR_TOOL_NAMES: readonly string[] = CONTRIBUTOR_TOOLS.map((spec) => spec.name);
/** The scopes each `contributor_*` tool needs (all of them). */
export const CONTRIBUTOR_TOOL_SCOPES: Readonly<Record<string, readonly string[]>> = Object.fromEntries(
  CONTRIBUTOR_TOOLS.map((spec) => [spec.name, spec.scopes]),
);

const TARGET: FirstPartyApiTarget = {
  moduleId: 'contributor',
  label: 'Contributor API',
  audienceVariable: 'CONTRIBUTOR_API_AUDIENCE',
  baseUrl: (config) => config.contributorApiUrl,
  audience: (config) => config.contributorApiAudience,
};

/**
 * The AgentKit Contributor Program as a first-party module: each `contributor_*` tool exchanges
 * the caller's AgentKit MCP token (RFC 8693) for a short-lived Contributor API token with exactly
 * the scopes the call needs, then calls the Contributor API, which keeps the program, scoring,
 * tiers and review. `account:financial:read` is enforced by the API on revenue fields only, so it is
 * advertised here too and added to the exchange when the caller holds it.
 * Needs the gateway's token-exchange client and `CONTRIBUTOR_API_AUDIENCE`.
 */
export function createContributorModule(options: FirstPartyApiModuleOptions = {}): GatewayModule {
  return createFirstPartyApiModule({
    target: TARGET,
    description:
      'Contributor: read your Contributor Program status, policy, contributions, missions and publications, and propose missions and submit publications through the Contributor API',
    scopes: [SCOPES.contributorRead, SCOPES.contributorWrite, SCOPES.accountFinancialRead],
    tools: CONTRIBUTOR_TOOLS,
    options,
  });
}

/** The module with production defaults. */
export const contributorModule: GatewayModule = createContributorModule();
