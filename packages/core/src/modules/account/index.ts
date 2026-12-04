import { SCOPES } from '../../auth/scopes.js';
import type { FirstPartyApiModuleOptions, FirstPartyApiTarget } from '../first-party-api/delegation.js';
import { createFirstPartyApiModule } from '../first-party-api/first-party-module.js';
import type { GatewayModule } from '../module.js';
import { ACCOUNT_TOOLS } from './tools.js';

export type { FirstPartyApiModuleOptions as AccountModuleOptions } from '../first-party-api/delegation.js';

/** Every `account_*` tool name, in registration order. */
export const ACCOUNT_TOOL_NAMES: readonly string[] = ACCOUNT_TOOLS.map((spec) => spec.name);
/** The scopes each `account_*` tool needs (all of them). */
export const ACCOUNT_TOOL_SCOPES: Readonly<Record<string, readonly string[]>> = Object.fromEntries(
  ACCOUNT_TOOLS.map((spec) => [spec.name, spec.scopes]),
);

const TARGET: FirstPartyApiTarget = {
  moduleId: 'account',
  label: 'Account API',
  audienceVariable: 'ACCOUNT_API_AUDIENCE',
  baseUrl: (config) => config.accountApiUrl,
  audience: (config) => config.accountApiAudience,
};

/**
 * The AgentKit account dashboard as a first-party module: each `account_*` tool exchanges the
 * caller's AgentKit MCP token (RFC 8693) for a short-lived Account API token with exactly the scopes
 * the call needs, then calls the Account API, which keeps every figure, eligibility and policy.
 * Needs the gateway's token-exchange client and `ACCOUNT_API_AUDIENCE`.
 */
export function createAccountModule(options: FirstPartyApiModuleOptions = {}): GatewayModule {
  return createFirstPartyApiModule({
    target: TARGET,
    description:
      'Account: read your AgentKit orders, licenses, updates, referrals, money, teams and security, and manage teams and sessions through the Account API',
    scopes: [
      SCOPES.accountRead,
      SCOPES.accountLicensesRead,
      SCOPES.accountFinancialRead,
      SCOPES.accountUpgradesWrite,
      SCOPES.accountTeamsRead,
      SCOPES.accountTeamsManage,
      SCOPES.accountSecurityRead,
      SCOPES.accountSecurityManage,
    ],
    tools: ACCOUNT_TOOLS,
    options,
  });
}

/** The module with production defaults. */
export const accountModule: GatewayModule = createAccountModule();
