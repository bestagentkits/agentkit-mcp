import type { Context, Hono } from 'hono';
import type { AuditEvent, AuditSink } from '../audit/audit.js';
import { SCOPES } from '../auth/scopes.js';
import { type GatewayConfig, isLoopback } from '../config.js';
import { timingSafeEqual } from '../console/session.js';
import { createRateLimiter } from '../modules/gateway/rate-limit.js';
import { BodyTooLargeError, readBoundedText } from '../net/bounded-body.js';
import { rateLimitNetwork } from '../net/ip.js';
import { logFailure } from '../observability/log-line.js';
import type { SqlDatabase } from '../store/sql.js';
import { randomToken, sha256Base64Url } from '../upstream/oauth-http.js';
import {
  mayUse,
  PROVIDER_IDS,
  PROVIDER_NAMES,
  type ProviderId,
  SIGNIN_APPROVALS_CLIENT_ID,
  SIGNIN_CONSOLE_CLIENT_ID,
  SIGNIN_METADATA_PATH,
  SIGNIN_PATH,
  type SigninConfig,
} from './config.js';
import { approvalPage, chooserPage, consentPage, messagePage, pageResponse } from './pages.js';
import { type Identity, pkceChallenge, providerAuthorizeUrl, providerIdentity } from './providers.js';
import { type ClientRow, createSigninStore, type GrantRow } from './store.js';
import { ACCESS_PREFIX, REFRESH_PREFIX } from './tokens.js';

/**
 * The community sign-in authorization server (ADR 0080): OAuth 2.1 authorization code with PKCE for
 * public clients, dynamic client registration (RFC 7591) for MCP hosts, rotating refresh tokens,
 * revocation (RFC 7009) and the `iss` response parameter (RFC 9207). People prove who they are at
 * GitHub or Google, and must be listed in `SIGNIN_ALLOWED_USERS`.
 */

export const ACCESS_TTL_MS = 60 * 60 * 1000;
export const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const STEP_TTL_MS = 10 * 60 * 1000;
const CODE_TTL_MS = 60 * 1000;
const MAX_BODY_BYTES = 8 * 1024;
const MAX_URL_LENGTH = 2048;
const BROWSER_COOKIE = 'akmcp_signin';
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;

/** The same resource however it was written, for example with or without a root slash. */
function sameResource(sent: string, resource: string): boolean {
  try {
    return new URL(sent).href === new URL(resource).href;
  } catch {
    return false;
  }
}

/**
 * Scopes no registered client can obtain: managing the gateway and reading diagnostics stay with the
 * console, so an agent can never loosen its own controls.
 */
const RESERVED_SCOPE =
  /^(?:mcp:manage|ssh:manage|ssh:approve|observability:|swarm:|subscriptions:|account:|contributor:|build-with-ak:|api-vault:)/;

export interface SigninServerDeps {
  config: GatewayConfig;
  db: SqlDatabase;
  audit: AuditSink;
  /** Resolves once the schema is ready; false when storage cannot be used. */
  ready: () => Promise<boolean>;
  /** Scopes this build advertises. */
  scopes: () => readonly string[];
  /** The console's own scope request, the most its reserved client can get. */
  consoleScopes: readonly string[];
  /** Replays a request through this app. */
  dispatch: (request: Request, c: Context) => Promise<Response>;
  clientAddress: (request: Request) => string | undefined;
  /** Requests to GitHub and Google (tests replace it). */
  fetch?: typeof fetch;
}

class Refused extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409 | 413 | 429 | 503,
    readonly code: string,
    message: string,
    readonly detail?: string,
  ) {
    super(message);
  }
}

/** Whether a dynamically registered redirect URI is one an OAuth client may use. */
export function allowedRedirectUri(value: string, gatewayOrigin: string): boolean {
  if (value.length > 512 || /[\s\p{Cc}]/u.test(value)) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.hash || url.username || url.password || url.origin === gatewayOrigin) return false;
  if (url.protocol === 'https:') return true;
  if (url.protocol === 'http:') return isLoopback(url.hostname);
  return !['javascript:', 'data:', 'file:', 'vbscript:', 'blob:', 'about:', 'ws:', 'wss:', 'ftp:'].includes(
    url.protocol,
  );
}

