import type { AuthInfo } from '@modelcontextprotocol/server';
import type { Context, Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import * as z from 'zod/v4';
import { type AuditEvent, AuditWriteError } from '../audit/audit.js';
import { SCOPES } from '../auth/scopes.js';
import { type Principal, principalOf } from '../auth/verifier.js';
import type { GatewayConfig } from '../config.js';
import { MAX_BODY_BYTES, readCappedText } from '../modules/gateway/rest-helpers.js';
import type { ManagementChargeDecision } from '../modules/module.js';
import { logFailure } from '../observability/log-line.js';
import { CONSOLE_ASSET_NAME, type ConsoleAssets } from './assets.js';
import {
  CONSOLE_CSRF_HEADER,
  CONSOLE_MAX_TOKEN_LENGTH,
  CONSOLE_PATH,
  CONSOLE_SESSION_MAX_SECONDS,
  type ConsoleSession,
  type ConsoleSessionSealer,
  consoleCookie,
  createConsoleSessionSealer,
  newCsrfToken,
  readConsoleCookie,
  timingSafeEqual,
} from './session.js';

/**
 * Content Security Policy of every console response: scripts, styles, fonts and requests only from
 * this origin, no inline script or style, no eval, no plugins, no framing, no `<base>` rewriting,
 * and forms may post only here. The bundle uses no inline code, so nothing needs a nonce.
 */
export const CONSOLE_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "manifest-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "object-src 'none'",
].join('; ');

/** Headers every console response carries, HTML, asset, session or API answer alike. */
const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'Content-Security-Policy': CONSOLE_CSP,
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
};

const NO_STORE = 'no-store';
/**
 * The shell page: never stored, and never rewritten on the way. `no-transform` keeps an edge such as
 * Cloudflare from injecting its analytics beacon, which the strict CSP would only refuse and report.
 */
const HTML_NO_STORE = 'no-store, no-transform';
const IMMUTABLE = 'public, max-age=31536000, immutable';
/** Largest sign-in body: the token plus JSON framing. */
const MAX_SESSION_BODY_BYTES = 8 * 1024;
const API_PREFIX = `${CONSOLE_PATH}/api/v1`;

/** One change the console replays: its method, its exact `/api/v1` path and, when set, the body fields it may send. */
export interface ConsoleChange {
  method: 'POST' | 'PATCH';
  path: RegExp;
  /**
   * The only top-level body fields the console may send to this route; a body naming any other
   * field is refused before it reaches the API. Unset: the route's own schema is the whole limit.
   */
  fields?: readonly string[];
  /**
   * Replayed only for an artifact of this origin: the proxy first reads the artifact named by the
   * path's first capture group through the API, with the same token, and refuses any other origin.
   */
  artifactOrigin?: 'diagnostics';
}

/**
 * The only changes the console replays: exactly the management routes its pages use. A script
 * running in the page therefore cannot use the rest of the token's management authority through
 * the proxy (deleting connections, replacing credentials, vouching for an upstream, adding policies,
 * deciding approvals, ...). Approval decisions stay on the trusted approval page. Add a route here
 * only together with the page that uses it.
 */
