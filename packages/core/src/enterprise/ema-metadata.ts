import type { EmaConfig, GatewayConfig } from '../config.js';
import { EMA_POLICY_SCOPES, ID_JAG_GRANT_PROFILE, JWT_BEARER_GRANT } from './ema-model.js';

/** Path of the EMA token endpoint, under the management API prefix so the storage guard covers it. */
export const EMA_TOKEN_PATH = '/api/v1/ema/token';

/** RFC 8414 location of the EMA authorization server's metadata for its issuer identifier. */
export function emaAuthorizationServerMetadataPath(ema: EmaConfig): string {
  const path = new URL(ema.issuer).pathname;
  return `/.well-known/oauth-authorization-server${path === '/' ? '' : path.replace(/\/$/, '')}`;
}

/**
 * RFC 8414 metadata of the gateway's EMA authorization server: a token endpoint that accepts only
 * the RFC 7523 JWT bearer grant carrying an ID-JAG, from confidential clients an organization
 * registered. It has no authorization endpoint (EMA never redirects the user here) and lists no
 * trusted issuer, as the ID-JAG draft requires (section 9.7).
 */
export function emaAuthorizationServerMetadata(config: GatewayConfig, ema: EmaConfig) {
  const origin = new URL(config.resourceUrl).origin;
  return {
    issuer: ema.issuer,
    token_endpoint: `${origin}${EMA_TOKEN_PATH}`,
    grant_types_supported: [JWT_BEARER_GRANT],
    authorization_grant_profiles_supported: [ID_JAG_GRANT_PROFILE],
    token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
    response_types_supported: [],
    scopes_supported: [...EMA_POLICY_SCOPES],
    service_documentation:
      'https://github.com/bestagentkits/agentkit-mcp/blob/dev/docs/adr/0018-enterprise-managed-authorization.md',
  };
}
