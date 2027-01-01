import type {
  AuthInfo,
  CallToolResult,
  ListPromptsResult,
  ListResourcesResult,
  ListResourceTemplatesResult,
  ListToolsResult,
  ServerContext,
} from '@modelcontextprotocol/server';
import { McpServer, type McpServerOptions, ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import { VIEW_OPENERS } from './apps/app-views.js';
import { ANY_APPS_HOST, refuseViewCallsToGatewayTools, serveViewIsolation } from './apps/apps-federation.js';
import { serveMcpApps } from './apps/mcp-apps.js';
import { type Principal, principalOf } from './auth/verifier.js';
import type { Capabilities } from './capabilities.js';
import type { GatewayConfig } from './config.js';
import { META_SERVER } from './modules/gateway/direct-tools.js';
import { UPSTREAM_VIEW_URI_PREFIX } from './modules/gateway/upstream-views.js';
import {
  type ChangeFeed,
  type DynamicContentSource,
  type DynamicToolSource,
  type GatewayModule,
  type ModuleServices,
  moduleServes,
  type UnlistedGroup,
} from './modules/module.js';
import { type AdapterDeps, assertDeclaredExtensions, attachExtensions } from './protocol/extensions.js';
import { requireSkillsRead, type SkillProvider, skillsScopeChallenge } from './skills/skill-provider.js';
import { registerDiagnosticsTools } from './tools/diagnostics-tools.js';
import { SEARCH_TOOL, serveOwnToolCalls, unwrapOwnCall } from './tools/own-tools.js';
import { registerSkillCompatTools } from './tools/skill-compat-tools.js';
import {
  currentToolsList,
  DESCRIBE_TOOL,
  serveCompactToolListing,
  serveObjectSchemaProperties,
} from './tools/tool-listing.js';

export const SERVER_NAME = 'agentkit-mcp';

/**
 * What a client is told on connect. A tool is named only when this caller is registered it, so
 * nobody is sent to a tool they do not have.
 */
export function serverInstructions(registered: ReadonlySet<string>): string {
  const has = (name: string) => registered.has(name);
  const setUp = [
    ...(has('mcp_add_server') ? ['mcp_add_server adds a server, database or SSH host'] : []),
    ...(has('mcp_save_workflow') ? ['mcp_save_workflow saves steps to rerun'] : []),
  ];
  return [
    'AgentKit MCP lets an owner use connected MCP servers, APIs and skills from chat.',
    ...(has('memory') ? ['Use memory: recall at the start of a task, remember durable facts.'] : []),
    ...(has('mcp_search_tools') && has('mcp_call_tool')
      ? [
          'Few tools are listed: mcp_search_tools finds the rest, in connected servers, APIs, databases and this gateway.',
          'Run a hit with its callWith tool. A gateway tool you read about but are not listed runs through mcp_call_tool too: tool and arguments, no server.',
        ]
      : []),
    ...(has('mcp_diagnose') ? ['mcp_diagnose says why something fails.'] : []),
    ...(setUp.length > 0 ? [`${setUp.join('; ')}.`] : []),
    'Never ask for secrets or approvals in chat: give the owner the console link a result carries.',
    'server_info shows the enabled modules and your scopes.',
    'Without native skills (skills/list, resources/read), use skills_search and skills_read.',
  ].join(' ');
}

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
  /** The protocol era the SDK builds this instance for; `subscriptions/listen` exists only on `modern`. */
  era?: 'legacy' | 'modern' | undefined;
}

/**
 * The change feed for `subscriptions/listen`: the feed of every enabled module that serves this
 * principal, summed counter by counter, or undefined when no module offers one. A module that does
 * not serve the principal (a service principal on a person-only module) contributes nothing, so a
 * listen stream never reports changes to lists the caller cannot see.
 */
export function changeFeedFor(runtime: ResolvedRuntime, principal: Principal | undefined): ChangeFeed | undefined {
  const feeds = runtime.modules
    .filter((state) => state.enabled && moduleServes(state.module, principal))
    .flatMap((state) => state.module.changeFeed?.(runtime.services, principal) ?? []);
  if (feeds.length === 0) return undefined;
  if (feeds.length === 1) return feeds[0];
  return {
    // Every feed may admit, so the stream's admission can cost all of their queries.
    admitQueries: feeds.reduce((sum, feed) => sum + (feed.admitQueries ?? 0), 0),
    async admit() {
      // Every feed admits in turn; the first refusal refuses the stream.
      let queries = 0;
      for (const feed of feeds) {
        const admission = (await feed.admit?.()) ?? { ok: true, queries: 0 };
        queries += admission.queries;
        if (!admission.ok) return { ...admission, queries };
      }
      return { ok: true, queries };
    },
    async revision() {
      const all = await Promise.all(feeds.map((feed) => feed.revision()));
      return all.reduce(
        (sum, r) => ({
          tools: sum.tools + r.tools,
          prompts: sum.prompts + r.prompts,
          resources: sum.resources + r.resources,
        }),
        { tools: 0, prompts: 0, resources: 0 },
      );
    },
  };
}

