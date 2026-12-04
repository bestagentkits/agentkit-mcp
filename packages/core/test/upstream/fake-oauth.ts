import { createMcpHandler, Server } from '@modelcontextprotocol/server';
import { type FakeContent, serveContent } from './fake-upstream.js';

/**
 * An in-process OAuth-protected upstream MCP server and its authorization server, for exercising
 * the gateway's upstream OAuth end to end: RFC 9728 metadata, RFC 8414 metadata, dynamic
 * registration, the authorization code flow with PKCE S256 and resource indicators, refresh with
 * rotation, and RFC 7009 revocation. All tokens are synthetic.
 */
export const OAUTH_UPSTREAM_URL = 'https://oauth-upstream.test/mcp';
export const AS_ISSUER = 'https://auth.upstream.test';
const PRM_URL = 'https://oauth-upstream.test/.well-known/oauth-protected-resource/mcp';

export interface FakeOAuthOptions {
  /** Access token lifetime in seconds. */
  expiresIn?: number;
  /** Advertise client ID metadata documents. */
  cimd?: boolean;
  /** Offer dynamic registration. */
  registration?: boolean;
  /** Advertise a revocation endpoint. */
  revocation?: boolean;
  /** Omit the `resource_metadata` hint from the 401 challenge (forces well-known probing). */
  noChallengeHint?: boolean;
  /** Metadata `issuer` override, to simulate a mix-up. */
  advertisedIssuer?: string;
  /** Omit S256 from code_challenge_methods_supported. */
  noPkce?: boolean;
  /** Replace the challenge's `resource_metadata` URL, to simulate a hostile hint. */
  challengeMetadataUrl?: string;
  /** Do not advertise RFC 9207 `iss` and leave it out of authorization responses. */
  noIss?: boolean;
  /** Dynamic registration returns a confidential client whose secret expires after this many seconds. */
  dcrSecretExpiresIn?: number;
  /** Pad the authorization server metadata past the gateway's response cap. */
  hugeMetadata?: boolean;
  /** The registration endpoint answers with a redirect instead of registering. */
  registrationRedirect?: boolean;
  /** Also advertise and serve resources, templates, prompts and completions. */
  content?: FakeContent;
}

interface CodeGrant {
  clientId: string;
  redirectUri: string;
  challenge: string;
  resource: string;
  scope: string;
}

async function s256(verifier: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  let binary = '';
  for (const byte of digest) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
}