/** Exact match, except that a loopback redirect may use any port (RFC 8252 section 7.3). */
export function redirectMatches(registered: string, requested: string): boolean {
  if (registered === requested) return true;
  try {
    const a = new URL(registered);
    const b = new URL(requested);
    if (a.protocol !== 'http:' || !isLoopback(a.hostname)) return false;
    a.port = '';
    b.port = '';
    return a.href === b.href;
  } catch {
    return false;
  }
}

export function signinMetadata(config: GatewayConfig, signin: SigninConfig, scopes: readonly string[]) {
  const issuer = signin.issuer;
  return {
    issuer,
    authorization_endpoint: `${issuer}/authorize`,
    token_endpoint: `${issuer}/token`,
    registration_endpoint: `${issuer}/register`,
    revocation_endpoint: `${issuer}/revoke`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    revocation_endpoint_auth_methods_supported: ['none'],
    scopes_supported: scopes.filter((scope) => !RESERVED_SCOPE.test(scope)),
    authorization_response_iss_parameter_supported: true,
    protected_resources: [config.resourceUrl],
  };
}

export function registerSigninRoutes(app: Hono, signin: SigninConfig, deps: SigninServerDeps): void {
  const { config } = deps;
  const origin = new URL(config.resourceUrl).origin;
  const secureCookie = origin.startsWith('https:');
  const store = createSigninStore(deps.db);
  const limiter = createRateLimiter(deps.db, { now: Date.now });
  const fetcher: typeof fetch = deps.fetch ?? ((input, init) => fetch(input, init));
  const providers = PROVIDER_IDS.filter((id) => signin.providers[id]);
  const redirectUriOf = (provider: ProviderId) => `${signin.issuer}/callback/${provider}`;

  const builtInClient = (id: string): ClientRow | null =>
    id === SIGNIN_CONSOLE_CLIENT_ID && config.consoleEnabled
      ? { id, name: 'Web console', redirectUris: [`${origin}/console/callback`] }
      : null;
  const findClient = async (id: string) => builtInClient(id) ?? (await store.client(id));

  async function audit(owner: string, clientId: string, event: AuditEvent): Promise<void> {
    await deps.audit.record({ subject: owner, clientId, scopes: [], expiresAt: 0, kind: 'user' }, event);
  }

  const cors = { 'Access-Control-Allow-Origin': '*' };
  const json = (body: unknown, status = 200) =>
    Response.json(body, { status, headers: { ...cors, 'Cache-Control': 'no-store' } });

  /** Storage and the per-network rate limit, before any route touches state. */
  /** Returns the request body of the form endpoints, which is read once, here. */
  async function admit(c: Context, path: string): Promise<string> {
    if (!(await deps.ready()))
      throw new Refused(503, 'temporarily_unavailable', 'Sign-in is unavailable; retry shortly');
    const network = rateLimitNetwork(deps.clientAddress(c.req.raw) ?? '') ?? 'unknown';
    const bucket = /\/(token|revoke)$/.test(path)
      ? 'signin_token'
      : path.endsWith('/register')
        ? 'signin_register'
        : 'signin';
    // Never clone the body: cancelling one half of a teed stream does not settle.
    const body = c.req.method === 'POST' ? await readBoundedText(new Response(c.req.raw.body), MAX_BODY_BYTES) : '';
    // Behind a proxy every caller has one address, so a registered client's tokens count apart. An
    // unknown client id shares the address's budget, so inventing ids buys nothing.
    const clientId = bucket === 'signin_token' ? (new URLSearchParams(body).get('client_id') ?? '') : '';
    const client = clientId && (await findClient(clientId)) ? clientId : '';
    const decision = await limiter.checkAndConsume(
      `${bucket}:${await sha256Base64Url(`${network} ${client}`)}`,
      bucket,
    );
    if (!decision.ok) throw new Refused(429, 'invalid_request', 'Too many sign-in requests; try again in a minute');
    return body;
  }

  /** One route, answering refusals as a page or as an OAuth error. */
  function route(
    method: 'get' | 'post',
    path: string,
    kind: 'page' | 'json',
    handle: (c: Context, body: string) => Promise<Response>,
  ) {
    app[method](path, async (c) => {
      try {
        return await handle(c, await admit(c, path));
      } catch (error) {
        const refused =
          error instanceof Refused
            ? error
            : error instanceof BodyTooLargeError
              ? new Refused(413, 'invalid_request', 'The request is too large')
              : null;
        if (!refused) logFailure('signin', 'request_failed', error);
        const failure = refused ?? new Refused(503, 'temporarily_unavailable', 'Sign-in failed; try again shortly');
        return kind === 'json'
          ? json({ error: failure.code, error_description: failure.message }, failure.status)
          : pageResponse(messagePage('Sign-in stopped', failure.message, failure.detail), failure.status);
      }
    });
  }

  function form(c: Context, body: string): URLSearchParams {
    if (!(c.req.header('content-type') ?? '').toLowerCase().startsWith('application/x-www-form-urlencoded')) {
      throw new Refused(400, 'invalid_request', 'Send the request as a form');
    }
    return new URLSearchParams(body);
  }

  const browserOf = (c: Context) =>
    (c.req.header('cookie') ?? '')
      .split(';')
      .map((part) => part.trim())
      .find((part) => part.startsWith(`${BROWSER_COOKIE}=`))
      ?.slice(BROWSER_COOKIE.length + 1) ?? '';

  /** Starts a browser flow: the pending request is bound to this browser by a cookie. */
  async function startFlow(c: Context, data: Record<string, string>, purpose: string): Promise<Response> {
    const existing = browserOf(c);
    const browser = /^[A-Za-z0-9_-]{43}$/.test(existing) ? existing : randomToken(32);
    await store.purge();
    const flow = await store.issue('flow', STEP_TTL_MS, { ...data, browser: await sha256Base64Url(browser) });
    const response = pageResponse(chooserPage(flow, providers, purpose));
    response.headers.set(
      'Set-Cookie',
      `${BROWSER_COOKIE}=${browser}; Path=${SIGNIN_PATH}; HttpOnly; SameSite=Lax; Max-Age=3600${secureCookie ? '; Secure' : ''}`,
    );
    return response;
  }

  async function sameBrowser(c: Context, expected: string | undefined): Promise<void> {
    const actual = await sha256Base64Url(browserOf(c));
    if (!expected || !timingSafeEqual(actual, expected)) {
      throw new Refused(400, 'invalid_request', 'This sign-in was started in another browser; start again');
    }
  }

  /** Form posts from these pages only. */
  function sameOrigin(c: Context): void {
    const sent = c.req.header('origin');
    const site = c.req.header('sec-fetch-site');
    if ((sent && sent !== origin && sent !== 'null') || (site && site !== 'same-origin')) {
      throw new Refused(403, 'invalid_request', 'This form was not sent from the sign-in page');
    }
  }

  const clientRedirect = (redirectUri: string, params: Record<string, string>) => {
    const url = new URL(redirectUri);
    for (const [name, value] of Object.entries({ ...params, iss: signin.issuer })) {
      if (value) url.searchParams.set(name, value);
    }
    return new Response(null, { status: 303, headers: { Location: url.href, 'Cache-Control': 'no-store' } });
  };

  async function issueCode(identity: Identity, request: Record<string, string>): Promise<Response> {
    const scopes = (request.scope ?? '').split(' ').filter(Boolean);
    const grantId = await store.createGrant({
      owner: identity.subject,
      email: identity.email,
      label: identity.label,
      clientId: request.client_id!,
      scopes,
    });
    const code = await store.issue(
      'code',
      CODE_TTL_MS,
      { client_id: request.client_id!, redirect_uri: request.redirect_uri!, challenge: request.code_challenge! },
      grantId,
    );
    await store.touchClient(request.client_id!);
    await audit(identity.subject, request.client_id!, {
      action: 'signin.grant',
      outcome: 'success',
      target: grantId,
      detail: { scopes: scopes.join(' ') },
    });
    return clientRedirect(request.redirect_uri!, { code, state: request.state ?? '' });
  }

  async function issueTokens(grant: GrantRow): Promise<Response> {
    await store.purge();
    const access = await store.issue('access', ACCESS_TTL_MS, {}, grant.id, ACCESS_PREFIX);
    const refresh = await store.issue('refresh', REFRESH_TTL_MS, {}, grant.id, REFRESH_PREFIX);
    return json({
      access_token: access,
      token_type: 'Bearer',
      expires_in: ACCESS_TTL_MS / 1000,
      refresh_token: refresh,
      scope: grant.scopes.join(' '),
    });
  }

  app.get(SIGNIN_METADATA_PATH, (c) => {
    c.header('Access-Control-Allow-Origin', '*');
    c.header('Cache-Control', 'public, max-age=300');
    return c.json(signinMetadata(config, signin, deps.scopes()));
  });

  for (const path of ['register', 'token', 'revoke']) {
    app.options(`${SIGNIN_PATH}/${path}`, () => {
      return new Response(null, {
        status: 204,
        headers: {
          ...cors,
          'Access-Control-Allow-Methods': 'POST, OPTIONS',
          'Access-Control-Allow-Headers': 'content-type, mcp-protocol-version',
          'Access-Control-Max-Age': '600',
        },
      });
    });
  }

  route('post', `${SIGNIN_PATH}/register`, 'json', async (_c, raw) => {
    let body: { redirect_uris?: unknown; client_name?: unknown };
    try {
      body = JSON.parse(raw) as typeof body;
    } catch (error) {
      throw new Refused(400, 'invalid_client_metadata', 'Send the client metadata as JSON');
    }
    const uris = body?.redirect_uris;
    if (
      !Array.isArray(uris) ||
      uris.length === 0 ||
      uris.length > 10 ||
      !uris.every((uri) => typeof uri === 'string' && allowedRedirectUri(uri, origin))
    ) {
      throw new Refused(400, 'invalid_redirect_uri', 'redirect_uris must be https, loopback http or app scheme URIs');
    }
    const name =
      (typeof body.client_name === 'string' ? body.client_name.replace(/[\p{Cc}\p{Cf}]/gu, '').trim() : '').slice(
        0,
        80,
      ) || 'An MCP client';
    const id = await store.registerClient(name, uris as string[]);
    if (!id) throw new Refused(503, 'temporarily_unavailable', 'Too many registered clients; try again later');
    return json(
      {
        client_id: id,
        client_name: name,
        redirect_uris: uris,
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      },
      201,
    );
  });

  route('get', `${SIGNIN_PATH}/authorize`, 'page', async (c) => {
    if (c.req.url.length > MAX_URL_LENGTH * 2) throw new Refused(400, 'invalid_request', 'The request is too long');
    const query = (name: string) => c.req.query(name) ?? '';
    const client = await findClient(query('client_id'));
    const redirectUri = query('redirect_uri');
    // Nothing is sent back to a redirect URI until both it and the client are known.
    // The console skips consent, so its redirect is exact; registered apps may vary a loopback port.
    const matches = (uri: string) =>
      client?.id === SIGNIN_CONSOLE_CLIENT_ID ? uri === redirectUri : redirectMatches(uri, redirectUri);
    if (!client || !client.redirectUris.some(matches)) {
      throw new Refused(400, 'invalid_request', 'This app is not registered here; remove it and add the server again');
    }
    const state = query('state');
    // Refusals stay on this page: nobody is sent to an address before a person has signed in.
    const invalid = (code: string, message: string) => new Refused(400, code, message);
    if (state.length > MAX_URL_LENGTH) throw invalid('invalid_request', 'The request is too long');
    if (query('response_type') !== 'code') {
      throw invalid('unsupported_response_type', 'This app asked for a sign-in type that is not supported');
    }
    if (query('code_challenge_method') !== 'S256' || !CHALLENGE.test(query('code_challenge'))) {
      throw invalid('invalid_request', 'This app did not protect its sign-in (PKCE S256 is required)');
    }
    if (query('resource') && !sameResource(query('resource'), config.resourceUrl)) {
      throw invalid('invalid_target', 'This app asked to sign in for another server');
    }
    const grantable =
      client.id === SIGNIN_CONSOLE_CLIENT_ID
        ? deps.consoleScopes.filter((scope) => deps.scopes().includes(scope))
        : deps.scopes().filter((scope) => !RESERVED_SCOPE.test(scope));
    const requested = query('scope').split(' ').filter(Boolean);
    const scopes = requested.length ? grantable.filter((scope) => requested.includes(scope)) : [...grantable];
    if (scopes.length === 0) throw invalid('invalid_scope', 'This app asked only for permissions it cannot have');
    return startFlow(
      c,
      {
        client_id: client.id,
        redirect_uri: redirectUri,
        state,
        code_challenge: query('code_challenge'),
        scope: scopes.join(' '),
      },
      `to continue to ${client.name}`,
    );
  });

  route('get', `${SIGNIN_PATH}/start/:provider`, 'page', async (c) => {
    const provider = c.req.param('provider') as ProviderId;
    const credentials = providers.includes(provider) ? signin.providers[provider] : undefined;
    const flow = await store.peek('flow', c.req.query('flow') ?? '');
    if (!credentials || !flow) throw new Refused(400, 'invalid_request', 'This sign-in expired; start again');
    await sameBrowser(c, flow.data.browser);
    const verifier = randomToken(32);
    const nonce = randomToken(16);
    const state = await store.issue('state', STEP_TTL_MS, { ...flow.data, provider, verifier, nonce });
    const location = providerAuthorizeUrl(provider, {
      credentials,
      redirectUri: redirectUriOf(provider),
      state,
      nonce,
      codeChallenge: await pkceChallenge(verifier),
    });
    return new Response(null, { status: 303, headers: { Location: location, 'Cache-Control': 'no-store' } });
  });

  route('get', `${SIGNIN_PATH}/callback/:provider`, 'page', async (c) => {
    const provider = c.req.param('provider') as ProviderId;
    const credentials = providers.includes(provider) ? signin.providers[provider] : undefined;
    const pending = await store.take('state', c.req.query('state') ?? '');
    if (!credentials || !pending || pending.data.provider !== provider) {
      throw new Refused(400, 'invalid_request', 'This sign-in expired; start again');
    }
    const request = pending.data;
    await sameBrowser(c, request.browser);
    const code = c.req.query('code') ?? '';
    // The person cancelled at the provider: tell the waiting app, which was checked at the start.
    if (c.req.query('error') && request.redirect_uri) {
      return clientRedirect(request.redirect_uri, { error: 'access_denied', state: request.state ?? '' });
    }
    if (!code || code.length > 512) {
      throw new Refused(400, 'access_denied', `${PROVIDER_NAMES[provider]} did not complete the sign-in`);
    }
    let identity: Identity;
    try {
      identity = await providerIdentity(
        provider,
        {
          credentials,
          redirectUri: redirectUriOf(provider),
          state: '',
          nonce: request.nonce!,
          codeChallenge: '',
          code,
          verifier: request.verifier!,
        },
        fetcher,
        Date.now(),
      );
    } catch (error) {
      logFailure('signin', 'provider_failed', error);
      throw new Refused(
        503,
        'temporarily_unavailable',
        `${PROVIDER_NAMES[provider]} could not confirm your account; try again`,
      );
    }
    if (
      !mayUse(signin, identity.subject, identity.email) ||
      (config.ownerSubject !== undefined && config.ownerSubject !== identity.subject)
    ) {
      await audit(identity.subject, request.client_id!, { action: 'signin.grant', outcome: 'denied' });
      throw new Refused(
        403,
        'access_denied',
        'This account is not on the list for this gateway. Ask its operator to add one of these to SIGNIN_ALLOWED_USERS:',
        [identity.subject, identity.email].filter(Boolean).join(' or '),
      );
    }
    if (request.client_id === SIGNIN_APPROVALS_CLIENT_ID) return showApproval(c, identity, request.approval!);
    // The console is this gateway's own page, asked for by the person in this browser.
    if (request.client_id === SIGNIN_CONSOLE_CLIENT_ID) return issueCode(identity, request);
    const client = await findClient(request.client_id!);
    if (!client) throw new Refused(400, 'invalid_request', 'This app is no longer registered; start again');
    const ticket = await store.issue('consent', STEP_TTL_MS, {
      ...request,
      subject: identity.subject,
      email: identity.email ?? '',
      label: identity.label,
    });
    return pageResponse(
      consentPage({
        ticket,
        client: client.name,
        redirectUri: request.redirect_uri!,
        account: identity.label,
        scopes: request.scope!.split(' '),
      }),
    );
  });

  route('post', `${SIGNIN_PATH}/consent`, 'page', async (c, raw) => {
    sameOrigin(c);
    const body = form(c, raw);
    const consent = await store.take('consent', body.get('ticket') ?? '');
    if (!consent) throw new Refused(400, 'invalid_request', 'This sign-in expired; start again');
    await sameBrowser(c, consent.data.browser);
    const request = consent.data;
    if (body.get('decision') !== 'allow') {
      await audit(request.subject!, request.client_id!, { action: 'signin.grant', outcome: 'denied' });
      return clientRedirect(request.redirect_uri!, { error: 'access_denied', state: request.state ?? '' });
    }
    return issueCode({ subject: request.subject!, email: request.email || null, label: request.label! }, request);
  });

  route('post', `${SIGNIN_PATH}/token`, 'json', async (c, raw) => {
    const body = form(c, raw);
    const grantType = body.get('grant_type');
    const clientId = body.get('client_id') ?? '';
    const invalid = () => new Refused(400, 'invalid_grant', 'The code or refresh token is invalid, used or expired');
    if (body.get('resource') && !sameResource(body.get('resource')!, config.resourceUrl)) {
      throw new Refused(400, 'invalid_target', 'This server issues tokens for its own resource only');
    }
    if (grantType !== 'authorization_code' && grantType !== 'refresh_token') {
      throw new Refused(400, 'unsupported_grant_type', 'Use authorization_code or refresh_token');
    }
    const secret = body.get(grantType === 'refresh_token' ? 'refresh_token' : 'code') ?? '';
    const taken = await store.take(grantType === 'refresh_token' ? 'refresh' : 'code', secret);
    const grant = taken?.grantId ? await store.grant(taken.grantId) : null;
    if (!taken || !grant || grant.clientId !== clientId || !mayUse(signin, grant.owner, grant.email)) throw invalid();
    if (grantType === 'authorization_code') {
      const verifier = body.get('code_verifier') ?? '';
      if (
        !VERIFIER.test(verifier) ||
        body.get('redirect_uri') !== taken.data.redirect_uri ||
        !timingSafeEqual(await pkceChallenge(verifier), taken.data.challenge!)
      ) {
        throw invalid();
      }
    }
    return issueTokens(grant);
  });

  route('post', `${SIGNIN_PATH}/revoke`, 'json', async (c, raw) => {
    const body = form(c, raw);
    const grant = await store.revokeByToken(body.get('token') ?? '', body.get('client_id') ?? '');
    if (grant)
      await audit(grant.owner, grant.clientId, { action: 'signin.revoke', outcome: 'success', target: grant.id });
    return new Response(null, { status: 200, headers: cors });
  });

  /** Calls the management API as this person, who just proved who they are, with `mcp:manage` only. */
  async function manage(c: Context, grantId: string, path: string, body?: unknown): Promise<Response> {
    const token = await store.issue('access', CODE_TTL_MS, {}, grantId, ACCESS_PREFIX);
    return deps.dispatch(
      new Request(`${origin}${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      c,
    );
  }

  async function showApproval(c: Context, identity: Identity, approvalId: string): Promise<Response> {
    const grantId = await store.createGrant({
      owner: identity.subject,
      email: identity.email,
      label: identity.label,
      clientId: SIGNIN_APPROVALS_CLIENT_ID,
      scopes: [SCOPES.mcpManage],
    });
    const response = await manage(c, grantId, `/api/v1/approvals/${encodeURIComponent(approvalId)}`);
    if (!response.ok) throw new Refused(404, 'invalid_request', 'There is no such call waiting for you');
    const { approval } = (await response.json()) as {
      approval: {
        status: string;
        toolName: string;
        connectionName: string | null;
        tool: { risk: string; current: boolean } | null;
        draftTest?: unknown;
        blocked: string | null;
        arguments: unknown;
        argumentsRedacted: boolean;
      };
    };
    if (approval.status !== 'pending') {
      return pageResponse(messagePage('Nothing to decide', `This call is already ${approval.status}.`));
    }
    const ticket = await store.issue(
      'decide',
      STEP_TTL_MS,
      { approval: approvalId, browser: await sha256Base64Url(browserOf(c)) },
      grantId,
    );
    return pageResponse(
      approvalPage({
        ticket,
        server: approval.connectionName ?? 'a connected server',
        // The name the call really uses, never the server's own title for it.
        tool: approval.toolName,
        notes: [
          ...(approval.tool ? [`Risk: ${approval.tool.risk}`] : []),
          ...(approval.blocked ? [approval.blocked] : []),
          ...(approval.tool && !approval.tool.current && !approval.blocked
            ? ['The tool has changed since this call was asked for.']
            : []),
          ...(approval.draftTest ? ['This is a test request of an API your agent drafted.'] : []),
          ...(approval.argumentsRedacted ? ['Values that look like credentials are hidden below.'] : []),
        ],
        arguments: approval.arguments === null ? null : JSON.stringify(approval.arguments, null, 2),
      }),
    );
  }

  route('get', `${SIGNIN_PATH}/approvals/:id`, 'page', async (c) =>
    startFlow(
      c,
      { client_id: SIGNIN_APPROVALS_CLIENT_ID, approval: c.req.param('id')!.slice(0, 128) },
      'to decide a call that is waiting for you',
    ),
  );

  route('post', `${SIGNIN_PATH}/approvals`, 'page', async (c, raw) => {
    sameOrigin(c);
    const body = form(c, raw);
    const decision = body.get('decision');
    const ticket = await store.take('decide', body.get('ticket') ?? '');
    if (!ticket?.grantId || (decision !== 'approved' && decision !== 'denied')) {
      throw new Refused(400, 'invalid_request', 'This page expired; open the link again');
    }
    await sameBrowser(c, ticket.data.browser);
    const response = await manage(
      c,
      ticket.grantId,
      `/api/v1/approvals/${encodeURIComponent(ticket.data.approval!)}/decision`,
      {
        decision,
      },
    );
    // A conflict says in plain words why nothing happened, such as a workflow that changed meanwhile.
    if (response.status === 409) {
      const { message } = (await response.json()) as { message: string };
      throw new Refused(409, 'invalid_request', message);
    }
    if (!response.ok) throw new Refused(400, 'invalid_request', 'The call could not be decided; it may have expired');
    return pageResponse(
      messagePage(
        decision === 'approved' ? 'Approved' : 'Denied',
        'You can close this page and go back to your agent.',
      ),
    );
  });
}