const principalFromContext = (ctx: unknown) => principalOf((ctx as ServerContext | undefined)?.http?.authInfo);

/**
 * Cache hints for every 2026-era cacheable result (`CacheableResult`, SEP-2549): private and with
 * no lifetime. Every list and read depends on the caller's token, grants, policies and exposure
 * profile, and a revoked grant or a changed catalog must take effect on the next request, so nothing
 * the gateway answers may be reused, by a shared cache or by the client itself. Set explicitly
 * rather than relying on the SDK defaults (which match today), and never taken from an upstream:
 * federated results are rebuilt from their contents alone.
 */
const PRIVATE_NO_STORE_HINTS: NonNullable<McpServerOptions['cacheHints']> = Object.fromEntries(
  (
    [
      'server/discover',
      'tools/list',
      'prompts/list',
      'resources/list',
      'resources/templates/list',
      'resources/read',
    ] as const
  ).map((method) => [method, { ttlMs: 0, cacheScope: 'private' as const }]),
);

/** Build one MCP server instance. Called once per HTTP request (stateless). */
export function buildMcpServer(deps: ServerDeps, runtime: ResolvedRuntime, ctx: FactoryContext = {}): McpServer {
  const principal = principalOf(ctx.authInfo);
  // Serving is stateless. On the 2026 era a `subscriptions/listen` stream carries
  // `notifications/*/list_changed` to a caller whose lists a module can change (see the HTTP app);
  // the 2025 era has no stream to push them on (no session, GET answers 405), so it never claims them.
  const listChanged = ctx.era === 'modern' && changeFeedFor(runtime, principal) !== undefined;
  const server = new McpServer(
    { name: SERVER_NAME, title: 'AgentKit MCP', version: deps.config.version },
    {
      capabilities: { tools: { listChanged }, resources: { listChanged } },
      cacheHints: PRIVATE_NO_STORE_HINTS,
    },
  );
  const { names: staticTools, reads } = recordTools(server);
  if (deps.trackWork) trackToolCalls(server, deps.trackWork);
  // Every skills path below reads through this one scope-checking provider.
  const skills = requireSkillsRead(deps.skills);
  // A module that does not serve this principal (a service principal on a person-only module) is
  // left out entirely: no tools, content or scope challenge, so it looks exactly like a disabled one.
  const enabled = runtime.modules
    .filter((state) => state.enabled && moduleServes(state.module, principal))
    .map((state) => state.module);
  // The extension registry decides what lands in capabilities.extensions for this era, with what the
  // enabled modules contribute to its adapters, and refuses an advertisement it does not declare.
  const adapterDeps: AdapterDeps = { skills, principalFromContext };
  for (const module of enabled) Object.assign(adapterDeps, module.extensionDeps?.(runtime.services, principal));
  attachExtensions(server, ctx.era, adapterDeps);
  // Answer a missing skills:read with the HTTP 403 scope challenge before dispatch. The SDK routes
  // only tools, resources and prompts through per-registration challenges, and the skills
  // extension registers none, so native skills/* methods and skill resources need this server-level
  // resolver (an SDK-internal field, covered by the HTTP tests). Every other request, including the
  // compatibility tools with their own scopeChallenge, keeps the SDK's routing.
  const sdkChallenge = server.resolveScopeChallenge;
  server.resolveScopeChallenge = (received) => {
    // A gateway tool called through mcp_call_tool needs exactly the scopes it needs by name.
    const context = { ...received, request: unwrapOwnCall(received.request) };
    const skillsChallenge = skillsScopeChallenge(context);
    if (skillsChallenge) return skillsChallenge;
    for (const module of enabled) {
      const challenge = module.scopeChallenge?.(context);
      if (challenge) return challenge;
    }
    return sdkChallenge(context);
  };
  // The listing is a fixed core plus what the owner pinned (ADR 0091): what it leaves out, by module.
  const core: ReadonlySet<string> = new Set([
    ...SERVER_CORE_TOOLS,
    ...enabled.flatMap((module) => module.coreTools ?? []),
  ]);
  const owned = new Map<string, readonly string[]>();
  const unlisted = unlistedToolsOf(enabled, runtime.services, principal, owned, core);
  registerDiagnosticsTools(server, { capabilities: runtime.capabilities, principal, unlisted });
  const { kitSkills } = runtime.services;
  registerSkillCompatTools(server, {
    skills,
    principal,
    notices: kitSkills && (async (who) => (await kitSkills.problems(who)).map((problem) => problem.message)),
  });
  owned.set(SERVER_NAME, [...staticTools]);
  const dynamic: DynamicToolSource[] = [];
  const content: DynamicContentSource[] = [];
  for (const module of enabled) {
    const before = new Set(staticTools);
    module.registerTools?.(server, runtime.services, principal);
    owned.set(
      module.id,
      [...staticTools].filter((name) => !before.has(name)),
    );
    const source = module.dynamicTools?.(runtime.services, principal);
    if (source) dynamic.push(source);
    const contentSource = module.dynamicContent?.(runtime.services, principal);
    if (contentSource) content.push(contentSource);
  }
  // The SDK's listing of the registered tools, before dynamic sources wrap it: mcp_get_tool describes
  // a gateway tool from it, without reading any stored upstream tool.
  const listOwnTools = currentToolsList(server);
  setInstructions(server, serverInstructions(staticTools));
  if (dynamic.length > 0) serveDynamicTools(server, staticTools, dynamic, deps.trackWork);
  // With upstream Apps federation on, a call a view marked never reaches a gateway or meta-tool.
  if (deps.config.mcpAppsFederationEnabled) refuseViewCallsToGatewayTools(server, staticTools);
  // Modules register after the adapters; none of them may advertise an extension of its own.
  assertDeclaredExtensions(server, ctx.era, adapterDeps);
  if (content.length > 0) serveDynamicContent(server, content, deps.trackWork, listChanged);
  // The gateway-owned MCP Apps views wrap the final tool and resource handlers, so they link only
  // tools registered for this caller; only the 2026 era carries the per-request capabilities they need.
  if (adapterDeps.apps && ctx.era !== 'legacy') serveMcpApps(server, { principal, registered: staticTools });
  // Progressive disclosure (ADR 0047): where mcp_get_tool can serve the full definitions, the
  // gateway's own tools are listed compactly. Installed last so it compacts the final listing.
  if (staticTools.has(DESCRIBE_TOOL)) serveCompactToolListing(server, staticTools, listOwnTools, unlisted);
  // List the core only; every other tool stays callable and is found by search.
  serveListedTools(server, unlisted, (id) => {
    const module = enabled.find((candidate) => candidate.id === id);
    return module && (module.area ?? module.id);
  });
  // A caller tool given no server runs the gateway tool it names, past every wrapper above.
  serveOwnToolCalls(server, staticTools, reads, async (tool) => {
    if (!principal) return;
    await runtime.services.audit.record(principal, {
      action: 'gateway.tool.invoke',
      outcome: 'denied',
      target: tool,
      detail: { reason: 'not_read_only' },
    });
  });
  // A generic MCP Apps host does not scope an upstream view's calls: the listing does it (ADR 0026).
  if (deps.config.mcpAppsFederationClients.includes(ANY_APPS_HOST)) {
    const keys = { viewPrefix: UPSTREAM_VIEW_URI_PREFIX, serverKey: META_SERVER };
    serveViewIsolation(server, deps.config, principal, keys);
  }
  // Last of all: every listed object schema carries `properties`, which ChatGPT requires of each tool.
  serveObjectSchemaProperties(server);
  return server;
}

