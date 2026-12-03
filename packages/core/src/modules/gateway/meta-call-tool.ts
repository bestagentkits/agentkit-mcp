import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import type { AuditEvent } from '../../audit/audit.js';
import type { Principal } from '../../auth/verifier.js';
import { type CatalogTool, policyRow } from '../../catalog/index.js';
import { argsDigest } from '../../policy/approvals.js';
import { evaluatePolicy } from '../../policy/evaluate.js';
import { jsonResult, toolError } from '../../tools/tool-results.js';
import { callTool, type UpstreamTarget } from '../../upstream/upstream-client.js';
import type { GatewayContext } from './context.js';
import { countPendingApprovals, MAX_PENDING_APPROVALS_PER_OWNER } from './limits.js';
import { enabledServer, guarded, isToolResult, ServerRef, ToolRef } from './meta-shared.js';
import { consumeToolCall } from './rate-limit.js';
import { validateArguments } from './schema-validate.js';
import {
  describeFailure,
  isRenewalBusy,
  RENEWAL_BUSY_RETRY_AFTER_S,
  recordFailure,
  targetFor,
} from './upstream-ops.js';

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
 * Why a tool is hidden from the caller, or null when it is discoverable: disabled, quarantined, or
 * denied by a `discover` policy (a disabled connection is already `server_not_found`).
 */
async function hiddenReason(ctx: GatewayContext, owner: string, tool: CatalogTool): Promise<string | null> {
  if (!tool.enabled) return 'tool_disabled';
  if (tool.state === 'quarantined') return 'schema_drift';
  const discover = await evaluatePolicy(ctx.db, { subject: owner, action: 'discover', tool: policyRow(tool) });
  return discover.effect === 'allow' ? null : `discover_${discover.reason}`;
}

