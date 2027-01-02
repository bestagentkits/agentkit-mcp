import type { AuthInfo, McpRequestContext } from '@modelcontextprotocol/server';
import {
  createMcpHandler,
  OAuthError,
  OAuthErrorCode,
  originValidationResponse,
  requireBearerAuth,
} from '@modelcontextprotocol/server';
import { type Context, Hono } from 'hono';
import { matchedRoutes } from 'hono/route';
import { COMPOSED_HANDLER } from 'hono/utils/constants';
import type { ArtifactStorage } from './artifacts/storage.js';
import { type AuditSink, AuditWriteError, logAuditSink, recordDurably, sqlAuditSink } from './audit/audit.js';
import { rateLimitKey } from './auth/principal.js';
import { SCOPES } from './auth/scopes.js';
import { createTokenExchanger } from './auth/token-exchange.js';
import {
  createTokenVerifier,
  type Principal,
  principalOf,
  TokenVerificationUnavailableError,
  tokenPrincipalKind,
} from './auth/verifier.js';
import { describeCapabilities } from './capabilities.js';
import { GATEWAY_PROOF_PATH, type GatewayConfig, proofBody } from './config.js';
import type { ConsoleAssets } from './console/assets.js';
import { consoleSigninScopes, registerConsoleRoutes } from './console/routes.js';
import { emaAuthorizationServerMetadata, emaAuthorizationServerMetadataPath } from './enterprise/ema-metadata.js';
import { createEmaTokenVerifier, isEmaAccessToken } from './enterprise/ema-tokens.js';
import { landingContentSecurityPolicy, prefersHtml, renderLandingPage } from './landing/landing-page.js';
import {
  LISTEN_MAX_POLLS,
  LISTEN_POLL_INTERVAL_MS,
  ListenStreamLimiter,
  listenCanOpen,
  listenLimitResponse,
  listenMaxPolls,
  pollingEventBus,
  serveListenStream,
} from './listen.js';
import { inspectMcpRequest, MCP_MAX_REQUEST_BYTES, type McpRequestFacts } from './mcp-request.js';
import {
  buildMcpServer,
  changeFeedFor,
  type ModuleState,
  type ResolvedRuntime,
  type ServerDeps,
} from './mcp-server.js';
import { createSavedSkillProvider } from './memory/skills.js';
import {
  enforcedScopes,
  type GatewayModule,
  type ListenAdmission,
  MODULE_ROUTE_PREFIX,
  type ModuleServices,
  moduleServes,
} from './modules/module.js';
import { DEFAULT_MODULES } from './modules/registry.js';
import { logFailure, setLogLineSink } from './observability/log-line.js';
import { createTraceStore, type TraceStoreOptions } from './observability/trace-store.js';
import { traceSamplingOf } from './observability/trace-views.js';
import { isCommunitySubject } from './signin/config.js';
import { registerSigninRoutes } from './signin/server.js';
import { createSigninStore } from './signin/store.js';
import { createSigninTokenVerifier, isSigninAccessToken } from './signin/tokens.js';
import { createCompositeSkillProvider } from './skills/composite-skill-provider.js';
import { createKitSkills } from './skills/kit-skills.js';
import { createSkillLibrary } from './skills/skill-library.js';
import { requireSkillsRead } from './skills/skill-provider.js';
import { SKILLX_TIMEOUT_MS } from './skills/skillx-skills.js';
import { createUploadedSkills } from './skills/uploaded-skills.js';
import { SkillxClient } from './skillx/client.js';
import { KitLeaseClient, kitLeaseConfigOf } from './skillx/kit-lease.js';
import { ensureSchemaCounted, type SqlDatabase } from './store/sql.js';
import { swarmMcp } from './swarm/agentkit-mcp.js';
import { bindBackground } from './tasks/mcp-tasks.js';
import {
  type AuthorizationOutcome,
  continueInboundTrace,
  createGatewayTracer,
  createTelemetryExporter,
  finishTraceWithError,
  finishTraceWithResponse,
  labelMcpRequest,
  recordListenPoll,
  type TelemetryTuning,
  traceAuthorization,
  traceOwner,
} from './telemetry/instrument.js';
import { bindTrace, type Trace, traceOf } from './telemetry/tracer.js';

