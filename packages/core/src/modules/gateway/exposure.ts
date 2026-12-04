import { type CatalogTool, policyRow, type VisibleTool, visibleTools } from '../../catalog/index.js';
import { decide, type PolicyRule, toolRisk } from '../../policy/evaluate.js';
import type { SqlDatabase } from '../../store/sql.js';
import type { GatewayContext } from './context.js';
import { type ExposureProfile, MAX_DIRECT_TOOLS, profileAllowsTool } from './profile-store.js';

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

/** One upstream tool listed as its own MCP tool. */
export interface DirectTool {
  alias: string;
  connectionName: string;
  tool: CatalogTool;
}

export interface Exposure {
  profile: ExposureProfile;
  direct: DirectTool[];
}

async function shortHash(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return Array.from(digest.subarray(0, HASH_CHARS / 2), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * The stable alias of a tool: `<connection>__<tool>` when that is already a safe, unambiguous name
 * of at most {@link MAX_ALIAS_LENGTH} characters. Otherwise (a character outside `[A-Za-z0-9_-]`,
 * too long, or a connection name containing `__` or ending, or a tool name starting, with `_`, which
 * would make the split ambiguous) unsafe characters become `_`, the name is cut to fit, and `_` plus
 * 8 hex characters of SHA-256 over `<connection>/<tool>` (unambiguous, as connection names never
 * contain `/`) are appended. Unhashed aliases
 * are therefore injective: the first `__` always ends the connection name. `salt` derives a further
 * candidate when two hashed aliases collide.
 */
export async function toolAlias(connectionName: string, toolName: string, salt = 0): Promise<string> {
  const raw = `${connectionName}${ALIAS_SEPARATOR}${toolName}`;
  const plain =
    salt === 0 &&
    raw.length <= MAX_ALIAS_LENGTH &&
    !ALIAS_UNSAFE_CHAR.test(raw) &&
    !connectionName.includes(ALIAS_SEPARATOR) &&
    !connectionName.endsWith('_') &&
    !toolName.startsWith('_');
  if (plain) return raw;
  // Connection names never contain "/", so this input identifies the pair even where `raw` does not.
  const identity = `${connectionName}/${toolName}`;
  const hash = await shortHash(salt === 0 ? identity : `${identity}#${salt}`);
  return `${raw.replace(ALIAS_UNSAFE_CHARS, '_').slice(0, MAX_ALIAS_LENGTH - HASH_CHARS - 1)}_${hash}`;
}

/** Every policy rule of the owner, both actions, in one query. */
export async function loadOwnerPolicies(db: SqlDatabase, owner: string): Promise<PolicyRule[]> {
  const { results } = await db
    .prepare('SELECT id, level, target, action, effect FROM policies WHERE owner = ? ORDER BY id')
    .bind(owner)
    .all<PolicyRule>();
  return results;
}

/** A JSON Schema object a host can take as a tool's `inputSchema` (MCP requires `type: "object"`). */
function isObjectSchema(schema: Record<string, unknown> | null): schema is Record<string, unknown> {
  return schema !== null && schema.type === 'object';
}

/**
 * Whether one visible tool may be listed directly: in the profile, an object input schema, and both
 * discoverable and invocable under the owner's policies. The `invoke` decision applies the state
 * gates first, so a disabled, quarantined, drifted (current fingerprint not the approved one) or
 * stale tool is never listed, nor is any tool a policy denies. A tool that needs approval is listed;
 * calling it asks for approval as `mcp_call_tool` does.
 */
function exposable(owner: string, profile: ExposureProfile, rules: readonly PolicyRule[], entry: VisibleTool): boolean {
  const { tool } = entry;
  if (!profileAllowsTool(profile, tool.connectionId, tool.name) || !isObjectSchema(tool.inputSchema)) return false;
  const row = policyRow(tool);
  if (decide({ subject: owner, action: 'discover', tool: row }, rules).effect !== 'allow') return false;
  return decide({ subject: owner, action: 'invoke', tool: row }, rules).effect !== 'deny';
}

const byName = (a: VisibleTool, b: VisibleTool) =>
  a.connectionName.localeCompare(b.connectionName) || a.tool.name.localeCompare(b.tool.name);

const byUse = (a: VisibleTool, b: VisibleTool) =>
  b.tool.useCount - a.tool.useCount || (b.tool.lastUsedAt ?? 0) - (a.tool.lastUsedAt ?? 0) || byName(a, b);

const reference = (tool: CatalogTool) => `${tool.connectionId}/${tool.name}`;

/** Pinned tools that are exposable, in the profile's pinned order. */
function pinnedFirst(profile: ExposureProfile, candidates: readonly VisibleTool[]): VisibleTool[] {
  const byReference = new Map(candidates.map((entry) => [reference(entry.tool), entry]));
  return profile.pinned.flatMap((ref) => byReference.get(ref) ?? []);
}

/** The tools the profile's mode lists directly, in listing order and within the mode's limit. */
function selectDirect(profile: ExposureProfile, candidates: VisibleTool[]): VisibleTool[] {
  if (profile.mode === 'on_demand') return [];
  const pinned = pinnedFirst(profile, candidates);
  const chosen = new Set(pinned.map((entry) => reference(entry.tool)));
  const rest = candidates.filter((entry) => !chosen.has(reference(entry.tool)));
  if (profile.mode === 'direct') return [...pinned, ...rest.sort(byName)].slice(0, MAX_DIRECT_TOOLS);
  // Hybrid fills the remaining slots only with read-only tools that were actually used.
  const used = rest.filter((entry) => entry.tool.useCount > 0 && toolRisk(policyRow(entry.tool)).risk === 'read');
  return [...pinned, ...used.sort(byUse)].slice(0, profile.hybridLimit);
}

/** Give each selected tool its alias, skipping (deterministically) any that cannot be made unique. */
async function withAliases(selected: readonly VisibleTool[], reserved: ReadonlySet<string>): Promise<DirectTool[]> {
  const taken = new Set(reserved);
  const direct: DirectTool[] = [];
  for (const entry of selected) {
    let alias: string | undefined;
    for (let salt = 0; salt < 3 && alias === undefined; salt += 1) {
      const candidate = await toolAlias(entry.connectionName, entry.tool.name, salt);
      if (!taken.has(candidate)) alias = candidate;
    }
    if (alias === undefined) continue;
    taken.add(alias);
    direct.push({ alias, connectionName: entry.connectionName, tool: entry.tool });
  }
  return direct;
}

/**
 * The owner's effective profile and the upstream tools it lists directly, computed per request
 * because serving is stateless. Cost: one D1 query for the profile, and for `direct` and `hybrid`
 * two more (the owner's visible catalog joined with its connections, and the owner's policies), so
 * at most 3 queries whatever the catalog size; nothing contacts an upstream. `reserved` names the
 * statically registered tools an alias must never shadow.
 */
export async function resolveExposure(
  ctx: GatewayContext,
  owner: string,
  reserved: ReadonlySet<string> = new Set(),
): Promise<Exposure> {
  const profile = await ctx.profiles.effective(owner);
  if (profile.mode === 'on_demand') return { profile, direct: [] };
  const [tools, rules] = await Promise.all([visibleTools(ctx.db, owner), loadOwnerPolicies(ctx.db, owner)]);
  const candidates = tools.filter((entry) => exposable(owner, profile, rules, entry));
  return { profile, direct: await withAliases(selectDirect(profile, candidates), reserved) };
}
