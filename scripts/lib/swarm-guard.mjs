const FLAGS = ['SWARM_ENABLED', 'SWARM_GITHUB_ENABLED', 'SWARM_OWNER_ONLY'];

/**
 * What the gateway needs to start with the Swarm settings of an environment in its wrangler.jsonc: the
 * problems that must stop a deploy, and the secrets that must exist. Both are empty while Swarm is off.
 *
 * The gateway also reads other spellings, such as "1". Only "true" and "false" are accepted here, so that
 * no spelling can be on for the gateway and off for this check.
 */
export function swarmGuard({ vars = {}, services = [] }) {
  const problems = FLAGS.filter((name) => ![undefined, 'true', 'false'].includes(vars[name])).map(
    (name) => `${name} must be "true" or "false", or be left out`,
  );
  const [swarm, github, ownerOnly] = FLAGS.map((name) => vars[name] === 'true');
  if (github && !swarm) problems.push('SWARM_GITHUB_ENABLED needs SWARM_ENABLED: set both or remove both');
  const needed = [...(swarm ? ['SWARM_RUNTIME'] : []), ...(swarm && github ? ['SWARM_GITHUB'] : [])];
  for (const name of needed) {
    if (!services.some(({ binding }) => binding === name)) {
      problems.push(`Swarm is on without the service binding ${name}`);
    }
  }
  // The gateway does not start with SWARM_OWNER_ONLY and nobody named.
  const secrets = ['SWARM_RUNTIME_KEY', ...(ownerOnly ? ['SWARM_OPENCODE_OWNER'] : [])];
  return { problems, secrets: swarm ? secrets : [] };
}
