import type {
  ApprovalView,
  ConnectionView,
  SwarmApprovalView,
  SwarmLimitsView,
  SwarmRunView,
} from '@agentkit-mcp/core/console-api';
import { createContext } from 'preact';
import { useContext } from 'preact/hooks';
import { connectionTone, holds } from '../format.js';
import { type ResourceState, useConsole, useResource } from '../state.js';
import { groupRuns, splitRequests } from '../swarm.js';
import { readRuns } from '../swarm-feed.js';

/** How often the sidebar, Home and Needs you re-read what is waiting, while the page is visible. */
const REFRESH_MS = 60_000;
const PAGE = 50;

/** One shared read of what the owner may need to act on; every surface uses it rather than polling again. */
export interface ShellData {
  /** Absent when Swarm is off or the session may not manage it. */
  swarm: boolean;
  manage: boolean;
  runs: ResourceState<{ runs: SwarmRunView[]; more: boolean }>;
  swarmApprovals: ResourceState<{ approvals: SwarmApprovalView[] }>;
  limits: ResourceState<SwarmLimitsView>;
  approvals: ResourceState<{ items: ApprovalView[]; nextOffset: number | null }>;
  connections: ResourceState<{ items: ConnectionView[] }>;
  /** What waits for the person; `null` until something could be read. */
  waiting: { count: number; more: boolean } | null;
  /** Connections that need the person (sign-in, error). */
  troubled: ConnectionView[];
}

export const ShellDataContext = createContext<ShellData | null>(null);

export function useShellData(): ShellData {
  const value = useContext(ShellDataContext);
  if (!value) throw new Error('useShellData outside ShellDataContext');
  return value;
}

export function useLoadShellData(): ShellData {
  const { client, session, capabilities } = useConsole();
  const swarm =
    holds(session.scopes, 'swarm:manage') &&
    capabilities?.modules.some(({ id, enabled }) => id === 'swarm' && enabled) === true;
  const manage = holds(session.scopes, 'mcp:manage');
  const runs = useResource(swarm ? () => readRuns(client) : null, [swarm], REFRESH_MS);
  const swarmApprovals = useResource(
    swarm ? () => client.get('GET /swarm/approvals', {}, { limit: PAGE }) : null,
    [swarm],
    REFRESH_MS,
  );
  const limits = useResource(swarm ? () => client.get('GET /swarm/limits') : null, [swarm], REFRESH_MS);
  const approvals = useResource(
    manage ? () => client.get('GET /approvals', {}, { status: 'pending', limit: PAGE }) : null,
    [manage],
    REFRESH_MS,
  );
  const connections = useResource(
    manage ? () => client.get('GET /connections', {}, { limit: PAGE }) : null,
    [manage],
    REFRESH_MS,
  );

  const read = [runs.last, swarmApprovals.last, approvals.last].some(Boolean);
  const requests = swarmApprovals.last?.data.approvals ?? [];
  const waiting = read
    ? {
        count:
          (approvals.last?.data.items.length ?? 0) +
          splitRequests(requests).waiting.length +
          groupRuns(runs.last?.data.runs ?? []).needsYou.length,
        more: approvals.last?.data.nextOffset != null || requests.length === PAGE || runs.last?.data.more === true,
      }
    : null;
  const troubled = (connections.last?.data.items ?? []).filter((connection) => {
    const tone = connectionTone(connection.status, connection.enabled);
    return tone === 'warn' || tone === 'error';
  });
  return { swarm, manage, runs, swarmApprovals, limits, approvals, connections, waiting, troubled };
}
