import type { AuthInfo, CallToolResult, ListToolsResult, ServerContext } from '@modelcontextprotocol/server';
import { McpServer } from '@modelcontextprotocol/server';
import { principalOf } from './auth/verifier.js';
import type { Capabilities } from './capabilities.js';
import type { GatewayConfig } from './config.js';
import type { DynamicToolSource, GatewayModule, ModuleServices } from './modules/module.js';
import {
  createSkillsExtension,
  requireSkillsRead,
  type SkillProvider,
  skillsScopeChallenge,
} from './skills/skill-provider.js';
import { registerDiagnosticsTools } from './tools/diagnostics-tools.js';
import { registerSkillCompatTools } from './tools/skill-compat-tools.js';

export const SERVER_NAME = 'agentkit-mcp';

export const SERVER_INSTRUCTIONS = [
  'AgentKit MCP is a capability gateway: it serves agent skills (Skills over MCP) and, when enabled, tools from connected MCP servers.',
  'Call server_info first to see enabled modules and your granted scopes.',
  'Hosts with native skills support use skills/list and resources/read; other hosts use skills_search and skills_read.',
].join(' ');

export interface ServerDeps {
  config: GatewayConfig;
  skills: SkillProvider;
  /**
   * Receives every tool call's work as it starts. A streamed (SSE) response can end before its tool
   * call does, so a runtime that closes shared resources on shutdown (the Node adapter's database)
   * uses this to wait for calls whose response was already cancelled. Where the runtime has no
   * `waitUntil`, pending trace exports are handed here too, so shutdown can flush them.
   */
  trackWork?: (work: Promise<unknown>) => void;
}

/** A module's resolved state on this instance, shown by server_info. */
export interface ModuleState {
  module: GatewayModule;
  enabled: boolean;
  status: string;
}

/** What the HTTP app resolved once: shared services and every module's state. */
export interface ResolvedRuntime {
  services: ModuleServices;
  modules: ModuleState[];
  /** The capability registry, shared by `server_info` and `GET /api/v1/capabilities`. */
  capabilities: Capabilities;
}

/** Context the HTTP handler passes to the per-request factory. */
export interface FactoryContext {
  authInfo?: AuthInfo | undefined;
}

const principalFromContext = (ctx: unknown) => principalOf((ctx as ServerContext | undefined)?.http?.authInfo);

/** Build one MCP server instance. Called once per HTTP request (stateless). */
export function buildMcpServer(deps: ServerDeps, runtime: ResolvedRuntime, ctx: FactoryContext = {}): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, title: 'AgentKit MCP', version: deps.config.version },
    // Serving is stateless: no session outlives its request, so there is never a stream to push
    // `notifications/tools/list_changed` on. Hosts see a changed tool set on their next tools/list.
    { instructions: SERVER_INSTRUCTIONS, capabilities: { tools: { listChanged: false } } },
  );
  const staticTools = recordToolNames(server);
  if (deps.trackWork) trackToolCalls(server, deps.trackWork);
  const principal = principalOf(ctx.authInfo);
  // Every skills path below reads through this one scope-checking provider.
  const skills = requireSkillsRead(deps.skills);
  createSkillsExtension(skills, principalFromContext).attach(server);
  // Answer a missing skills:read with the HTTP 403 scope challenge before dispatch. The SDK routes
  // only tools, resources and prompts through per-registration challenges, and the skills
  // extension registers none, so native skills/* methods and skill resources need this server-level
  // resolver (an SDK-internal field, covered by the HTTP tests). Every other request, including the
  // compatibility tools with their own scopeChallenge, keeps the SDK's routing.
  const sdkChallenge = server.resolveScopeChallenge;
  server.resolveScopeChallenge = (context) => skillsScopeChallenge(context) ?? sdkChallenge(context);
  registerDiagnosticsTools(server, { capabilities: runtime.capabilities, principal });
  registerSkillCompatTools(server, { skills, principal });
  const dynamic: DynamicToolSource[] = [];
  for (const state of runtime.modules) {
    if (!state.enabled) continue;
    state.module.registerTools?.(server, runtime.services, principal);
    const source = state.module.dynamicTools?.(runtime.services, principal);
    if (source) dynamic.push(source);
  }
  if (dynamic.length > 0) serveDynamicTools(server, staticTools, dynamic, deps.trackWork);
  return server;
}