export interface GatewayAppDeps extends ServerDeps {
  /** Requests community sign-in makes to GitHub and Google (tests replace it). */
  signinFetch?: typeof fetch;
  /** The caller's network address, for sign-in rate limits; defaults to Cloudflare's header. */
  clientAddress?: (request: Request) => string | undefined;
  /** Override token verification (tests). Defaults to JWKS verification against the configured issuer. */
  verifyAccessToken?: (token: string) => Promise<AuthInfo>;
  /** Database binding (D1 on Workers, SQLite on Node). Modules that need state are unavailable without it. */
  db?: SqlDatabase;
  /** Audit sink; defaults to the database when bound, else structured log lines. */
  audit?: AuditSink;
  /** Object storage for artifacts; without it the artifact feature is unavailable. */
  artifactStorage?: ArtifactStorage;
  /**
   * Fetch for SkillX registry requests made by the skill library; defaults to the global fetch. The
   * Node adapter passes one that pins each connection to a public address.
   */
  skillxFetch?: (input: string, init: RequestInit) => Promise<Response>;
  /** Override the SkillX client the skill library uses (tests); `skillxFetch` is then unused. */
  skillxClient?: SkillxClient;
  /** Keeps skill-library work that outlives its request alive (Workers: `waitUntil`). */
  skillLibraryBackground?: (work: Promise<unknown>) => void;
  /**
   * Fetch for paid kit skills (`KIT_SKILLS_ENABLED`): the authorization server's token exchange,
   * kit listing and leases, and SkillX lease reads. Defaults to the global fetch (tests inject one).
   */
  kitSkillsFetch?: typeof fetch;
  /**
   * Every module this build ships; defaults to {@link DEFAULT_MODULES}. Each runs only when listed
   * in `MODULES` and available.
   */
  modules?: readonly GatewayModule[];
  /**
   * Fetch used for OTLP export when `OTEL_EXPORTER_OTLP_ENDPOINT` is set; defaults to the global fetch.
   * The Node adapter passes its egress fetch, which pins each connection to an allowed address.
   */
  otlpFetch?: typeof fetch;
  /** OTLP exporter tuning (tests): queue bounds, export timeout, clock and warning sink. */
  otlp?: TelemetryTuning;
  /**
   * Listen stream polling (tests); defaults to {@link LISTEN_POLL_INTERVAL_MS}, {@link LISTEN_MAX_POLLS}
   * and {@link LISTEN_REVALIDATE_POLLS}.
   */
  listen?: { intervalMs?: number; maxPolls?: number; revalidateEvery?: number };
  /** Local trace storage sampling (tests): the success sample draw or ratio; production defaults otherwise. */
  traceStore?: Pick<TraceStoreOptions, 'random' | 'successSampleRatio'>;
  /**
   * The built web console (`packages/console`), served under `/console` when `CONSOLE_ENABLED` is
   * on. Without it the console's session and API routes still work and its pages answer 503.
   */
  consoleAssets?: ConsoleAssets;
  /** Unix seconds for console sessions (tests). */
  consoleNow?: () => number;
  /**
   * Fetch the console uses for the authorization server (metadata, token and revocation endpoints)
   * when `CONSOLE_OAUTH_CLIENT_ID` is set; defaults to the global fetch. Tests inject a fake server.
   */
  consoleFetch?: typeof fetch;
}

/** Resolve module state once per app. Unknown ids in `MODULES` are a configuration error. */
const unauthenticated = async (): Promise<Response> =>
  Response.json({ error: { code: 'unauthorized', message: 'Authentication is not available' } }, { status: 401 });

