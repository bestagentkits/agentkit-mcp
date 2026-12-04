import { toolNameHash } from '../../catalog/index.js';
import { type CatalogToolRow, decide, type PolicyRule, toolRisk } from '../../policy/evaluate.js';
import { NOT_READ_ONLY_HINTED, type SqlDatabase } from '../../store/sql.js';
import { CONNECTION_NAME } from '../../upstream/connection-model.js';
import type { GatewayContext } from './context.js';
import { type ExposureProfile, MAX_DIRECT_TOOLS, profileAllowsConnection, profileAllowsTool } from './profile-store.js';

/**
 * Longest direct tool name. MCP allows 128 characters, but widely used model APIs accept tool names
 * of at most 64 characters from `[A-Za-z0-9_-]`, so aliases stay inside both.
 */
export const MAX_ALIAS_LENGTH = 64;
/** Separates the connection name from the tool name in an alias. */
export const ALIAS_SEPARATOR = '__';
const ALIAS_UNSAFE_CHAR = /[^A-Za-z0-9_-]/;
const ALIAS_UNSAFE_CHARS = /[^A-Za-z0-9_-]/g;
const HASH_CHARS = 8;
/** The tail every hashed alias ends with, and that no plain alias may end with. */
const HASHED_TAIL = /_[0-9a-f]{8}$/;

/** One upstream tool as exposure reads it: the listed fields plus what policy decisions need. */
export interface ExposedTool {
  connectionId: string;
  name: string;
  title: string | null;
  description: string | null;
  inputSchema: Record<string, unknown> | null;
  annotations: Record<string, unknown> | null;
  fingerprint: string;
  /** The catalog columns the policy evaluator reads. */
  row: CatalogToolRow;
}

/** One upstream tool listed as its own MCP tool. */
export interface DirectTool {
  alias: string;
  connectionName: string;
  tool: ExposedTool;
}

export interface Exposure {
  profile: ExposureProfile;
  direct: DirectTool[];
}

/**
 * The alias of a tool, a pure function of its connection name and tool name, so listing order, pins
 * and usage never change it. `<connection>__<tool>` when that is a safe, unambiguous name of at most
 * {@link MAX_ALIAS_LENGTH} characters. Otherwise unsafe characters become `_`, the name is cut to
 * fit and `_` plus {@link toolNameHash} is appended. Unambiguous means the first `__` ends the
 * connection name (no `__` in it and no trailing `_`, no leading `_` on the tool name), and the tool
 * name does not itself end like a hashed alias (`_` and 8 hex digits). So plain aliases never end
 * that way and hashed ones always do: a plain alias can never equal a hashed one, and two plain
 * aliases are equal only for the same connection and tool. Connection names are at most 32
 * characters, so the cut never reaches the `<connection>__` prefix. Two hashed aliases can still
 * collide (32 bits of hash); such an alias is neither listed nor callable.
 */
export async function toolAlias(connectionName: string, toolName: string): Promise<string> {
  const raw = `${connectionName}${ALIAS_SEPARATOR}${toolName}`;
  const plain =
    raw.length <= MAX_ALIAS_LENGTH &&
    !ALIAS_UNSAFE_CHAR.test(raw) &&
    !connectionName.includes(ALIAS_SEPARATOR) &&
    !connectionName.endsWith('_') &&
    !toolName.startsWith('_') &&
    !HASHED_TAIL.test(toolName);
  if (plain) return raw;
  const prefix = raw.replace(ALIAS_UNSAFE_CHARS, '_').slice(0, MAX_ALIAS_LENGTH - HASH_CHARS - 1);
  return `${prefix}_${await toolNameHash(toolName)}`;
}

/** Every policy rule of the owner, both actions, in one query. */
export async function loadOwnerPolicies(db: SqlDatabase, owner: string): Promise<PolicyRule[]> {
  const { results } = await db
    .prepare('SELECT id, level, target, action, effect FROM policies WHERE owner = ? ORDER BY id')
    .bind(owner)
    .all<PolicyRule>();
  return results;
}

