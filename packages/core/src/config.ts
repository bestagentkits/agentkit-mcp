/** Runtime-agnostic gateway configuration. Adapters (Workers, Node) build it from their environment. */
import { normalizeBaseUrl, SKILLX_DEFAULT_BASE_URL } from './skillx/client.js';
import { SkillxError } from './skillx/errors.js';
import { checkPublisher, checkReservedAlias } from './skillx/identity.js';
import { isValidVersion } from './skillx/schema-fields.js';
import { parsePackageRef } from './skillx/skillx-skill-provider.js';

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
  /**
   * SkillX packages served next to the built-in skills (`SKILLX_PACKAGES`, `SKILLX_BASE_URL`).
   * Absent when no package is configured. Reads are anonymous, so only public packages are served.
   */
  skillx?: SkillxConfig;
  /**
   * `SCHEDULED_REFRESH_LIMIT`: most upstream catalogs one scheduled run refreshes. Absent means the
   * gateway default, which fits the Workers Free per-invocation budget; raise it on Workers Paid.
   */
  scheduledRefreshLimit?: number;
  /**
   * The gateway's confidential OAuth client (`AGENTKIT_MCP_GATEWAY_CLIENT_ID` and the
   * `AGENTKIT_MCP_GATEWAY_CLIENT_SECRET` Worker secret) for RFC 8693 delegated token exchange: it
   * trades a caller's AgentKit MCP token for a short-lived token for a first-party API audience.
   * Absent unless both are set; first-party modules that need it are unavailable without it. The
   * secret is non-enumerable, so serializing or logging the config never shows it.
   */
  gatewayClient?: GatewayClientConfig;
  /** `BUILD_WITH_AK_API_URL`: base URL of the Build with AK REST API. Defaults to `<issuer>/api/build-with-ak`. */
  buildWithAkApiUrl: string;
  /**
   * `BUILD_WITH_AK_AUDIENCE`: the `resource` (audience) requested at token exchange for the Build
   * with AK API. Defaults to {@link GatewayConfig.buildWithAkApiUrl}.
   */
  buildWithAkAudience: string;
}

export interface GatewayClientConfig {
  clientId: string;
  /** Non-enumerable: never serialized or logged. */
  readonly clientSecret: string;
}

/** Shortest accepted `AGENTKIT_MCP_GATEWAY_CLIENT_SECRET`; the AgentKit authorization server refuses shorter ones. */
export const MIN_GATEWAY_CLIENT_SECRET_LENGTH = 32;

/** Upper bound of `SCHEDULED_REFRESH_LIMIT` (and of the scheduled refresh `limit` option). */
export const MAX_SCHEDULED_REFRESH_LIMIT = 100;

export interface SkillxConfig {
  /** Bare HTTPS origin of the SkillX registry; defaults to https://skillx.sh. */
  baseUrl: string;
  /** Exact pins, each `@publisher/slug@<version>@sha256:<releaseDigest>`. */
  packages: string[];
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
    buildWithAkApiUrl: '',
    buildWithAkAudience: '',
  };
  config.buildWithAkApiUrl = env.BUILD_WITH_AK_API_URL
    ? requireUrl(env, 'BUILD_WITH_AK_API_URL')
    : `${config.issuer}/api/build-with-ak`;
  config.buildWithAkAudience = env.BUILD_WITH_AK_AUDIENCE
    ? requireUrl(env, 'BUILD_WITH_AK_AUDIENCE')
    : config.buildWithAkApiUrl;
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
  const skillx = parseSkillx(env);
  if (skillx) config.skillx = skillx;
  const refreshLimit = parseScheduledRefreshLimit(env.SCHEDULED_REFRESH_LIMIT);
  if (refreshLimit !== undefined) config.scheduledRefreshLimit = refreshLimit;
  const gatewayClient = parseGatewayClient(env);
  if (gatewayClient) config.gatewayClient = gatewayClient;
  return config;
}

/**
 * SkillX settings. The SkillX entitlement token would be shared by every caller of the instance, so
 * it is refused until per-caller entitlement leases exist; without it SkillX serves only public
 * packages. Packages must be exact version and digest pins so a publisher cannot change what every
 * caller receives without an operator updating the pin. Errors never echo the token.
 */
