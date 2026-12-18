import type { DestinationPolicy } from '../net/destination-policy.js';
import { createSafeFetch } from '../net/safe-fetch.js';
import type { OwnerScope } from '../store/owner-scope.js';
import type { SqlDatabase } from '../store/sql.js';
import type { CredentialVault } from './credential-vault.js';
import {
  clientMetadataDocument,
  createOAuthClient,
  createPkcePair,
  type GatewayClientIdentity,
  type PreRegisteredClient,
} from './oauth-client.js';
import { createOAuthClientStore } from './oauth-client-store.js';
import { createOAuthDiscovery } from './oauth-discovery.js';
import {
  createOAuthFlowStore,
  type FlowBinding,
  MAX_AUTHORIZATION_CODE_LENGTH,
  normalizeConfirmationCode,
} from './oauth-flow-store.js';
import { type ClientRegistrationKind, isOpaqueValue, type OAuthClient, type OAuthGrant } from './oauth-grant.js';
import {
  MAX_OAUTH_RESPONSE_BYTES,
  OAUTH_TIMEOUT_MS,
  OAuthFlowError,
  safeErrorCode,
  sha256Base64Url,
} from './oauth-http.js';

/**
 * Upstream OAuth for connections: discovery, the PKCE authorization code flow bound to one owner
 * and connection, the callback, refresh and revocation. The gateway is the OAuth client; the
 * caller's own gateway token is never involved and never sent upstream.
 *
 * The callback never exchanges the code. It parks it, the browser confirms on a page naming the
 * connection and issuer, and that page shows a one-time confirmation code the owner must redeem
 * through the authenticated management API. Tokens therefore land only after the owner confirms,
 * even when someone else's browser completed the upstream consent.
 *
 * Dynamically registered and pre-registered clients use a callback path unique to the issuer, and a
 * response arriving on another path is refused (RFC 9700 section 4.4.2, mix-up defence without
 * `iss`). A client ID metadata document fixes its redirect URI, so those clients share the base path.
 */
export const OAUTH_CALLBACK_PATH = '/api/v1/oauth/callback';
export const OAUTH_CLIENT_METADATA_PATH = '/api/v1/oauth/client-metadata.json';
const CLIENT_NAME = 'AgentKit MCP Gateway';

/**
 * Most outbound HTTP requests one authorization start makes: the probe, metadata (each fetch may
 * follow one redirect) and registration. With the two DNS-over-HTTPS lookups each request costs, a
 * start stays at 30 external fetches, inside the 50 a Workers Free invocation allows.
 */
export const MAX_START_REQUESTS = 10;
/** Redirects one metadata fetch follows. */
export const MAX_METADATA_REDIRECTS = 1;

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
  /**
   * The authorization server's issuer, named by the owner of a REST collection (ADR 0044) whose API
   * publishes no protected resource metadata; discovery then reads only the issuer's metadata.
   */
  issuer?: string;
  /** The starter can finish in the browser with a console session (stored in the pending flow). */
  browserFinish?: boolean;
}

export interface StartResult {
  authorizationUrl: string;
  expiresAt: number;
  issuer: string;
  resource: string;
  scope: string | null;
  registration: ClientRegistrationKind;
  /** The callback this flow uses; register it at the server for a pre-registered client. */
  redirectUri: string;
}

/**
 * Decides whether a callback request that matched a live flow may proceed (a per-client rate limit).
 * It runs only once a flow was found, so a request with an unknown state costs one read and no
 * write. False refuses the request and leaves the flow untouched.
 */
export type CallbackAdmission = () => Promise<boolean>;

/** The request was refused by its {@link CallbackAdmission}; the flow was not changed. */
export interface CallbackRefused {
  ok: false;
  refused: true;
}

