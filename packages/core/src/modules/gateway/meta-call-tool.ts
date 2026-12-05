import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import type { Principal } from '../../auth/verifier.js';
import type { GatewayContext } from './context.js';
import { invokeTool } from './invoke-tool.js';
import { guarded, ServerRef, ToolRef } from './meta-shared.js';

const CallInput = z
  .object({
    server: ServerRef,
    tool: ToolRef,
    arguments: z.record(z.string(), z.unknown()).default({}).describe('Arguments matching the tool input schema'),
    fingerprint: z
      .string()
      .max(80)
      .optional()
      .describe('Fingerprint from mcp_get_tool; the call is refused if the tool changed since'),
    approvalId: z.string().max(64).optional().describe('Approval id returned by an earlier approval_required result'),
  })
  .strict();

/**
 * `mcp_call_tool`: the caller already holds `mcp:invoke`. Runs the governed call path shared with
 * directly listed tools ({@link invokeTool}): policy, fingerprint, argument validation, approvals,
 * result cap, cancellation, progress relay and audit.
 */
export function registerCallTool(server: McpServer, principal: Principal, load: () => Promise<GatewayContext>): void {
  server.registerTool(
    'mcp_call_tool',
    {
      title: 'Call an upstream tool',
      description:
        'Invoke one tool of a connected MCP server with structured arguments, after policy checks. ' +
        'If the result is {status:"approval_required", approvalId, approvalUrl}, ask a human to approve it at approvalUrl, ' +
        'then repeat the exact same call with that approvalId. Inspect the tool with mcp_get_tool first.',
      inputSchema: CallInput,
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
    (input, request) => guarded(async () => invokeTool(await load(), principal, input, request)),
  );
}
