import { hasScope, SCOPES } from '../../auth/scopes.js';
import type { Principal } from '../../auth/verifier.js';
import { type CatalogItemPosition, listCatalogItemPage } from '../../catalog/catalog-items.js';
import {
  type CatalogTool,
  capText,
  MAX_DESCRIPTION_CHARS,
  MAX_TITLE_CHARS,
  policyRow,
  visibleTools,
} from '../../catalog/index.js';
import type { CapabilityKind } from '../../decisions/decision-config.js';
import type { Capability } from '../../decisions/decision-engine.js';
import { decide, type PolicyRule, toolRisk } from '../../policy/evaluate.js';
import { callsAutomatically, loadChoice } from '../../policy/permission-choice.js';
import type { SkillEntry, SkillProvider } from '../../skills/skill-provider.js';
import { CONTENT_PAGE_SIZE } from './content-source.js';
import type { GatewayContext } from './context.js';
import { type FederationScope, federationScope, itemOf, promptPage, resourceEntry } from './federated-content.js';
import { firstPartyPrompts } from './first-party-prompts.js';
import { firstPartyResources, POLICY_SUMMARY_URI } from './first-party-resources.js';
import { profileAllowsConnection, profileAllowsTool } from './profile-store.js';
import { reachableConnections } from './service-access.js';

/**
 * Unified capability discovery: the tools, skills, resources and prompts one caller may use,
 * gathered from the same sources and through the same filters the gateway serves them with, before
 * any ranking. A capability enters the set only when every gate the serving path applies passes:
 * the token's scopes, the enabled connection, the effective exposure profile (narrowed for an
 * enterprise principal by the caller's context), the owner's discover and invoke policies, the tool
 * state gates (disabled, quarantined, drifted, stale), an object input schema for tools, and for a
 * service principal no tool that needs a human approval it can never obtain. No upstream MCP server
 * and no model is contacted, and nothing private leaves the gateway; listing skills may warm
 * installed library releases from the public skills registry, exactly as `skills/list` does.
 */

/** Pages of upstream resources, and of upstream prompts, one candidate set reads at most. */
export const MAX_CONTENT_PAGES = 3;

/**
 * Most upstream tools one candidate set holds, in (connection, name) order; past it the set is
 * marked truncated. Far above an ordinary catalog, it bounds the policy and ranking work of one
 * search or route on an owner near the connection and tool limits.
 */
export const MAX_TOOL_CANDIDATES = 2000;

/** Which capability sources a caller may use. */
export interface CandidateAccess {
  /** Upstream tools: finding and calling them. */
  tools: boolean;
  /** Skills from the skills provider (instance and library). */
  skills: boolean;
  /** Gateway-authored resources and prompts. */
  gatewayContent: boolean;
  /** Upstream resources and prompts, which contact the upstream when used. */
  federatedContent: boolean;
  /** The policy summary resource, which shows the owner's whole rule set. */
  policySummary: boolean;
}

/**
 * What an MCP caller may use, from its token's scopes, exactly as the serving paths decide it: an
 * upstream tool needs `mcp:discover` and `mcp:invoke` (as a direct tool does), gateway content
 * `mcp:discover`, upstream content both, the policy summary `mcp:manage` too, skills `skills:read`.
 */
export function mcpAccess(principal: Principal): CandidateAccess {
  const discover = hasScope(principal, SCOPES.mcpDiscover);
  const invoke = discover && hasScope(principal, SCOPES.mcpInvoke);
  return {
    tools: invoke,
    skills: hasScope(principal, SCOPES.skillsRead),
    gatewayContent: discover,
    federatedContent: invoke,
    policySummary: discover && hasScope(principal, SCOPES.mcpManage),
  };
}

/**
 * What the management API previews for an `mcp:manage` token: what the owner's MCP sessions holding
 * `mcp:discover` and `mcp:invoke` may use (the management API already shows the owner's whole
 * catalog to that scope). Skills still need `skills:read` on the token, as everywhere else.
 */
export function managementAccess(principal: Principal): CandidateAccess {
  return {
    tools: true,
    skills: hasScope(principal, SCOPES.skillsRead),
    gatewayContent: true,
    federatedContent: true,
    policySummary: true,
  };
}

