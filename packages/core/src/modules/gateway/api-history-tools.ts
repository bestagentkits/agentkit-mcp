import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import type { RestCallControls } from '../../apivault/call-controls.js';
import { getHistory, historyView, openHistoryPayload, searchHistory } from '../../apivault/history.js';
import { createApiVaultStore } from '../../apivault/store.js';
import { hasScope, SCOPES } from '../../auth/scopes.js';
import type { Principal } from '../../auth/verifier.js';
import { argsDigest } from '../../policy/approvals.js';
import { jsonResult, toolError } from '../../tools/tool-results.js';
import { HistoryEntry, HistoryPage, HistorySearchQuery, ReplayInput } from './api-history-schemas.js';
import { openChain } from './call-chain.js';
import type { GatewayContext } from './context.js';
import { invokeTool } from './invoke-tool.js';
import { DISCOVERY_ANNOTATIONS, guarded } from './meta-shared.js';
import { filterOf, HISTORY_FIELDS } from './rest-api-history.js';
import { parseFields, selectFields } from './rest-helpers.js';

/**
 * MCP tools over REST call history (ADR 0036), registered only with `API_VAULT_ENABLED`, each only
 * for a caller holding its scope:
 * - `api_history_search` (`observability:read`, like the other cross-client diagnostics: a person
 *   signed in directly; never a delegated, service or enterprise principal) lists the caller's own
 *   history rows, metadata only;
 * - `api_history_replay` (`mcp:invoke`) re-issues a recorded call through `invokeTool` under the
 *   current grants: today's profile, policy, fingerprint and approvals decide, never the entry's.
 */
