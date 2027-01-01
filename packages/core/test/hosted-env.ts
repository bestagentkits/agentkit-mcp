import { production } from '../../../apps/worker/test/wrangler-config.js';
import { SWARM_ON } from './swarm/swarm-harness.js';

/** The hosted gateway's settings (`apps/worker/wrangler.jsonc`), less what names its deployment. */
export function hostedEnv(): Record<string, string> {
  const deployment = /^(MCP_RESOURCE_URL|OAUTH_ISSUER|DEPLOY_ENV|AUTH_MODE|PERMISSION_PRESET)$/;
  return {
    ...Object.fromEntries(Object.entries(production).filter(([name]) => !deployment.test(name))),
    ...SWARM_ON,
    MODULES: 'gateway,build_with_ak,ssh,swarm',
    // Secrets, built here: wrangler.jsonc holds none.
    API_VAULT_DEVICE_GRANT_KEY: 'A'.repeat(43),
    AGENTKIT_MCP_GATEWAY_CLIENT_SECRET: 's'.repeat(40),
  };
}
