import type { ReadResourceResult, Resource, ResourceTemplateType } from '@modelcontextprotocol/server';
import type { Principal } from '../../auth/principal.js';
import { callsAutomatically, isAutomatic, loadChoice } from '../../policy/permission-choice.js';
import type { UpstreamConnection } from '../../upstream/connection-model.js';
import type { GatewayContext } from './context.js';
import { loadOwnerPolicies } from './exposure.js';
import { diagnosisView } from './meta-diagnose-tool.js';
import { FIRST_PARTY_URI_PREFIX } from './resource-uris.js';
import { profileView } from './rest-profiles.js';

/**
 * First-party resources: read-only views of the caller's own gateway state, under
 * `agentkit-mcp://gateway/`. They need `mcp:discover`, read only the caller's rows, never contact
 * an upstream and carry no secret: the diagnostics view is the one `mcp_diagnose` returns (no
 * free-text upstream error, only the number of OAuth scopes).
 */
export const POLICY_SUMMARY_URI = `${FIRST_PARTY_URI_PREFIX}policy-summary`;
export const EFFECTIVE_PROFILE_URI = `${FIRST_PARTY_URI_PREFIX}profiles/effective`;
export const DIAGNOSTICS_URI_TEMPLATE = `${FIRST_PARTY_URI_PREFIX}connections/{id}/diagnostics`;
/** The variable of {@link DIAGNOSTICS_URI_TEMPLATE}, completed with the caller's connection ids. */
export const DIAGNOSTICS_VARIABLE = 'id';

const CONNECTION_ID = /^[A-Za-z0-9-]{1,64}$/;
const DIAGNOSTICS = /^connections\/([^/]+)\/diagnostics$/;
const JSON_MIME = 'application/json';

export function diagnosticsUri(connectionId: string): string {
  return `${FIRST_PARTY_URI_PREFIX}connections/${connectionId}/diagnostics`;
}

/** The first-party resources of one owner: the two summaries and one diagnostics view per connection. */
export function firstPartyResources(connections: readonly UpstreamConnection[]): Resource[] {
  return [
    {
      uri: POLICY_SUMMARY_URI,
      name: 'gateway_policy_summary',
      title: 'Your gateway policies',
      description:
        'Your policy rules on connected MCP servers and tools, with the defaults that apply where no rule matches. Read-only.',
      mimeType: JSON_MIME,
    },
    {
      uri: EFFECTIVE_PROFILE_URI,
      name: 'gateway_effective_profile',
      title: 'Your effective exposure profile',
      description: 'The exposure profile your MCP requests use: mode, connections, tools and pinned tools. Read-only.',
      mimeType: JSON_MIME,
    },
    ...connections.map(
      (connection): Resource => ({
        uri: diagnosticsUri(connection.id),
        name: `gateway_diagnostics_${connection.name}`,
        title: `Diagnostics of "${connection.name}"`,
        description: `Health of your connected MCP server "${connection.name}", as mcp_diagnose shows it. Read-only.`,
        mimeType: JSON_MIME,
      }),
    ),
  ];
}

export function firstPartyTemplates(): ResourceTemplateType[] {
  return [
    {
      uriTemplate: DIAGNOSTICS_URI_TEMPLATE,
      name: 'gateway_connection_diagnostics',
      title: 'Diagnostics of one connected MCP server',
      description:
        'Health of one of your connected MCP servers by connection id, as mcp_diagnose shows it. Read-only; it does not contact the server.',
      mimeType: JSON_MIME,
    },
  ];
}

function jsonContents(uri: string, value: unknown): ReadResourceResult {
  return { contents: [{ uri, mimeType: JSON_MIME, text: JSON.stringify(value, null, 2) }] };
}

/**
 * The policy summary: the owner's rules with connection names resolved, and the defaults. With a
 * narrowed context (an enterprise principal's), rules of connections the context does not list are
 * left out, so it never names a connection or tool outside what the caller may reach; user-level
 * rules always apply and are always shown.
 */
async function policySummary(ctx: GatewayContext, owner: string, principal: Principal | undefined) {
  const scoped = principal?.kind === 'enterprise';
  const [rules, connections, choice] = await Promise.all([
    loadOwnerPolicies(ctx.db, owner),
    ctx.connections.list(owner),
    loadChoice(ctx.db, owner),
  ]);
  const now = ctx.now();
  const automatic = principal
    ? callsAutomatically(principal, choice, ctx.config.permissionPreset, now)
    : isAutomatic(choice, ctx.config.permissionPreset, now);
  const hosts = principal?.agentAccess?.hosts;
  const names = new Map(connections.map((connection) => [connection.id, connection.name]));
  const connectionOf = (rule: (typeof rules)[number]) => {
    const slash = rule.target.indexOf('/');
    return (rule.level === 'tool' || rule.level === 'environment') && slash > 0
      ? rule.target.slice(0, slash)
      : rule.target;
  };
  const shown = scoped ? rules.filter((rule) => rule.level === 'user' || names.has(connectionOf(rule))) : rules;
  return {
    rules: shown.map((rule) => {
      const slash = rule.target.indexOf('/');
      const connectionId = connectionOf(rule);
      return {
        id: rule.id,
        level: rule.level,
        target: rule.target,
        connection: rule.level === 'user' ? null : (names.get(connectionId) ?? null),
        tool: rule.level === 'tool' && slash > 0 ? rule.target.slice(slash + 1) : null,
        action: rule.action,
        effect: rule.effect,
      };
    }),
    ...(hosts ? { onlyHosts: hosts } : {}),
    defaults: {
      precedence: 'A deny at any level wins, then approve, then allow; a discover deny hides a tool everywhere.',
      tools: automatic
        ? 'The account runs in Automatic mode: without a matching invoke rule every tool runs without approval.'
        : 'The account reviews risky actions: without a matching invoke rule, tools the gateway classifies as read-only run directly and every other tool needs a human approval.',
      resourcesPromptsAndCompletions:
        'Reading an upstream resource, getting an upstream prompt and completing their arguments are read-only operations governed by your user- and connection-level invoke rules; a deny refuses them and so does an approve rule, since they cannot be approved.',
      changes:
        'Policies change only through the management API (/api/v1/policies, and /api/v1/permissions for the permission mode and its overrides) with an mcp:manage token that cannot invoke tools; the permission_mode tool can only make calls ask more or be refused.',
    },
  };
}

/**
 * Read one first-party resource of the owner, or null when the URI names none (also for a connection
 * id the owner does not have). `principal` is the caller, whose kind tells whether `ctx` is narrowed.
 * Costs at most 3 D1 queries.
 */
export async function readFirstParty(
  ctx: GatewayContext,
  owner: string,
  uri: string,
  principal?: Principal,
): Promise<ReadResourceResult | null> {
  if (uri === POLICY_SUMMARY_URI) {
    return jsonContents(uri, await policySummary(ctx, owner, principal));
  }
  if (uri === EFFECTIVE_PROFILE_URI) {
    return jsonContents(uri, { profile: profileView(await ctx.profiles.effective(owner)) });
  }
  if (!uri.startsWith(FIRST_PARTY_URI_PREFIX)) return null;
  const id = DIAGNOSTICS.exec(uri.slice(FIRST_PARTY_URI_PREFIX.length))?.[1];
  if (!id || !CONNECTION_ID.test(id)) return null;
  const connection = await ctx.connections.get(owner, id);
  return connection ? jsonContents(uri, await diagnosisView(ctx, connection)) : null;
}