export function registerApiHistoryTools(
  server: McpServer,
  principal: Principal,
  load: () => Promise<GatewayContext>,
): void {
  const owner = principal.subject;
  if (hasScope(principal, SCOPES.observabilityRead)) {
    server.registerTool(
      'api_history_search',
      {
        title: 'Search REST call history',
        description:
          'Search your recorded REST API calls (newest first) by collection, operation, environment, outcome, HTTP status, ' +
          'agent (OAuth client id), caller (user, agent or service), trace id or time range (Unix ms). Metadata only: ' +
          'status, timing, bytes, pages, error code, trace, agent and session ids. Replay one with api_history_replay.',
        inputSchema: HistorySearchQuery,
        // Entries are partial when `fields` selects some of their fields.
        outputSchema: z.object({ items: z.array(HistoryEntry.partial()), nextOffset: HistoryPage.shape.nextOffset }),
        annotations: DISCOVERY_ANNOTATIONS,
      },
      (input) =>
        guarded(async () => {
          const ctx = await load();
          const { limit, offset, fields: rawFields, ...filters } = input;
          const fields = rawFields === undefined ? null : parseFields(rawFields.split(','), HISTORY_FIELDS);
          if (fields === null && rawFields !== undefined && rawFields.trim() !== '') {
            return toolError('invalid_request', `fields may name at most 32 of: ${HISTORY_FIELDS.join(', ')}`);
          }
          const page = await searchHistory(ctx.db, owner, filterOf(filters), { limit, offset });
          return jsonResult({
            items: page.items.map((row) => selectFields(historyView(row), fields)),
            nextOffset: page.nextOffset,
          });
        }),
    );
  }
  if (hasScope(principal, SCOPES.mcpInvoke)) {
    server.registerTool(
      'api_history_replay',
      {
        title: 'Replay a recorded REST call',
        description:
          'Resend a recorded REST call.\n\n' +
          'It runs under the current policy. acceptCurrentDefinition replays even if the operation changed since; a new idempotencyKey replays again. ' +
          'The call keeps its recorded arguments and runs under the current approvals and operation definition. Needs payload history for its collection (the recorded arguments). A replay is ' +
          'approved like the call itself; if the result is approval_required, repeat this replay with approvalId. ' +
          'Refused when the operation changed since the call, unless acceptCurrentDefinition is true.',
        inputSchema: ReplayInput,
        annotations: { readOnlyHint: false, openWorldHint: true },
      },
      (input, request) =>
        guarded(async () => {
          const ctx = await load();
          const entry = await getHistory(ctx.db, owner, input.id);
          if (!entry)
            return toolError('not_found', 'No history entry with this id', 'Find one with api_history_search.');
          const unavailable = (message: string, hint: string) => toolError('replay_unavailable', message, hint);
          // A workspace member's call of a shared collection is never replayed (ADR 0039): it ran
          // with the member's credential and arguments, never the owner's.
          if (entry.workspace_id) {
            return unavailable('This call was made by a workspace member through a share', 'Nothing was sent.');
          }
          const connection = await ctx.connections.get(owner, entry.connection_id);
          if (connection?.kind !== 'rest') {
            return unavailable('The collection of this call no longer exists', 'Nothing was sent.');
          }
          const payload = await openHistoryPayload(ctx.vault, entry);
          const recorded = payload?.request as
            | { arguments?: unknown; controls?: RestCallControls; upstreamKey?: boolean }
            | undefined;
          const args = recorded?.arguments;
          if (!recorded || typeof args !== 'object' || args === null || Array.isArray(args)) {
            return unavailable(
              'This call was recorded without its arguments, so it cannot be replayed',
              'A manager can turn on payload history for the collection; later calls can then be replayed.',
            );
          }
          // Only the exact arguments are replayed: a redacted or truncated recording does not match
          // the digest of the call and is refused rather than sent with altered values.
          const controls = recorded.controls;
          const bound = controls ? { arguments: args, controls } : args;
          if (entry.args_digest === null || (await argsDigest(bound)) !== entry.args_digest) {
            return unavailable(
              'The recorded arguments were redacted or truncated, so they are not the ones the call sent',
              'Make the call again with mcp_call_tool.',
            );
          }
          const tool = await ctx.catalog.get(owner, connection.id, entry.operation);
          if (!tool) return unavailable('The operation no longer exists', 'Nothing was sent.');
          const changed = tool.fingerprint !== entry.fingerprint;
          if (changed && input.acceptCurrentDefinition !== true) {
            return toolError(
              'definition_changed',
              'The operation changed since this call was recorded, so it was not replayed',
              'Inspect it with mcp_get_tool; replay with acceptCurrentDefinition: true to send it with the current definition.',
            );
          }
          // The same environment as the recorded call, by id: a renamed-away or deleted one refuses.
          let environment: string | undefined;
          if (entry.environment_id !== null) {
            const stored = await createApiVaultStore(ctx.db, ctx.now).getEnvironment(
              owner,
              connection.id,
              entry.environment_id,
            );
            if (!stored) return unavailable('The environment of this call no longer exists', 'Nothing was sent.');
            environment = stored.name;
          }
          // The upstream was given an idempotency key the record leaves out: under the same one it would
          // ignore the replay. A replay gets its own, the same until the caller names another.
          const idempotencyKey = input.idempotencyKey ?? (recorded.upstreamKey ? `replay:${entry.id}` : undefined);
          const rest: RestCallControls = { ...controls, ...(environment !== undefined ? { environment } : {}) };
          // A replay is its own chain, linked to the recorded call's span when it had one (ADR 0046).
          const chain = openChain(request, 'replay', entry.id);
          if (
            entry.trace_id &&
            entry.span_id &&
            /^[0-9a-f]{32}$/.test(entry.trace_id) &&
            /^[0-9a-f]{16}$/.test(entry.span_id)
          ) {
            chain.chain.span?.addLink({ traceId: entry.trace_id, spanId: entry.span_id });
          }
          let result: Awaited<ReturnType<typeof invokeTool>>;
          try {
            result = await invokeTool(
              ctx,
              principal,
              {
                server: connection.name,
                tool: entry.operation,
                arguments: args as Record<string, unknown>,
                rest,
                // Unless the caller accepted the current definition, the call is pinned to the recorded one.
                ...(changed ? {} : { fingerprint: entry.fingerprint ?? undefined }),
                ...(input.approvalId !== undefined ? { approvalId: input.approvalId } : {}),
                ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
              },
              chain.request,
              { replayOf: entry.id },
            );
          } catch (error) {
            chain.end('error', 'error');
            throw error;
          }
          chain.end(result.isError ? 'error' : 'ok');
          return result;
        }),
    );
  }
}