export const CONSOLE_CHANGES: readonly ConsoleChange[] = [
  // Connections: add one (its credential is sealed and never returned), import with preview and
  // apply, enable or disable, test, refresh, quarantine, and the OAuth start, confirmation-code and
  // renewal steps.
  { method: 'POST', path: /^\/api\/v1\/connections$/ },
  { method: 'POST', path: /^\/api\/v1\/connections\/import\/(?:preview|apply)$/ },
  { method: 'PATCH', path: /^\/api\/v1\/connections\/[^/]+$/, fields: ['enabled'] },
  { method: 'POST', path: /^\/api\/v1\/connections\/[^/]+\/(?:test|refresh|quarantine)$/ },
  { method: 'POST', path: /^\/api\/v1\/connections\/[^/]+\/oauth\/(?:start|complete|renew)$/ },
  // Catalog review: enable, disable, quarantine or approve the reviewed fingerprint of a tool, and
  // approve a resource or prompt (which also releases a quarantined one).
  {
    method: 'PATCH',
    path: /^\/api\/v1\/connections\/[^/]+\/tools\/[^/]+$/,
    fields: ['enabled', 'approve', 'fingerprint', 'quarantine'],
  },
  { method: 'POST', path: /^\/api\/v1\/(?:resources|prompts)\/approve$/ },
  // Exposure: the default profile's mode, hybrid limit and pinned tools, guarded by the revision read.
  { method: 'POST', path: /^\/api\/v1\/profiles$/, fields: ['name', 'mode', 'hybridLimit', 'pinned', 'isDefault'] },
  { method: 'PATCH', path: /^\/api\/v1\/profiles\/[^/]+$/, fields: ['mode', 'hybridLimit', 'pinned', 'revision'] },
  // Attention Inbox: acknowledge or resolve an incident, and a rule's settings.
  { method: 'POST', path: /^\/api\/v1\/observability\/incidents\/[^/]+\/(?:acknowledge|resolve)$/ },
  { method: 'PATCH', path: /^\/api\/v1\/observability\/attention\/rules\/[^/]+$/ },
  // Diagnostics: export, share and revoke a share (each needs mcp:manage and observability:read and a
  // person signed in directly), and the short-lived download target of an exported artifact, never
  // of an upload or a pull.
  { method: 'POST', path: /^\/api\/v1\/observability\/exports$/, fields: ['source', 'format', 'filters'] },
  {
    method: 'POST',
    path: /^\/api\/v1\/observability\/shares$/,
    fields: ['source', 'filters', 'recipients', 'expiresInSeconds'],
  },
  { method: 'POST', path: /^\/api\/v1\/observability\/shares\/[^/]+\/revoke$/ },
  { method: 'POST', path: /^\/api\/v1\/artifacts\/([^/]+)\/download$/, artifactOrigin: 'diagnostics' },
];

/** The change the console replays for `method` on `path`, or undefined. */
export function consoleChange(method: string, path: string): ConsoleChange | undefined {
  return CONSOLE_CHANGES.find((change) => change.method === method && change.path.test(path));
}

/** The methods the console accepts on `path`, for an `Allow` header. */
export function consoleAllow(path: string): string {
  const methods = [...new Set(CONSOLE_CHANGES.filter((change) => change.path.test(path)).map((c) => c.method))];
  return methods.length > 0 ? methods.join(', ') : 'GET, HEAD';
}

/**
 * Whether a change body names only `fields`. A body that is not a JSON object is let through to the
 * route, whose own schema refuses it, so the console adds no second parser of what is valid.
 */
export function bodyFieldsAllowed(text: string, fields: readonly string[] | undefined): boolean {
  if (!fields) return true;
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return true;
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return true;
  return Object.keys(body).every((key) => fields.includes(key));
}

const SessionBody = z.object({ token: z.string().min(1) }).strict();

export interface ConsoleRouteDeps {
  config: GatewayConfig;
  /** The built bundle; without it the shell answers 503 while the session and API keep working. */
  assets: ConsoleAssets | undefined;
  /** The gateway's own bearer check (signature, issuer, audience, expiry, owner pin). */
  authenticate: (request: Request) => Promise<AuthInfo | Response>;
  /** Serves a request through the gateway app itself, as if it had arrived over the network. */
  dispatch: (request: Request, c: Context) => Promise<Response>;
  /**
   * Best-effort audit of a refused sign-in of a verified token and of sign-out; never throws. A
   * refusal grants nothing, and sign-out must always work, so neither waits on its record.
   */
  audit: (principal: Principal, event: AuditEvent) => Promise<void>;
  /**
   * Durable audit of a successful sign-in: throws {@link AuditWriteError} when the record cannot be
   * stored, and the console then issues no session.
   */
  recordSignIn: (principal: Principal, event: AuditEvent) => Promise<void>;
  /** Charges a sign-in attempt of a verified token to the person's management rate limit. */
  chargeSignIn: (principal: Principal) => Promise<ManagementChargeDecision>;
  /** Unix seconds; tests pin it. */
  now?: () => number;
}