export interface CandidateSet {
  candidates: Capability[];
  /** True when a source had more items than one candidate set reads. */
  truncated: boolean;
}

const cap = (text: string | null | undefined) => capText(text ?? '', MAX_DESCRIPTION_CHARS);
const capTitle = (text: string | null | undefined) => (text ? capText(text, MAX_TITLE_CHARS) : null);

function toolCapability(
  owner: string,
  tool: CatalogTool,
  connection: string,
  rules: readonly PolicyRule[],
  canObtainApproval: boolean,
  automatic: boolean,
  environmentId: string | undefined,
): Capability | null {
  if (tool.inputSchema?.type !== 'object') return null;
  const row = policyRow(tool);
  if (decide({ subject: owner, action: 'discover', tool: row }, rules).effect !== 'allow') return null;
  // The invoke decision applies the state gates first: a disabled, quarantined, drifted or stale
  // tool, or one a policy denies, is never a candidate. One that needs approval is, and says so,
  // unless the caller cannot obtain one: the invoke path refuses a service principal every call that
  // needs approval (`approval_unavailable`), since nobody signs in as its tenant to decide it.
  // A REST operation is decided as a call that names no environment: in the active one.
  const invoke = decide(
    {
      subject: owner,
      action: 'invoke',
      tool: row,
      automatic,
      ...(environmentId === undefined ? {} : { environmentId }),
    },
    rules,
  ).effect;
  if (invoke === 'deny') return null;
  const approvalRequired = invoke === 'approval_required';
  if (approvalRequired && !canObtainApproval) return null;
  const { risk } = toolRisk(row);
  return {
    kind: 'tool',
    id: `tool:${connection}/${tool.name}`,
    name: tool.name,
    title: capTitle(tool.title),
    description: cap(tool.description),
    connection,
    source: 'upstream',
    tags: ['tool', 'upstream', `risk:${risk}`, ...(approvalRequired ? ['approval'] : [])],
    version: String(tool.revision),
    digest: tool.fingerprint,
    risk,
    approvalRequired,
    trust: 'upstream',
    compatibility: { native: 'tools/call', fallback: 'mcp_call_tool' },
    use: { via: 'mcp_call_tool', ref: { server: connection, tool: tool.name } },
  };
}

function skillCapability(entry: SkillEntry): Capability {
  return {
    kind: 'skill',
    id: `skill:${entry.uri}`,
    name: entry.frontmatter.name,
    title: null,
    description: cap(entry.frontmatter.description),
    connection: null,
    source: 'skill',
    tags: ['skill'],
    version: null,
    digest: null,
    risk: null,
    approvalRequired: false,
    trust: 'skill_source',
    compatibility: { native: 'resources/read', fallback: 'skills_read' },
    use: { via: 'skills_read', ref: { uri: entry.uri } },
  };
}

interface ContentFields {
  kind: 'resource' | 'prompt';
  /** The URI (resource) or the name (prompt) a host uses it by. */
  ref: string;
  name: string;
  title?: string | null | undefined;
  description?: string | null | undefined;
  connection: string | null;
}

function contentCapability(fields: ContentFields): Capability {
  const upstream = fields.connection !== null;
  const resource = fields.kind === 'resource';
  return {
    kind: fields.kind,
    id: `${fields.kind}:${fields.ref}`,
    name: fields.name,
    title: capTitle(fields.title),
    description: cap(fields.description),
    connection: fields.connection,
    source: upstream ? 'upstream' : 'gateway',
    tags: [fields.kind, upstream ? 'upstream' : 'gateway'],
    version: null,
    digest: null,
    risk: null,
    approvalRequired: false,
    trust: upstream ? 'upstream' : 'gateway',
    compatibility: { native: resource ? 'resources/read' : 'prompts/get', fallback: null },
    use: resource
      ? { via: 'resources/read', ref: { uri: fields.ref } }
      : { via: 'prompts/get', ref: { name: fields.ref } },
  };
}

