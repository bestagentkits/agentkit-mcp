import { assertPublicUrl, type DestinationPolicy } from '../net/destination-policy.js';
import { isScope } from './oauth-grant.js';
import { describeEndpoint, fetchJson, isObject, OAuthFlowError } from './oauth-http.js';

/**
 * OAuth discovery for an upstream MCP server, per the MCP authorization specification (2026-07-28):
 * the upstream's 401 `WWW-Authenticate` challenge, RFC 9728 protected resource metadata (from the
 * challenge's `resource_metadata`, else the path-inserted then the root well-known URI) and RFC 8414
 * / OpenID Connect authorization server metadata in the mandated order. Every request goes through
 * the injected SSRF-safe fetch; every endpoint the gateway will later call is checked against the
 * destination policy before it is accepted.
 */
export interface BearerChallenge {
  resourceMetadata?: string;
  scope?: string;
  error?: string;
}

export interface AuthorizationServerMetadata {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint?: string;
  revocationEndpoint?: string;
  scopesSupported?: string[];
  tokenEndpointAuthMethods?: string[];
  clientIdMetadataDocumentSupported: boolean;
  issParameterSupported: boolean;
}

export interface OAuthDiscovery {
  /** RFC 8707 resource indicator: the protected resource metadata's `resource`. */
  resource: string;
  /** Scope to request: the challenge's scope, else the resource's `scopes_supported`. */
  scope?: string;
  server: AuthorizationServerMetadata;
}

const PRM_SUFFIX = '/.well-known/oauth-protected-resource';

/**
 * Parse the `Bearer` challenge of a `WWW-Authenticate` header (RFC 6750 / RFC 9728 section 5.1).
 * Unknown parameters are ignored; a header without a Bearer challenge yields null.
 */
export function parseBearerChallenge(header: string | null): BearerChallenge | null {
  if (!header) return null;
  const start = header.search(/(^|[\s,])bearer(\s|$)/i);
  if (start < 0) return null;
  const rest = header.slice(start).replace(/^[\s,]*bearer/i, '');
  const params: Record<string, string> = {};
  const pattern = /\s*,?\s*([A-Za-z0-9_-]+)\s*(=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s,"]*)))?/y;
  let match: RegExpExecArray | null = pattern.exec(rest);
  while (match && match[0].length > 0) {
    // A bare token is the next challenge's auth scheme: the Bearer parameters end here.
    if (match[2] === undefined) break;
    const name = (match[1] ?? '').toLowerCase();
    const value = match[3] !== undefined ? match[3].replace(/\\(.)/g, '$1') : (match[4] ?? '');
    if (!(name in params)) params[name] = value;
    match = pattern.exec(rest);
  }
  return {
    ...(params.resource_metadata ? { resourceMetadata: params.resource_metadata } : {}),
    ...(params.scope && isScope(params.scope) ? { scope: params.scope } : {}),
    ...(params.error ? { error: params.error } : {}),
  };
}

/** Whether protected resource metadata naming `resource` may describe the server at `serverUrl`. */
export function resourceCovers(resource: string, serverUrl: string): boolean {
  let r: URL;
  let s: URL;
  try {
    r = new URL(resource);
    s = new URL(serverUrl);
  } catch {
    return false;
  }
  if (r.hash || r.search || r.origin !== s.origin) return false;
  const base = r.pathname.replace(/\/+$/, '');
  const path = s.pathname.replace(/\/+$/, '');
  return path === base || path.startsWith(`${base}/`);
}

/** The well-known protected resource metadata URIs to try, most specific first. */
export function protectedResourceMetadataUrls(serverUrl: string): string[] {
  const url = new URL(serverUrl);
  const path = url.pathname.replace(/\/+$/, '');
  const root = `${url.origin}${PRM_SUFFIX}`;
  return path ? [`${url.origin}${PRM_SUFFIX}${path}`, root] : [root];
}

/** The authorization server metadata URIs to try for `issuer`, in the specification's order. */
export function authorizationServerMetadataUrls(issuer: string): string[] {
  const url = new URL(issuer);
  const path = url.pathname.replace(/\/+$/, '');
  if (!path) {
    return [`${url.origin}/.well-known/oauth-authorization-server`, `${url.origin}/.well-known/openid-configuration`];
  }
  return [
    `${url.origin}/.well-known/oauth-authorization-server${path}`,
    `${url.origin}/.well-known/openid-configuration${path}`,
    `${url.origin}${path}/.well-known/openid-configuration`,
  ];
}

function stringList(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((item) => typeof item === 'string') ? (value as string[]) : undefined;
}

/** An endpoint URL the gateway will call or send the user to; refused unless the policy allows it. */
function endpoint(value: unknown, field: string, policy: DestinationPolicy): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048) {
    throw new OAuthFlowError('unsupported_server', `Authorization server metadata has no valid ${field}`);
  }
  try {
    const url = assertPublicUrl(value, policy);
    if (url.hash) throw new Error('fragment');
  } catch {
    throw new OAuthFlowError(
      'blocked_destination',
      `Authorization server ${field} ${describeEndpoint(value)} is not an allowed destination`,
    );
  }
  return value;
}

