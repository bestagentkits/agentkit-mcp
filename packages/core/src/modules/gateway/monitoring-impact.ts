import { HOLD_MARKERS } from '../../catalog/catalog-model.js';
import type { SqlDatabase } from '../../store/sql.js';
import { type ExposureProfile, MAX_PROFILES_PER_OWNER } from './profile-store.js';

/**
 * Connection monitoring impact (ADR 0031): which approved tools of a connection the upstream
 * removed or redefined, and what refers to them. Everything here is read from rows the gateway
 * already keeps (`catalog_tools`, `exposure_profiles`), filtered by the owner and bounded; nothing
 * contacts an upstream, calls a tool or changes a row.
 *
 * A tool is **broken** while all of these hold:
 * - it was approved by fingerprint (never a manager's hold, never a tool still awaiting its first
 *   approval, which was never live);
 * - it is enabled (a tool the owner disabled breaks nothing that still works);
 * - the upstream no longer lists it (`stale`: removed) or lists a definition other than the approved
 *   one (`quarantined` with a different fingerprint: changed).
 *
 * So a breaking change recovers exactly when each broken tool was approved again at its reviewed
 * fingerprint, came back with its approved definition, or was disabled by the owner. A refresh that
 * failed to fetch or parse never changes `catalog_tools` (the previous catalog stays, marked stale
 * in `catalog_refresh_state`), so it can never make a tool look removed.
 */

/** Most broken tools one read returns per connection; `truncated` says when more exist. */
export const MAX_IMPACT_TOOLS = 100;
/** Most broken tools the inbox reads across all of an owner's connections in one evaluation. */
export const MAX_IMPACT_ROWS = 500;

/** SQL over `catalog_tools` selecting the broken tools; binds the two hold markers. */
const BROKEN = `enabled = 1 AND approved_fingerprint IS NOT NULL AND approved_fingerprint NOT IN (?, ?)
  AND (state = 'stale' OR (state = 'quarantined' AND approved_fingerprint <> fingerprint))`;
const HOLDS = [HOLD_MARKERS.tool, HOLD_MARKERS.connection] as const;

export type ToolChange = 'removed' | 'changed';

export interface BrokenToolRow {
  connection_id: string;
  name: string;
  state: string;
  revision: number;
  fingerprint: string;
  approved_fingerprint: string;
  use_count: number | null;
  last_used_at: number | null;
}

export interface AffectedTool {
  name: string;
  change: ToolChange;
  /** The catalog revision of the tool's current (or last listed) definition. */
  revision: number;
  approvedFingerprint: string;
  /** The definition the upstream lists now; for a removed tool, the one it listed last. */
  fingerprint: string;
  /** Calls that reached the upstream through the gateway, and when the last one did. */
  useCount: number;
  lastUsedAt: number | null;
}

/** How a profile refers to a broken tool: pins it, lists it by name, or exposes its whole connection. */
export type ProfileRelation = 'pinned' | 'listed' | 'connection';

export interface AffectedProfile {
  id: string | null;
  name: string;
  isDefault: boolean;
  relation: ProfileRelation;
  /** The broken tools the profile pins or lists; empty for `connection`, which covers every one. */
  tools: string[];
}

/** Skill manifests declare no tool or server dependency, so which skills use a tool is unknown. */
export const SKILL_DEPENDENCIES = {
  status: 'unknown' as const,
  reason:
    'Skill manifests declare no tool or server dependencies, so the gateway cannot tell which skills use these tools; review the skills that mention this connection by hand',
};

export const changeOf = (row: Pick<BrokenToolRow, 'state'>): ToolChange =>
  row.state === 'stale' ? 'removed' : 'changed';

export function affectedTool(row: BrokenToolRow): AffectedTool {
  return {
    name: row.name,
    change: changeOf(row),
    revision: row.revision,
    approvedFingerprint: row.approved_fingerprint,
    fingerprint: row.fingerprint,
    useCount: row.use_count ?? 0,
    lastUsedAt: row.last_used_at ?? null,
  };
}

const COLUMNS = 'connection_id, name, state, revision, fingerprint, approved_fingerprint, use_count, last_used_at';

