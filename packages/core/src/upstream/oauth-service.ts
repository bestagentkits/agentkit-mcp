import type { DestinationPolicy } from '../net/destination-policy.js';
import { createSafeFetch } from '../net/safe-fetch.js';
import type { SqlDatabase } from '../store/sql.js';
import type { CredentialVault } from './credential-vault.js';
import {
  clientMetadataDocument,
  createOAuthClient,
  createPkcePair,
  type GatewayClientIdentity,
  type PreRegisteredClient,
} from './oauth-client.js';
import { createOAuthDiscovery } from './oauth-discovery.js';
import { createOAuthFlowStore } from './oauth-flow-store.js';
import { type ClientRegistrationKind, isOpaqueValue, type OAuthClient, type OAuthGrant } from './oauth-grant.js';
import { MAX_OAUTH_RESPONSE_BYTES, OAUTH_TIMEOUT_MS, OAuthFlowError, safeErrorCode } from './oauth-http.js';

/**
 * Upstream OAuth for connections: discovery, the PKCE authorization code flow bound to one owner
 * and connection, the callback, refresh and revocation. The gateway is the OAuth client; the
 * caller's own gateway token is never involved and never sent upstream.
 */
export const OAUTH_CALLBACK_PATH = '/api/v1/oauth/callback';
export const OAUTH_CLIENT_METADATA_PATH = '/api/v1/oauth/client-metadata.json';
const CLIENT_NAME = 'AgentKit MCP Gateway';
const MAX_CODE_LENGTH = 4096;

export interface OAuthServiceOptions {
  db: SqlDatabase;
  vault: CredentialVault;
  /** SSRF policy applied to every discovery, registration, token and revocation request. */
  policy: DestinationPolicy;
  /** Underlying fetch wrapped by the SSRF guard; defaults to the global fetch. */
  fetch?: typeof fetch;
  now?: () => number;
  /** Public origin of this gateway (scheme, host, port); the callback and client document live there. */
  publicOrigin: string;
}

export interface StartInput {
  /** Overrides the discovered scope. */
  scope?: string;
  /** Client registered by the user at the authorization server, for servers without CIMD or DCR. */
  client?: PreRegisteredClient;
  /** The connection's current grant, whose dynamically registered client may be reused. */
  current?: OAuthGrant;
}

export interface StartResult {
  authorizationUrl: string;
  expiresAt: number;
  issuer: string;
  resource: string;
  scope: string | null;
  registration: ClientRegistrationKind;
}

export type CompleteResult =
  | { ok: true; owner: string; connectionId: string; grant: OAuthGrant }
  /** `binding` is present once the state was valid, so the failure can be recorded on the connection. */
  | { ok: false; error: OAuthFlowError; binding?: { owner: string; connectionId: string } };

function isLoopbackHost(hostname: string): boolean {
  return (
    hostname === 'localhost' || hostname.endsWith('.localhost') || hostname === '127.0.0.1' || hostname === '[::1]'
  );
}

/** The gateway's OAuth client identity at `publicOrigin`: its callback and, on public HTTPS, its CIMD URL. */
export function gatewayClientIdentity(publicOrigin: string): GatewayClientIdentity {
  const origin = new URL(publicOrigin);
  return {
    redirectUri: `${origin.origin}${OAUTH_CALLBACK_PATH}`,
    clientName: CLIENT_NAME,
    // An authorization server can only fetch a public HTTPS document.
    ...(origin.protocol === 'https:' && !isLoopbackHost(origin.hostname)
      ? { metadataDocumentUrl: `${origin.origin}${OAUTH_CLIENT_METADATA_PATH}` }
      : {}),
  };
}

/** The client ID metadata document for `publicOrigin`, or null when that origin cannot serve one. */
export function gatewayClientMetadata(publicOrigin: string) {
  const identity = gatewayClientIdentity(publicOrigin);
  const url = identity.metadataDocumentUrl;
  return url ? clientMetadataDocument({ ...identity, metadataDocumentUrl: url }) : null;
}

