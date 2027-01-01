import { type OwnerScope, ownerScope } from '../../store/owner-scope.js';
import { batchChanges, type SqlDatabase, type SqlStatement } from '../../store/sql.js';

/**
 * How a host sees the owner's upstream tools:
 * - `on_demand`: only the gateway meta-tools; upstream tools are found and called through them.
 * - `direct`: every exposable tool in the profile is also listed as its own MCP tool.
 * - `hybrid` (the default): the meta-tools plus the tools the owner pinned, at most `hybridLimit`.
 *
 * Only tools of MCP servers are ever listed; API operations and database reads are not (ADR 0091).
 */
export type ExposureMode = 'on_demand' | 'direct' | 'hybrid';
export const EXPOSURE_MODES: readonly ExposureMode[] = ['on_demand', 'direct', 'hybrid'];

export const DEFAULT_EXPOSURE_MODE: ExposureMode = 'hybrid';
/** Pinned tools a hybrid profile lists at most unless it sets its own limit. */
export const DEFAULT_HYBRID_LIMIT = 20;
/** Largest `hybridLimit`, which also caps the pinned tools. */
export const MAX_HYBRID_LIMIT = 50;
/** Most direct tools a `direct` profile lists; the rest stay reachable through the meta-tools. */
export const MAX_DIRECT_TOOLS = 200;
/** Most profiles one owner may hold. */
export const MAX_PROFILES_PER_OWNER = 20;
/** Most connection ids, and tool references, one profile may name. */
export const MAX_PROFILE_CONNECTIONS = 50;
export const MAX_PROFILE_TOOLS = 500;
/** Profile names, the same shape as connection names. */
export const PROFILE_NAME = /^[a-z][a-z0-9_-]{0,31}$/;

/** An owner's exposure profile. The built-in default has no id and is never stored. */
export interface ExposureProfile {
  id: string | null;
  name: string;
  isDefault: boolean;
  mode: ExposureMode;
  hybridLimit: number;
  /** Connection ids the profile exposes; null exposes every connection, including later ones. */
  connections: string[] | null;
  /** `<connectionId>/<toolName>` references the profile exposes; null exposes every tool. */
  tools: string[] | null;
  /** `<connectionId>/<toolName>` references listed first as direct tools in `hybrid` and `direct`. */
  pinned: string[];
  createdAt: number | null;
  updatedAt: number | null;
}

/** What applies while an owner has stored no default profile. */
export const BUILTIN_DEFAULT_PROFILE: ExposureProfile = Object.freeze({
  id: null,
  name: 'default',
  isDefault: true,
  mode: DEFAULT_EXPOSURE_MODE,
  hybridLimit: DEFAULT_HYBRID_LIMIT,
  connections: null,
  tools: null,
  pinned: [],
  createdAt: null,
  updatedAt: null,
}) as ExposureProfile;

/** The writable fields of a profile; validated by the REST layer before they reach the store. */
export interface ProfileFields {
  name: string;
  mode: ExposureMode;
  hybridLimit: number;
  connections: string[] | null;
  tools: string[] | null;
  pinned: string[];
}

export type ProfileWriteResult =
  | { ok: true; profile: ExposureProfile }
  | { ok: false; reason: 'not_found' | 'name_taken' | 'limit_reached' | 'conflict' };

/**
 * Every write raises `updated_at` past its stored value, even within one millisecond, so a stored
 * profile's `updated_at` is also its revision: two writes never leave the same value behind.
 */
const BUMP_UPDATED_AT = 'updated_at = MAX(?, updated_at + 1)';

interface ProfileRow {
  id: string;
  owner: string;
  name: string;
  is_default: number;
  mode: string;
  hybrid_limit: number;
  connections: string | null;
  tools: string | null;
  pinned: string;
  created_at: number;
  updated_at: number;
}

/** Whether the profile exposes a connection. */
export function profileAllowsConnection(profile: ExposureProfile, connectionId: string): boolean {
  return profile.connections === null || profile.connections.includes(connectionId);
}

/** Whether the profile exposes one tool of a connection. */
export function profileAllowsTool(profile: ExposureProfile, connectionId: string, toolName: string): boolean {
  return (
    profileAllowsConnection(profile, connectionId) &&
    (profile.tools === null || profile.tools.includes(`${connectionId}/${toolName}`))
  );
}