export function resolveRuntime(
  deps: GatewayAppDeps,
  authenticate: ModuleServices['authenticate'] = unauthenticated,
): ResolvedRuntime {
  const { config } = deps;
  const registry = deps.modules ?? DEFAULT_MODULES;
  const known = new Set(registry.map((module) => module.id));
  const unknown = config.enabledModules.filter((id) => !known.has(id));
  if (unknown.length > 0) throw new Error(`MODULES names unknown modules: ${unknown.join(', ')}`);
  const services: ModuleServices = {
    config,
    db: deps.db,
    ...(deps.skillxFetch ? { skillxFetch: deps.skillxFetch } : {}),
    audit: deps.audit ?? (deps.db ? sqlAuditSink(deps.db) : logAuditSink),
    authenticate,
    ...(deps.artifactStorage ? { artifactStorage: deps.artifactStorage } : {}),
  };
  if (config.skillLibrary && deps.db) {
    const client =
      deps.skillxClient ??
      new SkillxClient({
        baseUrl: config.skillLibrary.baseUrl,
        timeoutMs: SKILLX_TIMEOUT_MS,
        ...(deps.skillxFetch ? { fetch: deps.skillxFetch } : {}),
      });
    services.uploadedSkills = createUploadedSkills(deps.db);
    services.skillLibrary = createSkillLibrary({
      db: deps.db,
      client,
      ...(deps.artifactStorage ? { storage: deps.artifactStorage } : {}),
      ...(deps.skillLibraryBackground ? { background: deps.skillLibraryBackground } : {}),
    });
    if (config.kitSkills && config.gatewayClient) {
      const kitFetch = deps.kitSkillsFetch;
      services.kitSkills = createKitSkills({
        db: deps.db,
        skillx: client,
        channels: config.kitSkills.channels,
        leases: new KitLeaseClient(kitLeaseConfigOf(config), {
          exchanger: createTokenExchanger(config, kitFetch ? { fetch: kitFetch } : {}),
          trust: () => client.trust(),
          ...(kitFetch ? { fetch: kitFetch } : {}),
        }),
        ...(deps.skillLibraryBackground ? { background: deps.skillLibraryBackground } : {}),
      });
    }
  }
  // The instance's own skills win URI collisions, then each person's kit skills, then their
  // installed library skills, then the skills saved from their chats. One provider for the MCP server
  // and the modules, so both see the same skills and source state.
  const providers = [
    deps.skills,
    ...(services.kitSkills ? [services.kitSkills.provider] : []),
    ...(services.skillLibrary ? [services.skillLibrary.provider] : []),
    ...(services.uploadedSkills ? [services.uploadedSkills.provider] : []),
    ...(config.memoryEnabled && deps.db && config.enabledModules.includes('gateway')
      ? [createSavedSkillProvider(deps.db)]
      : []),
  ];
  services.skills = requireSkillsRead(providers.length > 1 ? createCompositeSkillProvider({ providers }) : deps.skills);
  // OTLP export, one exporter per app: its queues and health are shared by every request.
  const telemetry = createTelemetryExporter(config, {
    ...(deps.otlpFetch ? { fetch: deps.otlpFetch } : {}),
    ...(deps.trackWork ? { background: deps.trackWork } : {}),
    ...(deps.otlp ? { tuning: deps.otlp } : {}),
  });
  if (telemetry) services.telemetry = telemetry;
  // Local trace storage for the Trace Explorer: on with the observability surface and storage.
  if (config.observabilityEnabled && deps.db) {
    const sampling = traceSamplingOf(config);
    services.traceStore = createTraceStore({
      db: deps.db,
      retentionDays: sampling.retentionDays,
      maxTracesPerOwner: sampling.maxTracesPerOwner,
      ...deps.traceStore,
    });
  }
  const modules: ModuleState[] = registry.map((module) => {
    if (!config.enabledModules.includes(module.id)) {
      return { module, enabled: false, status: 'not enabled on this instance' };
    }
    const availability = module.available(services);
    return availability.ok
      ? { module, enabled: true, status: module.description }
      : { module, enabled: false, status: `unavailable: ${availability.reason}` };
  });
  services.endStoppedWork = async (owner) => {
    for (const { module, enabled } of modules) {
      if (!enabled || !module.endStoppedWork) continue;
      try {
        await module.endStoppedWork(services, owner);
      } catch (error) {
        // The stop is stored; the module's own schedule ends what is left.
        logFailure(`gateway.${module.id}`, 'stop_deferred', error);
      }
    }
  };
  const capabilities = describeCapabilities({
    config,
    modules,
    services,
    scopes: advertisedScopesOf(modules, config),
    protectedResourceMetadata: protectedResourceMetadataUrl(config),
  });
  return { services, modules, capabilities };
}

/** The fixed label an `authorize` span records for a token check's result. */
function authorizationOutcome(result: AuthInfo | Response): AuthorizationOutcome {
  if (result instanceof Response) return result.status === 503 ? 'unavailable' : 'refused';
  return principalOf(result) ? 'authenticated' : 'anonymous';
}

/**
 * The services a module's HTTP routes run with: route authentication also refuses a principal the
 * module does not serve (a service principal on a person-only module) with 403.
 */
function routeServices(services: ModuleServices, module: GatewayModule): ModuleServices {
  if (module.servicePrincipals === true && module.enterprisePrincipals === true) return services;
  return {
    ...services,
    async authenticate(request) {
      const result = await services.authenticate(request);
      if (result instanceof Response || moduleServes(module, result)) return result;
      const enterprise = result.kind === 'enterprise';
      return Response.json(
        {
          error: {
            code: 'principal_not_allowed',
            message: `The ${module.id} module does not serve ${enterprise ? 'enterprise' : 'service'} principals`,
            remediation: enterprise
              ? 'Use an AgentKit access token for this API; an enterprise-managed token reaches only the gateway.'
              : 'Use a token issued to a person for this API.',
          },
        },
        { status: 403 },
      );
    },
  };
}

/**
 * DNS-rebinding protection. Runtimes that build the Request from a URL (Node adapters, tests)
 * may omit the Host header; the URL host is authoritative there.
 */
export function isAllowedHost(request: Request, allowedHosts: readonly string[]): boolean {
  const raw = request.headers.get('host') ?? new URL(request.url).host;
  let hostname: string;
  try {
    hostname = new URL(`http://${raw}`).hostname;
  } catch {
    return false;
  }
  return allowedHosts.includes(hostname);
}

/** Scopes enforced with every module disabled. */
export const SUPPORTED_SCOPES = [SCOPES.skillsRead] as const;

/**
 * Enforced scopes kept out of protected resource metadata. MCP clients request every advertised
 * scope when the challenge names none, so these are for a dedicated client that asks for them by
 * name: `api-vault:device` belongs to the `ak` device runner alone, and a client token holding it
 * could no longer approve device enrollments (`separation_of_duties`). `swarm:manage` belongs to the
 * console alone, for the same reason: no agent's token should carry the right to approve spending.
 */
const UNADVERTISED_SCOPES: ReadonlySet<string> = new Set([
  SCOPES.apiVaultDevice,
  SCOPES.swarmManage,
  SCOPES.sshManage,
  SCOPES.sshApprove,
]);