/**
 * The owner's rules that can apply to some tool of one connection: `decide` applies only user rules
 * (target `*`), the connection's own rules and its tools' and environments' rules (instance rules come
 * from configuration, not this list), so evaluating against this subset decides exactly as the whole
 * list does while each tool's decision scans only its connection's rules.
 */
function connectionRules(rules: readonly PolicyRule[], connectionId: string): PolicyRule[] {
  const prefix = `${connectionId}/`;
  return rules.filter(
    (rule) =>
      rule.level === 'user' ||
      (rule.level === 'connection' && rule.target === connectionId) ||
      ((rule.level === 'tool' || rule.level === 'environment') && rule.target.startsWith(prefix)),
  );
}

/** The active environment of each of the owner's REST connections; read only when a rule names an environment. */
async function activeEnvironments(
  ctx: GatewayContext,
  owner: string,
  rules: readonly PolicyRule[],
): Promise<Map<string, string>> {
  if (!rules.some((rule) => rule.level === 'environment')) return new Map();
  const { results } = await ctx.db
    .prepare('SELECT connection_id, id FROM api_environments WHERE owner = ? AND active = 1')
    .bind(owner)
    .all<{ connection_id: string; id: string }>();
  return new Map(results.map((row) => [row.connection_id, row.id]));
}

/**
 * Upstream tools the caller may call, in (connection, name) order, at most
 * {@link MAX_TOOL_CANDIDATES} of them. Two queries past the scope, the tools and the permission choice,
 * and a third for the active environments of an owner with an environment rule.
 */
async function toolCandidates(
  ctx: GatewayContext,
  principal: Principal,
  scope: FederationScope,
): Promise<{ items: Capability[]; truncated: boolean }> {
  const owner = principal.subject;
  const reachable = await reachableConnections(ctx, principal);
  const connections = new Map(
    scope.all
      .filter(
        (connection) =>
          connection.enabled && profileAllowsConnection(scope.profile, connection.id) && reachable(connection.id),
      )
      .map((connection) => [
        connection.id,
        { name: connection.name, rules: connectionRules(scope.rules, connection.id) },
      ]),
  );
  if (connections.size === 0) return { items: [], truncated: false };
  const canObtainApproval = principal.kind !== 'service';
  // As the invoke path decides.
  const choice = canObtainApproval ? await loadChoice(ctx.db, owner) : null;
  const automatic = callsAutomatically(principal, choice, ctx.config.permissionPreset, ctx.now());
  const environments = await activeEnvironments(ctx, owner, scope.rules);
  const items: Capability[] = [];
  for (const { tool } of await visibleTools(ctx.db, owner)) {
    const connection = connections.get(tool.connectionId);
    if (connection === undefined || !profileAllowsTool(scope.profile, tool.connectionId, tool.name)) continue;
    const capability = toolCapability(
      owner,
      tool,
      connection.name,
      connection.rules,
      canObtainApproval,
      automatic,
      environments.get(tool.connectionId),
    );
    if (!capability) continue;
    if (items.length === MAX_TOOL_CANDIDATES) return { items, truncated: true };
    items.push(capability);
  }
  return { items, truncated: false };
}

/** Up to {@link MAX_CONTENT_PAGES} pages of a keyset-paged source. */
async function pages<T>(
  read: (after: CatalogItemPosition | null) => Promise<{ items: T[]; last: CatalogItemPosition | null; more: boolean }>,
): Promise<{ items: T[]; truncated: boolean }> {
  const items: T[] = [];
  let after: CatalogItemPosition | null = null;
  for (let page = 0; page < MAX_CONTENT_PAGES; page++) {
    const result = await read(after);
    items.push(...result.items);
    if (!result.more || !result.last) return { items, truncated: false };
    after = result.last;
  }
  return { items, truncated: true };
}

