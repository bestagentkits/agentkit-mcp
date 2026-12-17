import { FAILURE_LOOKBACK_MS } from '../../observability/attention-views.js';
import type { SqlDatabase } from '../../store/sql.js';
import type { UpstreamConnection } from '../../upstream/connection-model.js';
import type { Finding, SourceResult } from './attention-signals.js';
import {
  affectedProfiles,
  type BrokenToolRow,
  changeIdOf,
  changeOf,
  readOwnerBrokenTools,
  readOwnerProfiles,
  reviewLinks,
} from './monitoring-impact.js';
import { BUILTIN_DEFAULT_PROFILE, type ExposureProfile } from './profile-store.js';

/**
 * The `breaking_change` source of the Attention Inbox (ADR 0031, `GATEWAY_MONITORING_ENABLED`): one
 * finding per enabled connection with broken tools (see `monitoring-impact.ts`). Its fingerprint is
 * the rule and the connection, so a change that persists, grows or is redefined again keeps its one
 * incident (the facts carry the current `changeId`), repeated evaluations never add another, and
 * the incident recovers once no broken tool is left. Facts are gateway-written counts, ids and
 * routes only, never a tool description, an upstream error or a profile's own text.
 */

/** What the source reads besides the database: the owner's exposure profiles. */
export interface MonitoringDeps {
  profiles: { list(owner: string, page: { limit: number; offset: number }): Promise<{ items: ExposureProfile[] }> };
}

const route = (id: string) => `/api/v1/connections/${id}`;
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

async function findingOf(
  connection: UpstreamConnection,
  rows: readonly BrokenToolRow[],
  profiles: readonly ExposureProfile[],
  truncated: boolean,
  now: number,
): Promise<Finding> {
  const removed = rows.filter((row) => changeOf(row) === 'removed').length;
  const changed = rows.length - removed;
  const affected = affectedProfiles(
    profiles,
    BUILTIN_DEFAULT_PROFILE,
    connection.id,
    rows.map((row) => row.name),
  );
  const referencing = affected.filter((profile) => profile.relation !== 'connection').length;
  const recentlyUsed = rows.filter((row) => row.last_used_at !== null && now - row.last_used_at <= FAILURE_LOOKBACK_MS);
  const what =
    removed > 0 && changed > 0 ? 'were removed or changed' : removed > 0 ? 'were removed' : 'changed their definition';
  const links = reviewLinks(connection.id);
  return {
    rule: 'breaking_change',
    // Agents relied on these tools when a profile names them or they were called lately.
    severity: referencing > 0 || recentlyUsed.length > 0 ? 'error' : 'warning',
    resourceType: 'connection',
    resourceId: connection.id,
    resourceName: connection.name,
    title: `Approved tools of ${connection.name} ${what} upstream`,
    summary: `${plural(removed, 'approved tool')} no longer listed and ${plural(changed, 'approved tool')} with a changed definition. Agents cannot call them until you review the change; nothing is applied, rebound or approved for you.`,
    facts: {
      changeId: await changeIdOf(rows),
      removedTools: removed,
      changedTools: changed,
      toolsTruncated: truncated,
      profilesReferencing: referencing,
      profilesExposing: affected.length - referencing,
      recentlyUsedTools: recentlyUsed.length,
      skillDependencies: 'unknown',
      impactPath: `${route(connection.id)}/impact`,
      reviewPath: links.consolePath,
    },
    samples: rows.length,
    nextStep: {
      description: `Read the affected tools, profiles and skills with GET ${route(connection.id)}/impact, review each tool with GET ${links.toolsPath}, then approve each reviewed fingerprint with ${links.approve}, or disable a tool you no longer need with PATCH ${route(connection.id)}/tools/{name} {"enabled": false}`,
      method: 'GET',
      path: `${route(connection.id)}/impact`,
      tool: null,
    },
    related: (record) => record.correlation.connectionId === connection.id,
    logSearch: { connectionId: connection.id, action: 'gateway.connection.refresh' },
  };
}

/**
 * Read the source for one owner. `connections` is the owner's list already read (null when it
 * could not be): without it no finding is trusted. Off (`deps` undefined), the source is disabled,
 * so incidents it raised earlier close as `disabled`. A failed read is `unknown`: nothing is raised
 * or recovered. When more broken tools exist than one evaluation reads, the connections past the
 * last one read are left unobserved instead of looking recovered.
 */
export async function monitoringSource(
  db: SqlDatabase,
  deps: MonitoringDeps | undefined,
  owner: string,
  connections: readonly UpstreamConnection[] | null,
  now: number,
): Promise<SourceResult> {
  if (!deps) return { state: 'disabled', findings: [] };
  if (connections === null) return { state: 'unknown', findings: [] };
  let broken: Awaited<ReturnType<typeof readOwnerBrokenTools>>;
  let profiles: ExposureProfile[];
  try {
    broken = await readOwnerBrokenTools(db, owner);
    profiles = await readOwnerProfiles(deps.profiles, owner);
  } catch {
    return { state: 'unknown', findings: [] };
  }
  const byConnection = new Map<string, BrokenToolRow[]>();
  for (const row of broken.rows) {
    const list = byConnection.get(row.connection_id) ?? [];
    list.push(row);
    byConnection.set(row.connection_id, list);
  }
  const lastRead = broken.truncated ? broken.rows.at(-1)?.connection_id : undefined;
  const findings: Finding[] = [];
  const unobserved: string[] = [];
  for (const connection of connections) {
    if (!connection.enabled) continue;
    if (lastRead !== undefined && connection.id > lastRead) {
      unobserved.push(`breaking_change/connection/${connection.id}`);
      continue;
    }
    const rows = byConnection.get(connection.id);
    if (!rows || rows.length === 0) continue;
    findings.push(await findingOf(connection, rows, profiles, connection.id === lastRead, now));
  }
  return { state: 'observed', findings, unobserved };
}