export function createOAuthService(options: OAuthServiceOptions) {
  const now = options.now ?? Date.now;
  const base = {
    ...options.policy,
    timeoutMs: OAUTH_TIMEOUT_MS,
    maxResponseBytes: MAX_OAUTH_RESPONSE_BYTES,
    ...(options.fetch ? { fetch: options.fetch } : {}),
  };
  // Metadata may redirect; anything carrying a code, token or secret never follows a redirect.
  const metadataFetch = createSafeFetch({ ...base, maxRedirects: 3 });
  const tokenFetch = createSafeFetch({ ...base, maxRedirects: 0 });
  const discovery = createOAuthDiscovery(metadataFetch, options.policy);
  const client = createOAuthClient(tokenFetch, now);
  const flows = createOAuthFlowStore(options.db, options.vault, now);

  const identity = gatewayClientIdentity(options.publicOrigin);

  return {
    identity,

    /** Discover, register if needed and record a pending flow; returns the URL to open. */
    async start(owner: string, connection: { id: string; url: string }, input: StartInput = {}): Promise<StartResult> {
      const found = await discovery.discover(connection.url);
      const reuse: OAuthClient | undefined =
        input.current?.issuer === found.server.issuer ? input.current.client : undefined;
      const oauthClient = await client.resolveClient(found.server, identity, {
        ...(input.client ? { preRegistered: input.client } : {}),
        ...(reuse ? { reuse } : {}),
      });
      let scope = input.scope ?? found.scope;
      // Ask for a refresh token where the server says how (MCP authorization, refresh tokens).
      if (
        scope &&
        found.server.scopesSupported?.includes('offline_access') &&
        !scope.split(' ').includes('offline_access')
      ) {
        scope = `${scope} offline_access`;
      }
      const pkce = await createPkcePair();
      const { state, expiresAt } = await flows.create(owner, connection.id, {
        issuer: found.server.issuer,
        tokenEndpoint: found.server.tokenEndpoint,
        ...(found.server.revocationEndpoint ? { revocationEndpoint: found.server.revocationEndpoint } : {}),
        issParameterSupported: found.server.issParameterSupported,
        resource: found.resource,
        ...(scope ? { scope } : {}),
        client: oauthClient,
        codeVerifier: pkce.verifier,
        redirectUri: identity.redirectUri,
      });
      return {
        authorizationUrl: client.authorizationUrl({
          server: found.server,
          client: oauthClient,
          redirectUri: identity.redirectUri,
          state,
          codeChallenge: pkce.challenge,
          resource: found.resource,
          ...(scope ? { scope } : {}),
        }),
        expiresAt,
        issuer: found.server.issuer,
        resource: found.resource,
        scope: scope ?? null,
        registration: oauthClient.registration,
      };
    },

    /**
     * Finish a flow from the callback's query parameters: consume the state (single use), check the
     * RFC 9207 issuer before anything else, then exchange the code with the PKCE verifier.
     */
    async complete(params: URLSearchParams): Promise<CompleteResult> {
      const consumed = await flows.consume(params.get('state') ?? '');
      if (!consumed) {
        return {
          ok: false,
          error: new OAuthFlowError(
            'invalid_state',
            'This authorization response is unknown, expired or was already used; start the authorization again',
          ),
        };
      }
      const { owner, connectionId, flow } = consumed;
      const binding = { owner, connectionId };
      const iss = params.get('iss');
      if ((iss === null && flow.issParameterSupported) || (iss !== null && iss !== flow.issuer)) {
        // On a mismatch the error fields are not trusted, so they are not even read.
        return {
          ok: false,
          binding,
          error: new OAuthFlowError('issuer_mismatch', 'The authorization response came from an unexpected issuer'),
        };
      }
      const error = params.get('error');
      if (error !== null) {
        const code = safeErrorCode(error);
        return {
          ok: false,
          binding,
          error: new OAuthFlowError(
            'authorization_denied',
            `The authorization server did not grant access (${code ?? 'unknown error'})`,
          ),
        };
      }
      const code = params.get('code');
      if (!isOpaqueValue(code, MAX_CODE_LENGTH)) {
        return {
          ok: false,
          binding,
          error: new OAuthFlowError('token_request_failed', 'The authorization response carried no usable code'),
        };
      }
      try {
        const grant = await client.exchangeCode({
          issuer: flow.issuer,
          tokenEndpoint: flow.tokenEndpoint,
          ...(flow.revocationEndpoint ? { revocationEndpoint: flow.revocationEndpoint } : {}),
          client: flow.client,
          code,
          codeVerifier: flow.codeVerifier,
          redirectUri: flow.redirectUri,
          resource: flow.resource,
          ...(flow.scope ? { scope: flow.scope } : {}),
        });
        return { ok: true, owner, connectionId, grant };
      } catch (caught) {
        if (caught instanceof OAuthFlowError) return { ok: false, binding, error: caught };
        throw caught;
      }
    },

    refresh: (grant: OAuthGrant) => client.refresh(grant),
    revoke: (grant: OAuthGrant) => client.revoke(grant),
  };
}

export type OAuthService = ReturnType<typeof createOAuthService>;
