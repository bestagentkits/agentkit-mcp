import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import type { AuditEvent } from '../../audit/audit.js';
import type { Principal } from '../../auth/verifier.js';
import { policyRow } from '../../catalog/index.js';
import { argsDigest } from '../../policy/approvals.js';
import { evaluatePolicy } from '../../policy/evaluate.js';
import { jsonResult, toolError } from '../../tools/tool-results.js';
import { callTool } from '../../upstream/upstream-client.js';
import type { GatewayContext } from './context.js';
import { enabledServer, guarded, isToolResult, ServerRef, ToolRef } from './meta-shared.js';
import { describeFailure, recordFailure, targetFor } from './upstream-ops.js';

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
 * `mcp_call_tool`: the caller already holds `mcp:invoke`. Order: resolve the owner's enabled tool,
 * evaluate `invoke` policy (deny wins, state gates), consume a supplied approval for the exact call,
 * request one when policy requires it, and only then call upstream with the stored credential.
 * Every outcome is audited with ids, fingerprint, digest and timing, never argument values.
 */
export function registerCallTool(server: McpServer, principal: Principal, load: () => Promise<GatewayContext>): void {
  const owner = principal.subject;
  server.registerTool(
    'mcp_call_tool',
    {
      title: 'Call an upstream tool',
      description:
        'Invoke one tool of a connected MCP server with structured arguments, after policy checks. ' +
        'If the result is {status:"approval_required", approvalId}, ask a human to approve it in the gateway, ' +
        'then repeat the exact same call with that approvalId. Inspect the tool with mcp_get_tool first.',
      inputSchema: CallInput,
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
    (input) =>
      guarded(async () => {
        const ctx = await load();
        const audit = (event: Omit<AuditEvent, 'action'>) =>
          ctx.audit.record(principal, { action: 'gateway.tool.invoke', ...event });
        const connection = await enabledServer(ctx, owner, input.server);
        if (isToolResult(connection)) return connection;
        const target = `${connection.id}/${input.tool}`;
        const tool = await ctx.catalog.get(owner, connection.id, input.tool);
        if (!tool) {
          await audit({ outcome: 'denied', target, detail: { reason: 'tool_not_found' } });
          return toolError('tool_not_found', `No tool "${input.tool}" on "${input.server}"`, 'Use mcp_search_tools.');
        }
        const detail = { connectionId: connection.id, tool: tool.name, fingerprint: tool.fingerprint };
        if (input.fingerprint !== undefined && input.fingerprint !== tool.fingerprint) {
          await audit({ outcome: 'denied', target, detail: { ...detail, reason: 'stale_reference' } });
          return toolError(
            'stale_reference',
            'The tool definition changed since you inspected it',
            'Inspect it again with mcp_get_tool.',
          );
        }
        const decision = await evaluatePolicy(ctx.db, { subject: owner, action: 'invoke', tool: policyRow(tool) });
        if (decision.effect === 'deny') {
          await audit({ outcome: 'denied', target, detail: { ...detail, reason: decision.reason } });
          return toolError('policy_denied', `The call is not allowed (${decision.reason})`);
        }
        let digest: string;
        try {
          digest = await argsDigest(input.arguments);
        } catch {
          return toolError('invalid_arguments', 'Arguments must be plain JSON values');
        }
        const tuple = {
          connectionId: connection.id,
          toolName: tool.name,
          fingerprint: tool.fingerprint,
          argsDigest: digest,
        };
        if (input.approvalId !== undefined) {
          const consumed = await ctx.approvals.consumeApproval(input.approvalId, owner, {
            ...tuple,
            requesterClientId: principal.clientId,
          });
          await ctx.audit.record(principal, {
            action: 'gateway.approval.consume',
            outcome: consumed.ok ? 'success' : 'denied',
            target: input.approvalId,
            detail: { ...detail, argsDigest: digest, ...(consumed.ok ? {} : { reason: consumed.reason }) },
          });
          if (!consumed.ok) {
            return toolError(
              'approval_invalid',
              `The approval cannot be used (${consumed.reason})`,
              'Repeat the exact approved call, or call without approvalId to request a new approval.',
            );
          }
        } else if (decision.effect === 'approval_required') {
          const approvalId = await ctx.approvals.requestApproval({
            ...tuple,
            owner,
            requesterClientId: principal.clientId,
          });
          await audit({
            outcome: 'approval_required',
            target,
            detail: { ...detail, reason: decision.reason, approvalId, argsDigest: digest },
          });
          return jsonResult({
            status: 'approval_required',
            approvalId,
            reason: decision.reason,
            message: 'A human must approve this exact call in the gateway; then repeat it with approvalId.',
          });
        }
        const startedAt = Date.now();
        try {
          const result = await callTool(await targetFor(ctx, connection), {
            name: tool.name,
            arguments: input.arguments,
          });
          await audit({
            outcome: result.isError ? 'error' : 'success',
            target,
            detail: {
              ...detail,
              reason: decision.reason,
              durationMs: Date.now() - startedAt,
              upstreamError: !!result.isError,
            },
          });
          return result;
        } catch (error) {
          const failure = describeFailure(error);
          if (failure.code === 'auth_required') await recordFailure(ctx, connection, failure);
          await audit({
            outcome: 'error',
            target,
            detail: { ...detail, code: failure.code, durationMs: Date.now() - startedAt },
          });
          return toolError(failure.code, failure.message);
        }
      }),
  );
}
