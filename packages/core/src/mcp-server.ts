import type { AuthInfo, ServerContext } from '@modelcontextprotocol/server';
import { McpServer } from '@modelcontextprotocol/server';
import { principalOf } from './auth/verifier.js';
import type { GatewayConfig } from './config.js';
import type { GatewayModule, ModuleServices } from './modules/module.js';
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
   * uses this to wait for calls whose response was already cancelled.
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
    { instructions: SERVER_INSTRUCTIONS },
  );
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
  registerDiagnosticsTools(server, { config: deps.config, principal, modules: runtime.modules });
  registerSkillCompatTools(server, { skills, principal });
  for (const state of runtime.modules) {
    if (state.enabled) state.module.registerTools?.(server, runtime.services, principal);
  }
  return server;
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
