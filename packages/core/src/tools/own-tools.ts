import type { CallToolResult, McpServer, ServerContext } from '@modelcontextprotocol/server';
import { toolError } from './tool-results.js';

/**
 * The fixed way to reach every tool of this gateway (ADR 0091). A person's agent is listed a small
 * core that never grows; any other tool a module registers is found with {@link SEARCH_TOOL} and run
 * through {@link CALL_TOOL} or {@link READ_TOOL} by naming it with no `server`. The call is rewritten
 * to the named tool before dispatch, so it meets that tool's own scope challenge, input validation,
 * checks, rate limit and audit, exactly like a call by name.
 */
export const SEARCH_TOOL = 'mcp_search_tools';
export const CALL_TOOL = 'mcp_call_tool';
/** Like {@link CALL_TOOL}, for reads only, so a host need not ask before each one. */
export const READ_TOOL = 'mcp_read_tool';

const CALLERS: ReadonlySet<unknown> = new Set([CALL_TOOL, READ_TOOL]);
/** What a call of a gateway tool takes; every other field belongs to a connected server's tool. */
const OWN_CALL_FIELDS: ReadonlySet<string> = new Set(['server', 'tool', 'arguments']);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

interface OwnCall {
  /** The tool the call goes through. */
  caller: string;
  tool: string;
  args: Record<string, unknown>;
  /** Fields that mean nothing for a gateway tool. */
  unsupported: string[];
}

/** The gateway tool a `tools/call` of a caller tool names, or undefined for any other call. */
function ownCallOf(params: unknown): OwnCall | undefined {
  if (!isRecord(params) || !CALLERS.has(params.name) || !isRecord(params.arguments)) return undefined;
  const { server, tool, arguments: args } = params.arguments;
  if ((server !== undefined && server !== null) || typeof tool !== 'string') return undefined;
  if (args !== undefined && args !== null && !isRecord(args)) return undefined;
  const given = Object.entries(params.arguments).filter(([, value]) => value !== undefined && value !== null);
  return {
    caller: params.name as string,
    tool,
    args: args ?? {},
    unsupported: given.map(([field]) => field).filter((field) => !OWN_CALL_FIELDS.has(field)),
  };
}

/** The tool a `tools/call` ends at: the gateway tool it names through a caller tool, else its own name. */
export function calledToolName(params: unknown): string | undefined {
  const own = ownCallOf(params);
  if (own) return own.tool;
  return isRecord(params) && typeof params.name === 'string' ? params.name : undefined;
}

/** `request` as the call of the gateway tool it names through a caller tool, else `request` itself. */
export function unwrapOwnCall<R extends { method: string; params?: Record<string, unknown> | undefined }>(
  request: R,
): R {
  const own = request.method === 'tools/call' ? ownCallOf(request.params) : undefined;
  return own ? { ...request, params: { ...request.params, name: own.tool, arguments: own.args } } : request;
}

type CallHandler = (request: unknown, context: ServerContext) => Promise<unknown>;

/**
 * Serves calls of gateway tools made through the caller tools. Install it after every other
 * `tools/call` wrapper, so the rewritten call passes all of them. `registered` holds this caller's
 * tools, `reads` those that declare themselves read-only; `onNotARead` records a write refused to the
 * read caller.
 */
export function serveOwnToolCalls(
  server: McpServer,
  registered: ReadonlySet<string>,
  reads: ReadonlySet<string>,
  onNotARead: (tool: string) => Promise<void>,
): void {
  // Justified cast: the accessor is `protected` on the SDK's Protocol class and has no public twin.
  const protocol = server.server as unknown as { _getRequestHandler(method: string): CallHandler | undefined };
  const call = protocol._getRequestHandler('tools/call');
  if (!call) throw new Error('the MCP SDK did not install its tool handlers');
  server.server.setRequestHandler('tools/call', async (request, context) => {
    const own = registered.has(request.params.name) ? ownCallOf(request.params) : undefined;
    const refused = own && refusal(own, registered);
    if (own && !refused && own.caller === READ_TOOL && !reads.has(own.tool)) {
      await onNotARead(own.tool);
      return notARead(own.tool);
    }
    return (refused ?? (await call(own ? unwrapOwnCall(request) : request, context))) as CallToolResult;
  });
}

function refusal({ tool, unsupported }: OwnCall, registered: ReadonlySet<string>): CallToolResult | undefined {
  if (!registered.has(tool)) {
    return toolError(
      'tool_not_found',
      `No gateway tool "${tool.slice(0, 128)}"`,
      `Find it with ${SEARCH_TOOL}. For a tool of a connected server, pass the server too.`,
    );
  }
  if (CALLERS.has(tool)) return toolError('invalid_arguments', `Call ${tool} directly`);
  if (unsupported.length > 0) {
    return toolError(
      'invalid_arguments',
      `"${tool}" is a gateway tool, which takes no ${unsupported.join(', ').slice(0, 200)} beside its arguments`,
      'Put what its input schema names into arguments and leave the rest out.',
    );
  }
  return undefined;
}

/** The refusal of {@link READ_TOOL} for a tool that is not known to only read. */
export function notARead(tool: string): CallToolResult {
  return toolError(
    'not_read_only',
    `"${tool}" is not known to only read, so nothing was called`,
    `Repeat the same call with ${CALL_TOOL}.`,
  );
}