/** Scopes advertised in protected resource metadata: the base ones plus every running module's, minus `UNADVERTISED_SCOPES`. */
function advertisedScopesOf(modules: readonly ModuleState[], config: GatewayConfig): string[] {
  return [
    ...new Set([
      ...SUPPORTED_SCOPES,
      ...modules.filter((m) => m.enabled).flatMap((m) => enforcedScopes(m.module, config)),
    ]),
  ].filter((scope) => !UNADVERTISED_SCOPES.has(scope));
}

const MCP_CORS_HEADERS = {
  // Serving is stateless: the transport answers GET (no standalone SSE stream) and DELETE (no
  // session to end) with 405, so browsers are offered only what it serves.
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  // No session or stream resumption either, so Mcp-Session-Id and Last-Event-ID are not offered.
  'Access-Control-Allow-Headers': 'Authorization, Content-Type, Accept, Mcp-Protocol-Version, Mcp-Method, Mcp-Name',
  'Access-Control-Expose-Headers': 'Mcp-Protocol-Version, WWW-Authenticate',
  'Access-Control-Max-Age': '600',
};

/**
 * Whether a present Origin may call the MCP endpoint (MCP transport spec: invalid Origin gets 403).
 * Scheme, host and port must all match, so another port on localhost is a different origin.
 */
export function isAllowedOrigin(origin: string, allowedOrigins: readonly string[]): boolean {
  if (allowedOrigins.includes('*')) return true;
  try {
    return allowedOrigins.includes(new URL(origin).origin);
  } catch {
    return false;
  }
}

/** The runtime's `waitUntil` (Workers), or undefined where the process outlives the request (Node). */
/** The request's execution context (Workers), or undefined where the runtime has none. */
function executionContextOf(c: Context): Context['executionCtx'] | undefined {
  try {
    return c.executionCtx;
  } catch {
    return undefined;
  }
}

function waitUntilOf(c: Context): ((work: Promise<unknown>) => void) | undefined {
  try {
    const ctx = c.executionCtx;
    return (work) => ctx.waitUntil(work);
  } catch {
    return undefined;
  }
}

/**
 * The registered path of the route that answered (for example `/api/v1/connections/:id`), never the
 * raw path. Hono runs the matched handlers in registration order and a terminal one cannot call
 * `next`, so the first terminal match is the one that answers; a catch-all registered after its
 * routes matches too but is never reached. When middleware refuses first, that same match names the
 * route the request was headed for. Middleware is skipped the way Hono's own route inspection tells
 * it apart (a handler that takes `next`, looking through the wrapper a mounted sub-app adds), so a
 * route registered with `app.all` or `app.on` keeps its label.
 */
function routeTemplate(c: Context): string {
  const route = matchedRoutes(c).find((match) => !isMiddleware(match.handler));
  return route?.path ?? 'unmatched';
}

function isMiddleware(handler: (...args: never[]) => unknown): boolean {
  const inner: unknown = Reflect.get(handler, COMPOSED_HANDLER);
  return (typeof inner === 'function' ? inner : handler).length > 1;
}

/** RFC 9728 path-aware location of this resource's metadata. */
export function protectedResourceMetadataUrl(config: GatewayConfig): string {
  const url = new URL(config.resourceUrl);
  return `${url.origin}/.well-known/oauth-protected-resource${url.pathname === '/' ? '' : url.pathname}`;
}

/**
 * The servers a host may sign in at. Community sign-in is listed first, because an operator who set
 * it up wants it used; the EMA server comes after the AgentKit one, so hosts that pick the first
 * keep signing in with AgentKit.
 */
export function authorizationServers(config: GatewayConfig): string[] {
  return [...(config.signin ? [config.signin.issuer] : []), config.issuer, ...(config.ema ? [config.ema.issuer] : [])];
}

export function protectedResourceMetadata(config: GatewayConfig, scopes: readonly string[] = SUPPORTED_SCOPES) {
  return {
    resource: config.resourceUrl,
    authorization_servers: authorizationServers(config),
    bearer_methods_supported: ['header'],
    // Only scopes this build enforces are advertised; new scopes are added with the tools that check them.
    scopes_supported: [...scopes],
    resource_name: 'AgentKit MCP',
    resource_documentation: 'https://github.com/bestagentkits/agentkit-mcp',
  };
}

/**
 * The gateway HTTP surface shared by every runtime adapter: health, OAuth protected resource
 * metadata and the Streamable HTTP MCP endpoint. Web-standard Request/Response only.
 */
