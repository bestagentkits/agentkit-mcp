import { hasScope, SCOPES } from '../../auth/scopes.js';
import type { Principal } from '../../auth/verifier.js';
import type { GatewayConfig } from '../../config.js';
import { hasMemory } from '../../memory/model.js';

/**
 * Who is registered the tools a chat sets itself up with. Registration and every text that names one
 * of these tools (prompts, next steps) read the same answer, so no caller is sent to a tool they do
 * not have.
 */

const person = (principal: Principal | undefined) => principal?.kind === 'user' || principal?.kind === 'delegated';

/** `mcp_add_server` (ADR 0088). */
export const canAddServer = (config: GatewayConfig, principal: Principal | undefined): boolean =>
  config.consoleEnabled && hasScope(principal, SCOPES.mcpDiscover) && person(principal);

/** `memory` (ADR 0089). */
export const canUseMemory = (config: GatewayConfig, principal: Principal | undefined): boolean =>
  config.memoryEnabled && hasMemory(principal) && hasScope(principal, SCOPES.mcpInvoke);

/** `mcp_save_workflow` (ADR 0088). */
export const canSaveWorkflow = (config: GatewayConfig, principal: Principal | undefined): boolean =>
  config.gatewayWorkflowsEnabled && hasScope(principal, SCOPES.mcpInvoke) && person(principal);

/** `observability_list_approvals`. */
export const canListApprovals = (config: GatewayConfig, principal: Principal | undefined): boolean =>
  config.observabilityEnabled && hasScope(principal, SCOPES.observabilityRead);