/** Collects the name of every tool registered on `server` from now on. */
function recordToolNames(server: McpServer): ReadonlySet<string> {
  const names = new Set<string>();
  const register = server.registerTool.bind(server) as (...args: unknown[]) => unknown;
  server.registerTool = ((...args: unknown[]) => {
    if (typeof args[0] === 'string') names.add(args[0]);
    return register(...args);
  }) as typeof server.registerTool;
  return names;
}

type ToolsHandler = (request: unknown, context: ServerContext) => Promise<unknown>;

/**
 * Lists and serves module tools that are only known per request (stored state, read on demand)
 * next to the statically registered ones, without registering them on the SDK server: registering
 * after `connect` would emit `notifications/tools/list_changed`, and resolving them while building
 * the server would cost storage queries on every request instead of only on `tools/list` and
 * `tools/call`. `McpServer` installs its own `tools/list` and `tools/call` handlers when it is
 * constructed with `capabilities.tools` (as {@link buildMcpServer} does; otherwise on the first
 * `registerTool`). They are taken through its protected `_getRequestHandler` (SDK internals, pinned
 * with the SDK version and covered by the direct exposure tests) and wrapped: a static name always
 * goes to the SDK handler, so a dynamic tool can never shadow one. A dynamic result goes through the
 * public `Server.projectCallToolResult`, the same per-era projection the SDK applies to registered
 * tools (on the 2025 era a non-object `structuredContent` is wrapped as `{result: ...}`). A failing
 * source leaves the static list intact, so storage trouble hides dynamic tools rather than every
 * tool.
 */
function serveDynamicTools(
  server: McpServer,
  staticTools: ReadonlySet<string>,
  sources: readonly DynamicToolSource[],
  track: ((work: Promise<unknown>) => void) | undefined,
): void {
  // Justified cast: the accessor is `protected` on the SDK's Protocol class and has no public twin.
  const protocol = server.server as unknown as { _getRequestHandler(method: string): ToolsHandler | undefined };
  const listStatic = protocol._getRequestHandler('tools/list');
  const callStatic = protocol._getRequestHandler('tools/call');
  if (!listStatic || !callStatic) throw new Error('the MCP SDK did not install its tool handlers');
  server.server.setRequestHandler('tools/list', async (request, context) => {
    const listed = (await listStatic(request, context)) as ListToolsResult;
    const extra: ListToolsResult['tools'] = [];
    for (const source of sources) {
      try {
        extra.push(...(await source.list(staticTools)).filter((tool) => !staticTools.has(tool.name)));
      } catch (error) {
        console.error('dynamic tool listing failed', error instanceof Error ? error.name : 'unknown');
      }
    }
    return { ...listed, tools: [...listed.tools, ...extra] };
  });
  server.server.setRequestHandler('tools/call', async (request, context) => {
    const { name, arguments: args } = request.params;
    if (!staticTools.has(name)) {
      for (const source of sources) {
        const work = source.call(name, args ?? {}, context, staticTools);
        track?.(work.catch(() => undefined));
        const result = await work;
        // Dynamic tools advertise no output schema.
        if (result) return server.server.projectCallToolResult(result, undefined);
      }
    }
    return (await callStatic(request, context)) as CallToolResult;
  });
}

/** Hands each tool callback's settled-or-not promise to `track` before the SDK sees it. */
function trackToolCalls(server: McpServer, track: (work: Promise<unknown>) => void): void {
  const register = server.registerTool.bind(server) as (...args: unknown[]) => unknown;
  server.registerTool = ((...args: unknown[]) => {
    const callback = args.at(-1);
    if (typeof callback === 'function') {
      args[args.length - 1] = (...callArgs: unknown[]) => {
        const work = Promise.resolve().then(() => callback(...callArgs));
        track(work.catch(() => undefined));
        return work;
      };
    }
    return register(...args);
  }) as typeof server.registerTool;
}
