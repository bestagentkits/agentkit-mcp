/** Runtime-agnostic gateway configuration. Adapters (Workers, Node) build it from their environment. */
export type AuthMode = 'required' | 'optional' | 'disabled';

export interface GatewayConfig {
  /** Canonical public MCP endpoint, e.g. https://staging.mcp.agentkit.best/mcp. Also the OAuth resource (audience). */
  resourceUrl: string;
  /** OAuth authorization server issuer, e.g. https://agentkit.best. */
  issuer: string;
  /** JWKS URL of the issuer. Defaults to `${issuer}/.well-known/jwks.json`. */
  jwksUrl?: string;
  /**
   * `required`: every MCP request needs a valid bearer token.
   * `optional`: anonymous requests reach public capabilities; a presented token must still be valid.
   * `disabled`: tokens are ignored (loopback development only; refused on public hosts).
   */
  authMode: AuthMode;
  /** Hostnames allowed in the Host header (DNS-rebinding protection). */
  allowedHosts: string[];
  /**
   * Origin hostnames allowed to call the MCP endpoint from a browser (`*` allows any). A request
   * with any other Origin gets 403; requests without an Origin are unaffected.
   */
  allowedOrigins: string[];
  /** Deployment label shown by diagnostics, e.g. `staging`. */
  environment: string;
  version: string;
  /** Build commit, when known. */
  commit?: string;
}

const AUTH_MODES: readonly AuthMode[] = ['required', 'optional', 'disabled'];

/** Parse and validate config from a flat string map (Worker vars or the Node environment). Throws on invalid input. */
export function parseConfig(env: Record<string, string | undefined>, defaults: { version: string }): GatewayConfig {
  const resourceUrl = requireUrl(env, 'MCP_RESOURCE_URL');
  const issuer = requireUrl(env, 'OAUTH_ISSUER');
  const authMode = (env.AUTH_MODE ?? 'required') as AuthMode;
  if (!AUTH_MODES.includes(authMode)) throw new Error(`AUTH_MODE must be one of ${AUTH_MODES.join(', ')}`);
  const resourceHost = new URL(resourceUrl).hostname;
  if (authMode === 'disabled' && !isLoopback(resourceHost)) {
    throw new Error('AUTH_MODE=disabled is only allowed when MCP_RESOURCE_URL is a loopback address');
  }
  // Loopback is one machine: a server on 127.0.0.1 is also reached as localhost and [::1].
  const loopbackAliases = isLoopback(resourceHost) ? ['127.0.0.1', 'localhost', '[::1]'] : [];
  const allowedHosts = [...new Set([resourceHost, ...loopbackAliases, ...csv(env.ALLOWED_HOSTS)])];
  const config: GatewayConfig = {
    resourceUrl,
    issuer: issuer.replace(/\/$/, ''),
    authMode,
    allowedHosts,
    allowedOrigins: [...new Set([...allowedHosts, ...csv(env.ALLOWED_ORIGINS)])],
    environment: env.DEPLOY_ENV ?? 'development',
    version: env.APP_VERSION ?? defaults.version,
  };
  if (env.OAUTH_JWKS_URL) config.jwksUrl = requireUrl(env, 'OAUTH_JWKS_URL');
  if (env.APP_COMMIT) config.commit = env.APP_COMMIT;
  return config;
}

function csv(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function requireUrl(env: Record<string, string | undefined>, key: string): string {
  const value = env[key];
  if (!value) throw new Error(`${key} is required`);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${key} must be an absolute URL`);
  }
  if (url.protocol !== 'https:' && !isLoopback(url.hostname)) throw new Error(`${key} must use https`);
  if (url.search || url.hash || url.username || url.password)
    throw new Error(`${key} must not carry credentials, query or fragment`);
  return url.pathname === '/' ? url.origin : url.href;
}

export function isLoopback(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname === '::1';
}