/** The broken tools of one connection, by name, at most {@link MAX_IMPACT_TOOLS}. */
export async function readBrokenTools(
  db: SqlDatabase,
  owner: string,
  connectionId: string,
): Promise<{ rows: BrokenToolRow[]; truncated: boolean }> {
  const { results } = await db
    .prepare(
      `SELECT ${COLUMNS} FROM catalog_tools WHERE owner = ? AND connection_id = ? AND ${BROKEN} ORDER BY name LIMIT ?`,
    )
    .bind(owner, connectionId, ...HOLDS, MAX_IMPACT_TOOLS + 1)
    .all<BrokenToolRow>();
  return { rows: results.slice(0, MAX_IMPACT_TOOLS), truncated: results.length > MAX_IMPACT_TOOLS };
}

/** Every broken tool of the owner, at most {@link MAX_IMPACT_ROWS}, grouped later per connection. */
export async function readOwnerBrokenTools(
  db: SqlDatabase,
  owner: string,
): Promise<{ rows: BrokenToolRow[]; truncated: boolean }> {
  const { results } = await db
    .prepare(`SELECT ${COLUMNS} FROM catalog_tools WHERE owner = ? AND ${BROKEN} ORDER BY connection_id, name LIMIT ?`)
    .bind(owner, ...HOLDS, MAX_IMPACT_ROWS + 1)
    .all<BrokenToolRow>();
  return { rows: results.slice(0, MAX_IMPACT_ROWS), truncated: results.length > MAX_IMPACT_ROWS };
}

/** Every stored profile of the owner (at most {@link MAX_PROFILES_PER_OWNER}). */
export async function readOwnerProfiles(
  profiles: { list(owner: string, page: { limit: number; offset: number }): Promise<{ items: ExposureProfile[] }> },
  owner: string,
): Promise<ExposureProfile[]> {
  return (await profiles.list(owner, { limit: MAX_PROFILES_PER_OWNER, offset: 0 })).items;
}

/**
 * The profiles that refer to a connection's broken tools: pinning or listing one by name, or
 * exposing every tool of the connection (no tool list), so agents served by it lose those tools.
 * A profile is reported once, with its strongest relation (pinned, then listed, then connection).
 * While no stored profile is the default (none stored, or only non-default ones), the built-in
 * default serves the owner's sessions and exposes every connection, so it is reported too.
 */
export function affectedProfiles(
  profiles: readonly ExposureProfile[],
  builtin: ExposureProfile,
  connectionId: string,
  broken: readonly string[],
): AffectedProfile[] {
  if (broken.length === 0) return [];
  const references = new Set(broken.map((name) => `${connectionId}/${name}`));
  const named = (list: readonly string[]) =>
    list.filter((reference) => references.has(reference)).map((reference) => reference.slice(connectionId.length + 1));
  const out: AffectedProfile[] = [];
  const served = profiles.some((profile) => profile.isDefault) ? profiles : [builtin, ...profiles];
  for (const profile of served) {
    const view = { id: profile.id, name: profile.name, isDefault: profile.isDefault };
    const exposesConnection = profile.connections === null || profile.connections.includes(connectionId);
    const pinned = named(profile.pinned);
    if (pinned.length > 0) {
      out.push({ ...view, relation: 'pinned', tools: [...new Set([...pinned, ...named(profile.tools ?? [])])] });
      continue;
    }
    if (!exposesConnection) continue;
    if (profile.tools !== null) {
      const listed = named(profile.tools);
      if (listed.length > 0) out.push({ ...view, relation: 'listed', tools: listed });
      continue;
    }
    out.push({ ...view, relation: 'connection', tools: [] });
  }
  return out;
}

/**
 * A short, stable id of one change set: the broken tools with their change and current fingerprint.
 * It moves when the change grows, shrinks or is redefined again, so a reader can tell one change
 * from the next while the one incident of the connection stays the same.
 */
export async function changeIdOf(rows: readonly BrokenToolRow[]): Promise<string | null> {
  if (rows.length === 0) return null;
  const text = rows
    .map((row) => `${row.name}\t${changeOf(row)}\t${row.fingerprint}`)
    .sort()
    .join('\n');
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`catalog-change\n${text}`));
  return [...new Uint8Array(digest).slice(0, 8)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Where the owner reviews and approves the change: the management route and the console page. */
export function reviewLinks(connectionId: string) {
  return {
    toolsPath: `/api/v1/connections/${connectionId}/tools`,
    approve: `PATCH /api/v1/connections/${connectionId}/tools/{name} {"approve": true, "fingerprint": "<reviewed fingerprint>"}`,
    consolePath: `/console/connections/${connectionId}`,
  };
}