/**
 * Whether the profile covers a connection's resources, resource templates and prompts: it exposes
 * the connection and, when it lists tools, at least one tool of that connection. This is the reach
 * the profile gives `mcp_call_tool` and discovery on the connection, in every mode, so a profile
 * that narrows an agent to some connections' tools also narrows their content: with
 * `tools: ["c1/search"]` only c1's content is served, whatever `connections` says.
 */
export function profileCoversConnection(profile: ExposureProfile, connectionId: string): boolean {
  if (!profileAllowsConnection(profile, connectionId)) return false;
  const prefix = `${connectionId}/`;
  return profile.tools === null || profile.tools.some((reference) => reference.startsWith(prefix));
}

/** A stored JSON list of strings; anything malformed reads as an empty list, which exposes nothing. */
function stringList(json: string | null): string[] | null {
  if (json === null) return null;
  try {
    const value: unknown = JSON.parse(json);
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

function toProfile(row: ProfileRow): ExposureProfile {
  const mode = (EXPOSURE_MODES as readonly string[]).includes(row.mode) ? (row.mode as ExposureMode) : 'on_demand';
  return {
    id: row.id,
    name: row.name,
    isDefault: row.is_default === 1,
    // An unknown stored mode fails closed to the meta-tools only.
    mode,
    hybridLimit: Math.min(Math.max(Math.trunc(row.hybrid_limit), 0), MAX_HYBRID_LIMIT),
    connections: stringList(row.connections),
    tools: stringList(row.tools),
    pinned: stringList(row.pinned) ?? [],
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const listJson = (value: string[] | null) => (value === null ? null : JSON.stringify(value));

/**
 * Owner-scoped exposure profiles in `exposure_profiles`. Every query filters on `owner`. At most one
 * profile per owner is the default (a partial unique index backs this); the first profile an owner
 * creates becomes it, and while none is stored {@link BUILTIN_DEFAULT_PROFILE} applies.
 */
export function createProfileStore(db: SqlDatabase, now: () => number = Date.now) {
  async function readBack(owner: string, id: string, name: string): Promise<ProfileRow[]> {
    const { results } = await db
      .prepare('SELECT * FROM exposure_profiles WHERE owner = ? AND (id = ? OR name = ?)')
      .bind(owner, id, name)
      .all<ProfileRow>();
    return results;
  }

  return {
    /** The profile MCP requests of this owner use: the stored default, else the built-in one. One query. */
    async effective(owner: string): Promise<ExposureProfile> {
      const row = await db
        .prepare('SELECT * FROM exposure_profiles WHERE owner = ? AND is_default = 1')
        .bind(owner)
        .first<ProfileRow>();
      return row ? toProfile(row) : BUILTIN_DEFAULT_PROFILE;
    },

    async get(owner: string, id: string): Promise<ExposureProfile | null> {
      const row = await db
        .prepare('SELECT * FROM exposure_profiles WHERE owner = ? AND id = ?')
        .bind(owner, id)
        .first<ProfileRow>();
      return row ? toProfile(row) : null;
    },

    async list(
      owner: string,
      page: { limit: number; offset: number },
    ): Promise<{ items: ExposureProfile[]; nextOffset: number | null }> {
      const { results } = await db
        .prepare('SELECT * FROM exposure_profiles WHERE owner = ? ORDER BY name LIMIT ? OFFSET ?')
        .bind(owner, page.limit + 1, page.offset)
        .all<ProfileRow>();
      return {
        items: results.slice(0, page.limit).map(toProfile),
        nextOffset: results.length > page.limit ? page.offset + page.limit : null,
      };
    },

    /**
     * Create a profile (two queries). It becomes the default when `makeDefault` is set or the owner
     * has no default yet; making it the default and inserting it happen in one batch, guarded by the
     * name and the per-owner cap (counted over `scope`, by default the owner alone), so a refused
     * create never moves the default.
     */
    async create(
      owner: string,
      fields: ProfileFields,
      makeDefault: boolean,
      scope: OwnerScope = ownerScope(owner),
    ): Promise<ProfileWriteResult> {
      const id = crypto.randomUUID();
      const at = now();
      const insertable = `NOT EXISTS (SELECT 1 FROM exposure_profiles WHERE owner = ? AND name = ?)
        AND (SELECT COUNT(*) FROM exposure_profiles WHERE ${scope.sql}) < ?`;
      const guard = [owner, fields.name, ...scope.params, MAX_PROFILES_PER_OWNER] as const;
      const statements: SqlStatement[] = [];
      if (makeDefault) {
        statements.push(
          db
            .prepare(
              `UPDATE exposure_profiles SET is_default = 0, ${BUMP_UPDATED_AT} WHERE owner = ? AND is_default = 1 AND ${insertable}`,
            )
            .bind(at, owner, ...guard),
        );
      }
      statements.push(
        db
          .prepare(
            `INSERT INTO exposure_profiles
               (id, owner, name, is_default, mode, hybrid_limit, connections, tools, pinned, created_at, updated_at)
             SELECT ?, ?, ?, NOT EXISTS (SELECT 1 FROM exposure_profiles WHERE owner = ? AND is_default = 1),
               ?, ?, ?, ?, ?, ?, ?
             WHERE ${insertable}`,
          )
          .bind(
            id,
            owner,
            fields.name,
            owner,
            fields.mode,
            fields.hybridLimit,
            listJson(fields.connections),
            listJson(fields.tools),
            JSON.stringify(fields.pinned),
            at,
            at,
            ...guard,
          ),
      );
      await db.batch(statements);
      const rows = await readBack(owner, id, fields.name);
      const created = rows.find((row) => row.id === id);
      if (created) return { ok: true, profile: toProfile(created) };
      return { ok: false, reason: rows.length > 0 ? 'name_taken' : 'limit_reached' };
    },

    /**
     * Change a profile (two queries). `makeDefault: true` moves the default to it in the same batch;
     * `false` on the default leaves the owner on the built-in default. A rename onto another
     * profile's name changes nothing. With `expectedRevision` (the `updatedAt` the caller read) the
     * whole batch applies only while the stored profile still has it, else `conflict` and nothing
     * changed, so two editors cannot silently overwrite each other.
     */
    async update(
      owner: string,
      id: string,
      fields: ProfileFields,
      makeDefault: boolean | undefined,
      expectedRevision?: number,
    ): Promise<ProfileWriteResult> {
      const at = now();
      const revised = expectedRevision === undefined ? '' : ' AND updated_at = ?';
      const applicable = `EXISTS (SELECT 1 FROM exposure_profiles WHERE owner = ? AND id = ?${revised})
        AND NOT EXISTS (SELECT 1 FROM exposure_profiles WHERE owner = ? AND name = ? AND id <> ?)`;
      const guard = [
        owner,
        id,
        ...(expectedRevision === undefined ? [] : [expectedRevision]),
        owner,
        fields.name,
        id,
      ] as const;
      const statements: SqlStatement[] = [];
      if (makeDefault === true) {
        statements.push(
          db
            .prepare(
              `UPDATE exposure_profiles SET is_default = 0, ${BUMP_UPDATED_AT}
               WHERE owner = ? AND is_default = 1 AND id <> ? AND ${applicable}`,
            )
            .bind(at, owner, id, ...guard),
        );
      }
      const defaultAssignment = makeDefault === undefined ? '' : ', is_default = ?';
      statements.push(
        db
          .prepare(
            `UPDATE exposure_profiles SET name = ?, mode = ?, hybrid_limit = ?, connections = ?, tools = ?, pinned = ?,
               ${BUMP_UPDATED_AT}${defaultAssignment}
             WHERE owner = ? AND id = ? AND ${applicable}`,
          )
          .bind(
            fields.name,
            fields.mode,
            fields.hybridLimit,
            listJson(fields.connections),
            listJson(fields.tools),
            JSON.stringify(fields.pinned),
            at,
            ...(makeDefault === undefined ? [] : [makeDefault ? 1 : 0]),
            owner,
            id,
            ...guard,
          ),
      );
      const results = await db.batch(statements);
      const rows = await readBack(owner, id, fields.name);
      const updated = rows.find((row) => row.id === id);
      if (!updated) return { ok: false, reason: 'not_found' };
      // The guard refused the batch when another profile holds the name, so nothing changed.
      if (rows.some((row) => row.id !== id && row.name === fields.name)) return { ok: false, reason: 'name_taken' };
      if (expectedRevision !== undefined && batchChanges(results.at(-1)) === 0)
        return { ok: false, reason: 'conflict' };
      return { ok: true, profile: toProfile(updated) };
    },

    async remove(owner: string, id: string): Promise<boolean> {
      const result = await db.prepare('DELETE FROM exposure_profiles WHERE owner = ? AND id = ?').bind(owner, id).run();
      return result.meta.changes > 0;
    },
  };
}

export type ProfileStore = ReturnType<typeof createProfileStore>;