function parseSkillx(env: Record<string, string | undefined>): SkillxConfig | undefined {
  if (env.SKILLX_TOKEN) {
    throw new Error(
      'SKILLX_TOKEN is not supported: one SkillX token would be shared by every caller, so only public SkillX packages can be served. Remove the secret.',
    );
  }
  const refs = [...new Set(csv(env.SKILLX_PACKAGES))];
  if (refs.length === 0) {
    if (env.SKILLX_BASE_URL) throw new Error('SKILLX_BASE_URL is set but SKILLX_PACKAGES is empty');
    return undefined;
  }
  let baseUrl: string;
  try {
    baseUrl = normalizeBaseUrl(env.SKILLX_BASE_URL || SKILLX_DEFAULT_BASE_URL).origin;
  } catch (error) {
    throw new Error(`SKILLX_BASE_URL is invalid: ${error instanceof SkillxError ? error.message : 'not a URL'}`);
  }
  const identities = new Set<string>();
  for (const [position, ref] of refs.entries()) {
    // Errors name an entry by its 1-based position, never its value, so startup logs can carry them.
    const label = `SKILLX_PACKAGES entry ${position + 1}`;
    let identity: string;
    try {
      const parsed = parsePackageRef(ref);
      identity = parsed.identity;
      checkPublisher(identity, 'skillx');
      checkReservedAlias(identity);
      if (!parsed.version || !isValidVersion(parsed.version) || !parsed.digest) {
        throw new Error('needs an exact version and digest: @publisher/slug@<version>@sha256:<releaseDigest>');
      }
    } catch (error) {
      const reason = error instanceof SkillxError ? error.code : error instanceof Error ? error.message : 'unknown';
      throw new Error(`${label} is invalid: ${reason}`);
    }
    if (identities.has(identity)) throw new Error(`${label} pins a package more than once`);
    identities.add(identity);
  }
  return { baseUrl, packages: refs };
}

/**
 * The token-exchange client: both variables or neither. The secret must be at least
 * {@link MIN_GATEWAY_CLIENT_SECRET_LENGTH} characters without whitespace. Errors never echo a value.
 */
function parseGatewayClient(env: Record<string, string | undefined>): GatewayClientConfig | undefined {
  const clientId = env.AGENTKIT_MCP_GATEWAY_CLIENT_ID?.trim();
  const secret = env.AGENTKIT_MCP_GATEWAY_CLIENT_SECRET;
  if (!clientId && !secret) return undefined;
  if (!clientId)
    throw new Error('AGENTKIT_MCP_GATEWAY_CLIENT_SECRET is set but AGENTKIT_MCP_GATEWAY_CLIENT_ID is missing');
  if (!secret)
    throw new Error('AGENTKIT_MCP_GATEWAY_CLIENT_ID is set but AGENTKIT_MCP_GATEWAY_CLIENT_SECRET is missing');
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(clientId)) {
    throw new Error('AGENTKIT_MCP_GATEWAY_CLIENT_ID must be 1 to 128 letters, digits, ".", "_", ":" or "-"');
  }
  if (secret.length < MIN_GATEWAY_CLIENT_SECRET_LENGTH || secret.length > 512 || /\s/.test(secret)) {
    throw new Error(
      `AGENTKIT_MCP_GATEWAY_CLIENT_SECRET must be ${MIN_GATEWAY_CLIENT_SECRET_LENGTH} to 512 characters without whitespace`,
    );
  }
  const client = { clientId } as GatewayClientConfig;
  Object.defineProperty(client, 'clientSecret', { value: secret, enumerable: false });
  return client;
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

/** A whole number from 1 to {@link MAX_SCHEDULED_REFRESH_LIMIT}; errors never echo the value. */
function parseScheduledRefreshLimit(raw: string | undefined): number | undefined {
  const value = raw?.trim();
  if (value === undefined || value === '') return undefined;
  const limit = /^[0-9]{1,4}$/.test(value) ? Number(value) : Number.NaN;
  if (!(limit >= 1 && limit <= MAX_SCHEDULED_REFRESH_LIMIT)) {
    throw new Error(`SCHEDULED_REFRESH_LIMIT must be a whole number from 1 to ${MAX_SCHEDULED_REFRESH_LIMIT}`);
  }
  return limit;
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
  return csv(value).map((entry, position) => {
    if (entry === '*') return entry;
    let url: URL;
    try {
      url = new URL(entry);
    } catch {
      throw new Error(`ALLOWED_ORIGINS entries must be origins like https://app.example (entry ${position + 1})`);
    }
    if (url.origin === 'null' || url.pathname !== '/' || url.search || url.hash || url.username || url.password) {
      throw new Error(`ALLOWED_ORIGINS entries must be bare origins like https://app.example (entry ${position + 1})`);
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
