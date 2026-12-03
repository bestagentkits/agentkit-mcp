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
   * Exact origins (`scheme://host[:port]`) allowed to call the MCP endpoint from a browser, or `*`
   * for any. A request with any other Origin gets 403; requests without an Origin are unaffected.
   */
  allowedOrigins: string[];
  /** Optional modules switched on for this instance (`MODULES=gateway`). Skills are always on. */
  enabledModules: string[];
  /** Deployment label shown by diagnostics, e.g. `staging`. */
  environment: string;
  version: string;
  /** Build commit, when known. */
  commit?: string;
  /**
   * `DATA_ENCRYPTION_KEYS`: JSON keyring `{ keyId: base64 32-byte key }` sealing upstream
   * credentials. A secret: kept non-enumerable so serializing or logging the config never shows it.
   */
  dataEncryptionKeys?: string;
  /** `DATA_ENCRYPTION_KEY_ID`: id of the key new ciphertexts use; optional for a one-key ring. */
  dataEncryptionKeyId?: string;
  /** `UPSTREAM_ALLOW_PRIVATE_NETWORKS`: let upstream connections reach loopback/private hosts (loopback dev only). */
  upstreamAllowPrivateNetworks: boolean;
  /** `UPSTREAM_REQUIRE_TOOL_APPROVAL`: newly discovered upstream tools stay quarantined until a manager approves them. */
  upstreamRequireToolApproval: boolean;
  /**
   * `UPSTREAM_MAX_RESULT_BYTES`: cap on the bytes an upstream may send for one tool call; a larger
   * result is refused with `too_large`. Positive integer up to {@link MAX_UPSTREAM_MAX_RESULT_BYTES}.
   */
  upstreamMaxResultBytes: number;
}

/** Default `UPSTREAM_MAX_RESULT_BYTES`: 2 MiB. */
export const DEFAULT_UPSTREAM_MAX_RESULT_BYTES = 2 * 1024 * 1024;
/** Largest accepted `UPSTREAM_MAX_RESULT_BYTES`: 32 MiB, so one call cannot hold an unbounded body. */
export const MAX_UPSTREAM_MAX_RESULT_BYTES = 32 * 1024 * 1024;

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
    allowedOrigins: [
      ...new Set([...servedOrigins(resourceUrl, loopbackAliases), ...parseOrigins(env.ALLOWED_ORIGINS)]),
    ],
    enabledModules: [...new Set(csv(env.MODULES))],
    environment: env.DEPLOY_ENV ?? 'development',
    version: env.APP_VERSION ?? defaults.version,
    upstreamAllowPrivateNetworks: parseBoolean(env, 'UPSTREAM_ALLOW_PRIVATE_NETWORKS'),
    upstreamRequireToolApproval: parseBoolean(env, 'UPSTREAM_REQUIRE_TOOL_APPROVAL'),
    upstreamMaxResultBytes: parsePositiveInteger(
      env,
      'UPSTREAM_MAX_RESULT_BYTES',
      DEFAULT_UPSTREAM_MAX_RESULT_BYTES,
      MAX_UPSTREAM_MAX_RESULT_BYTES,
    ),
  };
  if (config.upstreamAllowPrivateNetworks && !isLoopback(resourceHost)) {
    throw new Error('UPSTREAM_ALLOW_PRIVATE_NETWORKS is only allowed when MCP_RESOURCE_URL is a loopback address');
  }
  if (env.OAUTH_JWKS_URL) config.jwksUrl = requireUrl(env, 'OAUTH_JWKS_URL');
  if (env.APP_COMMIT) config.commit = env.APP_COMMIT;
  if (env.DATA_ENCRYPTION_KEYS) {
    const keyId = checkKeyring(env.DATA_ENCRYPTION_KEYS, env.DATA_ENCRYPTION_KEY_ID);
    Object.defineProperty(config, 'dataEncryptionKeys', { value: env.DATA_ENCRYPTION_KEYS, enumerable: false });
    if (keyId) config.dataEncryptionKeyId = keyId;
  } else if (env.DATA_ENCRYPTION_KEY_ID) {
    throw new Error('DATA_ENCRYPTION_KEY_ID is set but DATA_ENCRYPTION_KEYS is missing');
  }
  return config;
}

/**
 * Shape checks on the keyring JSON; key material is imported (and its length checked) by
 * `parseKeyring` when the gateway module starts. Errors never echo the value.
 */
function checkKeyring(raw: string, keyId: string | undefined): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('DATA_ENCRYPTION_KEYS must be valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || Object.keys(parsed).length === 0) {
    throw new Error('DATA_ENCRYPTION_KEYS must be a non-empty JSON object of keyId to base64 key');
  }
  const ids = Object.keys(parsed);
  if (keyId !== undefined && !ids.includes(keyId))
    throw new Error('DATA_ENCRYPTION_KEY_ID is not in DATA_ENCRYPTION_KEYS');
  if (keyId === undefined && ids.length > 1) {
    throw new Error('DATA_ENCRYPTION_KEY_ID is required when DATA_ENCRYPTION_KEYS holds several keys');
  }
  return keyId;
}

function parsePositiveInteger(
  env: Record<string, string | undefined>,
  key: string,
  fallback: number,
  max: number,
): number {
  const value = env[key]?.trim();
  if (value === undefined || value === '') return fallback;
  const n = /^\d+$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(n) || n < 1 || n > max) {
    throw new Error(`${key} must be a whole number of bytes from 1 to ${max}`);
  }
  return n;
}

function parseBoolean(env: Record<string, string | undefined>, key: string): boolean {
  const value = env[key]?.trim().toLowerCase();
  if (value === undefined || value === '' || value === 'false' || value === '0') return false;
  if (value === 'true' || value === '1') return true;
  throw new Error(`${key} must be true or false`);
}

/** The resource's own origin, plus its loopback aliases on the same scheme and port. */
function servedOrigins(resourceUrl: string, loopbackAliases: readonly string[]): string[] {
  const url = new URL(resourceUrl);
  const port = url.port ? `:${url.port}` : '';
  return [url.origin, ...loopbackAliases.map((host) => `${url.protocol}//${host}${port}`)];
}

function parseOrigins(value: string | undefined): string[] {
  return csv(value).map((entry) => {
    if (entry === '*') return entry;
    let url: URL;
    try {
      url = new URL(entry);
    } catch {
      throw new Error(`ALLOWED_ORIGINS entries must be origins like https://app.example (got ${entry})`);
    }
    if (url.origin === 'null' || url.pathname !== '/' || url.search || url.hash || url.username || url.password) {
      throw new Error(`ALLOWED_ORIGINS entries must be bare origins like https://app.example (got ${entry})`);
    }
    return url.origin;
  });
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
