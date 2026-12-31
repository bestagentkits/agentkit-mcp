import type { CallToolResult, McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { parseSharedServerName } from '../../apivault/sharing-model.js';
import { hasScope, SCOPES } from '../../auth/scopes.js';
import type { Principal } from '../../auth/verifier.js';
import { type VisibleTool, visibleTools } from '../../catalog/index.js';
import { type DeclaredTool, sdkDeclarations } from '../../codemode/type-declarations.js';
import { toolError } from '../../tools/tool-results.js';
import { type CodeWork, codeInBackground, codeKey, codeOfKey, NO_ROOM_IN_BACKGROUND } from './background-code.js';
import { IdempotencyKey } from './catalog-refresh-jobs.js';
import {
  codeRunCallLimit,
  DEFAULT_TIMEOUT_MS,
  MAX_CODE_IN_FLIGHT,
  MAX_SOURCE_CHARS,
  MAX_TIMEOUT_MS,
} from './code-mode-broker.js';
import { runCode } from './code-run.js';
import type { GatewayContext } from './context.js';
import { MAX_BACKGROUND_CODE_MS } from './limits.js';
import { DISCOVERY_ANNOTATIONS, enabledServer, guarded, isToolResult, ServerRef, ToolRef } from './meta-shared.js';
import { refuseStopped } from './owner-stop.js';
import { profileAllowsTool } from './profile-store.js';
import { consumeToolCall, releaseToolCall } from './rate-limit.js';
import type { RunCost } from './run-budget.js';
import { memberSharedServers, resolveSharedServer, sharedVisibleTools, sharingOn } from './sharing-access.js';
import { discoverFilter } from './views.js';

/**
 * Code Mode (ADR 0042), with `GATEWAY_CODE_MODE_ENABLED`: `mcp_code_types` (for `mcp:discover`)
 * declares the tools the caller may call as a TypeScript SDK, and `mcp_run_code` (for `mcp:invoke`)
 * runs the caller's TypeScript or JavaScript against that SDK in a QuickJS WebAssembly sandbox and
 * returns only what the code returns. Code Mode adds no authority: every SDK call is a governed
 * call of its own, and a run is no workflow engine (no schedule, no saved state, no waiting for a
 * person).
 */

/** Most tools one declarations answer covers; name servers to see the rest. */
export const MAX_DECLARED_TOOLS = 100;
/** Most characters of one declarations answer. */
export const MAX_DECLARATION_CHARS = 48 * 1024;

const TypesInput = z
  .object({
    servers: z
      .array(ServerRef)
      .min(1)
      .max(10)
      .optional()
      .describe('Declare only these servers\n\nDefault: every server you can call (up to 100 tools).'),
    tools: z
      .array(ToolRef)
      .min(1)
      .max(MAX_DECLARED_TOOLS)
      .optional()
      .describe('Declare only tools with these names (for example the hits of mcp_search_tools)'),
  })
  .strict();

const runInput = (background: boolean) => {
  const input = z
    .object({
      code: z
        .string()
        .min(1)
        .max(MAX_SOURCE_CHARS)
        .describe('TypeScript or JavaScript: the body of an async function. Use await and return a JSON value.'),
      timeoutMs: z
        .number()
        .int()
        .min(100)
        .max(background ? MAX_BACKGROUND_CODE_MS : MAX_TIMEOUT_MS)
        .optional()
        .describe(
          `Stop the run after this many milliseconds, up to ${background ? `${MAX_BACKGROUND_CODE_MS}; over ${MAX_TIMEOUT_MS} it goes on in the background` : MAX_TIMEOUT_MS}\n\nDefault: ${DEFAULT_TIMEOUT_MS}.`,
        ),
    })
    .strict();
  const keyed = input.extend({
    idempotencyKey: IdempotencyKey.optional().describe(
      'Names the run for 24 hours, so a repeat of it never starts it twice',
    ),
  });
  // Only a run in the background can keep what a key promises.
  return background ? keyed : (input as unknown as typeof keyed);
};

function declared(entry: VisibleTool, server: string): DeclaredTool {
  return {
    server,
    tool: entry.tool.name,
    description: entry.tool.description,
    risk: entry.tool.risk,
    inputSchema: entry.tool.inputSchema,
    outputSchema: entry.tool.outputSchema,
  };
}

/** The tools of `servers` (or of every server) the caller could find with search and listing. */
async function callableTools(
  ctx: GatewayContext,
  principal: Principal,
  servers: readonly string[] | undefined,
): Promise<DeclaredTool[] | CallToolResult> {
  const owner = principal.subject;
  const profile = await ctx.profiles.effective(owner);
  const discoverable = await discoverFilter(ctx.db, owner);
  const own = (entry: VisibleTool) =>
    profileAllowsTool(profile, entry.tool.connectionId, entry.tool.name) && discoverable(entry.tool);
  if (servers === undefined) {
    const mine = (await visibleTools(ctx.db, owner)).filter(own).map((entry) => declared(entry, entry.connectionName));
    const targets = await memberSharedServers(ctx, principal);
    const shared: DeclaredTool[] = [];
    for (const target of targets) {
      for (const entry of await sharedVisibleTools(ctx, [target])) shared.push(declared(entry, target.name));
    }
    return [...mine, ...shared];
  }
  const out: DeclaredTool[] = [];
  for (const name of new Set(servers)) {
    if (sharingOn(ctx) && parseSharedServerName(name)) {
      const target = await resolveSharedServer(ctx, principal, name);
      if (!target) {
        return toolError(
          'server_not_found',
          `No enabled server named "${name}"`,
          'List servers with mcp_list_servers.',
        );
      }
      for (const entry of await sharedVisibleTools(ctx, [target])) out.push(declared(entry, name));
      continue;
    }
    const connection = await enabledServer(ctx, owner, name, profile);
    if (isToolResult(connection)) return connection;
    for (const entry of (await visibleTools(ctx.db, owner, connection.id)).filter(own)) {
      out.push(declared(entry, connection.name));
    }
  }
  return out;
}

export function registerCodeModeTools(
  server: McpServer,
  principal: Principal | undefined,
  load: () => Promise<GatewayContext>,
  options: { budget: RunCost; maxResultBytes: number; background: boolean },
): void {
  if (!principal) return;
  const maxCalls = codeRunCallLimit(options.budget);
  if (hasScope(principal, SCOPES.mcpDiscover)) {
    server.registerTool(
      'mcp_code_types',
      {
        title: 'TypeScript declarations for Code Mode',
        description:
          'TypeScript declarations of the tools you can call from mcp_run_code: tools.<server>.<tool>(args, options).\n\n' +
          'Derived from the tools you can discover now. Name servers or tools to keep the answer short.',
        inputSchema: TypesInput,
        outputSchema: z.object({ declarations: z.string(), tools: z.number().int(), truncated: z.boolean() }),
        annotations: DISCOVERY_ANNOTATIONS,
      },
      ({ servers, tools: names }) =>
        guarded(async () => {
          const ctx = await load();
          const callable = await callableTools(ctx, principal, servers);
          if (!Array.isArray(callable)) return callable;
          const wanted = names ? new Set(names) : null;
          const tools = wanted ? callable.filter((entry) => wanted.has(entry.tool)) : callable;
          let kept = tools.slice(0, MAX_DECLARED_TOOLS);
          let declarations = sdkDeclarations(kept);
          while (declarations.length > MAX_DECLARATION_CHARS && kept.length > 1) {
            kept = kept.slice(0, Math.floor(kept.length / 2));
            declarations = sdkDeclarations(kept);
          }
          // The text a model reads is the TypeScript itself, not a JSON string of it with every line
          // break and quote escaped; the structured copy carries the counts.
          const structured = { declarations, tools: kept.length, truncated: kept.length < tools.length };
          const note = structured.truncated
            ? `\n// Truncated: ${kept.length} of ${tools.length} tools. Name servers or tools to see the rest.\n`
            : '';
          return { content: [{ type: 'text', text: `${declarations}${note}` }], structuredContent: structured };
        }),
    );
  }
  if (!hasScope(principal, SCOPES.mcpInvoke)) return;
  server.registerTool(
    'mcp_run_code',
    {
      title: 'Run code against your tools',
      description:
        `Run TypeScript or JavaScript that calls your tools and return only its result: up to ${maxCalls} calls, ${MAX_CODE_IN_FLIGHT} at a time.\n\n` +
        'The code is the body of an async function: await tools.<server>.<tool>(args) or call(server, tool, args), aggregate, and return a JSON value. ' +
        'Get the declarations from mcp_code_types. Each call is checked, rate limited and audited like mcp_call_tool; a refused call throws ToolError (catch it and read error.code). ' +
        'A call that needs a person’s approval stops the run with approval_required, its approvalId and approvalUrl: after the approval, send that call with mcp_call_tool. ' +
        (options.background
          ? 'If the result has status "running", the run goes on without you: get its result with mcp_get_call_result. '
          : '') +
        'No network, timers or modules; console.log output is returned in logs. Limits: time, computation, memory and result size. ' +
        'A database can be read in a run you wait for (no idempotencyKey or long timeoutMs): nothing it returns is stored, and after it a call that needs approval is not held but made with mcp_call_tool.',
      inputSchema: runInput(options.background),
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
    ({ code, timeoutMs, idempotencyKey }, request) =>
      guarded(async () => {
        const ctx = await load();
        const runId = crypto.randomUUID();
        const work: CodeWork = { tool: 'mcp_run_code', input: { code, timeoutMs: timeoutMs ?? DEFAULT_TIMEOUT_MS } };
        const key = idempotencyKey === undefined ? undefined : await codeKey(idempotencyKey, work);
        const known = key && (await codeOfKey(ctx, principal, request, key));
        if (known) return known;
        // The run itself is one charge on the caller's call limit; each SDK call is charged on its own.
        const limited = await consumeToolCall(ctx, principal, { signal: request.mcpReq.signal, invocationId: runId });
        if (limited) return limited;
        const stopped = await refuseStopped(ctx, principal, { action: 'gateway.code.run', detail: { runId } });
        if (stopped) return stopped;
        if (key || work.input.timeoutMs > MAX_TIMEOUT_MS) {
          const answer = await codeInBackground(ctx, principal, request, { id: runId, work, key });
          if (answer) return answer;
          // In its request it would be cut off half way, or run twice.
          await releaseToolCall(ctx, principal);
          return NO_ROOM_IN_BACKGROUND();
        }
        return runCode(ctx, principal, request, {
          runId,
          code,
          limits: { timeoutMs: work.input.timeoutMs, maxCalls, maxResultBytes: options.maxResultBytes },
          ...(options.background ? { longest: MAX_BACKGROUND_CODE_MS } : {}),
        });
      }),
  );
}