export function createFakeOAuth(clock: { now: number }, options: FakeOAuthOptions = {}) {
  let sequence = 0;
  const codes = new Map<string, CodeGrant>();
  /** Access token -> expiry (Unix ms). */
  const accessTokens = new Map<string, number>();
  const refreshTokens = new Map<string, { clientId: string; resource: string }>();
  const revoked: { token: string; hint: string | null }[] = [];
  const tokenRequests: URLSearchParams[] = [];
  const registrations: unknown[] = [];
  const upstreamAuth: (string | null)[] = [];
  const state: {
    failRefresh: boolean;
    rejectAll: boolean;
    /**
     * Refresh requests are refused with `invalid_client`, as for a deleted client: every client
     * (`true`) or only the client with this id.
     */
    rejectClient: boolean | string;
    /** Refresh requests are refused with `unauthorized_client`: the client may not use the grant type. */
    refuseRefreshGrant?: boolean;
    /** The token endpoint answers with a redirect. */
    tokenRedirect: boolean;
    /** The token endpoint answers with a body past the gateway's response cap. */
    hugeToken: boolean;
    /** Runs when a token request arrives, before it is answered. */
    beforeToken?: () => Promise<void>;
    /** Runs once a token request has been answered (any tokens are issued), before the reply is sent. */
    afterToken?: () => Promise<void>;
  } = { failRefresh: false, rejectAll: false, rejectClient: false, tokenRedirect: false, hugeToken: false };
  /** Every URL requested from either host, in order. */
  const requests: string[] = [];
  const everIssued: string[] = [];

  const mcp = createMcpHandler(
    () => {
      const capabilities = options.content ? { tools: {}, resources: {}, prompts: {}, completions: {} } : { tools: {} };
      const server = new Server({ name: 'oauth-upstream', version: '1.0.0' }, { capabilities });
      if (options.content) serveContent(server, options.content);
      server.setRequestHandler('tools/list', async () => ({
        tools: [
          {
            name: 'whoami',
            description: 'Say who is calling',
            inputSchema: { type: 'object' as const },
            annotations: { readOnlyHint: true },
          },
        ],
      }));
      server.setRequestHandler('tools/call', async () => ({ content: [{ type: 'text', text: 'oauth-user' }] }));
      return server;
    },
    { legacy: 'stateless' },
  );

  function issue(clientId: string, resource: string) {
    sequence += 1;
    const access = `at-${sequence}-${crypto.randomUUID()}`;
    const refresh = `rt-${sequence}-${crypto.randomUUID()}`;
    accessTokens.set(access, clock.now + (options.expiresIn ?? 3600) * 1000);
    refreshTokens.set(refresh, { clientId, resource });
    everIssued.push(access, refresh);
    return { access, refresh };
  }

  async function token(request: Request): Promise<Response> {
    const form = new URLSearchParams(await request.text());
    tokenRequests.push(form);
    await state.beforeToken?.();
    if (state.tokenRedirect) {
      return new Response(null, { status: 307, headers: { location: `${AS_ISSUER}/elsewhere` } });
    }
    if (state.hugeToken) return json({ access_token: 'x', padding: 'p'.repeat(300 * 1024) });
    const clientId = form.get('client_id');
    if (form.get('grant_type') === 'authorization_code') {
      const code = form.get('code') ?? '';
      const grant = codes.get(code);
      codes.delete(code);
      if (
        !grant ||
        grant.clientId !== clientId ||
        grant.redirectUri !== form.get('redirect_uri') ||
        grant.resource !== form.get('resource') ||
        grant.challenge !== (await s256(form.get('code_verifier') ?? ''))
      ) {
        return json({ error: 'invalid_grant', error_description: 'code, verifier or binding mismatch' }, 400);
      }
      const { access, refresh } = issue(grant.clientId, grant.resource);
      return json({
        access_token: access,
        token_type: 'Bearer',
        expires_in: options.expiresIn ?? 3600,
        refresh_token: refresh,
        scope: grant.scope,
      });
    }
    if (form.get('grant_type') === 'refresh_token') {
      if (state.rejectClient === true || state.rejectClient === clientId) {
        return json({ error: 'invalid_client' }, 401);
      }
      if (state.refuseRefreshGrant) return json({ error: 'unauthorized_client' }, 400);
      if (state.failRefresh) return json({ error: 'temporarily_unavailable' }, 503);
      const presented = form.get('refresh_token') ?? '';
      const known = refreshTokens.get(presented);
      if (!known || known.clientId !== clientId || known.resource !== form.get('resource')) {
        return json({ error: 'invalid_grant' }, 400);
      }
      // Rotation: the presented refresh token is spent.
      refreshTokens.delete(presented);
      const { access, refresh } = issue(known.clientId, known.resource);
      return json({
        access_token: access,
        token_type: 'bearer',
        expires_in: options.expiresIn ?? 3600,
        refresh_token: refresh,
      });
    }
    return json({ error: 'unsupported_grant_type' }, 400);
  }

  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    requests.push(url.href);
    if (url.origin === 'https://oauth-upstream.test') {
      if (url.href === PRM_URL) {
        return json({
          resource: OAUTH_UPSTREAM_URL,
          authorization_servers: [AS_ISSUER],
          scopes_supported: ['tools:read'],
        });
      }
      if (url.pathname === '/mcp') {
        const header = request.headers.get('authorization');
        upstreamAuth.push(header);
        const presented = header?.replace(/^Bearer /, '') ?? '';
        const expiry = accessTokens.get(presented);
        if (state.rejectAll || expiry === undefined || expiry <= clock.now) {
          const hint = options.noChallengeHint
            ? ''
            : `resource_metadata="${options.challengeMetadataUrl ?? PRM_URL}", `;
          return new Response('unauthorized', {
            status: 401,
            headers: { 'WWW-Authenticate': `Bearer ${hint}scope="tools:read", error="invalid_token"` },
          });
        }
        return mcp.fetch(request);
      }
      return new Response('not found', { status: 404 });
    }
    if (url.origin === AS_ISSUER) {
      if (url.pathname === '/.well-known/oauth-authorization-server') {
        return json({
          issuer: options.advertisedIssuer ?? AS_ISSUER,
          authorization_endpoint: `${AS_ISSUER}/authorize`,
          token_endpoint: `${AS_ISSUER}/token`,
          ...(options.registration === false ? {} : { registration_endpoint: `${AS_ISSUER}/register` }),
          ...(options.revocation === false ? {} : { revocation_endpoint: `${AS_ISSUER}/revoke` }),
          response_types_supported: ['code'],
          code_challenge_methods_supported: options.noPkce ? ['plain'] : ['S256'],
          scopes_supported: ['tools:read', 'offline_access'],
          token_endpoint_auth_methods_supported: ['none', 'client_secret_basic'],
          authorization_response_iss_parameter_supported: options.noIss !== true,
          client_id_metadata_document_supported: options.cimd === true,
          ...(options.hugeMetadata ? { padding: 'p'.repeat(300 * 1024) } : {}),
        });
      }
      if (url.pathname === '/register' && request.method === 'POST') {
        if (options.registrationRedirect) {
          return new Response(null, { status: 307, headers: { location: `${AS_ISSUER}/elsewhere` } });
        }
        const body = await request.json();
        registrations.push(body);
        const confidential =
          options.dcrSecretExpiresIn === undefined
            ? {}
            : {
                client_secret: `secret-${registrations.length}`,
                client_secret_expires_at: Math.floor(clock.now / 1000) + options.dcrSecretExpiresIn,
                token_endpoint_auth_method: 'client_secret_post',
              };
        return json({ ...(body as object), client_id: `dcr-client-${registrations.length}`, ...confidential }, 201);
      }
      if (url.pathname === '/token' && request.method === 'POST') {
        const answer = await token(request);
        await state.afterToken?.();
        return answer;
      }
      if (url.pathname === '/revoke' && request.method === 'POST') {
        const form = new URLSearchParams(await request.text());
        const presented = form.get('token') ?? '';
        revoked.push({ token: presented, hint: form.get('token_type_hint') });
        accessTokens.delete(presented);
        refreshTokens.delete(presented);
        return new Response(null, { status: 200 });
      }
      return new Response('not found', { status: 404 });
    }
    return new Response('no such host', { status: 404 });
  };

  /**
   * Simulate the user approving the authorization request in a browser: validate it like a real
   * server would and return the redirect (callback) URL with the code, state and `iss`.
   */
  function approve(authorizationUrl: string): string {
    const url = new URL(authorizationUrl);
    const p = url.searchParams;
    if (url.origin !== AS_ISSUER || url.pathname !== '/authorize') throw new Error('wrong authorization endpoint');
    if (p.get('response_type') !== 'code' || p.get('code_challenge_method') !== 'S256')
      throw new Error('not PKCE S256');
    const clientId = p.get('client_id');
    const redirectUri = p.get('redirect_uri');
    const challenge = p.get('code_challenge');
    const resource = p.get('resource');
    if (!clientId || !redirectUri || !challenge || !resource) throw new Error('incomplete authorization request');
    const code = `code-${crypto.randomUUID()}`;
    codes.set(code, { clientId, redirectUri, challenge, resource, scope: p.get('scope') ?? '' });
    const callback = new URL(redirectUri);
    callback.searchParams.set('code', code);
    callback.searchParams.set('state', p.get('state') ?? '');
    if (!options.noIss) callback.searchParams.set('iss', AS_ISSUER);
    return callback.toString();
  }

  /** The callback URL for a user who denied access. */
  function deny(authorizationUrl: string): string {
    const p = new URL(authorizationUrl).searchParams;
    const callback = new URL(p.get('redirect_uri') ?? '');
    callback.searchParams.set('error', 'access_denied');
    callback.searchParams.set('state', p.get('state') ?? '');
    callback.searchParams.set('iss', AS_ISSUER);
    return callback.toString();
  }

  return {
    fetch,
    approve,
    deny,
    state,
    revoked,
    tokenRequests,
    registrations,
    requests,
    upstreamAuth,
    /** Issue an access and refresh token pair directly, as a completed authorization would. */
    issueTokens: (clientId: string, resource = OAUTH_UPSTREAM_URL) => issue(clientId, resource),
    /** Every token value the server ever issued, to prove none leaks. */
    issuedTokens: () => [...everIssued],
    /** Invalidate every refresh token server-side (a revoked consent). */
    revokeAllRefreshTokens: () => refreshTokens.clear(),
    expireAccessTokens: () => {
      for (const key of accessTokens.keys()) accessTokens.set(key, clock.now - 1);
    },
  };
}