/** Core tools this server registers itself, beside the modules' {@link GatewayModule.coreTools}. */
const SERVER_CORE_TOOLS = ['server_info', 'skills_search', 'skills_read'] as const;

/**
 * The caller's registered tools that their listing leaves out, by module: none when they list every
 * tool, and none when they cannot search for and call the rest. Read at most once per request. The
 * core is listed when the owner's choice cannot be read, since it reaches every other tool.
 */
function unlistedToolsOf(
  modules: readonly GatewayModule[],
  services: ModuleServices,
  principal: Principal | undefined,
  owned: ReadonlyMap<string, readonly string[]>,
  core: ReadonlySet<string>,
): () => Promise<UnlistedGroup[]> {
  const load = async (): Promise<UnlistedGroup[]> => {
    const choice = modules.flatMap((module) => module.listsEveryTool?.(services, principal) ?? [])[0];
    if (!choice) return [];
    const everything = await choice().catch((error: unknown) => {
      console.error('tool listing choice failed', error instanceof Error ? error.name : 'unknown');
      return false;
    });
    if (everything) return [];
    // `owned` is read now, once every module has registered its tools.
    return [...owned]
      .map(([module, tools]) => ({ module, tools: tools.filter((name) => !core.has(name)) }))
      .filter((group) => group.tools.length > 0);
  };
  let pending: Promise<UnlistedGroup[]> | undefined;
  return () => {
    pending ??= load();
    return pending;
  };
}