function optionalEndpoint(value: unknown, field: string, policy: DestinationPolicy): string | undefined {
  return value === undefined || value === null ? undefined : endpoint(value, field, policy);
}

/** Validate authorization server metadata fetched for `issuer` (RFC 8414 section 3.3). */
export function parseAuthorizationServerMetadata(
  body: unknown,
  issuer: string,
  policy: DestinationPolicy,
): AuthorizationServerMetadata {
  if (!isObject(body))
    throw new OAuthFlowError('discovery_failed', 'Authorization server metadata is not a JSON object');
  if (body.issuer !== issuer) {
    throw new OAuthFlowError('issuer_mismatch', 'Authorization server metadata names a different issuer; refusing it');
  }
  const methods = stringList(body.code_challenge_methods_supported);
  if (!methods?.includes('S256')) {
    throw new OAuthFlowError(
      'unsupported_server',
      'The authorization server does not advertise PKCE S256 (code_challenge_methods_supported); the gateway requires it',
    );
  }
  const responseTypes = stringList(body.response_types_supported);
  if (responseTypes && !responseTypes.includes('code')) {
    throw new OAuthFlowError(
      'unsupported_server',
      'The authorization server does not support the authorization code flow',
    );
  }
  const scopesSupported = stringList(body.scopes_supported);
  const authMethods = stringList(body.token_endpoint_auth_methods_supported);
  const registrationEndpoint = optionalEndpoint(body.registration_endpoint, 'registration endpoint', policy);
  const revocationEndpoint = optionalEndpoint(body.revocation_endpoint, 'revocation endpoint', policy);
  return {
    issuer,
    authorizationEndpoint: endpoint(body.authorization_endpoint, 'authorization endpoint', policy),
    tokenEndpoint: endpoint(body.token_endpoint, 'token endpoint', policy),
    ...(registrationEndpoint ? { registrationEndpoint } : {}),
    ...(revocationEndpoint ? { revocationEndpoint } : {}),
    ...(scopesSupported ? { scopesSupported } : {}),
    ...(authMethods ? { tokenEndpointAuthMethods: authMethods } : {}),
    clientIdMetadataDocumentSupported: body.client_id_metadata_document_supported === true,
    issParameterSupported: body.authorization_response_iss_parameter_supported === true,
  };
}

