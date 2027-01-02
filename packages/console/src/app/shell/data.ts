import type {
  ApprovalView,
  ConnectionView,
  SavedSkillView,
  SwarmApprovalView,
  SwarmLimitsView,
  SwarmRunView,
  UploadedSkillView,
} from '@agentkit-mcp/core/console-api';
import { createContext } from 'preact';
import { useContext, useEffect, useRef } from 'preact/hooks';
import type { ApiResult, ConsoleClient } from '../api.js';
import { connectionTone, holds } from '../format.js';
import { readUploads } from '../pages/skill-uploads.js';
import { type ResourceState, useConsole, useResource } from '../state.js';
import { groupRuns, splitRequests } from '../swarm.js';
import { readRuns } from '../swarm-feed.js';

/** How often the sidebar, Home and Needs you re-read what is waiting, while the page is visible. */
const REFRESH_MS = 60_000;
/** Returning to the tab re-reads at once, but not on every quick flip. */
const WAKE_MS = 10_000;
const PAGE = 50;
const CONNECTIONS_PAGE = 100;

/** Whether the public capability document was read yet. */
export type CapabilitiesState = 'loading' | 'failed' | 'read';
/** A page that shows shell data re-reads it on arrival. */
export type DataPage = 'home' | 'needs' | 'spending' | null;
/** What the owner's permissions say about every agent: the Stop all switch. */
export type AgentsState = 'working' | 'stopped' | 'unknown';

/** One shared read of what the owner may need to act on; every surface uses it rather than polling again. */
export interface ShellData {
  /** False when Swarm is known to be off or the session may not manage it. */
  swarm: boolean;
  manage: boolean;
  runs: ResourceState<{ runs: SwarmRunView[]; more: boolean }>;
  swarmApprovals: ResourceState<{ approvals: SwarmApprovalView[] }>;
  limits: ResourceState<SwarmLimitsView>;
  approvals: ResourceState<{ items: ApprovalView[]; nextOffset: number | null }>;
  connections: ResourceState<{ items: ConnectionView[]; nextOffset?: number | null }>;
  savedSkills: ResourceState<{ items: SavedSkillView[] }>;
  /** The skill library's own skills, for those agents wrote that wait. */
  uploads: ResourceState<UploadedSkillView[]>;
  /** What waits for the person; `null` until something could be read. */
  waiting: { count: number; more: boolean } | null;
  /** Connections that need the person (sign-in, error). */
  troubled: ConnectionView[];
  /** A source behind `waiting` has not answered yet. */
  checking: boolean;
  /** A source behind `waiting` failed or could not be known, so zero does not mean nothing waits. */
  unchecked: boolean;
  agents: AgentsState;
}

export const ShellDataContext = createContext<ShellData | null>(null);

export function useShellData(): ShellData {
  const value = useContext(ShellDataContext);
  if (!value) throw new Error('useShellData outside ShellDataContext');
  return value;
}

/** Enabled connections whose server sign-in lapsed: only the person can renew them. */
export const needsSignIn = (connections: readonly ConnectionView[]): ConnectionView[] =>
  connections.filter((connection) => connection.enabled && connection.status === 'auth_required');

/** Skills saved from chat, for those that wait; none on a gateway with memory off. */
export async function readSavedSkills(client: ConsoleClient): Promise<ApiResult<{ items: SavedSkillView[] }>> {
  const read = await client.get('GET /memory/skills');
  if (read.ok || read.code !== 'memory_unavailable') return read;
  return { ok: true, data: { items: [] }, status: 200, receivedAt: read.receivedAt };
}

/** Uploaded and agent-written skills; none on a gateway without the skill library. */
export async function readWrittenSkills(client: ConsoleClient): Promise<ApiResult<UploadedSkillView[]>> {
  const read = await readUploads(client);
  if (read.ok || read.code !== 'skill_library_unavailable') return read;
  return { ok: true, data: [], status: 200, receivedAt: read.receivedAt };
}

