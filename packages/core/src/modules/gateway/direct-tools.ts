import type { Tool } from '@modelcontextprotocol/server';
import type { Principal } from '../../auth/verifier.js';
import { policyRow } from '../../catalog/index.js';
import { toolRisk } from '../../policy/evaluate.js';
import { toolError } from '../../tools/tool-results.js';
import type { DynamicToolSource } from '../module.js';
import type { GatewayContext } from './context.js';
import { ALIAS_SEPARATOR, type DirectTool, resolveExposure } from './exposure.js';
import { invokeTool } from './invoke-tool.js';
import { guarded } from './meta-shared.js';
import { visibleText } from './views.js';

/** `_meta` keys on a direct tool definition and, optionally, on a `tools/call` request for it. */
export const META_SERVER = 'best.agentkit/server';
export const META_TOOL = 'best.agentkit/tool';
export const META_FINGERPRINT = 'best.agentkit/fingerprint';
export const META_APPROVAL_ID = 'best.agentkit/approvalId';

const MAX_META_STRING = 80;

/** A short string value of a request `_meta` key, or undefined. */
function metaString(meta: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = meta?.[key];
  return typeof value === 'string' && value.length <= MAX_META_STRING ? value : undefined;
}

/**
 * The MCP definition of a directly listed upstream tool. Title and description are untrusted
 * upstream text, capped as in the meta-tools, and the description says where the tool comes from.
 * Annotations are the gateway's own risk view (an upstream hint can only raise risk), never the
 * upstream's claims. The output schema is left out: gateway answers such as `approval_required` are
 * not upstream output, and `mcp_get_tool` still returns the full definition.
 */
export function directToolDefinition({ alias, connectionName, tool }: DirectTool): Tool {
  const { title, description } = visibleText(tool);
  const { risk } = toolRisk(policyRow(tool));
  const provenance = `Tool "${tool.name}" of your connected MCP server "${connectionName}", called through the AgentKit gateway under your policies.`;
  return {
    name: alias,
    ...(title ? { title } : {}),
    description: description ? `${provenance} ${description}` : provenance,
    inputSchema: tool.inputSchema as Tool['inputSchema'],
    annotations: {
      readOnlyHint: risk === 'read',
      destructiveHint: risk !== 'read',
      openWorldHint: true,
    },
    _meta: { [META_SERVER]: connectionName, [META_TOOL]: tool.name, [META_FINGERPRINT]: tool.fingerprint },
  };
}

/**
 * The gateway's directly exposed tools for one principal holding `mcp:discover` and `mcp:invoke`.
 * Both methods resolve the effective profile's exposure for this request (at most 3 D1 queries; see
 * `resolveExposure`), so the list and a call always agree, and a call runs the governed path of
 * `mcp_call_tool` ({@link invokeTool}) pinned to the fingerprint resolved here or, when the host
 * echoes it in `_meta`, to the one it listed. A host that cannot set `_meta` repeats an
 * `approval_required` call through `mcp_call_tool`, which consumes the same approval.
 */
export function directToolSource(principal: Principal, load: () => Promise<GatewayContext>): DynamicToolSource {
  const owner = principal.subject;
  return {
    async list(reserved) {
      const { direct } = await resolveExposure(await load(), owner, reserved);
      return direct.map(directToolDefinition);
    },
    async call(name, args, request, reserved) {
      // Every alias contains the separator, so other unknown names cost no query.
      if (!name.includes(ALIAS_SEPARATOR)) return undefined;
      return guarded(async () => {
        const ctx = await load();
        const { profile, direct } = await resolveExposure(ctx, owner, reserved);
        const entry = direct.find((candidate) => candidate.alias === name);
        if (!entry) {
          return toolError(
            'tool_not_found',
            `No tool "${name}" is exposed to you`,
            'List tools again: the tool may have changed, been disabled or left your exposure profile. ' +
              'Use mcp_search_tools to find it.',
          );
        }
        const meta = request.mcpReq._meta as Record<string, unknown> | undefined;
        return invokeTool(
          ctx,
          principal,
          {
            server: entry.connectionName,
            tool: entry.tool.name,
            arguments: args,
            fingerprint: metaString(meta, META_FINGERPRINT) ?? entry.tool.fingerprint,
            approvalId: metaString(meta, META_APPROVAL_ID),
          },
          request,
          { profile, alias: name },
        );
      });
    },
  };
}
