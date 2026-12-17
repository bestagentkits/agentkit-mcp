import type { AuthorizationServerMetadata } from './oauth-discovery.js';
import {
  isOpaqueValue,
  isScope,
  OAUTH_LIMITS,
  type OAuthClient,
  type OAuthGrant,
  type TokenEndpointAuthMethod,
} from './oauth-grant.js';
import {
  describeEndpoint,
  fetchJson,
  isObject,
  OAuthFlowError,
  randomToken,
  safeErrorCode,
  sha256Base64Url,
} from './oauth-http.js';

/**
 * Authorization code flow pieces for upstream OAuth (OAuth 2.1 with PKCE S256 and RFC 8707
 * resource indicators): client registration (pre-registered, client ID metadata document, or RFC
 * 7591 dynamic registration as the deprecated fallback), the authorization URL, the token and
 * refresh requests, and RFC 7009 revocation. Every request goes through the injected fetch, which
 * must be the SSRF-safe fetch with redirects disabled so a token-bearing body is never resent to
 * another endpoint.
 */
export interface GatewayClientIdentity {
  /** Callback the authorization server redirects to. */
  redirectUri: string;
  /** HTTPS URL of the gateway's client ID metadata document, when it can be used. */
  metadataDocumentUrl?: string;
  clientName: string;
}

export interface PreRegisteredClient {
  id: string;
  secret?: string;
}

/** A client secret this close to expiry is treated as expired, so a new client is registered. */
const CLIENT_SECRET_EXPIRY_SKEW_MS = 5 * 60 * 1000;

/** Whether a dynamically registered client's secret has expired (or is about to). */
export function clientSecretExpired(client: OAuthClient, at: number): boolean {
  return client.secretExpiresAt !== undefined && client.secretExpiresAt - at <= CLIENT_SECRET_EXPIRY_SKEW_MS;
}

/** Longest access token lifetime honoured; a larger `expires_in` is clamped to this. */
const MAX_TOKEN_LIFETIME_MS = 365 * 24 * 3600 * 1000;

export async function createPkcePair(): Promise<{ verifier: string; challenge: string }> {
  const verifier = randomToken(32);
  return { verifier, challenge: await sha256Base64Url(verifier) };
}

/** The client document the gateway serves at its metadata document URL. */
export function clientMetadataDocument(identity: GatewayClientIdentity & { metadataDocumentUrl: string }) {
  return {
    client_id: identity.metadataDocumentUrl,
    client_name: identity.clientName,
    client_uri: new URL(identity.metadataDocumentUrl).origin,
    redirect_uris: [identity.redirectUri],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  };
}

function preferredSecretMethod(server: AuthorizationServerMetadata): TokenEndpointAuthMethod {
  const methods = server.tokenEndpointAuthMethods;
  // RFC 8414: an absent list means client_secret_basic.
  if (!methods || methods.includes('client_secret_basic')) return 'client_secret_basic';
  if (methods.includes('client_secret_post')) return 'client_secret_post';
  throw new OAuthFlowError(
    'unsupported_server',
    'The authorization server supports neither client_secret_basic nor client_secret_post for a client secret',
  );
}

function clientAuth(client: OAuthClient): { headers: Record<string, string>; params: Record<string, string> } {
  if (client.authMethod === 'client_secret_basic' && client.secret !== undefined) {
    // RFC 6749 section 2.3.1: form-encode both parts before Basic encoding.
    const encode = (value: string) => encodeURIComponent(value).replace(/%20/g, '+');
    return {
      headers: { authorization: `Basic ${btoa(`${encode(client.id)}:${encode(client.secret)}`)}` },
      params: {},
    };
  }
  if (client.authMethod === 'client_secret_post' && client.secret !== undefined) {
    return { headers: {}, params: { client_id: client.id, client_secret: client.secret } };
  }
  return { headers: {}, params: { client_id: client.id } };
}

interface TokenResponse {
  accessToken: string;
  refreshToken?: string;
  expiresInMs?: number;
  scope?: string;
}

function parseTokenResponse(status: number, body: unknown, what: string): TokenResponse {
  if (status !== 200 || !isObject(body)) {
    const code = isObject(body) ? safeErrorCode(body.error) : null;
    throw new OAuthFlowError(
      code === 'invalid_grant'
        ? 'invalid_grant'
        : code === 'invalid_client'
          ? 'invalid_client'
          : code === 'unauthorized_client'
            ? 'unauthorized_client'
            : 'token_request_failed',
      `The authorization server refused the ${what} (HTTP ${status}${code ? `, ${code}` : ''})`,
    );
  }
  if (!isOpaqueValue(body.access_token, OAUTH_LIMITS.maxTokenLength)) {
    throw new OAuthFlowError('token_request_failed', `The ${what} response has no usable access token`);
  }
  if (
    body.token_type !== undefined &&
    (typeof body.token_type !== 'string' || body.token_type.toLowerCase() !== 'bearer')
  ) {
    throw new OAuthFlowError('token_request_failed', `The ${what} returned a token type other than Bearer`);
  }
  if (body.refresh_token !== undefined && !isOpaqueValue(body.refresh_token, OAUTH_LIMITS.maxTokenLength)) {
    throw new OAuthFlowError('token_request_failed', `The ${what} response has an unusable refresh token`);
  }
  const expiresIn = body.expires_in;
  const seconds = typeof expiresIn === 'string' && /^\d{1,10}$/.test(expiresIn) ? Number(expiresIn) : expiresIn;
  return {
    accessToken: body.access_token,
    ...(typeof body.refresh_token === 'string' ? { refreshToken: body.refresh_token } : {}),
    ...(typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0
      ? { expiresInMs: Math.min(Math.floor(seconds * 1000), MAX_TOKEN_LIFETIME_MS) }
      : {}),
    ...(isScope(body.scope) ? { scope: body.scope } : {}),
  };
}

