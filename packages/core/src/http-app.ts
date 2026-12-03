import type { AuthInfo } from '@modelcontextprotocol/server';
import {
  createMcpHandler,
  OAuthError,
  originValidationResponse,
  requireBearerAuth,
} from '@modelcontextprotocol/server';
import { Hono } from 'hono';
import { type AuditSink, logAuditSink, sqlAuditSink } from './audit/audit.js';
import { SCOPES } from './auth/scopes.js';
import { createTokenVerifier, TokenVerificationUnavailableError } from './auth/verifier.js';
import type { GatewayConfig } from './config.js';
import { buildMcpServer, type ModuleState, type ResolvedRuntime, type ServerDeps } from './mcp-server.js';
import type { GatewayModule, ModuleServices } from './modules/module.js';
import { ensureSchema, type SqlDatabase } from './store/sql.js';

export interface GatewayAppDeps extends ServerDeps {
  /** Override token verification (tests). Defaults to JWKS verification against the configured issuer. */
  verifyAccessToken?: (token: string) => Promise<AuthInfo>;
  /** Database binding (D1 on Workers, SQLite on Node). Modules that need state are unavailable without it. */
  db?: SqlDatabase;
  /** Audit sink; defaults to the database when bound, else structured log lines. */
  audit?: AuditSink;
  /** Every module this build ships. Each runs only when listed in `MODULES` and available. */
  modules?: readonly GatewayModule[];
}

/** Resolve module state once per app. Unknown ids in `MODULES` are a configuration error. */
export function resolveRuntime(deps: GatewayAppDeps): ResolvedRuntime {
  const { config } = deps;
  const registry = deps.modules ?? [];
  const known = new Set(registry.map((module) => module.id));
  const unknown = config.enabledModules.filter((id) => !known.has(id));
  if (unknown.length > 0) throw new Error(`MODULES names unknown modules: ${unknown.join(', ')}`);
  const services: ModuleServices = {
    config,
    db: deps.db,
    audit: deps.audit ?? (deps.db ? sqlAuditSink(deps.db) : logAuditSink),
  };
  const modules: ModuleState[] = registry.map((module) => {
    if (!config.enabledModules.includes(module.id)) {
      return { module, enabled: false, status: 'not enabled on this instance' };
    }
    const availability = module.available(services);
    return availability.ok
      ? { module, enabled: true, status: module.description }
      : { module, enabled: false, status: `unavailable: ${availability.reason}` };
  });
  return { services, modules };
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

const MCP_CORS_HEADERS = {
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers':
    'Authorization, Content-Type, Accept, Last-Event-ID, Mcp-Session-Id, Mcp-Protocol-Version, Mcp-Method, Mcp-Name',
  'Access-Control-Expose-Headers': 'Mcp-Session-Id, Mcp-Protocol-Version, WWW-Authenticate',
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

/** RFC 9728 path-aware location of this resource's metadata. */
export function protectedResourceMetadataUrl(config: GatewayConfig): string {
  const url = new URL(config.resourceUrl);
  return `${url.origin}/.well-known/oauth-protected-resource${url.pathname === '/' ? '' : url.pathname}`;
}

export function protectedResourceMetadata(config: GatewayConfig, scopes: readonly string[] = SUPPORTED_SCOPES) {
  return {
    resource: config.resourceUrl,
    authorization_servers: [config.issuer],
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
  const verifier = deps.verifyAccessToken ? { verifyAccessToken: deps.verifyAccessToken } : createTokenVerifier(config);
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
            return await verifier.verifyAccessToken(token);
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
  const mcpPath = new URL(config.resourceUrl).pathname;
  const runtime = resolveRuntime(deps);
  const advertisedScopes = [
    ...new Set([...SUPPORTED_SCOPES, ...runtime.modules.filter((m) => m.enabled).flatMap((m) => m.module.scopes)]),
  ];
  const handler = createMcpHandler((ctx) => buildMcpServer(deps, runtime, { authInfo: ctx?.authInfo }), {
    legacy: 'stateless',
  });

  const app = new Hono();

  app.use('*', async (c, next) => {
    if (!isAllowedHost(c.req.raw, config.allowedHosts)) {
      return c.json({ error: { code: 'forbidden_host', message: 'Host not served by this gateway' } }, 403);
    }
    await next();
    c.header('X-Content-Type-Options', 'nosniff');
  });

  // Apply schema migrations before any request that can reach a module.
  const { db } = runtime.services;
  if (db && runtime.modules.some((m) => m.enabled)) {
    app.use('*', async (c, next) => {
      if (c.req.path !== '/healthz') await ensureSchema(db);
      await next();
    });
  }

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

  const corsHeaders = (origin: string | null): Record<string, string> =>
    origin ? { ...MCP_CORS_HEADERS, 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : {};

  app.all(mcpPath, async (c) => {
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
        ? await authenticate(request)
        : undefined;
    if (auth instanceof Response) response = auth;
    else {
      authInfo = auth;
      response = await handler.fetch(request, authInfo ? { authInfo } : undefined);
    }
    if (!origin) return response;
    const headers = new Headers(response.headers);
    for (const [key, value] of Object.entries(cors)) headers.set(key, value);
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  });

  for (const state of runtime.modules) {
    if (state.enabled) state.module.registerRoutes?.(app, runtime.services);
  }

  app.get('/', (c) =>
    c.json({
      name: 'AgentKit MCP',
      mcp: config.resourceUrl,
      health: '/healthz',
      protectedResourceMetadata: resourceMetadataUrl,
      source: 'https://github.com/bestagentkits/agentkit-mcp',
    }),
  );

  app.notFound((c) => c.json({ error: { code: 'not_found', message: 'No such route' } }, 404));
  app.onError((err, c) => {
    if (err instanceof OAuthError) return c.json(err.toResponseObject(), 401);
    console.error('unhandled gateway error', err instanceof Error ? err.name : 'unknown');
    return c.json({ error: { code: 'internal_error', message: 'Internal error' } }, 500);
  });

  return app;
}