/**
 * Leaves the unlisted tools out of `tools/list` and says in the search tool's description what they
 * are about. `tools/call` is left alone, so they stay callable by name. For a client that declared MCP
 * Apps, a tool linked to a gateway-owned view stays listed so the view can open and its buttons work:
 * the one that opens the view as usual, the others for the app alone, which the model never sees.
 */
function serveListedTools(
  server: McpServer,
  unlisted: () => Promise<readonly UnlistedGroup[]>,
  areaOf: (module: string) => string | undefined,
): void {
  const list = currentToolsList(server);
  server.server.setRequestHandler('tools/list', async (request, context) => {
    const [listed, groups] = await Promise.all([list(request, context) as Promise<ListToolsResult>, unlisted()]);
    if (groups.length === 0) return listed;
    const hidden = new Set(groups.flatMap((group) => group.tools));
    const areas = groups.flatMap((group) => areaOf(group.module) ?? []);
    const tools = listed.tools
      .flatMap((tool) => {
        if (!hidden.has(tool.name)) return [tool];
        const ui = tool._meta?.ui as { resourceUri?: unknown } | undefined;
        if (!ui?.resourceUri) return [];
        if (VIEW_OPENERS.has(tool.name)) return [tool];
        return [{ ...tool, _meta: { ...tool._meta, ui: { ...ui, visibility: ['app'] } } }];
      })
      .map((tool) =>
        tool.name === SEARCH_TOOL && areas.length > 0
          ? { ...tool, description: `${tool.description} Gateway tools cover ${areas.join(', ')}.` }
          : tool,
      );
    return { ...listed, tools };
  });
}

/**
 * Sets what `initialize` and `server/discover` answer as instructions, once the caller's tools are
 * registered. The SDK takes them only in its constructor (SDK internals, pinned with the version).
 */
function setInstructions(server: McpServer, instructions: string): void {
  // Justified cast: the field is `private` on the SDK's Server class and has no public setter.
  (server.server as unknown as { _instructions: string })._instructions = instructions;
}

/** Collects the name of every tool registered on `server` from now on, and which declare that they only read. */
function recordTools(server: McpServer): { names: ReadonlySet<string>; reads: ReadonlySet<string> } {
  const names = new Set<string>();
  const reads = new Set<string>();
  const register = server.registerTool.bind(server) as (...args: unknown[]) => unknown;
  server.registerTool = ((...args: unknown[]) => {
    if (typeof args[0] === 'string') {
      names.add(args[0]);
      const { annotations } = (args[1] ?? {}) as { annotations?: { readOnlyHint?: unknown } };
      if (annotations?.readOnlyHint === true) reads.add(args[0]);
    }
    return register(...args);
  }) as typeof server.registerTool;
  return { names, reads };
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
        extra.push(...(await source.list(staticTools, context)).filter((tool) => !staticTools.has(tool.name)));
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

type Handler = (request: never, context: ServerContext) => Promise<unknown>;

/** One page of a list method, with the cursor of the next page. */
interface Page<T> {
  items: T[];
  nextCursor?: string | undefined;
}

/**
 * One page of a list concatenated from several sources, each paged by its own cursor. The combined
 * cursor is `<source index>:<that source's cursor>`, so a page never mixes positions of two sources.
 */
async function chainedPage<T>(
  cursor: string | undefined,
  sources: ReadonlyArray<(cursor: string | undefined) => Promise<Page<T>>>,
): Promise<Page<T>> {
  let index = 0;
  let inner: string | undefined;
  if (cursor !== undefined) {
    const match = /^(\d{1,3}):([\s\S]*)$/.exec(cursor);
    index = match ? Number(match[1]) : Number.NaN;
    if (!match || index >= sources.length) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Invalid cursor; restart listing without one');
    }
    inner = match[2] === '' ? undefined : match[2];
  }
  const source = sources[index];
  if (!source) return { items: [] };
  const page = await source(inner);
  if (page.nextCursor !== undefined) return { items: page.items, nextCursor: `${index}:${page.nextCursor}` };
  return index + 1 < sources.length ? { items: page.items, nextCursor: `${index + 1}:` } : { items: page.items };
}