/** What the browser learns about its session; never the token. */
export interface ConsoleSessionView {
  subject: string;
  clientId: string;
  scopes: string[];
  expiresAt: number;
  csrf: string;
  /**
   * The trusted approval page (`APPROVAL_PAGE_URL`) and this gateway's resource URL. The console
   * links a pending approval to `{approvalPageUrl}/{id}?resource={resourceUrl}`, the same page an
   * `approval_required` answer names; decisions are made there, never in the console.
   */
  approvalPageUrl: string;
  resourceUrl: string;
}

const sessionView = (session: ConsoleSession, config: GatewayConfig): ConsoleSessionView => ({
  subject: session.subject,
  clientId: session.clientId,
  scopes: session.scopes,
  expiresAt: session.expiresAt,
  csrf: session.csrf,
  approvalPageUrl: config.approvalPageUrl,
  resourceUrl: config.resourceUrl,
});

/** The audit principal of a session: the person who signed in, through the console. */
const sessionPrincipal = (session: ConsoleSession): Principal => ({
  subject: session.subject,
  clientId: session.clientId,
  scopes: session.scopes,
  expiresAt: session.expiresAt,
  kind: 'user',
});

/**
 * Origins the console treats as itself: the resource origin and, on loopback, its aliases on the
 * same scheme and port. `ALLOWED_ORIGINS` (browser callers of `/mcp`) are never trusted here.
 */
export function consoleOrigins(resourceUrl: string): string[] {
  const url = new URL(resourceUrl);
  const loopback = ['127.0.0.1', 'localhost', '[::1]'];
  if (!loopback.includes(url.hostname)) return [url.origin];
  const port = url.port ? `:${url.port}` : '';
  return [...new Set([url.origin, ...loopback.map((host) => `${url.protocol}//${host}${port}`)])];
}

/**
 * The web console under `/console`: the static shell and assets, the browser session (sign in with
 * the person's own access token, sign out) and `/console/api/v1/*`, which replays a read, or one of
 * the {@link CONSOLE_CHANGES} with only its allowed body fields, to `/api/v1/*` with the session's sealed token as its bearer. Every
 * check of the management and diagnostics API therefore applies unchanged; the console adds no
 * authority of its own.
 */