async function resourceCandidates(
  ctx: GatewayContext,
  owner: string,
  scope: FederationScope,
  access: CandidateAccess,
): Promise<{ items: Capability[]; truncated: boolean }> {
  const own = access.gatewayContent
    ? firstPartyResources(scope.all)
        .filter((resource) => resource.uri !== POLICY_SUMMARY_URI || access.policySummary)
        .map((resource) => contentCapability({ kind: 'resource', ref: resource.uri, connection: null, ...resource }))
    : [];
  if (!access.federatedContent) return { items: own, truncated: false };
  const names = new Map(scope.federated.map((connection) => [connection.id, connection.name]));
  const federated = await pages(async (after) => {
    const page = await listCatalogItemPage(ctx.db, owner, 'resource', [...names.keys()], after, CONTENT_PAGE_SIZE);
    const items = await Promise.all(
      page.rows.map(async (row) => {
        const connection = names.get(row.connectionId) ?? '';
        const entry = await resourceEntry(itemOf(row, connection));
        if (!entry) return null;
        const { name, title, description } = row.definition;
        return contentCapability({ kind: 'resource', ref: entry.uri, name, title, description, connection });
      }),
    );
    return { items: items.filter((item) => item !== null), last: page.last, more: page.more };
  });
  return { items: [...own, ...federated.items], truncated: federated.truncated };
}

async function promptCandidates(
  ctx: GatewayContext,
  owner: string,
  scope: FederationScope,
  access: CandidateAccess,
): Promise<{ items: Capability[]; truncated: boolean }> {
  const own = access.gatewayContent
    ? firstPartyPrompts().map((prompt) =>
        contentCapability({
          kind: 'prompt',
          ref: prompt.name,
          name: prompt.name,
          title: prompt.title,
          description: prompt.description,
          connection: null,
        }),
      )
    : [];
  if (!access.federatedContent) return { items: own, truncated: false };
  const federated = await pages(async (after) => {
    const page = await promptPage(ctx, owner, scope, after, CONTENT_PAGE_SIZE);
    const items = page.prompts.map(({ alias, item }) =>
      contentCapability({
        kind: 'prompt',
        ref: alias,
        name: item.definition.name,
        title: item.definition.title,
        description: item.definition.description,
        connection: item.connectionName,
      }),
    );
    return { items, last: page.last, more: page.more };
  });
  return { items: [...own, ...federated.items], truncated: federated.truncated };
}

/** An empty source, for a kind the caller did not ask for or may not use. */
const NONE: { items: Capability[]; truncated: boolean } = { items: [], truncated: false };

/**
 * Every capability of the requested kinds the caller may use. Costs 3 queries for the scope (only
 * when a gateway kind is requested), two or three for tools, and up to {@link MAX_CONTENT_PAGES} pages each
 * for upstream resources (one query a page) and prompts (one query a page, plus an alias-ambiguity
 * check when the page holds a hashed alias); skills come from the provider, which may warm library
 * releases from the skills registry.
 */
export async function collectCandidates(
  ctx: GatewayContext,
  principal: Principal,
  skills: SkillProvider | undefined,
  access: CandidateAccess,
  kinds: readonly CapabilityKind[],
): Promise<CandidateSet> {
  const owner = principal.subject;
  const wanted = new Set(kinds);
  const gatewayKinds =
    (wanted.has('tool') && access.tools) ||
    ((wanted.has('resource') || wanted.has('prompt')) && (access.gatewayContent || access.federatedContent));
  const scope = gatewayKinds ? await federationScope(ctx, owner) : null;
  const [tools, resources, prompts, skillEntries] = await Promise.all([
    scope && wanted.has('tool') && access.tools ? toolCandidates(ctx, principal, scope) : NONE,
    scope && wanted.has('resource') ? resourceCandidates(ctx, owner, scope, access) : NONE,
    scope && wanted.has('prompt') ? promptCandidates(ctx, owner, scope, access) : NONE,
    skills && wanted.has('skill') && access.skills ? skills.list(principal) : [],
  ]);
  // One entry per id: the first source wins, as the serving paths resolve a shared name.
  const byId = new Map<string, Capability>();
  for (const capability of [
    ...tools.items,
    ...skillEntries.map(skillCapability),
    ...resources.items,
    ...prompts.items,
  ]) {
    if (!byId.has(capability.id)) byId.set(capability.id, capability);
  }
  return {
    candidates: [...byId.values()],
    truncated: tools.truncated || resources.truncated || prompts.truncated,
  };
}
