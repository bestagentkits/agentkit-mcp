import { SCOPES } from '../../auth/scopes.js';
import type { GatewayModule } from '../module.js';
import { buildWithAkContentSource, buildWithAkScopeChallenge } from './content.js';
import { type BuildWithAkModuleOptions, contextLoader } from './delegation.js';
import { BUILD_WITH_AK_MODULE_ID, missingBuildWithAkSettings } from './legacy-endpoint.js';
import { registerBuildWithAkTools } from './tools.js';

export { MAX_API_RESPONSE_BYTES } from './api-client.js';
export type { BuildWithAkModuleOptions } from './delegation.js';
export {
  duplicateBuildWithAkWarning,
  isLegacyBuildWithAkUrl,
  LEGACY_BUILD_WITH_AK_HOSTS,
  servesBuildWithAk,
} from './legacy-endpoint.js';
export {
  MAX_PAYLOAD_BASE64_CHARS,
  MAX_PAYLOAD_BYTES,
  TOOL_NAMES as BUILD_WITH_AK_TOOL_NAMES,
  TOOL_SCOPES as BUILD_WITH_AK_TOOL_SCOPES,
} from './tools.js';

/**
 * Build with AK as a first-party module: the standalone Build with AK MCP's tools, prompts and
 * resources, served by the gateway. Each remote call exchanges the caller's AgentKit MCP token
 * (RFC 8693) for a short-lived Build with AK API token with exactly the scope the call needs, then
 * calls the Build with AK REST API, which keeps ownership, quota, moderation, media and analytics.
 * Needs the gateway's token-exchange client and `BUILD_WITH_AK_AUDIENCE`; no database (audit events go to the configured sink).
 */
export function createBuildWithAkModule(options: BuildWithAkModuleOptions = {}): GatewayModule {
  const load = contextLoader(options);
  return {
    id: BUILD_WITH_AK_MODULE_ID,
    area: 'Build with AK listings',
    description: 'Build with AK: author, submit and review your product listings through the Build with AK API',
    scopes: [SCOPES.buildWithAkRead, SCOPES.buildWithAkWrite],
    available(services) {
      const missing = missingBuildWithAkSettings(services.config);
      return missing.length === 0 ? { ok: true } : { ok: false, reason: `needs ${missing.join(' and ')}` };
    },
    registerTools(server, services, principal) {
      // Each tool is listed only with its own scope; calling one without it answers the scope challenge.
      if (!principal) return;
      registerBuildWithAkTools(server, principal, () => load(services));
    },
    dynamicContent(services, principal) {
      return buildWithAkContentSource(principal, () => load(services));
    },
    scopeChallenge: buildWithAkScopeChallenge,
  };
}

/** The module with production defaults. */
export const buildWithAkModule: GatewayModule = createBuildWithAkModule();
