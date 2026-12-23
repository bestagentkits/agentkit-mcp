import type { Principal } from '../auth/principal.js';
import { hasScope, SCOPES } from '../auth/scopes.js';
import type { RunFilter } from './store.js';

/** Whether the token can start runs or call tools itself, and so never speaks for the person. */
export const actsAsAgent = (principal: Principal): boolean =>
  principal.scopes.some((scope) => scope === SCOPES.swarmRun || scope === SCOPES.mcpInvoke);

/**
 * The runs a caller may list: all of the person's on the console's client, those its own client and
 * session started for an agent with `swarm:read`, and null for anyone else.
 */
export function visibleRuns(principal: Principal, deciderClientId: string | undefined): RunFilter | null {
  if (principal.kind !== 'user' && principal.kind !== 'delegated') return null;
  const decides =
    principal.kind === 'user' &&
    principal.clientId === deciderClientId &&
    hasScope(principal, SCOPES.swarmManage) &&
    !actsAsAgent(principal);
  if (decides) return { owner: principal.subject };
  if (!hasScope(principal, SCOPES.swarmRead)) return null;
  return {
    owner: principal.subject,
    client: { clientId: principal.clientId, grantId: principal.grantId ?? null },
  };
}