export function registerConsoleRoutes(app: Hono, deps: ConsoleRouteDeps): void {
  const { config } = deps;
  const keys = config.dataEncryptionKeys;
  if (!keys) throw new Error('CONSOLE_ENABLED needs DATA_ENCRYPTION_KEYS');
  const sealer: ConsoleSessionSealer = createConsoleSessionSealer(
    { keys, ...(config.dataEncryptionKeyId ? { currentKeyId: config.dataEncryptionKeyId } : {}) },
    config.resourceUrl,
  );
  const origins = consoleOrigins(config.resourceUrl);
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000));

  const secure = (c: Context, cache: string) => {
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) c.header(name, value);
    c.header('Cache-Control', cache);
  };
  const fail = (c: Context, status: ContentfulStatusCode, error: string, message: string) => {
    secure(c, NO_STORE);
    return c.json({ error, message }, status);
  };

  /**
   * Refuses a request another site started: an `Origin` that is not this console's (required on
   * state-changing requests), or a `Sec-Fetch-Site` other than `same-origin`.
   */
  function crossSite(c: Context, requireOrigin: boolean): Response | null {
    const origin = c.req.header('origin');
    if (origin ? !origins.includes(origin) : requireOrigin) {
      return fail(c, 403, 'forbidden_origin', 'Console requests must come from the console page of this gateway');
    }
    const site = c.req.header('sec-fetch-site');
    if (site !== undefined && site !== 'same-origin') {
      return fail(c, 403, 'forbidden_origin', 'Console requests must come from the console page of this gateway');
    }
    return null;
  }

  const mutating = (method: string) => method !== 'GET' && method !== 'HEAD';

  async function currentSession(c: Context): Promise<ConsoleSession | null> {
    const value = readConsoleCookie(c.req.raw, config.resourceUrl);
    return value ? sealer.open(value, now()) : null;
  }

  function checkCsrf(c: Context, session: ConsoleSession): Response | null {
    const presented = c.req.header(CONSOLE_CSRF_HEADER);
    if (presented && timingSafeEqual(presented, session.csrf)) return null;
    return fail(c, 403, 'csrf_failed', `Reload the console: this request needs the ${CONSOLE_CSRF_HEADER} header`);
  }

  // Sign in: the person pastes an access token for this gateway. It is verified exactly like a
  // bearer token, then sealed into the session cookie.
  app.post(`${CONSOLE_PATH}/session`, async (c) => {
    const refused = crossSite(c, true);
    if (refused) return refused;
    if (!(c.req.header('content-type') ?? '').toLowerCase().startsWith('application/json')) {
      return fail(c, 415, 'unsupported_media_type', 'Send the token as application/json');
    }
    const text = await readCappedText(c.req.raw, MAX_SESSION_BODY_BYTES);
    if (text === null) return fail(c, 413, 'payload_too_large', 'The sign-in request is too large');
    let parsed: ReturnType<typeof SessionBody.safeParse>;
    try {
      parsed = SessionBody.safeParse(JSON.parse(text));
    } catch {
      return fail(c, 400, 'invalid_request', 'The sign-in request must be JSON with a token field');
    }
    if (!parsed.success) return fail(c, 400, 'invalid_request', 'The sign-in request must be JSON with a token field');
    const token = parsed.data.token.trim().replace(/^Bearer\s+/i, '');
    if (token.length > CONSOLE_MAX_TOKEN_LENGTH) {
      return fail(c, 400, 'token_too_large', `The console accepts tokens up to ${CONSOLE_MAX_TOKEN_LENGTH} characters`);
    }
    const probe = new Request(config.resourceUrl, { headers: { authorization: `Bearer ${token}` } });
    let auth: AuthInfo | Response;
    try {
      auth = await deps.authenticate(probe);
    } catch {
      auth = new Response(null, { status: 401 });
    }
    if (auth instanceof Response) {
      if (auth.status === 503) {
        c.header('Retry-After', auth.headers.get('retry-after') ?? '5');
        return fail(c, 503, 'temporarily_unavailable', 'Token verification is unavailable; try again shortly');
      }
      return fail(
        c,
        401,
        'invalid_token',
        `The token is not valid for this gateway: it must be an unexpired access token for ${config.resourceUrl}`,
      );
    }
    const principal = principalOf(auth);
    if (!principal) return fail(c, 401, 'invalid_token', 'The token names no principal');
    // Every attempt with a verified token costs one management change, refused or not, so a valid
    // token cannot grow the audit log without bound by signing in over and over.
    let charge: ManagementChargeDecision;
    try {
      charge = await deps.chargeSignIn(principal);
    } catch (error) {
      logFailure('console', 'rate_limit_failed', error);
      c.header('Retry-After', '5');
      return fail(c, 503, 'temporarily_unavailable', 'The sign-in cannot be checked right now; try again shortly');
    }
    if (!charge.ok) {
      secure(c, NO_STORE);
      c.header('Retry-After', String(charge.retryAfter));
      return c.json({ error: 'rate_limited', message: charge.message, retryAfter: charge.retryAfter }, 429);
    }
    const refuse = async (error: string, message: string) => {
      await deps.audit(principal, {
        action: 'console.session.create',
        outcome: 'denied',
        detail: { reason: error },
      });
      return fail(c, 403, error, message);
    };
    // Browser and agent authority stay apart: only a person signed in directly gets a session, and
    // never with a token that can invoke tools.
    if (principal.kind !== 'user') {
      return refuse(
        'principal_not_allowed',
        'Sign in with a token issued to you directly; service, delegated and enterprise tokens cannot open a console session',
      );
    }
    if (principal.scopes.includes(SCOPES.mcpInvoke)) {
      return refuse(
        'separation_of_duties',
        `Use a token without ${SCOPES.mcpInvoke}: the console is a management client, not an agent`,
      );
    }
    if (!principal.scopes.includes(SCOPES.mcpManage) && !principal.scopes.includes(SCOPES.observabilityRead)) {
      return refuse(
        'insufficient_scope',
        `The console needs a token with ${SCOPES.mcpManage}, ${SCOPES.observabilityRead} or both`,
      );
    }
    const issuedAt = now();
    const session: ConsoleSession = {
      token,
      csrf: newCsrfToken(),
      subject: principal.subject,
      clientId: principal.clientId,
      scopes: principal.scopes,
      expiresAt: Math.min(principal.expiresAt, issuedAt + CONSOLE_SESSION_MAX_SECONDS),
      issuedAt,
    };
    if (session.expiresAt <= issuedAt) return fail(c, 401, 'invalid_token', 'The token has expired');
    const sealed = await sealer.seal(session);
    // The session is the grant: it is issued only once its audit record is stored.
    try {
      await deps.recordSignIn(principal, {
        action: 'console.session.create',
        outcome: 'success',
        detail: { expiresAt: session.expiresAt },
      });
    } catch (error) {
      if (!(error instanceof AuditWriteError)) throw error;
      return fail(
        c,
        503,
        'audit_unavailable',
        'The sign-in could not be recorded in the audit log, so no session was opened; try again later',
      );
    }
    secure(c, NO_STORE);
    c.header('Set-Cookie', consoleCookie(config.resourceUrl, sealed, session.expiresAt - issuedAt));
    return c.json({ session: sessionView(session, config) }, 201);
  });

  app.get(`${CONSOLE_PATH}/session`, async (c) => {
    const refused = crossSite(c, false);
    if (refused) return refused;
    const session = await currentSession(c);
    if (!session) {
      if (readConsoleCookie(c.req.raw, config.resourceUrl))
        c.header('Set-Cookie', consoleCookie(config.resourceUrl, null));
      return fail(c, 401, 'no_session', 'Sign in to the console');
    }
    secure(c, NO_STORE);
    return c.json({ session: sessionView(session, config) });
  });

  // Sign out clears the cookie. A session cannot be revoked server-side before it expires (nothing
  // is stored); the cookie is gone from this browser, and the token's own expiry bounds a copy.
  // Its audit record is best effort: signing out must always work, so the cookie is cleared even
  // when the record cannot be stored.
  app.delete(`${CONSOLE_PATH}/session`, async (c) => {
    const refused = crossSite(c, true);
    if (refused) return refused;
    const session = await currentSession(c);
    if (session) {
      const csrf = checkCsrf(c, session);
      if (csrf) return csrf;
      await deps.audit(sessionPrincipal(session), { action: 'console.session.end', outcome: 'success' });
    }
    secure(c, NO_STORE);
    c.header('Set-Cookie', consoleCookie(config.resourceUrl, null));
    return c.body(null, 204);
  });

  app.all(`${API_PREFIX}/*`, async (c) => {
    const method = c.req.method;
    const refused = crossSite(c, mutating(method));
    if (refused) return refused;
    const session = await currentSession(c);
    if (!session) {
      if (readConsoleCookie(c.req.raw, config.resourceUrl))
        c.header('Set-Cookie', consoleCookie(config.resourceUrl, null));
      return fail(c, 401, 'no_session', 'Your console session ended; sign in again');
    }
    if (mutating(method)) {
      const csrf = checkCsrf(c, session);
      if (csrf) return csrf;
    }
    const incoming = new URL(c.req.url);
    const target = new URL(
      `/api/v1${incoming.pathname.slice(API_PREFIX.length)}${incoming.search}`,
      config.resourceUrl,
    );
    // The URL parser already resolved dot segments; anything outside /api/v1/ is refused anyway.
    if (!target.pathname.startsWith('/api/v1/') || /%2e/i.test(incoming.pathname)) {
      return fail(c, 404, 'not_found', 'No such route');
    }
    const change = mutating(method) ? consoleChange(method, target.pathname) : undefined;
    if (mutating(method) && !change) {
      c.header('Allow', consoleAllow(target.pathname));
      return fail(
        c,
        405,
        'method_not_allowed',
        'The console does not make this change; make it through the management API or the ak CLI',
      );
    }
    const headers = new Headers({ authorization: `Bearer ${session.token}`, accept: 'application/json' });
    const contentType = c.req.header('content-type');
    let body: string | undefined;
    if (change) {
      if (contentType) headers.set('content-type', contentType);
      const text = await readCappedText(c.req.raw, MAX_BODY_BYTES);
      if (text === null) return fail(c, 413, 'payload_too_large', `Request body exceeds ${MAX_BODY_BYTES} bytes`);
      if (!bodyFieldsAllowed(text, change.fields)) {
        return fail(
          c,
          403,
          'field_not_allowed',
          `The console may send only ${change.fields?.join(', ')} to this route; make other changes through the management API`,
        );
      }
      body = text;
    }
    const upstream =
      (change?.artifactOrigin ? await artifactOriginRefusal(c, change, target, headers) : null) ??
      (await deps.dispatch(new Request(target, { method, headers, ...(body !== undefined ? { body } : {}) }), c));
    const answer = new Headers(upstream.headers);
    answer.delete('set-cookie');
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) answer.set(name, value);
    answer.set('Cache-Control', NO_STORE);
    // A token that stopped verifying (expired, retired key, owner pin) ends the browser session too.
    if (upstream.status === 401) answer.append('Set-Cookie', consoleCookie(config.resourceUrl, null));
    return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers: answer });
  });

  /**
   * The answer that stops a change limited to one artifact origin, or null to replay it: the API's
   * own answer when the artifact cannot be read (not found, not allowed), or 403 when it is of
   * another origin. The read goes through the API with the session's token, so it applies the same
   * owner and scope checks as the change.
   */
  async function artifactOriginRefusal(
    c: Context,
    change: ConsoleChange,
    target: URL,
    headers: Headers,
  ): Promise<Response | null> {
    const id = change.path.exec(target.pathname)?.[1];
    if (!id) return Response.json({ error: 'not_found', message: 'No such route' }, { status: 404 });
    const read = await deps.dispatch(
      new Request(new URL(`/api/v1/artifacts/${id}`, config.resourceUrl), {
        method: 'GET',
        headers: new Headers({ authorization: headers.get('authorization') ?? '', accept: 'application/json' }),
      }),
      c,
    );
    if (read.status !== 200) return read;
    let origin: unknown;
    try {
      origin = ((await read.json()) as { artifact?: { origin?: unknown } }).artifact?.origin;
    } catch {
      origin = undefined;
    }
    if (origin === change.artifactOrigin) return null;
    return Response.json(
      {
        error: 'artifact_not_allowed',
        message:
          'The console downloads only diagnostics exports; fetch other artifacts through the management API or the ak CLI',
      },
      { status: 403 },
    );
  }

  app.get(`${CONSOLE_PATH}/assets/:name`, (c) => {
    const name = c.req.param('name');
    const file = CONSOLE_ASSET_NAME.test(name) ? deps.assets?.files[name] : undefined;
    if (!file || !Object.hasOwn(deps.assets?.files ?? {}, name)) {
      secure(c, NO_STORE);
      return c.text('Not found', 404);
    }
    secure(c, IMMUTABLE);
    c.header('Content-Type', file.contentType);
    return c.body(file.body);
  });

  const shell = (c: Context) => {
    if (!deps.assets) {
      secure(c, NO_STORE);
      return c.text(
        'The console bundle is not part of this build. Build it with `pnpm --filter @agentkit-mcp/console build` and rebuild the gateway.',
        503,
      );
    }
    secure(c, HTML_NO_STORE);
    c.header('Content-Type', 'text/html; charset=utf-8');
    return c.body(deps.assets.index);
  };
  app.get(CONSOLE_PATH, shell);
  app.get(`${CONSOLE_PATH}/*`, (c) => {
    const path = new URL(c.req.url).pathname;
    // API and session paths never fall back to the shell, so a typo there is a clear 404.
    if (path.startsWith(`${CONSOLE_PATH}/api/`) || path.startsWith(`${CONSOLE_PATH}/assets/`)) {
      return fail(c, 404, 'not_found', 'No such route');
    }
    return shell(c);
  });
}