/** Token endpoint operations over an injected, redirect-free SSRF-safe fetch. */
export function createOAuthClient(fetchImpl: typeof fetch, now: () => number = Date.now) {
  async function tokenRequest(
    tokenEndpoint: string,
    client: OAuthClient,
    params: Record<string, string>,
    what: string,
  ): Promise<TokenResponse> {
    const auth = clientAuth(client);
    const { status, body } = await fetchJson(
      fetchImpl,
      tokenEndpoint,
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', ...auth.headers },
        body: new URLSearchParams({ ...params, ...auth.params }).toString(),
      },
      'token_request_failed',
      `The ${what}`,
    );
    return parseTokenResponse(status, body, what);
  }

  return {
    /**
     * Pick the client id for this authorization server, in the specification's priority order: a
     * pre-registered client (passed now, else stored from an earlier authorization), a client ID
     * metadata document, a stored dynamically registered client whose secret has not expired, and
     * finally a new dynamic registration. `identity.redirectUri` is the callback a new or
     * pre-registered client uses.
     */
    async resolveClient(
      server: AuthorizationServerMetadata,
      identity: GatewayClientIdentity,
      options: { preRegistered?: PreRegisteredClient; stored?: OAuthClient } = {},
    ): Promise<OAuthClient> {
      const pre = options.preRegistered;
      if (pre) {
        return pre.secret !== undefined
          ? { id: pre.id, secret: pre.secret, authMethod: preferredSecretMethod(server), registration: 'preregistered' }
          : { id: pre.id, authMethod: 'none', registration: 'preregistered' };
      }
      const stored = options.stored;
      if (stored?.registration === 'preregistered') return stored;
      if (server.clientIdMetadataDocumentSupported && identity.metadataDocumentUrl) {
        return { id: identity.metadataDocumentUrl, authMethod: 'none', registration: 'metadata_document' };
      }
      if (stored?.registration === 'dynamic' && !clientSecretExpired(stored, now())) return stored;
      if (!server.registrationEndpoint) {
        throw new OAuthFlowError(
          'client_required',
          `The authorization server supports neither client ID metadata documents nor dynamic registration; register a client there with the redirect URI ${identity.redirectUri} and pass its id (and secret) as "client"`,
        );
      }
      const { status, body } = await fetchJson(
        fetchImpl,
        server.registrationEndpoint,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            client_name: identity.clientName,
            redirect_uris: [identity.redirectUri],
            grant_types: ['authorization_code', 'refresh_token'],
            response_types: ['code'],
            token_endpoint_auth_method: 'none',
            application_type: 'web',
          }),
        },
        'client_registration_failed',
        'Client registration',
      );
      if ((status !== 200 && status !== 201) || !isObject(body)) {
        const code = isObject(body) ? safeErrorCode(body.error) : null;
        throw new OAuthFlowError(
          'client_registration_failed',
          `Client registration at ${describeEndpoint(server.registrationEndpoint)} failed (HTTP ${status}${code ? `, ${code}` : ''})`,
        );
      }
      if (!isOpaqueValue(body.client_id, OAUTH_LIMITS.maxClientIdLength)) {
        throw new OAuthFlowError('client_registration_failed', 'Client registration returned no usable client id');
      }
      const secret = body.client_secret;
      // RFC 7591: seconds since the epoch, 0 (or absent) when the secret never expires.
      const expiresAt = body.client_secret_expires_at;
      const secretExpiry =
        typeof expiresAt === 'number' && Number.isSafeInteger(expiresAt) && expiresAt > 0
          ? { secretExpiresAt: expiresAt * 1000 }
          : {};
      if (secret === undefined || secret === null || secret === '') {
        return { id: body.client_id, authMethod: 'none', registration: 'dynamic' };
      }
      if (!isOpaqueValue(secret, OAUTH_LIMITS.maxClientSecretLength)) {
        throw new OAuthFlowError(
          'client_registration_failed',
          'Client registration returned an unusable client secret',
        );
      }
      const method = body.token_endpoint_auth_method ?? 'client_secret_basic';
      if (method !== 'client_secret_basic' && method !== 'client_secret_post') {
        throw new OAuthFlowError('client_registration_failed', 'Client registration chose an unsupported auth method');
      }
      return { id: body.client_id, secret, authMethod: method, registration: 'dynamic', ...secretExpiry };
    },

    authorizationUrl(input: {
      server: AuthorizationServerMetadata;
      client: OAuthClient;
      redirectUri: string;
      state: string;
      codeChallenge: string;
      resource: string;
      scope?: string;
    }): string {
      const url = new URL(input.server.authorizationEndpoint);
      const params: Record<string, string> = {
        response_type: 'code',
        client_id: input.client.id,
        redirect_uri: input.redirectUri,
        state: input.state,
        code_challenge: input.codeChallenge,
        code_challenge_method: 'S256',
        resource: input.resource,
        ...(input.scope ? { scope: input.scope } : {}),
        // Always show the consent screen, so a server that remembers an earlier approval of this
        // client cannot complete a flow someone else started without the user seeing it.
        prompt: 'consent',
      };
      for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
      return url.toString();
    },

    /** Exchange an authorization code for a grant. */
    async exchangeCode(input: {
      issuer: string;
      tokenEndpoint: string;
      revocationEndpoint?: string;
      client: OAuthClient;
      code: string;
      codeVerifier: string;
      redirectUri: string;
      resource: string;
      scope?: string;
    }): Promise<OAuthGrant> {
      const token = await tokenRequest(
        input.tokenEndpoint,
        input.client,
        {
          grant_type: 'authorization_code',
          code: input.code,
          redirect_uri: input.redirectUri,
          code_verifier: input.codeVerifier,
          resource: input.resource,
        },
        'authorization code exchange',
      );
      const at = now();
      const scope = token.scope ?? input.scope;
      return {
        issuer: input.issuer,
        tokenEndpoint: input.tokenEndpoint,
        ...(input.revocationEndpoint ? { revocationEndpoint: input.revocationEndpoint } : {}),
        resource: input.resource,
        client: input.client,
        ...(scope ? { scope } : {}),
        accessToken: token.accessToken,
        ...(token.refreshToken ? { refreshToken: token.refreshToken } : {}),
        ...(token.expiresInMs !== undefined ? { expiresAt: at + token.expiresInMs } : {}),
        obtainedAt: at,
      };
    },

    /**
     * The client credentials grant (RFC 6749 section 4.4) of an API Vault collection (ADR 0044): an
     * access token for the client itself, with no person and no refresh token. `audience` is sent
     * for authorization servers that name the API that way.
     */
    async clientCredentials(input: {
      tokenEndpoint: string;
      client: OAuthClient;
      scope?: string;
      audience?: string;
    }): Promise<{ accessToken: string; expiresAt?: number; obtainedAt: number }> {
      const token = await tokenRequest(
        input.tokenEndpoint,
        input.client,
        {
          grant_type: 'client_credentials',
          ...(input.scope ? { scope: input.scope } : {}),
          ...(input.audience ? { audience: input.audience } : {}),
        },
        'client credentials request',
      );
      const at = now();
      return {
        accessToken: token.accessToken,
        ...(token.expiresInMs !== undefined ? { expiresAt: at + token.expiresInMs } : {}),
        obtainedAt: at,
      };
    },

    /** Use the grant's refresh token; a server that does not rotate it keeps the old one. */
    async refresh(grant: OAuthGrant): Promise<OAuthGrant> {
      if (!grant.refreshToken) throw new OAuthFlowError('invalid_grant', 'The grant has no refresh token');
      const token = await tokenRequest(
        grant.tokenEndpoint,
        grant.client,
        { grant_type: 'refresh_token', refresh_token: grant.refreshToken, resource: grant.resource },
        'token refresh',
      );
      const at = now();
      const { expiresAt: _expired, ...rest } = grant;
      return {
        ...rest,
        ...(token.scope ? { scope: token.scope } : {}),
        accessToken: token.accessToken,
        refreshToken: token.refreshToken ?? grant.refreshToken,
        ...(token.expiresInMs !== undefined ? { expiresAt: at + token.expiresInMs } : {}),
        obtainedAt: at,
      };
    },

    /**
     * RFC 7009 revocation of the refresh token (which also ends its access tokens at a conforming
     * server) and the access token. Returns whether the server confirmed every revocation; false
     * when it has no revocation endpoint. Never throws: revocation is best effort.
     */
    async revoke(grant: OAuthGrant): Promise<boolean> {
      const endpoint = grant.revocationEndpoint;
      if (!endpoint) return false;
      const tokens: [string, string][] = [];
      if (grant.refreshToken) tokens.push([grant.refreshToken, 'refresh_token']);
      tokens.push([grant.accessToken, 'access_token']);
      let confirmed = true;
      for (const [token, hint] of tokens) {
        const auth = clientAuth(grant.client);
        try {
          const { status } = await fetchJson(
            fetchImpl,
            endpoint,
            {
              method: 'POST',
              headers: { 'content-type': 'application/x-www-form-urlencoded', ...auth.headers },
              body: new URLSearchParams({ token, token_type_hint: hint, ...auth.params }).toString(),
            },
            'token_request_failed',
            'Token revocation',
          );
          if (status !== 200) confirmed = false;
        } catch {
          confirmed = false;
        }
      }
      return confirmed;
    },
  };
}

export type OAuthClientOps = ReturnType<typeof createOAuthClient>;