/** Whether every source answered, and whether any answer cannot be relied on. */
export function checkState(
  sources: readonly Pick<ResourceState<unknown>, 'result'>[],
  capabilities: CapabilitiesState,
  wantsSwarm: boolean,
  partial: boolean,
): { checking: boolean; unchecked: boolean } {
  return {
    checking: (wantsSwarm && capabilities === 'loading') || sources.some(({ result }) => result === undefined),
    unchecked:
      partial || (wantsSwarm && capabilities === 'failed') || sources.some(({ result }) => result && !result.ok),
  };
}

export function useLoadShellData(capabilitiesState: CapabilitiesState, page: DataPage): Omit<ShellData, 'agents'> {
  const { client, session, capabilities } = useConsole();
  const wantsSwarm = holds(session.scopes, 'swarm:manage');
  // Swarm is read unless the gateway positively said it is off: not knowing is not "nothing there".
  const swarm =
    wantsSwarm && (!capabilities || capabilities.modules.some(({ id, enabled }) => id === 'swarm' && enabled));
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
    manage ? () => client.get('GET /connections', {}, { limit: CONNECTIONS_PAGE }) : null,
    [manage],
    REFRESH_MS,
  );
  const savedSkills = useResource(manage ? () => readSavedSkills(client) : null, [manage], REFRESH_MS);
  const uploads = useResource(manage ? () => readWrittenSkills(client) : null, [manage], REFRESH_MS);

  const reload = (which: DataPage | 'all') => {
    const states: ResourceState<unknown>[] =
      which === 'spending'
        ? [limits, runs]
        : [runs, swarmApprovals, limits, approvals, connections, savedSkills, uploads];
    for (const state of states) state.reload();
  };
  const reloadRef = useRef(reload);
  reloadRef.current = reload;
  const arrived = useRef(false);
  useEffect(() => {
    // The first page is covered by the initial read.
    if (arrived.current && page) reloadRef.current(page);
    arrived.current = true;
  }, [page]);
  useEffect(() => {
    let last = Date.now();
    const wake = () => {
      if (document.visibilityState !== 'visible' || Date.now() - last < WAKE_MS) return;
      last = Date.now();
      reloadRef.current('all');
    };
    document.addEventListener('visibilitychange', wake);
    return () => document.removeEventListener('visibilitychange', wake);
  }, []);

  const read = [runs.last, swarmApprovals.last, approvals.last, connections.last, savedSkills.last, uploads.last].some(
    Boolean,
  );
  const skills = savedSkills.last?.data.items ?? [];
  const requests = swarmApprovals.last?.data.approvals ?? [];
  const connected = connections.last?.data.items ?? [];
  const waiting = read
    ? {
        count:
          (approvals.last?.data.items.length ?? 0) +
          needsSignIn(connected).length +
          skills.filter((skill) => skill.waiting).length +
          (uploads.last?.data ?? []).filter((skill) => skill.waiting).length +
          splitRequests(requests).waiting.length +
          groupRuns(runs.last?.data.runs ?? []).needsYou.length,
        more: approvals.last?.data.nextOffset != null || requests.length === PAGE || runs.last?.data.more === true,
      }
    : null;
  const troubled = connected.filter((connection) => {
    const tone = connectionTone(connection.status, connection.enabled);
    return tone === 'warn' || tone === 'error';
  });
  const sources = [
    ...(manage ? [approvals, connections, savedSkills, uploads] : []),
    ...(swarm ? [swarmApprovals, runs] : []),
  ];
  const checks = checkState(sources, capabilitiesState, wantsSwarm, connections.last?.data.nextOffset != null);
  return {
    swarm,
    manage,
    runs,
    swarmApprovals,
    limits,
    approvals,
    connections,
    savedSkills,
    uploads,
    waiting,
    troubled,
    ...checks,
  };
}
