import type { Scope } from '../../auth/scopes.js';
import type { GatewayModule } from '../module.js';
import { contextLoader, type FirstPartyApiModuleOptions, type FirstPartyApiTarget } from './delegation.js';
import { registerFirstPartyTools, type ToolSpec, toolScopeChallenge } from './tool-kit.js';

/**
 * A first-party module over one of the versioned AgentKit APIs: off unless listed in `MODULES`,
 * available only with the gateway's token-exchange client and the API audience configured, and
 * serving `tools` to callers holding their scopes. No database: audit events go to the configured sink.
 */
export function createFirstPartyApiModule(spec: {
  target: FirstPartyApiTarget;
  description: string;
  scopes: readonly Scope[];
  tools: readonly ToolSpec[];
  options: FirstPartyApiModuleOptions;
}): GatewayModule {
  const { target, tools } = spec;
  const load = contextLoader(target, spec.options);
  return {
    id: target.moduleId,
    description: spec.description,
    scopes: spec.scopes,
    available(services) {
      const missing = [
        ...(services.config.gatewayClient
          ? []
          : ['AGENTKIT_MCP_GATEWAY_CLIENT_ID and AGENTKIT_MCP_GATEWAY_CLIENT_SECRET']),
        ...(target.audience(services.config) ? [] : [target.audienceVariable]),
      ];
      return missing.length === 0 ? { ok: true } : { ok: false, reason: `needs ${missing.join(' and ')}` };
    },
    registerTools(server, services, principal) {
      if (!principal) return;
      registerFirstPartyTools(server, principal, tools, () => load(services));
    },
    scopeChallenge: toolScopeChallenge(tools),
  };
}