/**
 * `mcp_call_tool`: the caller already holds `mcp:invoke`. Order: resolve the owner's enabled tool
 * and refuse one the caller could not discover, evaluate `invoke` policy (deny wins, state gates),
 * validate the arguments against the catalogued input schema (bounded; see `schema-validate.ts`),
 * consume a supplied approval for the exact call, request one when policy requires it (up to the
 * owner's pending cap), and only then call upstream with the stored credential. Invalid arguments
 * never reach an approver or the upstream, and never use up an approval. An approval is consumed
 * before the upstream call, so it is single use even when that call fails. Every outcome, including
 * each refusal, is audited with ids, fingerprint, digest and timing; argument values are recorded
 * only when the deployment opts into audit payloads, and are redacted there.
 *
 * The upstream call inherits the caller's request signal, so a cancelled or disconnected caller
 * aborts the upstream request. When the caller sent a progress token, upstream progress is relayed
 * as `notifications/progress` on the caller's response stream. Stateless serving bounds both: a
 * `notifications/cancelled` sent as a separate HTTP request reaches a different server instance and
 * cannot cancel this call (closing the request does, in streamed and JSON mode alike), and a caller
 * that forces JSON responses gets no mid-call notifications. The result is capped at `UPSTREAM_MAX_RESULT_BYTES` and an oversized
 * one is refused with `too_large`.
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
    (input, request) =>
      guarded(async () => {
        const ctx = await load();
        const rateLimited = await consumeToolCall(ctx, principal);
        if (rateLimited) return rateLimited;
        // `payload` is recorded only when the deployment opts in (GatewayModuleOptions.recordAuditPayloads).
        const audit = (event: Omit<AuditEvent, 'action'>) =>
          ctx.audit.record(principal, {
            action: 'gateway.tool.invoke',
            payload: { arguments: input.arguments },
            ...event,
          });
        const connection = await enabledServer(ctx, owner, input.server);
        if (isToolResult(connection)) {
          await audit({ outcome: 'denied', target: input.server, detail: { reason: 'server_not_found' } });
          return connection;
        }
        const target = `${connection.id}/${input.tool}`;
        const tool = await ctx.catalog.get(owner, connection.id, input.tool);
        // Only a tool the caller could discover can be called: the same filter as search and listing.
        const hidden = tool ? await hiddenReason(ctx, owner, tool) : 'tool_not_found';
        if (!tool || hidden) {
          await audit({
            outcome: 'denied',
            target,
            detail: { connectionId: connection.id, reason: hidden ?? 'tool_not_found' },
          });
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
        const check = validateArguments(tool.inputSchema, input.arguments);
        if (!check.ok) {
          if (check.code === 'invalid_arguments') {
            await audit({
              outcome: 'denied',
              target,
              detail: { ...detail, reason: check.code, keyword: check.keyword },
            });
            return toolError(
              'invalid_arguments',
              `Argument ${check.path === '' ? '(root)' : `"${check.path}"`} is invalid: ${check.message}`,
              'Inspect the input schema with mcp_get_tool and repeat the call with matching arguments.',
            );
          }
          await audit({
            outcome: 'denied',
            target,
            detail: { ...detail, reason: check.code, schemaReason: check.reason },
          });
          return toolError(
            'schema_unsupported',
            `The tool's input schema cannot be checked safely (${check.reason}): ${check.message}`,
            check.reason === 'too_complex'
              ? 'The gateway refuses calls it cannot validate within its work budget. Send smaller arguments ' +
                  '(for example split a long list across calls), or ask the upstream server owner to simplify the schema.'
              : 'The gateway refuses calls it cannot validate. Ask the upstream server owner to simplify the schema.',
          );
        }
        let digest: string;
        try {
          digest = await argsDigest(input.arguments);
        } catch {
          await audit({ outcome: 'denied', target, detail: { ...detail, reason: 'invalid_arguments' } });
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
              'Repeat the exact approved call, or call without approvalId to request a new approval. ' +
                'An approval is used up when the call starts, even if the upstream then fails.',
            );
          }
        } else if (decision.effect === 'approval_required') {
          if ((await countPendingApprovals(ctx.db, owner, ctx.now())) >= MAX_PENDING_APPROVALS_PER_OWNER) {
            await audit({ outcome: 'denied', target, detail: { ...detail, reason: 'limit_reached' } });
            return toolError(
              'limit_reached',
              `${MAX_PENDING_APPROVALS_PER_OWNER} approval requests are already waiting for a decision`,
              'Ask a human to decide or let pending approvals expire, then repeat the call.',
            );
          }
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
        let upstream: UpstreamTarget | undefined;
        try {
          const progressToken = request.mcpReq._meta?.progressToken;
          upstream = await targetFor(ctx, connection);
          const result = await callTool(
            upstream,
            { name: tool.name, arguments: input.arguments },
            {
              signal: request.mcpReq.signal,
              maxResultBytes: ctx.config.upstreamMaxResultBytes,
              ...(progressToken === undefined
                ? {}
                : {
                    onProgress: (progress) => {
                      // Best effort: a caller that can no longer receive notifications still gets the result.
                      request.mcpReq
                        .notify({ method: 'notifications/progress', params: { progressToken, ...progress } })
                        .catch(() => undefined);
                    },
                  }),
            },
          );
          // The upstream accepted the credential (a tool-level error is still an authenticated
          // answer), so a connection marked rejected earlier works again, if it still holds it.
          if (connection.status === 'auth_required') {
            await ctx.connections.restoreConnected(owner, connection.id, upstream.credential);
          }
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
          if (failure.code === 'auth_required') await recordFailure(ctx, connection, failure, upstream?.credential);
          await audit({
            outcome: 'error',
            target,
            detail: { ...detail, code: failure.code, durationMs: Date.now() - startedAt },
          });
          return isRenewalBusy(failure)
            ? toolError(failure.code, failure.message, 'Repeat the call in a few seconds; nothing was sent upstream.', {
                retryable: true,
                retryAfterSeconds: RENEWAL_BUSY_RETRY_AFTER_S,
              })
            : toolError(failure.code, failure.message);
        }
      }),
  );
}
