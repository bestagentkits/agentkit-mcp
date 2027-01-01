import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { controlsOf, EnvironmentControl, PageControl, ProjectionControl } from '../../apivault/call-controls.js';
import type { Principal } from '../../auth/verifier.js';
import { READ_TOOL } from '../../tools/own-tools.js';
import { toolError } from '../../tools/tool-results.js';
import type { GatewayContext } from './context.js';
import { invokeTool } from './invoke-tool.js';
import { guarded, ServerRef, ToolRef } from './meta-shared.js';

/** A call with no server is a gateway tool's and is served before it gets here. */
const serverMissing = () =>
  toolError('invalid_arguments', 'Name the server and the tool', 'Find both with mcp_search_tools.');

const ReadInput = z
  .object({
    server: ServerRef.optional().describe('Leave out for a gateway tool'),
    tool: ToolRef,
    arguments: z.record(z.string(), z.unknown()).default({}),
    fingerprint: z.string().max(80).optional(),
    approvalId: z.string().max(64).optional(),
  })
  .strict();

const CallInput = ReadInput.extend({
  idempotencyKey: z.string().min(1).max(200).optional().describe('Repeat a write safely'),
}).strict();

/** Listed only where a call can go on without its caller (ADR 0064). */
const BACKGROUND = {
  background: z.boolean().optional().describe('Takes minutes'),
};

/** {@link CallInput} with the response cache's fresh-read switch, listed only while the cache is on. */
const CachedCallInput = CallInput.extend({
  fresh: z.boolean().optional().describe('Skip the cache'),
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
 * takes the REST call controls. `mcp_read_tool` is the same path for calls that only read, so a host
 * can run it without asking first. Either one, given no `server`, runs one of this gateway's own tools
 * (`tools/own-tools.ts`), which never reaches the handlers here.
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
      title: 'Call a tool',
      description:
        'Call any tool mcp_search_tools finds: connected tool, API endpoint or gateway tool. On status approval_required, give the user approvalUrl, then repeat the call with approvalId.\n\n' +
        'Policy checks run first. Only a human approves, and the repeat must be exactly the same call. The approval answer is {status:"approval_required", approvalId, approvalUrl}. ' +
        'server and tool are the names mcp_search_tools returns; a gateway tool has no server and takes only tool and arguments. For a read, prefer mcp_read_tool. arguments follow the tool’s input schema. Take that schema and the fingerprint from mcp_search_tools, or from mcp_get_tool for a hit without them. ' +
        `projection (jsonpath or jmespath) returns only the part of the answer you need; a very large answer of an MCP read is cut, says so, and can be narrowed with it. ` +
        'An idempotencyKey (any unique name you choose) makes a write safe to repeat for 24 hours; after an error, follow its remediation before you use a new one.' +
        (responseCache
          ? ' fresh reads from the upstream instead of a cached result and refreshes the cache (only for tools the owner enabled caching for).'
          : '') +
        (background
          ? ' Set background when you expect minutes. A call that takes long answers {status:"running", callId} and goes on: get its result with mcp_get_call_result.'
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
        const { server: name } = call;
        if (name === undefined) return serverMissing();
        const rest = controlsOf({ environment, projection, page });
        return invokeTool(await load(), principal, { ...call, server: name, rest }, request, { detachable: true });
      }),
  );

  const readSchema = (responseCache ? ReadInput.extend({ fresh: CachedCallInput.shape.fresh }) : ReadInput)
    .extend({ projection: ProjectionControl.optional(), ...(apiVault ? REST_CONTROLS : {}) })
    .strict();
  server.registerTool(
    READ_TOOL,
    {
      title: 'Read with a tool',
      description:
        'Same as mcp_call_tool, for a tool that only reads (callWith in mcp_search_tools).\n\n' +
        'Anything not known to only read is refused before it is called; then use mcp_call_tool. ' +
        "A connected server's own read-only claim counts only once the owner trusts that server's annotations.",
      inputSchema: readSchema,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (input, request) =>
      guarded(async () => {
        const { environment, projection, page, ...call } = input as typeof input & {
          environment?: string;
          page?: z.infer<typeof PageControl>;
        };
        const { server: name } = call;
        if (name === undefined) return serverMissing();
        const rest = controlsOf({ environment, projection, page });
        return invokeTool(await load(), principal, { ...call, server: name, rest }, request, {
          detachable: true,
          readOnly: true,
        });
      }),
  );
}