/** The owner's rules that can apply to one tool, both actions, in one query. */
async function loadToolPolicies(
  db: SqlDatabase,
  owner: string,
  connectionId: string,
  toolName: string,
): Promise<PolicyRule[]> {
  const { results } = await db
    .prepare(
      `SELECT id, level, target, action, effect FROM policies
       WHERE owner = ? AND ((level = 'user' AND target = '*') OR (level = 'connection' AND target = ?)
         OR (level = 'tool' AND target = ?))
       ORDER BY id`,
    )
    .bind(owner, connectionId, `${connectionId}/${toolName}`)
    .all<PolicyRule>();
  return results;
}

/** The catalog columns exposure reads; never the output schema. */
const COLUMNS = `t.connection_id, t.owner, t.name, t.title, t.description, t.input_schema, t.annotations,
  t.fingerprint, t.approved_fingerprint, t.risk, t.state, t.enabled, t.discovered_at`;

interface ExposureRow extends CatalogToolRow {
  title: string | null;
  description: string | null;
  input_schema: string;
}

function parseObject(json: string | null): Record<string, unknown> | null {
  if (!json) return null;
  try {
    const value: unknown = JSON.parse(json);
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function toExposedTool(row: ExposureRow): ExposedTool {
  return {
    connectionId: row.connection_id,
    name: row.name,
    title: row.title,
    description: row.description,
    inputSchema: parseObject(row.input_schema),
    annotations: parseObject(row.annotations),
    fingerprint: row.fingerprint,
    row: {
      connection_id: row.connection_id,
      owner: row.owner,
      name: row.name,
      fingerprint: row.fingerprint,
      approved_fingerprint: row.approved_fingerprint,
      annotations: row.annotations,
      risk: row.risk,
      state: row.state,
      enabled: row.enabled,
      discovered_at: row.discovered_at,
    },
  };
}

/**
 * Whether one tool may be exposed directly: in the profile, an object input schema (MCP requires
 * one), and both discoverable and invocable under the owner's policies. The `invoke` decision applies
 * the state gates first, so a disabled, quarantined, drifted (current fingerprint not the approved
 * one) or stale tool is never exposed, nor is any tool a policy denies. A tool that needs approval
 * is exposed; calling it asks for approval as `mcp_call_tool` does.
 */
function exposable(owner: string, profile: ExposureProfile, rules: readonly PolicyRule[], tool: ExposedTool): boolean {
  if (!profileAllowsTool(profile, tool.connectionId, tool.name) || tool.inputSchema?.type !== 'object') return false;
  if (decide({ subject: owner, action: 'discover', tool: tool.row }, rules).effect !== 'allow') return false;
  return decide({ subject: owner, action: 'invoke', tool: tool.row }, rules).effect !== 'deny';
}

/**
 * Whether hybrid mode may list a tool without the owner pinning it: it is a `read` the gateway can
 * stand behind, and the owner's policies let it run without approval. A `read` resting only on the
 * upstream's `readOnlyHint` (a `hinted` read) counts only when the owner trusts that connection's
 * annotations; otherwise an upstream could earn a listing by claiming to be safe.
 */
function autoFillable(
  owner: string,
  rules: readonly PolicyRule[],
  trusted: ReadonlySet<string>,
  tool: ExposedTool,
): boolean {
  const { risk, hinted } = toolRisk(tool.row);
  if (risk !== 'read' || (hinted && !trusted.has(tool.connectionId))) return false;
  return decide({ subject: owner, action: 'invoke', tool: tool.row }, rules).effect === 'allow';
}

/**
 * What the owner's user and connection rules say about every tool of one connection, ignoring the
 * tool rules (which can only exclude more): whether its tools can be exposed at all, and whether they
 * can run without approval. Lets the catalog queries skip whole connections, so a `LIMIT` is not
 * spent on rows that would be dropped.
 */
function connectionVerdict(owner: string, connectionId: string, rules: readonly PolicyRule[]) {
  const broad = rules.filter((rule) => rule.level !== 'tool');
  const probe: CatalogToolRow = {
    connection_id: connectionId,
    owner,
    name: '',
    fingerprint: 'probe',
    approved_fingerprint: 'probe',
    annotations: null,
    risk: 'read',
    state: 'active',
    enabled: 1,
    discovered_at: 0,
  };
  const discover = decide({ subject: owner, action: 'discover', tool: probe }, broad).effect;
  const invoke = decide({ subject: owner, action: 'invoke', tool: probe }, broad).effect;
  return { exposable: discover === 'allow' && invoke !== 'deny', fillable: discover === 'allow' && invoke === 'allow' };
}

/** `<connectionId>/<toolName>` references as `[connectionId, toolName]` pairs, kept only for `connections`. */
function referencePairs(references: readonly string[], connections: ReadonlyMap<string, string>): [string, string][] {
  return references.flatMap((reference): [string, string][] => {
    const slash = reference.indexOf('/');
    const connectionId = reference.slice(0, slash);
    return slash > 0 && connections.has(connectionId) ? [[connectionId, reference.slice(slash + 1)]] : [];
  });
}

/** Rows for explicit references, one primary key lookup each. */
async function rowsByReference(db: SqlDatabase, owner: string, pairs: readonly [string, string][]) {
  if (pairs.length === 0) return [];
  const { results } = await db
    .prepare(
      `SELECT ${COLUMNS} FROM json_each(?) j
       JOIN catalog_tools t ON t.connection_id = json_extract(j.value, '$[0]') AND t.name = json_extract(j.value, '$[1]')
       WHERE t.owner = ?`,
    )
    .bind(JSON.stringify(pairs), owner)
    .all<ExposureRow>();
  return results;
}

/**
 * The first `limit` exposable-looking rows of the given connections, in (connection id, name) order.
 * Served by the partial index `catalog_tools_exposable` in index order, so it reads about `limit`
 * rows whatever the catalog size.
 */
async function directRows(db: SqlDatabase, owner: string, connectionIds: readonly string[], limit: number) {
  const { results } = await db
    .prepare(
      `SELECT ${COLUMNS} FROM catalog_tools t
       WHERE t.connection_id IN (SELECT value FROM json_each(?)) AND t.owner = ? AND t.enabled = 1 AND t.state = 'active'
         AND json_extract(t.input_schema, '$.type') = 'object'
       ORDER BY t.connection_id, t.name LIMIT ?`,
    )
    .bind(JSON.stringify(connectionIds), owner, limit)
    .all<ExposureRow>();
  return results;
}

/** A hybrid candidate with the usage columns its ranking merges on. */
interface UsedRow extends ExposureRow {
  use_count: number;
  last_used_at: number | null;
}

/**
 * The `limit` most used read-risk rows of the given connections (optionally only the listed tools),
 * most used first; with `verifiedOnly`, only rows without the upstream's read-only hint. Served in
 * index order by the partial index `catalog_tools_used_read` or `catalog_tools_used_verified`, so
 * it reads about `limit` rows whatever the catalog size.
 */
async function usedRows(
  db: SqlDatabase,
  owner: string,
  connectionIds: readonly string[],
  tools: readonly string[] | null,
  limit: number,
  verifiedOnly: boolean,
): Promise<UsedRow[]> {
  if (connectionIds.length === 0) return [];
  const onlyTools = tools === null ? '' : " AND (t.connection_id || '/' || t.name) IN (SELECT value FROM json_each(?))";
  const verified = verifiedOnly ? ` AND ${NOT_READ_ONLY_HINTED}` : '';
  const { results } = await db
    .prepare(
      `SELECT ${COLUMNS}, t.use_count, t.last_used_at FROM catalog_tools t
       WHERE t.owner = ? AND t.enabled = 1 AND t.state = 'active' AND t.use_count > 0 AND t.risk = 'read'${verified}
         AND t.connection_id IN (SELECT value FROM json_each(?))${onlyTools}
         AND json_extract(t.input_schema, '$.type') = 'object'
       ORDER BY t.use_count DESC, t.last_used_at DESC, t.name, t.connection_id LIMIT ?`,
    )
    .bind(owner, JSON.stringify(connectionIds), ...(tools === null ? [] : [JSON.stringify(tools)]), limit)
    .all<UsedRow>();
  return results;
}

/** The order the `catalog_tools_used_*` indexes keep: most used, most recently used, name, connection. */
function byUse(a: UsedRow, b: UsedRow): number {
  return (
    b.use_count - a.use_count ||
    (b.last_used_at ?? 0) - (a.last_used_at ?? 0) ||
    compare(a.name, b.name) ||
    compare(a.connection_id, b.connection_id)
  );
}

/**
 * The hybrid candidates: the most used reads of connections whose annotations the owner trusts
 * (hinted or not) and the most used verified reads of the others, as two bounded index-ordered
 * queries merged by use.
 */
async function hybridRows(
  db: SqlDatabase,
  owner: string,
  trusted: readonly string[],
  untrusted: readonly string[],
  tools: readonly string[] | null,
  limit: number,
): Promise<UsedRow[]> {
  const [vouched, verified] = await Promise.all([
    usedRows(db, owner, trusted, tools, limit, false),
    usedRows(db, owner, untrusted, tools, limit, true),
  ]);
  return [...vouched, ...verified].sort(byUse).slice(0, limit);
}

const reference = (tool: ExposedTool) => `${tool.connectionId}/${tool.name}`;

/** Code-unit order, as the catalog index sorts (connection id, then tool name). */
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const byConnectionAndName = (a: ExposedTool, b: ExposedTool) =>
  compare(a.connectionId, b.connectionId) || compare(a.name, b.name);

/** Alias each selected tool; an alias two tools share, or a reserved name, is dropped for both. */
async function withAliases(
  selected: readonly ExposedTool[],
  names: ReadonlyMap<string, string>,
  reserved: ReadonlySet<string>,
): Promise<DirectTool[]> {
  const direct: DirectTool[] = [];
  for (const tool of selected) {
    const connectionName = names.get(tool.connectionId);
    if (connectionName === undefined) continue;
    direct.push({ alias: await toolAlias(connectionName, tool.name), connectionName, tool });
  }
  const counts = new Map<string, number>();
  for (const entry of direct) counts.set(entry.alias, (counts.get(entry.alias) ?? 0) + 1);
  return direct.filter((entry) => counts.get(entry.alias) === 1 && !reserved.has(entry.alias));
}

/**
 * The owner's effective profile and the upstream tools it lists directly, computed per request
 * because serving is stateless. Cost: one D1 query for the profile; for `direct` and `hybrid` four
 * more (the owner's enabled connections, its policies, the pinned tools by primary key and one
 * bounded catalog query), so at most 5 queries; `hybrid` runs a second catalog query when some
 * connections' annotations are trusted and others are not, so at most 6. Each catalog query reads only the columns a listing
 * needs and about as many rows as it may list: at most {@link MAX_DIRECT_TOOLS} in `direct` mode and
 * `hybridLimit` in `hybrid` mode, plus the pins and one row per tool-level policy (which may drop a
 * row), whatever the catalog size. Nothing contacts an upstream. `reserved` names the statically
 * registered tools an alias must never shadow.
 */
export async function resolveExposure(
  ctx: GatewayContext,
  owner: string,
  reserved: ReadonlySet<string> = new Set(),
): Promise<Exposure> {
  const profile = await ctx.profiles.effective(owner);
  if (profile.mode === 'on_demand') return { profile, direct: [] };
  const [connections, rules] = await Promise.all([
    ctx.db
      .prepare('SELECT id, name, trust_annotations FROM upstream_connections WHERE owner = ? AND enabled = 1')
      .bind(owner)
      .all<{ id: string; name: string; trust_annotations: number }>(),
    loadOwnerPolicies(ctx.db, owner),
  ]);
  const names = new Map<string, string>();
  const trusted: string[] = [];
  const untrusted: string[] = [];
  for (const { id, name, trust_annotations } of connections.results) {
    if (!profileAllowsConnection(profile, id)) continue;
    const verdict = connectionVerdict(owner, id, rules);
    if (verdict.exposable) names.set(id, name);
    if (verdict.fillable) (trust_annotations === 1 ? trusted : untrusted).push(id);
  }
  if (names.size === 0) return { profile, direct: [] };
  const pins = referencePairs(profile.pinned, names);
  // Each tool-level rule may drop at most one row, so fetching that many more keeps the result full.
  const slack = rules.filter((rule) => rule.level === 'tool').length;
  const limit = profile.mode === 'direct' ? MAX_DIRECT_TOOLS : profile.hybridLimit;
  const wanted = limit + pins.length + slack;
  const [pinnedRows, restRows] = await Promise.all([
    rowsByReference(ctx.db, owner, pins),
    profile.mode === 'hybrid'
      ? limit <= pins.length
        ? Promise.resolve([])
        : hybridRows(ctx.db, owner, trusted, untrusted, profile.tools, wanted)
      : profile.tools === null
        ? directRows(ctx.db, owner, [...names.keys()], wanted)
        : rowsByReference(ctx.db, owner, referencePairs(profile.tools, names)),
  ]);
  const keep = (tool: ExposedTool) => exposable(owner, profile, rules, tool);
  const byReference = new Map(pinnedRows.map((row) => [`${row.connection_id}/${row.name}`, toExposedTool(row)]));
  const pinned = profile.pinned.flatMap((ref) => byReference.get(ref) ?? []).filter(keep);
  const chosen = new Set(pinned.map(reference));
  let rest = restRows.map(toExposedTool).filter((tool) => !chosen.has(reference(tool)) && keep(tool));
  if (profile.mode === 'hybrid') {
    const vouched = new Set(trusted);
    rest = rest.filter((tool) => autoFillable(owner, rules, vouched, tool));
  } else if (profile.tools !== null) rest.sort(byConnectionAndName);
  return { profile, direct: await withAliases([...pinned, ...rest].slice(0, limit), names, reserved) };
}

/** Why a direct call names no tool: no exposable tool has that alias, or more than one does. */
export type DirectCallMiss = 'not_found' | 'ambiguous';

/** The `<connection>__` prefixes of an alias that could be connection names. */
function connectionNamesIn(alias: string): string[] {
  const names: string[] = [];
  for (let at = alias.indexOf(ALIAS_SEPARATOR); at > 0; at = alias.indexOf(ALIAS_SEPARATOR, at + 1)) {
    const name = alias.slice(0, at);
    if (CONNECTION_NAME.test(name)) names.push(name);
  }
  return names;
}

/**
 * The exposable tool a direct call names, resolved without reading the catalog: a plain alias splits
 * at its first `__` into connection and tool name (one primary key lookup); a hashed alias is looked
 * up by its connection prefix and stored `name_hash` (one indexed lookup). Each candidate is checked
 * by recomputing its alias, and must be exposable under the effective profile and the tool's
 * policies (one more query). Any exposable tool resolves, not only the ones the mode lists, so a tool
 * a host saw listed stays callable after usage reorders a hybrid listing.
 */
export async function resolveDirectCall(
  ctx: GatewayContext,
  owner: string,
  profile: ExposureProfile,
  alias: string,
): Promise<DirectTool | DirectCallMiss> {
  if (profile.mode === 'on_demand' || alias.length > MAX_ALIAS_LENGTH) return 'not_found';
  type Row = ExposureRow & { connection_name: string; connection_enabled: number };
  const select = `SELECT ${COLUMNS}, c.name AS connection_name, c.enabled AS connection_enabled`;
  let rows: Row[];
  if (HASHED_TAIL.test(alias)) {
    const candidates = connectionNamesIn(alias);
    if (candidates.length === 0) return 'not_found';
    ({ results: rows } = await ctx.db
      .prepare(
        `${select} FROM json_each(?) j
         JOIN upstream_connections c ON c.owner = ? AND c.name = j.value
         JOIN catalog_tools t ON t.connection_id = c.id AND t.owner = c.owner
         WHERE t.name_hash = ? LIMIT 32`,
      )
      .bind(JSON.stringify(candidates), owner, alias.slice(-HASH_CHARS))
      .all<Row>());
  } else {
    const at = alias.indexOf(ALIAS_SEPARATOR);
    if (at <= 0) return 'not_found';
    ({ results: rows } = await ctx.db
      .prepare(
        `${select} FROM upstream_connections c
         JOIN catalog_tools t ON t.connection_id = c.id AND t.owner = c.owner
         WHERE c.owner = ? AND c.name = ? AND t.name = ?`,
      )
      .bind(owner, alias.slice(0, at), alias.slice(at + ALIAS_SEPARATOR.length))
      .all<Row>());
  }
  const matches: Row[] = [];
  for (const row of rows) {
    if ((await toolAlias(row.connection_name, row.name)) === alias) matches.push(row);
  }
  if (matches.length > 1) return 'ambiguous';
  const [row] = matches;
  if (row?.connection_enabled !== 1) return 'not_found';
  const tool = toExposedTool(row);
  const rules = await loadToolPolicies(ctx.db, owner, tool.connectionId, tool.name);
  if (!exposable(owner, profile, rules, tool)) return 'not_found';
  return { alias, connectionName: row.connection_name, tool };
}