/**
 * Serves module resources, resource templates, prompts and completions next to the statically
 * registered ones (the skills resources), the way {@link serveDynamicTools} serves tools: the SDK's
 * own handlers are taken through `_getRequestHandler` and wrapped, a source answers first only for
 * an item it recognizes, and everything else reaches the SDK handler. Lists put the static entries
 * (unpaged) first, then each source's pages. Advertises `prompts` and `completions` (resources are
 * always advertised, for the skills), with `listChanged` as {@link buildMcpServer} decided.
 */
function serveDynamicContent(
  server: McpServer,
  sources: readonly DynamicContentSource[],
  track: ((work: Promise<unknown>) => void) | undefined,
  listChanged: boolean,
): void {
  // Justified cast: the accessor is `protected` on the SDK's Protocol class and has no public twin.
  const protocol = server.server as unknown as { _getRequestHandler(method: string): Handler | undefined };
  const sdk = (method: string) => protocol._getRequestHandler(method);
  const readStatic = sdk('resources/read');
  const listStatic = sdk('resources/list');
  const templatesStatic = sdk('resources/templates/list');
  if (!readStatic || !listStatic || !templatesStatic)
    throw new Error('the MCP SDK did not install its resource handlers');
  const promptsStatic = sdk('prompts/list');
  const getStatic = sdk('prompts/get');
  const completeStatic = sdk('completion/complete');
  server.server.registerCapabilities({ prompts: { listChanged }, completions: {} });
  const tracked = <T>(work: Promise<T>): Promise<T> => {
    track?.(work.catch(() => undefined));
    return work;
  };
  const call = (handler: Handler, request: unknown, context: ServerContext) => handler(request as never, context);

  server.server.setRequestHandler('resources/list', async (request, context) => {
    const cursor = request.params?.cursor;
    const page = await chainedPage<ListResourcesResult['resources'][number]>(cursor, [
      async () => ({ items: ((await call(listStatic, request, context)) as ListResourcesResult).resources }),
      ...sources.map((source) => async (inner: string | undefined) => {
        const { resources, nextCursor } = await source.listResources(inner);
        return { items: resources, nextCursor };
      }),
    ]);
    return { resources: page.items, ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }) };
  });
  server.server.setRequestHandler('resources/templates/list', async (request, context) => {
    const cursor = request.params?.cursor;
    const page = await chainedPage<ListResourceTemplatesResult['resourceTemplates'][number]>(cursor, [
      async () => ({
        items: ((await call(templatesStatic, request, context)) as ListResourceTemplatesResult).resourceTemplates,
      }),
      ...sources.map((source) => async (inner: string | undefined) => {
        const { resourceTemplates, nextCursor } = await source.listResourceTemplates(inner);
        return { items: resourceTemplates, nextCursor };
      }),
    ]);
    return {
      resourceTemplates: page.items,
      ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
    };
  });
  server.server.setRequestHandler(
    'resources/read',
    (request, context) =>
      tracked(
        (async () => {
          for (const source of sources) {
            const result = await source.readResource(request.params.uri, context);
            if (result) return result;
          }
          return call(readStatic, request, context);
        })(),
      ) as never,
  );
  server.server.setRequestHandler('prompts/list', async (request, context) => {
    const cursor = request.params?.cursor;
    const page = await chainedPage<ListPromptsResult['prompts'][number]>(cursor, [
      async () => ({
        items: promptsStatic ? ((await call(promptsStatic, request, context)) as ListPromptsResult).prompts : [],
      }),
      ...sources.map((source) => async (inner: string | undefined) => {
        const { prompts, nextCursor } = await source.listPrompts(inner);
        return { items: prompts, nextCursor };
      }),
    ]);
    return { prompts: page.items, ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }) };
  });
  server.server.setRequestHandler(
    'prompts/get',
    (request, context) =>
      tracked(
        (async () => {
          for (const source of sources) {
            const result = await source.getPrompt(request.params.name, request.params.arguments, context);
            if (result) return result;
          }
          if (getStatic) return call(getStatic, request, context);
          throw new ProtocolError(ProtocolErrorCode.InvalidParams, `Prompt ${request.params.name} not found`);
        })(),
      ) as never,
  );
  server.server.setRequestHandler(
    'completion/complete',
    (request, context) =>
      tracked(
        (async () => {
          for (const source of sources) {
            const result = await source.complete(request.params, context);
            if (result) return result;
          }
          if (completeStatic) return call(completeStatic, request, context);
          throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Unknown completion reference');
        })(),
      ) as never,
  );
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