export type CallbackResult =
  /** The code is parked; render the confirmation page with this browser nonce. */
  | { ok: true; binding: FlowBinding; issuer: string; nonce: string; expiresAt: number; browserFinish: boolean }
  /** `binding` is present once the state was valid, so the failure can be recorded on the connection. */
  | { ok: false; refused?: undefined; error: OAuthFlowError; binding?: FlowBinding }
  | CallbackRefused;

export type ConfirmResult =
  | { ok: true; binding: FlowBinding; confirmationCode: string; expiresAt: number }
  | { ok: false; refused?: undefined; error: OAuthFlowError }
  | CallbackRefused;

export type CompleteResult = { ok: true; grant: OAuthGrant } | { ok: false; error: OAuthFlowError; exchanged: boolean };

function isLoopbackHost(hostname: string): boolean {
  return (
    hostname === 'localhost' || hostname.endsWith('.localhost') || hostname === '127.0.0.1' || hostname === '[::1]'
  );
}

/** The callback path segment for `issuer`: 16 characters of its SHA-256, base64url. */
export async function issuerCallbackKey(issuer: string): Promise<string> {
  return (await sha256Base64Url(issuer)).slice(0, 16);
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
  // Anything carrying a code, token or secret never follows a redirect.
  const tokenFetch = createSafeFetch({ ...base, maxRedirects: 0 });
  const client = createOAuthClient(tokenFetch, now);

  /**
   * Discovery and registration for one start, sharing an allowance of {@link MAX_START_REQUESTS}
   * requests. Metadata may follow {@link MAX_METADATA_REDIRECTS} redirect.
   */
  function startSession() {
    let used = 0;
    let exhausted = false;
    const allowance: typeof fetch = async (input, init) => {
      if (used >= MAX_START_REQUESTS) {
        exhausted = true;
        throw new Error('authorization start request allowance exceeded');
      }
      used += 1;
      return (options.fetch ?? fetch)(input, init);
    };
    return {
      discovery: createOAuthDiscovery(
        createSafeFetch({ ...base, fetch: allowance, maxRedirects: MAX_METADATA_REDIRECTS }),
        options.policy,
      ),
      client: createOAuthClient(createSafeFetch({ ...base, fetch: allowance, maxRedirects: 0 }), now),
      exhausted: () => exhausted,
    };
  }
  const flows = createOAuthFlowStore(options.db, options.vault, now);
  const clients = createOAuthClientStore(options.db, options.vault, now);

  const identity = gatewayClientIdentity(options.publicOrigin);
  const origin = new URL(options.publicOrigin).origin;

  /**
   * A client the server rejects as unknown (`invalid_client`: deleted, or its secret expired) is
   * forgotten, if it is still the stored one, so the next start picks or registers another.
   * `unauthorized_client` (this client may not use the grant type) keeps the client.
   */
  async function forgetRejectedClient(error: unknown, owner: string, issuer: string, rejected: OAuthClient) {
    if (error instanceof OAuthFlowError && error.code === 'invalid_client') {
      await clients.forget(owner, issuer, rejected.id);
    }
  }

  /** Discover, pick or register a client and record the pending flow, within one start's allowance. */
  async function startFlow(
    owner: string,
    connection: { id: string; url: string },
    input: StartInput,
    session: ReturnType<typeof startSession>,
    budget: OwnerScope | undefined,
  ): Promise<StartResult> {
    const found = input.issuer
      ? await session.discovery.discoverIssuer(input.issuer, connection.url)
      : await session.discovery.discover(connection.url);
    const issuer = found.server.issuer;
    const issuerRedirect = `${origin}${OAUTH_CALLBACK_PATH}/${await issuerCallbackKey(issuer)}`;
    const stored = await clients.get(owner, issuer, issuerRedirect);
    const oauthClient = await session.client.resolveClient(
      found.server,
      { ...identity, redirectUri: issuerRedirect },
      {
        ...(input.client ? { preRegistered: input.client } : {}),
        ...(stored ? { stored } : {}),
      },
    );
    const redirectUri = oauthClient.registration === 'metadata_document' ? identity.redirectUri : issuerRedirect;
    // A new registration is kept at once (it already exists at the server). A pre-registered
    // client is kept only once a code exchange proves it works, so a mistyped id is not reused.
    if (oauthClient.registration === 'dynamic' && oauthClient !== stored) {
      await clients.put(owner, issuer, issuerRedirect, oauthClient);
    }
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
    const { state, expiresAt } = await flows.create(
      owner,
      connection.id,
      {
        issuer,
        tokenEndpoint: found.server.tokenEndpoint,
        ...(found.server.revocationEndpoint ? { revocationEndpoint: found.server.revocationEndpoint } : {}),
        issParameterSupported: found.server.issParameterSupported,
        resource: found.resource,
        ...(scope ? { scope } : {}),
        client: oauthClient,
        codeVerifier: pkce.verifier,
        redirectUri,
        ...(input.browserFinish ? { browserFinish: true } : {}),
      },
      budget,
    );
    return {
      authorizationUrl: session.client.authorizationUrl({
        server: found.server,
        client: oauthClient,
        redirectUri,
        state,
        codeChallenge: pkce.challenge,
        resource: found.resource,
        ...(scope ? { scope } : {}),
      }),
      expiresAt,
      issuer,
      resource: found.resource,
      scope: scope ?? null,
      registration: oauthClient.registration,
      redirectUri,
    };
  }

  return {
    identity,

    /**
     * Discover, pick or register a client and record a pending flow; returns the URL to open. The
     * pending-flow limit counts the flows of `budget` (the owner's own by default; for a service
     * principal, every client of its service owner) and is checked before any outbound request (the
     * caller meters the start rate).
     */
    async start(
      owner: string,
      connection: { id: string; url: string },
      input: StartInput = {},
      budget?: OwnerScope,
    ): Promise<StartResult> {
      await flows.assertRoom(owner, budget);
      const session = startSession();
      try {
        return await startFlow(owner, connection, input, session, budget);
      } catch (error) {
        if (!session.exhausted()) throw error;
        throw new OAuthFlowError(
          'discovery_failed',
          `Discovery needed more than ${MAX_START_REQUESTS} requests (metadata candidates and redirects); check the upstream's OAuth metadata`,
        );
      }
    },

    /**
     * Handle the browser's return from the authorization server at `path`. Checks, in order: the
     * state (unexpired, still authorizing), that the response came back on this flow's own callback
     * path, then the RFC 9207 issuer, before the error and code fields are read. A good response has
     * its code parked (not exchanged); a refusal or failed check consumes the flow. `admit` runs
     * once a live flow is found, before anything changes.
     */
    async callback(path: string, params: URLSearchParams, admit?: CallbackAdmission): Promise<CallbackResult> {
      const state = params.get('state') ?? '';
      const unknown = new OAuthFlowError(
        'invalid_state',
        'This authorization response is unknown, expired or was already used; start the authorization again',
      );
      const opened = await flows.find(state);
      if (opened?.stage !== 'authorizing') return { ok: false, error: unknown };
      if (admit && !(await admit())) return { ok: false, refused: true };
      const { owner, connectionId, flow } = opened;
      const binding = { owner, connectionId };
      const fail = async (error: OAuthFlowError): Promise<CallbackResult> => {
        // Consumed whatever happens next, so a failed response can never be retried.
        return (await flows.consume(state)) ? { ok: false, binding, error } : { ok: false, error: unknown };
      };
      if (new URL(flow.redirectUri).pathname !== path) {
        return fail(
          new OAuthFlowError('issuer_mismatch', "The authorization response arrived on another issuer's callback"),
        );
      }
      const iss = params.get('iss');
      if ((iss === null && flow.issParameterSupported) || (iss !== null && iss !== flow.issuer)) {
        // On a mismatch the error fields are not trusted, so they are not even read.
        return fail(new OAuthFlowError('issuer_mismatch', 'The authorization response came from an unexpected issuer'));
      }
      const error = params.get('error');
      if (error !== null) {
        const code = safeErrorCode(error);
        return fail(
          new OAuthFlowError(
            'authorization_denied',
            `The authorization server did not grant access (${code ?? 'unknown error'})`,
          ),
        );
      }
      const code = params.get('code');
      if (!isOpaqueValue(code, MAX_AUTHORIZATION_CODE_LENGTH)) {
        return fail(new OAuthFlowError('token_request_failed', 'The authorization response carried no usable code'));
      }
      const nonce = await flows.park(state, opened, code);
      if (!nonce) return { ok: false, error: unknown };
      return {
        ok: true,
        binding,
        issuer: flow.issuer,
        nonce,
        expiresAt: opened.expiresAt,
        browserFinish: flow.browserFinish === true,
      };
    },

    /**
     * The browser that received the callback confirms it; returns the owner's confirmation code.
     * `admit` runs once a flow waiting for this browser is found, before anything changes.
     */
    async confirm(state: string, nonce: string, admit?: CallbackAdmission): Promise<ConfirmResult> {
      const unknown: ConfirmResult = {
        ok: false,
        error: new OAuthFlowError(
          'invalid_state',
          'This confirmation is unknown, expired or was already used; start the authorization again',
        ),
      };
      if (admit) {
        if (!(await flows.awaitingConfirmation(state, nonce))) return unknown;
        if (!(await admit())) return { ok: false, refused: true };
      }
      const confirmed = await flows.confirm(state, nonce);
      if (!confirmed) return unknown;
      const { code, expiresAt, ...binding } = confirmed;
      return { ok: true, binding, confirmationCode: code, expiresAt };
    },

    /**
     * The owner redeems the confirmation code for their connection: the flow is consumed and its
     * parked code exchanged with the PKCE verifier. `exchanged` tells whether the token endpoint was
     * reached, so a failure there can be recorded on the connection.
     */
    async complete(owner: string, connectionId: string, confirmationCode: string): Promise<CompleteResult> {
      const invalid = new OAuthFlowError(
        'invalid_state',
        'No confirmed authorization matches this code; check the code shown after you approved access, or start again',
      );
      const normalized = normalizeConfirmationCode(confirmationCode);
      const redeemed = normalized ? await flows.redeem(owner, connectionId, normalized) : null;
      if (!redeemed?.flow.code) return { ok: false, error: invalid, exchanged: false };
      const { flow } = redeemed;
      let grant: OAuthGrant;
      try {
        grant = await client.exchangeCode({
          issuer: flow.issuer,
          tokenEndpoint: flow.tokenEndpoint,
          ...(flow.revocationEndpoint ? { revocationEndpoint: flow.revocationEndpoint } : {}),
          client: flow.client,
          code: flow.code as string,
          codeVerifier: flow.codeVerifier,
          redirectUri: flow.redirectUri,
          resource: flow.resource,
          ...(flow.scope ? { scope: flow.scope } : {}),
        });
      } catch (caught) {
        if (!(caught instanceof OAuthFlowError)) throw caught;
        await forgetRejectedClient(caught, owner, flow.issuer, flow.client);
        return { ok: false, error: caught, exchanged: true };
      }
      if (flow.client.registration === 'preregistered') {
        // Remembering the client only saves the owner passing it again on the next start. Failing to
        // store it must not throw away the grant the exchange just issued, so the error is dropped.
        await clients.put(owner, flow.issuer, flow.redirectUri, flow.client).catch(() => undefined);
      }
      return { ok: true, grant };
    },

    async refresh(grant: OAuthGrant, owner: string): Promise<OAuthGrant> {
      try {
        return await client.refresh(grant);
      } catch (error) {
        await forgetRejectedClient(error, owner, grant.issuer, grant.client);
        throw error;
      }
    },

    revoke: (grant: OAuthGrant) => client.revoke(grant),
  };
}

export type OAuthService = ReturnType<typeof createOAuthService>;
