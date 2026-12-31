import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { controlsOf, EnvironmentControl, PageControl, ProjectionControl } from '../../apivault/call-controls.js';
import type { Principal } from '../../auth/verifier.js';
import type { GatewayContext } from './context.js';
import { invokeTool } from './invoke-tool.js';
import { guarded, ServerRef, ToolRef } from './meta-shared.js';

const CallInput = z
  .object({
    server: ServerRef,
    tool: ToolRef,
    arguments: z.record(z.string(), z.unknown()).default({}).describe('Per the tool input schema'),
    fingerprint: z.string().max(80).optional().describe('From search or mcp_get_tool'),
    approvalId: z.string().max(64).optional().describe('From an approval_required answer'),
    idempotencyKey: z.string().min(1).max(200).optional().describe('Names a write, so a repeat runs once'),
  })
  .strict();

/** Listed only where a call can go on without its caller (ADR 0064). */
const BACKGROUND = {
  background: z.boolean().optional().describe('You expect it to take minutes: get a callId at once'),
};

/** {@link CallInput} with the response cache's fresh-read switch, listed only while the cache is on. */
const CachedCallInput = CallInput.extend({
  fresh: z
    .boolean()
    .optional()
    .describe(
      'Read fresh from the upstream instead of a cached result, and refresh the cache (only matters for tools the owner enabled caching for)',
    ),
}).strict();

/**
 * The REST call controls (ADR 0034), listed only while `API_VAULT_ENABLED` is on. They are
 * top-level fields rather than arguments: an operation's generated input schema holds its
 * parameters only. `projection` filters any tool's answer, so it is always listed.
 */
const REST_CONTROLS = {
  environment: EnvironmentControl.optional(),
  page: PageControl.optional(),
};

/**
 * `mcp_call_tool`: the caller already holds `mcp:invoke`. Runs the governed call path shared with
 * directly listed tools ({@link invokeTool}): policy, fingerprint, argument validation, approvals,
 * result cap, cancellation, progress relay and audit. With `GATEWAY_RESPONSE_CACHE_ENABLED` the input
 * also takes `fresh`, which skips (and refreshes) a cached result; with `API_VAULT_ENABLED` it also
 * takes the REST call controls.
 */
export function registerCallTool(
  server: McpServer,
  principal: Principal,
  load: () => Promise<GatewayContext>,
  responseCache = false,
  apiVault = false,
  background = false,
): void {
  const base = responseCache ? CachedCallInput : CallInput;
  const inputSchema = base
    .extend({
      projection: ProjectionControl.optional(),
      ...(apiVault ? REST_CONTROLS : {}),
      ...(background ? BACKGROUND : {}),
    })
    .strict();
  server.registerTool(
    'mcp_call_tool',
    {
      title: 'Call an upstream tool',
      description:
        'Call one upstream tool, after policy checks. If it answers status approval_required, ask a human to ' +
        'approve it at approvalUrl, then repeat the exact same call with that approvalId.\n\n' +
        'The approval answer is {status:"approval_required", approvalId, approvalUrl}. Take the input schema and fingerprint from mcp_search_tools, or from mcp_get_tool for a hit without them. ' +
        `projection (jsonpath or jmespath) returns only the part of the answer you need; a very large answer of an MCP read is cut, says so, and can be narrowed with it. ` +
        'An idempotencyKey (any unique name you choose) makes a write safe to repeat for 24 hours; after an error, follow its remediation before you use a new one.' +
        (background
          ? ' A call that takes long answers {status:"running", callId} and goes on: get its result with mcp_get_call_result.'
          : '') +
        (apiVault
          ? ' For a REST operation, environment selects where it is sent and page reads a page of a paginated read.'
          : ''),
      inputSchema,
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
    (input, request) =>
      guarded(async () => {
        const { environment, projection, page, ...call } = input as typeof input & {
          background?: boolean;
          environment?: string;
          projection?: z.infer<typeof ProjectionControl>;
          page?: z.infer<typeof PageControl>;
        };
        const rest = controlsOf({ environment, projection, page });
        return invokeTool(await load(), principal, { ...call, rest }, request, { detachable: true });
      }),
  );
}
