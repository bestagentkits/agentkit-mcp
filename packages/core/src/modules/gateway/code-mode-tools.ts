import type { CallToolResult, McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { parseSharedServerName } from '../../apivault/sharing-model.js';
import { hasScope, SCOPES } from '../../auth/scopes.js';
import type { Principal } from '../../auth/verifier.js';
import { type VisibleTool, visibleTools } from '../../catalog/index.js';
import { codeRuntime } from '../../codemode/runtime-provider.js';
import type { BrokerStop, SandboxOutcome } from '../../codemode/sandbox-model.js';
import { type DeclaredTool, sdkDeclarations } from '../../codemode/type-declarations.js';
import { jsonResult, toolError } from '../../tools/tool-results.js';
import { openChain } from './call-chain.js';
import {
  codeRunCallLimit,
  codeRunLimits,
  DEFAULT_TIMEOUT_MS,
  gatewayBroker,
  MAX_CODE_IN_FLIGHT,
  MAX_SOURCE_CHARS,
  MAX_TIMEOUT_MS,
  sandboxOwner,
} from './code-mode-broker.js';
import type { GatewayContext } from './context.js';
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

const RunInput = z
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
      .max(MAX_TIMEOUT_MS)
      .optional()
      .describe(`Stop the run after this many milliseconds\n\nDefault: ${DEFAULT_TIMEOUT_MS}.`),
  })
  .strict();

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

/**
 * The answer of a failed run: the error envelope, plus what the code logged before it stopped and
 * what became of each call it made (never arguments or results), so the caller can tell which
 * writes were answered, which were held for approval and which may have reached the upstream.
 */
function runFailure(runId: string, error: BrokerStop, outcome: SandboxOutcome | null): CallToolResult {
  const retryable = error.code === 'rate_limited' || error.code === 'runtime_busy';
  const body = {
    error: {
      code: error.code,
      message: error.message,
      ...(error.remediation ? { remediation: error.remediation } : {}),
      retryable,
      ...(error.details ? { details: error.details } : {}),
    },
    runId,
    ...(outcome ? { logs: outcome.logs, usage: outcome.usage, calls: outcome.calls } : {}),
  };
  return { content: [{ type: 'text', text: JSON.stringify(body) }], isError: true };
}

export function registerCodeModeTools(
  server: McpServer,
  principal: Principal | undefined,
  load: () => Promise<GatewayContext>,
  options: { budget: RunCost; maxResultBytes: number },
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
        'No network, timers or modules; console.log output is returned in logs. Limits: time, computation, memory and result size.',
      inputSchema: RunInput,
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
    ({ code, timeoutMs }, request) =>
      guarded(async () => {
        const ctx = await load();
        const runId = crypto.randomUUID();
        // The run itself is one charge on the caller's call limit; each SDK call is charged on its own.
        const limited = await consumeToolCall(ctx, principal, { signal: request.mcpReq.signal, invocationId: runId });
        if (limited) return limited;
        const stopped = await refuseStopped(ctx, principal, { action: 'gateway.code.run', detail: { runId } });
        if (stopped) return stopped;
        // Every SDK call of the run shares one trace id and nests under the run's span (ADR 0046).
        const chain = openChain(request, 'code_run', runId);
        let outcome: SandboxOutcome;
        try {
          outcome = await codeRuntime().run({
            source: code,
            limits: codeRunLimits({
              timeoutMs: timeoutMs ?? DEFAULT_TIMEOUT_MS,
              maxCalls,
              maxResultBytes: options.maxResultBytes,
            }),
            broker: gatewayBroker(ctx, principal, chain.request, runId),
            signal: request.mcpReq.signal,
            owner: sandboxOwner(ctx, principal),
          });
        } catch (error) {
          chain.end('error', 'error');
          throw error;
        }
        chain.end(outcome.status === 'ok' ? 'ok' : 'error', outcome.status === 'ok' ? 'success' : outcome.error.code);
        if (outcome.status === 'error' && outcome.error.code === 'runtime_busy') {
          // Nothing ran: the charge is given back, and the refusal is recorded as one.
          await releaseToolCall(ctx, principal);
          await ctx.audit.record(principal, {
            action: 'gateway.code.run',
            outcome: 'denied',
            target: runId,
            detail: { runId, reason: 'runtime_busy' },
          });
          return runFailure(runId, outcome.error, null);
        }
        const detail = {
          runId,
          // The chain's trace id: the run's SDK calls record the same one (ADR 0046).
          traceId: chain.chain.traceId,
          sourceChars: code.length,
          calls: outcome.usage.calls,
          wallMs: outcome.usage.wallMs,
          cpuTicks: outcome.usage.cpuTicks,
          ...(outcome.status === 'error' ? { code: outcome.error.code } : {}),
        };
        await ctx.audit.record(principal, {
          action: 'gateway.code.run',
          outcome:
            outcome.status === 'ok'
              ? 'success'
              : outcome.error.code === 'approval_required'
                ? 'approval_required'
                : 'error',
          target: runId,
          detail,
          payload: { code },
        });
        if (outcome.status === 'error') return runFailure(runId, outcome.error, outcome);
        return jsonResult({
          runId,
          result: JSON.parse(outcome.result) as unknown,
          logs: outcome.logs,
          usage: outcome.usage,
        });
      }),
  );
}
