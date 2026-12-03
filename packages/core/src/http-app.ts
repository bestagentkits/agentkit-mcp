import type { AuthInfo } from '@modelcontextprotocol/server';
import { createMcpHandler, OAuthError, requireBearerAuth } from '@modelcontextprotocol/server';
import { Hono } from 'hono';
import { createTokenVerifier } from './auth/verifier.js';
import type { GatewayConfig } from './config.js';
import { buildMcpServer, type ServerDeps } from './mcp-server.js';

export interface GatewayAppDeps extends ServerDeps {
  /** Override token verification (tests). Defaults to JWKS verification against the configured issuer. */
  verifyAccessToken?: (token: string) => Promise<AuthInfo>;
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

/** RFC 9728 path-aware location of this resource's metadata. */
export function protectedResourceMetadataUrl(config: GatewayConfig): string {
  const url = new URL(config.resourceUrl);
  return `${url.origin}/.well-known/oauth-protected-resource${url.pathname === '/' ? '' : url.pathname}`;
}

export function protectedResourceMetadata(config: GatewayConfig) {
  return {
    resource: config.resourceUrl,
    authorization_servers: [config.issuer],
    bearer_methods_supported: ['header'],
    scopes_supported: ['skills:read', 'skills:install', 'skills:toggle'],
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
  const gate = requireBearerAuth({
    verifier,
    requiredScopes: [],
    resourceMetadataUrl,
    expectedResource: new URL(config.resourceUrl),
  });
  const mcpPath = new URL(config.resourceUrl).pathname;
  const handler = createMcpHandler((ctx) => buildMcpServer(deps, { authInfo: ctx?.authInfo }), {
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
    return c.json(protectedResourceMetadata(config));
  };
  app.get(new URL(resourceMetadataUrl).pathname, metadata);
  app.get('/.well-known/oauth-protected-resource', metadata);

  app.all(mcpPath, async (c) => {
    const request = c.req.raw;
    let authInfo: AuthInfo | undefined;
    const hasToken = request.headers.has('authorization');
    if (config.authMode === 'required' || (config.authMode === 'optional' && hasToken)) {
      const result = await gate(request);
      if (result instanceof Response) return result;
      authInfo = result;
    }
    return handler.fetch(request, authInfo ? { authInfo } : undefined);
  });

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
