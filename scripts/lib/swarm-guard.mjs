/**
 * What the gateway needs to start with the Swarm settings of an environment in its wrangler.jsonc: the
 * service bindings that are not declared, and the secrets that must exist. Empty while Swarm is off.
 */
export function swarmGuard({ vars = {}, services = [] }) {
  if (vars.SWARM_ENABLED !== 'true') return { unbound: [], secrets: [] };
  const needed = ['SWARM_RUNTIME', ...(vars.SWARM_GITHUB_ENABLED === 'true' ? ['SWARM_GITHUB'] : [])];
  return {
    unbound: needed.filter((name) => !services.some(({ binding }) => binding === name)),
    secrets: ['SWARM_RUNTIME_KEY'],
  };
}
