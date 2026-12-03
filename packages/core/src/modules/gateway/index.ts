import { hasScope, SCOPES } from '../../auth/scopes.js';
import type { GatewayModule } from '../module.js';
import { contextLoader, type GatewayModuleOptions } from './context.js';
import { registerCallTool } from './meta-call-tool.js';
import { registerDiagnoseTool } from './meta-diagnose-tool.js';
import { registerDiscoveryTools } from './meta-discovery-tools.js';
import { registerGatewayRoutes } from './rest-routes.js';

export { destinationPolicyFor, type GatewayContext, type GatewayModuleOptions } from './context.js';
export { MAX_CONNECTIONS_PER_OWNER, MAX_PENDING_APPROVALS_PER_OWNER, MAX_POLICIES_PER_OWNER } from './limits.js';
export { MAX_BODY_BYTES } from './rest-helpers.js';

/**
 * MCP over MCP: meta-tools to discover and invoke tools of the caller's connected upstream MCP
 * servers under policy and single-use approvals, plus the `/api/v1` management API. Needs a
 * database and the `DATA_ENCRYPTION_KEYS` keyring.
 */
export function createGatewayModule(options: GatewayModuleOptions = {}): GatewayModule {
  const load = contextLoader(options);
  return {
    id: 'gateway',
    description: 'MCP over MCP: policy-governed discovery and invocation of connected upstream MCP tools',
    scopes: [SCOPES.mcpDiscover, SCOPES.mcpInvoke, SCOPES.mcpManage],
    available(services) {
      if (!services.db) return { ok: false, reason: 'needs a database binding' };
      if (!services.config.dataEncryptionKeys) return { ok: false, reason: 'needs DATA_ENCRYPTION_KEYS' };
      return { ok: true };
    },
    registerTools(server, services, principal) {
      // Anonymous callers hold no scope, so they see no gateway tool.
      const context = () => load(services);
      if (hasScope(principal, SCOPES.mcpDiscover)) {
        registerDiscoveryTools(server, principal, context);
        registerDiagnoseTool(server, principal, context);
      }
      if (hasScope(principal, SCOPES.mcpInvoke)) registerCallTool(server, principal, context);
    },
    registerRoutes(app, services) {
      registerGatewayRoutes(app, services, load);
    },
  };
}

/** The gateway module with production defaults (global fetch behind the SSRF guard). */
export const gatewayModule: GatewayModule = createGatewayModule();