export function createGatewayApp(deps: GatewayAppDeps) {
  const { config } = deps;
  const tokenVerifier = deps.verifyAccessToken
    ? { verifyAccessToken: deps.verifyAccessToken }
    : createTokenVerifier(config);
  // Enterprise-Managed Authorization: only with the mode on and storage bound does a bearer value
  // shaped like an EMA access token take the grant lookup; every other token, and every token with
  // the mode off, is verified exactly as before.
  const verifyEma = config.ema && deps.db ? createEmaTokenVerifier(deps.db, config) : undefined;
  const verifySignin = config.signin && deps.db ? createSigninTokenVerifier(deps.db, config) : undefined;
  const verifier = {
    async verifyAccessToken(token: string): Promise<AuthInfo> {
      if (verifySignin && isSigninAccessToken(token)) return verifySignin(token);
      if (verifyEma && isEmaAccessToken(token)) return verifyEma(token);
      const info = await tokenVerifier.verifyAccessToken(token);
      // `github:` and `google:` accounts belong to community sign-in; no other issuer may name one.
      if (config.signin && isCommunitySubject(String(info.extra?.subject ?? info.clientId))) {
        throw new OAuthError(OAuthErrorCode.InvalidToken, 'Access token is not accepted by this server');
      }
      return info;
    },
  };
  const resourceMetadataUrl = protectedResourceMetadataUrl(config);
  const resource = new URL(config.resourceUrl);
  /**
   * Verify the bearer token. A key-set outage is reported as 503 so clients retry instead of
   * sending the user through sign-in again.
   */
  async function authenticate(request: Request): Promise<AuthInfo | Response> {
    let unavailable = false;
    const gate = requireBearerAuth({
      verifier: {
        async verifyAccessToken(token: string) {
          try {
            const info = await verifier.verifyAccessToken(token);
            // Refused here, as a 401 invalid_token, when it names a kind no token may carry or an
            // enterprise principal without its grant reference.
            if (tokenPrincipalKind(info) === 'enterprise') principalOf(info);
            return info;
          } catch (error) {
            if (error instanceof TokenVerificationUnavailableError) unavailable = true;
            throw error;
          }
        },
      },
      requiredScopes: [],
      resourceMetadataUrl,
      expectedResource: resource,
    });
    const result = await gate(request);
    if (unavailable) {
      return Response.json(
        { error: 'temporarily_unavailable', error_description: 'Token verification is unavailable; retry shortly' },
        { status: 503, headers: { 'Retry-After': '5' } },
      );
    }
    return result;
  }
  /** Module routes: Origin check, then a bearer token is always required. */
  async function authenticateRoute(request: Request): Promise<Principal | Response> {
    const origin = request.headers.get('origin');
    if (origin && !isAllowedOrigin(origin, config.allowedOrigins)) {
      return Response.json({ error: { code: 'forbidden_origin', message: 'Origin not allowed' } }, { status: 403 });
    }
    const auth = await traceAuthorization(traceOf(request), () => authenticate(request), authorizationOutcome);
    if (auth instanceof Response) return auth;
    const principal = principalOf(auth);
    if (!principal) return unauthenticated();
    traceOf(request)?.markAuthenticated(traceOwner(principal));
    return principal;
  }
  const mcpPath = new URL(config.resourceUrl).pathname;
  const runtime = resolveRuntime(deps, authenticateRoute);
  const advertisedScopes = runtime.capabilities.auth.scopesSupported;
  // Without a ready schema, module tools are left out of that request; skills still work.
  const degraded: ResolvedRuntime = {
    ...runtime,
    modules: runtime.modules.map((m) =>
      m.enabled ? { ...m, enabled: false, status: 'unavailable: storage is not ready' } : m,
    ),
  };
  // The skills resolveRuntime composed (instance skills, then the owner's library).
  const serverDeps: GatewayAppDeps = runtime.services.skills ? { ...deps, skills: runtime.services.skills } : deps;
  const factoryFor = (resolved: ResolvedRuntime) => (ctx: McpRequestContext | undefined) =>
    buildMcpServer(serverDeps, resolved, { authInfo: ctx?.authInfo, era: ctx?.era });
  const handlerFor = (resolved: ResolvedRuntime) =>
    createMcpHandler(factoryFor(resolved), { legacy: 'stateless', maxRequestBodySize: MCP_MAX_REQUEST_BYTES });
  const handler = handlerFor(runtime);
  const degradedHandler = handlerFor(degraded);
  const listenLimiter = new ListenStreamLimiter();

  /**
   * Serves a 2026-era `subscriptions/listen` from a caller with a change feed. The shared handler's
   * bus is process-wide and principal-unaware, so each listen stream gets a handler of its own whose
   * bus polls only this caller's change counters; closing that handler completes only this stream.
   * Undefined when the request is not such a listen (the shared handler answers it, and a caller
   * without a feed is acknowledged with an empty subset because no listChanged is advertised to it).
   */
  async function serveListen(
    request: Request,
    authInfo: AuthInfo | undefined,
    facts: McpRequestFacts,
    trace: Trace | undefined,
    schemaSpent: number,
  ): Promise<Response | undefined> {
    if (facts.route !== 'modern' || facts.method !== 'subscriptions/listen') return undefined;
    const principal = principalOf(authInfo);
    const feed = principal ? changeFeedFor(runtime, principal) : undefined;
    if (!principal || !feed) return undefined;
    const release = listenLimiter.acquire(rateLimitKey(principal));
    const { parsedBody } = facts;
    const id = typeof parsedBody === 'object' && parsedBody !== null ? Reflect.get(parsedBody, 'id') : undefined;
    if (!release) return listenLimitResponse(id);
    if (!listenCanOpen(schemaSpent, feed.admitQueries ?? 0)) {
      // A cold start that spent the invocation's budget on migrations leaves no poll for the
      // stream: refuse it for a second, before admission charges the owner's rate limit; the
      // client re-listens on the now warm instance.
      release();
      return listenLimitResponse(id, 1);
    }
    let admission: ListenAdmission;
    try {
      admission = (await feed.admit?.()) ?? { ok: true, queries: 0 };
    } catch (error) {
      release();
      throw error;
    }
    if (!admission.ok) {
      release();
      return listenLimitResponse(id, admission.retryAfter);
    }
    let close: () => Promise<void> = async () => undefined;
    const token = authInfo?.token;
    const options = {
      feed,
      // The stream never outlives the token it was opened with.
      expiresAtMs: principal.expiresAt * 1000,
      intervalMs: deps.listen?.intervalMs ?? LISTEN_POLL_INTERVAL_MS,
      // What is left of the invocation's query budget after the schema and admission queries.
      maxPolls: listenMaxPolls(schemaSpent + admission.queries, deps.listen?.maxPolls ?? LISTEN_MAX_POLLS),
      onPoll: (outcome: 'unchanged' | 'changed' | 'error') => recordListenPoll(trace, outcome),
      // Offline verification sees no revocation before expiry, but a re-check catches a retired
      // issuer key, the owner pin and a token that no longer gets this feed. No storage query.
      revalidate: async () => {
        if (!token) return false;
        const info = await verifier.verifyAccessToken(token);
        tokenPrincipalKind(info);
        const current = principalOf(info);
        return current?.subject === principal.subject && changeFeedFor(runtime, current) !== undefined;
      },
      ...(deps.listen?.revalidateEvery === undefined ? {} : { revalidateEvery: deps.listen.revalidateEvery }),
    };
    const bus = pollingEventBus(options, () => {
      close().catch(() => undefined);
    });
    const listen = createMcpHandler(factoryFor(runtime), {
      legacy: 'reject',
      maxRequestBodySize: MCP_MAX_REQUEST_BYTES,
      bus,
      maxSubscriptions: 1,
    });
    close = () => listen.close();
    return serveListenStream(
      () => listen.fetch(request, { authInfo, ...(parsedBody !== undefined ? { parsedBody } : {}) }),
      release,
    );
  }

  const { telemetry } = runtime.services;
  const tracer = createGatewayTracer(config, telemetry, runtime.services.traceStore);
  // The `log/v1` lines this process writes also leave through the logs exporter when it is on; an
  // app without it takes the slot back, so lines never reach a collector it was not configured with.
  setLogLineSink(telemetry?.health().logs.enabled ? (line) => telemetry.log(line) : undefined);
  /** Where a trace export runs past the response: Workers `waitUntil`, else the adapter's tracker. */
  const background = (c: Context) => waitUntilOf(c) ?? deps.trackWork;
  const app = new Hono();

  app.use('*', async (c, next) => {
    if (!isAllowedHost(c.req.raw, config.allowedHosts)) {
      return c.json({ error: { code: 'forbidden_host', message: 'Host not served by this gateway' } }, 403);
    }
    await next();
    c.header('X-Content-Type-Options', 'nosniff');
  });

  // Apply schema migrations before any request that can reach a module. A storage failure never
  // takes skills down: the MCP endpoint drops module tools and module routes answer 503.
  const { db } = runtime.services;
  const needsSchema = Boolean(db) && runtime.modules.some((m) => m.enabled);
  /** The storage queries this request spent making the schema ready, or undefined when it is not. */
  async function schemaQueries(): Promise<number | undefined> {
    if (!db || !needsSchema) return 0;
    try {
      return await ensureSchemaCounted(db);
    } catch (error) {
      console.error('gateway storage unavailable', error instanceof Error ? error.name : 'unknown');
      return undefined;
    }
  }
  const schemaReady = async (): Promise<boolean> => (await schemaQueries()) !== undefined;

  app.get('/healthz', (c) =>
    c.json({
      status: 'ok',
      version: config.version,
      environment: config.environment,
      ...(config.commit ? { commit: config.commit } : {}),
    }),
  );

  const metadata = (c: { json: (v: unknown) => Response; header: (k: string, v: string) => void }) => {
    c.header('Access-Control-Allow-Origin', '*');
    c.header('Cache-Control', 'public, max-age=300');
    return c.json(protectedResourceMetadata(config, advertisedScopes));
  };
  app.get(new URL(resourceMetadataUrl).pathname, metadata);
  app.get('/.well-known/oauth-protected-resource', metadata);
  // A self-hosted gateway's registration proof. The tokens are public, so the route needs no auth;
  // `no-store`: the authorization server's next check sees exactly the tokens configured now.
  app.get(GATEWAY_PROOF_PATH, (c) => {
    if (!config.gatewayVerificationTokens) return c.notFound();
    c.header('Cache-Control', 'no-store');
    return c.text(proofBody(config.gatewayVerificationTokens));
  });
  if (config.ema) {
    const emaMetadata = emaAuthorizationServerMetadata(config, config.ema);
    app.get(emaAuthorizationServerMetadataPath(config.ema), (c) => {
      c.header('Access-Control-Allow-Origin', '*');
      c.header('Cache-Control', 'public, max-age=300');
      return c.json(emaMetadata);
    });
  }

  const corsHeaders = (origin: string | null): Record<string, string> =>
    origin ? { ...MCP_CORS_HEADERS, 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : {};

  async function serveMcp(c: Context, trace: Trace | undefined): Promise<Response> {
    const request = c.req.raw;
    const origin = request.headers.get('origin');
    // An empty Origin header is treated as absent, as the SDK's validator does.
    if (origin && !isAllowedOrigin(origin, config.allowedOrigins)) {
      return originValidationResponse(request, []) ?? c.json({ error: { code: 'forbidden_origin' } }, 403);
    }
    const cors = corsHeaders(origin);
    // CORS preflight carries no credentials, so it is answered before the auth gate.
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

    let authInfo: AuthInfo | undefined;
    const hasToken = request.headers.has('authorization');
    let response: Response;
    const auth =
      config.authMode === 'required' || (config.authMode === 'optional' && hasToken)
        ? await traceAuthorization(trace, () => authenticate(request), authorizationOutcome)
        : undefined;
    if (auth instanceof Response) response = auth;
    else {
      authInfo = auth;
      if (trace && authInfo) {
        const principal = principalOf(authInfo);
        if (principal) trace.markAuthenticated(traceOwner(principal));
        // Tool callbacks receive this same AuthInfo object, which is how upstream spans find the trace.
        bindTrace(trace, authInfo);
      }
      // A task started by this request keeps running past the response where the runtime allows.
      if (authInfo) bindBackground(authInfo, background(c));
      // The body is read only once the caller is authenticated, and only up to the SDK's own cap.
      const inspected = await inspectMcpRequest(request);
      if ('refusal' in inspected) response = inspected.refusal;
      else {
        if (trace) {
          continueInboundTrace(trace, inspected.facts.trace);
          labelMcpRequest(trace, inspected.facts);
        }
        const spent = await schemaQueries();
        const ready = spent !== undefined;
        const { parsedBody } = inspected.facts;
        response =
          (ready ? await serveListen(request, authInfo, inspected.facts, trace, spent) : undefined) ??
          (await (ready ? handler : degradedHandler).fetch(request, {
            ...(authInfo ? { authInfo } : {}),
            ...(parsedBody !== undefined ? { parsedBody } : {}),
          }));
      }
    }
    if (!origin) return response;
    const headers = new Headers(response.headers);
    for (const [key, value] of Object.entries(cors)) headers.set(key, value);
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  }

  app.all(mcpPath, async (c) => {
    if (!tracer) return serveMcp(c, undefined);
    const trace = tracer.startTrace(`${c.req.method} ${mcpPath}`, {
      'http.request.method': c.req.method,
      'http.route': mcpPath,
    });
    let response: Response;
    try {
      response = await serveMcp(c, trace);
    } catch (error) {
      finishTraceWithError(trace, error, background(c));
      throw error;
    }
    return finishTraceWithResponse(trace, response, background(c));
  });

  // Browsers get the landing page; MCP clients, scripts and anything else that does not ask for
  // HTML keep the JSON service description. Both vary on Accept so no cache mixes them up.
  app.get('/', async (c) => {
    c.header('Vary', 'Accept');
    if (prefersHtml(c.req.header('accept'))) {
      // The URL is the only language preference. Ambiguous or unknown choices keep English.
      const requested = c.req.queries('lang');
      const lang = requested?.length === 1 && requested[0] === 'vi' ? 'vi' : 'en';
      return c.html(
        renderLandingPage(
          {
            mcp: config.resourceUrl,
            issuer: config.issuer,
            consoleEnabled: config.consoleEnabled,
            consoleShots: deps.consoleAssets?.shots,
          },
          lang,
        ),
        200,
        {
          'Content-Language': lang,
          'Content-Security-Policy': await landingContentSecurityPolicy(),
          'Cache-Control': 'private, max-age=300, no-transform',
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'DENY',
          'Referrer-Policy': 'no-referrer',
        },
      );
    }
    c.header('Cache-Control', 'private, max-age=300');
    return c.json({
      name: 'AgentKit MCP',
      mcp: config.resourceUrl,
      health: '/healthz',
      protectedResourceMetadata: resourceMetadataUrl,
      source: 'https://github.com/bestagentkits/agentkit-mcp',
    });
  });

  if (tracer) {
    // One server span per management API request, named by its route template so identifiers in
    // the path never reach the span. The trace is bound to the Request the route handlers see.
    app.use(`${MODULE_ROUTE_PREFIX}*`, async (c, next) => {
      const trace = tracer.startTrace(`${c.req.method} ${MODULE_ROUTE_PREFIX}`, {
        'http.request.method': c.req.method,
      });
      bindTrace(trace, c.req.raw);
      await next();
      const route = routeTemplate(c);
      trace.root.setAttribute('http.route', route);
      trace.root.rename(`${c.req.method} ${route}`);
      c.res = finishTraceWithResponse(trace, c.res, background(c));
    });
  }

  // Public and read-only, so it is answered before the storage guard and the module routes' auth.
  const { capabilities } = runtime;
  app.get(`${MODULE_ROUTE_PREFIX}capabilities`, (c) => {
    c.header('Access-Control-Allow-Origin', '*');
    c.header('Cache-Control', 'public, max-age=300');
    return c.json(capabilities);
  });

  const enabledWithRoutes = runtime.modules.filter((state) => state.enabled && state.module.registerRoutes);
  if (enabledWithRoutes.length > 0) {
    // Modules mount their routes under MODULE_ROUTE_PREFIX, so only those answer 503 while storage is
    // down; the landing page, health and unknown paths keep their normal answers.
    app.use(`${MODULE_ROUTE_PREFIX}*`, async (c, next) => {
      if (!(await schemaReady())) {
        return c.json({ error: { code: 'storage_unavailable', message: 'Storage is not ready; retry shortly' } }, 503, {
          'Retry-After': '5',
        });
      }
      await next();
    });
    for (const state of enabledWithRoutes) {
      state.module.registerRoutes?.(app, routeServices(runtime.services, state.module));
    }
  }

  if (config.signin) {
    if (!db) throw new Error('Community sign-in needs storage');
    registerSigninRoutes(app, config.signin, {
      config,
      db,
      audit: runtime.services.audit,
      ready: schemaReady,
      scopes: () => advertisedScopes,
      consoleScopes: consoleSigninScopes(config),
      dispatch: (request, c) => Promise.resolve(app.fetch(request, c.env, executionContextOf(c))),
      clientAddress: deps.clientAddress ?? ((request) => request.headers.get('cf-connecting-ip') ?? undefined),
      ...(deps.signinFetch ? { fetch: deps.signinFetch } : {}),
    });
  }

  if (config.consoleEnabled) {
    const { audit } = runtime.services;
    registerConsoleRoutes(app, {
      config,
      assets: deps.consoleAssets,
      ...(deps.skillxFetch ? { skillxFetch: deps.skillxFetch } : {}),
      authenticate,
      // The console API replays each request through this same app, so every gate, rate limit,
      // audit record and trace of /api/v1 applies to it unchanged.
      dispatch: (request, c) => Promise.resolve(app.fetch(request, c.env, executionContextOf(c))),
      audit: async (principal, event) => {
        if (!(await schemaReady())) return;
        try {
          await audit.record(principal, event);
        } catch (error) {
          logFailure('console', 'audit_failed', error);
        }
      },
      recordSignIn: async (principal, event) => {
        if (!db || !(await schemaReady())) throw new AuditWriteError(false);
        await recordDurably(db, audit, principal, event);
      },
      chargeConsole: async (principal, action) => {
        if (!(await schemaReady())) throw new Error('storage is not ready');
        for (const state of runtime.modules) {
          if (!state.enabled || !state.module.chargeManagementChange) continue;
          return state.module.chargeManagementChange(routeServices(runtime.services, state.module), principal, action);
        }
        return { ok: true };
      },
      ...(deps.consoleNow ? { now: deps.consoleNow } : {}),
      ...(deps.consoleFetch ? { fetch: deps.consoleFetch } : {}),
      ...(config.signin && db
        ? {
            accountName: async (principal: Principal) =>
              principal.grantId ? (await createSigninStore(db).grant(principal.grantId))?.label : undefined,
          }
        : {}),
      // With community sign-in the console's authorization server is this app itself; a Worker
      // cannot fetch its own hostname, so those requests are answered in process.
      ...(config.signin
        ? {
            fetch: ((input: RequestInfo | URL, init?: RequestInit) =>
              Promise.resolve(app.fetch(new Request(input, init)))) as typeof fetch,
          }
        : {}),
    });
  }

  app.notFound((c) => c.json({ error: { code: 'not_found', message: 'No such route' } }, 404));
  app.onError((err, c) => {
    if (err instanceof OAuthError) return c.json(err.toResponseObject(), 401);
    console.error('unhandled gateway error', err instanceof Error ? err.name : 'unknown');
    return c.json({ error: { code: 'internal_error', message: 'Internal error' } }, 500);
  });

  // Private Worker RPC. Reuse the app's verified library cache and background scheduler without
  // exposing a new HTTP route, a bearer token or a reference to the privileged services.
  return Object.assign(app, { swarmMcp: (message: unknown) => swarmMcp(runtime.services, message) });
}