/** Discovery steps over an injected SSRF-safe fetch. */
export function createOAuthDiscovery(fetchImpl: typeof fetch, policy: DestinationPolicy) {
  /** Send an unauthenticated MCP request and read the server's Bearer challenge, if any. */
  async function probe(serverUrl: string): Promise<BearerChallenge | null> {
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'agentkit-mcp-gateway', version: '1.0.0' },
      },
    });
    let response: Response;
    try {
      response = await fetchImpl(serverUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body,
      });
    } catch {
      throw new OAuthFlowError(
        'discovery_failed',
        `The upstream server ${describeEndpoint(serverUrl)} could not be reached`,
      );
    }
    await response.body?.cancel().catch(() => undefined);
    if (response.status !== 401 && response.status !== 403) return null;
    return parseBearerChallenge(response.headers.get('www-authenticate'));
  }

  async function fetchResourceMetadata(serverUrl: string, challenge: BearerChallenge | null) {
    const candidates = challenge?.resourceMetadata
      ? [challenge.resourceMetadata]
      : protectedResourceMetadataUrls(serverUrl);
    for (const url of candidates) {
      const { status, body } = await fetchJson(
        fetchImpl,
        url,
        { method: 'GET' },
        'discovery_failed',
        'Protected resource metadata',
      );
      if (status !== 200 || !isObject(body)) continue;
      if (typeof body.resource !== 'string' || !resourceCovers(body.resource, serverUrl)) {
        throw new OAuthFlowError(
          'discovery_failed',
          'Protected resource metadata names a different resource than this connection; refusing it',
        );
      }
      const servers = stringList(body.authorization_servers);
      if (!servers || servers.length === 0) {
        throw new OAuthFlowError('unsupported_server', 'Protected resource metadata lists no authorization server');
      }
      return { resource: body.resource, servers, scopesSupported: stringList(body.scopes_supported) };
    }
    throw new OAuthFlowError(
      'unsupported_server',
      'The upstream server publishes no OAuth protected resource metadata; use an API key or header credential instead',
    );
  }

  async function fetchServerMetadata(issuer: string): Promise<AuthorizationServerMetadata> {
    let issuerUrl: URL;
    try {
      issuerUrl = assertPublicUrl(issuer, policy);
    } catch {
      throw new OAuthFlowError(
        'blocked_destination',
        `Authorization server ${describeEndpoint(issuer)} is not allowed`,
      );
    }
    if (issuerUrl.search || issuerUrl.hash) {
      throw new OAuthFlowError(
        'unsupported_server',
        'The authorization server issuer must not carry a query or fragment',
      );
    }
    for (const url of authorizationServerMetadataUrls(issuer)) {
      const { status, body } = await fetchJson(
        fetchImpl,
        url,
        { method: 'GET' },
        'discovery_failed',
        'Authorization server metadata',
      );
      if (status === 200 && isObject(body)) return parseAuthorizationServerMetadata(body, issuer, policy);
    }
    throw new OAuthFlowError(
      'discovery_failed',
      `Authorization server ${describeEndpoint(issuer)} publishes no OAuth or OpenID Connect metadata`,
    );
  }

  return {
    probe,
    /**
     * Discovery from an issuer the owner names (ADR 0044), for a REST API that publishes no protected
     * resource metadata: the issuer's RFC 8414 / OpenID Connect metadata, with `resource` the API's
     * own base URL.
     */
    async discoverIssuer(issuer: string, resource: string): Promise<OAuthDiscovery> {
      const server = await fetchServerMetadata(issuer);
      return { resource, server };
    },
    /** Full discovery for one upstream URL. The first listed authorization server is used. */
    async discover(serverUrl: string): Promise<OAuthDiscovery> {
      const challenge = await probe(serverUrl);
      const metadata = await fetchResourceMetadata(serverUrl, challenge);
      const issuer = metadata.servers[0] as string;
      const server = await fetchServerMetadata(issuer);
      const resourceScope = metadata.scopesSupported?.filter((scope) => isScope(scope)).join(' ');
      const scope = challenge?.scope ?? (resourceScope ? resourceScope : undefined);
      return { resource: metadata.resource, ...(scope ? { scope } : {}), server };
    },
  };
}
