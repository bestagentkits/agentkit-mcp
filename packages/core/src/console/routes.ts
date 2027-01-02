import type { AuthInfo } from '@modelcontextprotocol/server';
import type { Context, Hono } from 'hono';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import * as z from 'zod/v4';
import { IMPORT_LIMITS } from '../apivault/import/types.js';
import { type AuditEvent, AuditWriteError } from '../audit/audit.js';
import { SCOPES } from '../auth/scopes.js';
import { type Principal, principalOf } from '../auth/verifier.js';
import type { GatewayConfig } from '../config.js';
import { MAX_BODY_BYTES, readCappedBytes, readCappedText } from '../modules/gateway/rest-helpers.js';
import type { ManagementChargeDecision } from '../modules/module.js';
import { logFailure } from '../observability/log-line.js';
import { PROVIDER_IDS, PROVIDER_NAMES, SIGNIN_CONSOLE_CLIENT_ID } from '../signin/config.js';
import { builtinSkillFiles } from '../skills/builtin-skills.js';
import { MAX_UPLOAD_ARCHIVE_BYTES } from '../skills/uploaded-skills.js';
import { MAX_DATABASE_DEFINITION_BYTES } from '../upstream/managed-database.js';
import { accountLabel } from './account-label.js';
import { CONSOLE_ASSET_NAME, type ConsoleAssets } from './assets.js';
import {
  type ConsoleAuthorizationClient,
  ConsoleAuthorizationError,
  type ConsoleTokens,
  consoleOAuthScopes,
  createConsoleAuthorizationClient,
  newLoginState,
  pkcePair,
} from './authorization-server.js';
import { registerOAuthFinishRoutes } from './oauth-finish.js';
import { serverCatalog } from './server-catalog.js';
import {
  CONSOLE_CSRF_HEADER,
  CONSOLE_LOGIN_MAX_SECONDS,
  CONSOLE_MAX_TOKEN_LENGTH,
  CONSOLE_PATH,
  CONSOLE_SESSION_MAX_SECONDS,
  type ConsoleSession,
  type ConsoleSessionSealer,
  consoleCookie,
  consoleCookieFits,
  consoleLoginCookie,
  consoleReturnPath,
  createConsoleLoginSealer,
  createConsoleSessionSealer,
  createOAuthFinishSealer,
  newCsrfToken,
  readConsoleCookie,
  readConsoleLoginCookie,
  timingSafeEqual,
} from './session.js';
import { skillCatalog } from './skill-catalog.js';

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
/** An access token this close to expiry (seconds) is renewed before the request uses it. */
export const CONSOLE_REFRESH_MARGIN_SECONDS = 15;
/**
 * How long a refresh's outcome is shared with requests still presenting the old cookie: the page
 * sends several requests at once, and a server that rotates refresh tokens would refuse every
 * repeat of the old one.
 */
const REFRESH_SHARE_MS = 30_000;
/** Refresh outcomes one isolate keeps for sharing; past it the oldest go first. */
const MAX_SHARED_REFRESHES = 1_000;
/**
 * Sign-out markers one isolate keeps. Larger than {@link MAX_SHARED_REFRESHES}, and only expired
 * markers are dropped before the oldest, so a burst of sign-outs does not evict a marker while a
 * shared outcome it guards can still be handed out.
 */
const MAX_REVOKED_REFRESHES = 10_000;
/** Longest `code` and `state` the callback reads. */
const MAX_CALLBACK_PARAM_LENGTH = 2048;

/**
 * The only `signin_error` codes `/console/callback` sends the page back with. They name what went
 * wrong and never carry token material.
 */
export const CONSOLE_SIGNIN_ERRORS = [
  'authorization_denied',
  'authorization_failed',
  'login_expired',
  'state_mismatch',
  'exchange_failed',
  'temporarily_unavailable',
  'invalid_token',
  'principal_not_allowed',
  'separation_of_duties',
  'insufficient_scope',
  'token_too_large',
  'rate_limited',
  'audit_unavailable',
] as const;
export type ConsoleSigninError = (typeof CONSOLE_SIGNIN_ERRORS)[number];

/** One change the console replays: its method, its exact `/api/v1` path and, when set, the body fields it may send. */
export interface ConsoleChange {
  method: 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: RegExp;
  /**
   * The only top-level body fields the console may send to this route; a body naming any other
   * field is refused before it reaches the API. Unset: the route's own schema is the whole limit.
   */
  fields?: readonly string[];
  /** Fields among {@link fields} that the console may only turn off: any value but `false` is refused. */
  offOnly?: readonly string[];
  /**
   * Replayed only for an artifact of this origin: the proxy first reads the artifact named by the
   * path's first capture group through the API, with the same token, and refuses any other origin.
   */
  artifactOrigin?: 'diagnostics';
  /** Use the API Vault import cap only on the four document import routes. */
  importDocument?: true;
  /** A larger body cap than the default, for a route whose own cap is larger. */
  maxBytes?: number;
  /** The body is a zip, forwarded byte for byte; only this content type is accepted. */
  binary?: 'application/zip';
}

/**
 * The only changes the console replays: exactly the management routes its pages use. A script
 * running in the page therefore cannot use the rest of the token's management authority through
 * the proxy (vouching for an upstream, adding policies,
 * deciding tool call approvals, ...). Those decisions stay on the trusted approval page; a Swarm
 * decision is made in the console, because the gateway takes it from the console's sign-in only. Add
 * a route here only together with the page that uses it.
 */
export const CONSOLE_CHANGES: readonly ConsoleChange[] = [
  {
    method: 'PUT',
    path: /^\/api\/v1\/decisions\/provider$/,
    fields: [
      'providers',
      'revision',
      'providerVersion',
      'rerankByDefault',
      'maxCallsPerDay',
      'maxCandidates',
      'timeoutMs',
    ],
  },
  { method: 'DELETE', path: /^\/api\/v1\/decisions\/provider$/, fields: [] },
  { method: 'PATCH', path: /^\/api\/v1\/skills\/kits$/, fields: ['revision', 'enabled', 'kit', 'identity'] },
  {
    method: 'POST',
    path: /^\/api\/v1\/skills\/library$/,
    fields: ['identity', 'version', 'createOnly', 'expectedDigest'],
  },
  { method: 'PATCH', path: /^\/api\/v1\/skills\/library\/[^/]+\/[^/]+$/, fields: ['enabled', 'revision'] },
  {
    method: 'POST',
    path: /^\/api\/v1\/skills\/library\/[^/]+\/[^/]+\/update$/,
    fields: ['version', 'revision', 'expectedDigest'],
  },
  { method: 'POST', path: /^\/api\/v1\/skills\/library\/[^/]+\/[^/]+\/rollback$/, fields: ['revision'] },
  { method: 'DELETE', path: /^\/api\/v1\/skills\/library\/[^/]+\/[^/]+$/, fields: [] },
  // Uploaded skills: add from a zip, enable or disable, remove.
  {
    method: 'POST',
    path: /^\/api\/v1\/skills\/uploads$/,
    binary: 'application/zip',
    maxBytes: MAX_UPLOAD_ARCHIVE_BYTES,
  },
  { method: 'PATCH', path: /^\/api\/v1\/skills\/uploads\/[^/]+$/, fields: ['enabled'] },
  { method: 'DELETE', path: /^\/api\/v1\/skills\/uploads\/[^/]+$/, fields: [] },
  // Memory: delete a fact or a saved skill, and approve the version of a skill that waits.
  { method: 'DELETE', path: /^\/api\/v1\/memory\/(?:facts|skills)\/[^/]+$/, fields: [] },
  { method: 'POST', path: /^\/api\/v1\/memory\/skills\/[^/]+\/approve$/, fields: ['revision'] },
  // Owner-managed sources. No query or generic invocation endpoint on the session.
  { method: 'POST', path: /^\/api\/v1\/databases\/inspect$/, fields: ['source'] },
  {
    method: 'POST',
    path: /^\/api\/v1\/databases$/,
    fields: ['name', 'source', 'objects', 'operations', 'tools', 'tenant', 'tenantField', 'roleOnly'],
    maxBytes: MAX_DATABASE_DEFINITION_BYTES,
  },
  { method: 'POST', path: /^\/api\/v1\/databases\/[^/]+\/operations$/, fields: ['revision', 'operation'] },
  { method: 'POST', path: /^\/api\/v1\/databases\/[^/]+\/rotate$/, fields: ['revision', 'source'] },
  { method: 'POST', path: /^\/api\/v1\/databases\/[^/]+\/access$/, fields: ['revision', 'access'] },
  { method: 'DELETE', path: /^\/api\/v1\/databases\/[^/]+\/saved\/[^/]+$/ },
  // Connections: add one (its credential is sealed and never returned), import with preview and
  // apply, enable or disable, test, refresh, quarantine, and the OAuth start, confirmation-code and
  // renewal steps.
  { method: 'POST', path: /^\/api\/v1\/connections$/ },
  { method: 'POST', path: /^\/api\/v1\/connections\/import\/(?:preview|apply)$/ },
  {
    method: 'PATCH',
    path: /^\/api\/v1\/connections\/[^/]+$/,
    fields: ['enabled', 'credential', 'baseUrl', 'appsFederation'],
    // Turning MCP Apps views on vouches for the server, so only turning them off goes through here.
    offOnly: ['appsFederation'],
  },
  { method: 'DELETE', path: /^\/api\/v1\/connections\/[^/]+$/, fields: [] },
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
  { method: 'POST', path: /^\/api\/v1\/connections\/[^/]+\/tools\/bulk$/, fields: ['enabled', 'tools'] },
  // REST definitions and digest-bound imports.
  { method: 'POST', path: /^\/api\/v1\/connections\/[^/]+\/operations$/, fields: ['operations'] },
  // The one call the console makes: the owner's own Send (ADR 0085).
  {
    method: 'POST',
    path: /^\/api\/v1\/connections\/[^/]+\/operations\/[^/]+\/send$/,
    fields: ['arguments', 'environment'],
  },
  {
    method: 'PUT',
    path: /^\/api\/v1\/connections\/[^/]+\/operations\/[^/]+$/,
    fields: [
      'name',
      'title',
      'description',
      'tags',
      'method',
      'path',
      'parameters',
      'body',
      'risk',
      'headers',
      'query',
      'pagination',
      'response',
      'timeoutMs',
    ],
  },
  { method: 'DELETE', path: /^\/api\/v1\/connections\/[^/]+\/operations\/[^/]+$/, fields: [] },
  {
    method: 'POST',
    path: /^\/api\/v1\/connections\/[^/]+\/environments$/,
    fields: ['name', 'baseUrl', 'variables', 'active', 'invoke', 'credentialQuery'],
  },
  {
    method: 'PATCH',
    path: /^\/api\/v1\/connections\/[^/]+\/environments\/[^/]+$/,
    fields: ['baseUrl', 'variables', 'active', 'invoke', 'credentialQuery'],
  },
  { method: 'DELETE', path: /^\/api\/v1\/connections\/[^/]+\/environments\/[^/]+$/, fields: [] },
  {
    method: 'POST',
    path: /^\/api\/v1\/connections\/[^/]+\/import\/preview$/,
    importDocument: true,
    fields: ['format', 'document', 'openapiUrl', 'environment'],
  },
  {
    method: 'POST',
    path: /^\/api\/v1\/connections\/[^/]+\/import\/apply$/,
    importDocument: true,
    fields: ['format', 'document', 'openapiUrl', 'environment', 'digest', 'include', 'conflicts'],
  },
  {
    method: 'POST',
    path: /^\/api\/v1\/connections\/rest-import\/preview$/,
    importDocument: true,
    fields: ['format', 'document', 'openapiUrl', 'environment'],
  },
  {
    method: 'POST',
    path: /^\/api\/v1\/connections\/rest-import\/apply$/,
    importDocument: true,
    fields: ['format', 'document', 'openapiUrl', 'environment', 'digest', 'include', 'name'],
  },
  // API Vault (API_VAULT_ENABLED): set or empty an environment's own credential (sealed by the
  // route and never returned), and roll a collection back to a version (previewed first with
  // `?dryRun=true`). Operations are approved through the catalog review route above.
  {
    method: 'PUT',
    path: /^\/api\/v1\/connections\/[^/]+\/environments\/[^/]+\/credential$/,
    fields: ['credential', 'baseUrl'],
  },
  { method: 'DELETE', path: /^\/api\/v1\/connections\/[^/]+\/environments\/[^/]+\/credential$/, fields: [] },
  // A credential request an agent made (ADR 0048): the page that answers it seals the credential
  // or sets an AK Vault reference through the routes the gateway already guards, or declines it.
  {
    method: 'POST',
    path: /^\/api\/v1\/api-credential-requests\/[^/]+\/fulfill$/,
    fields: ['credential', 'vaultReference', 'baseUrl'],
  },
  { method: 'POST', path: /^\/api\/v1\/api-credential-requests\/[^/]+\/decline$/, fields: [] },
  {
    method: 'POST',
    path: /^\/api\/v1\/connections\/[^/]+\/versions\/[^/]+\/rollback$/,
    fields: ['expectedVersion'],
  },
  // Permissions (ADR 0051): the one route that can only ask more or deny. Choosing Automatic, an auto
  // override and lifting an ask or deny stay on the account page, so a page script cannot loosen.
  { method: 'POST', path: /^\/api\/v1\/permissions\/tighten$/, fields: ['mode', 'connectionId', 'tool'] },
  // The stop of every agent and its end (ADR 0061): resuming brings back the rules the person had, no more.
  { method: 'POST', path: /^\/api\/v1\/permissions\/(?:stop|resume)$/, fields: [] },
  // Which tools an assistant is listed (ADR 0091). It changes a list, never what may be called.
  { method: 'PUT', path: /^\/api\/v1\/tool-listing$/, fields: ['showAll'] },
  // Exposure: the default profile's mode, hybrid limit and pinned tools, guarded by the revision read.
  // A create never names itself the default: the store makes it the default only while the owner has
  // none, so a page cannot replace a restricted default with an unrestricted one.
  { method: 'POST', path: /^\/api\/v1\/profiles$/, fields: ['name', 'mode', 'hybridLimit', 'pinned'] },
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
  // Subscriptions (SUBSCRIPTIONS_ENABLED): the owner's decision surface. Each route repeats the
  // decider gate, so a session whose token holds a quota scope, subscriptions:report or mcp:invoke,
  // or another client than the pinned console client, is refused there.
  {
    method: 'POST',
    path: /^\/api\/v1\/subscriptions\/owner\/intents\/[^/]+\/decision$/,
    fields: ['approve', 'accountId'],
  },
  { method: 'POST', path: /^\/api\/v1\/subscriptions\/owner\/accounts\/[^/]+\/(?:refresh|delete)$/, fields: [] },
  {
    method: 'POST',
    path: /^\/api\/v1\/subscriptions\/owner\/bindings\/[^/]+\/(?:link|unlink)$/,
    fields: ['accountId', 'expectedGeneration'],
  },
  { method: 'POST', path: /^\/api\/v1\/subscriptions\/owner\/grants\/[^/]+\/revoke$/, fields: [] },
  { method: 'POST', path: /^\/api\/v1\/subscriptions\/owner\/clients\/revoke$/, fields: ['clientId'] },
  // Gateway-managed OpenCode Go (ADR 0029): the key travels once, in the body of create or rotate,
  // to the route that seals it; it is never returned.
  {
    method: 'POST',
    path: /^\/api\/v1\/subscriptions\/owner\/gateway-sources$/,
    fields: ['provider', 'accountId', 'apiKey'],
  },
  { method: 'POST', path: /^\/api\/v1\/subscriptions\/owner\/gateway-sources\/[^/]+\/rotate$/, fields: ['apiKey'] },
  { method: 'POST', path: /^\/api\/v1\/subscriptions\/owner\/gateway-sources\/[^/]+\/(?:refresh|delete)$/, fields: [] },
  // Quota history, alerts and cost (#80): settings, deletion and the owner-entered cost.
  {
    method: 'POST',
    path: /^\/api\/v1\/subscriptions\/owner\/history\/settings$/,
    fields: ['historyEnabled', 'alertsEnabled', 'retentionDays', 'lowQuotaPercent'],
  },
  { method: 'POST', path: /^\/api\/v1\/subscriptions\/owner\/history\/delete$/, fields: ['accountId'] },
  { method: 'POST', path: /^\/api\/v1\/subscriptions\/owner\/accounts\/[^/]+\/cost$/, fields: ['cost'] },
  {
    method: 'POST',
    path: /^\/api\/v1\/subscriptions\/devices\/pairings\/[^/]+\/decision$/,
    fields: ['approve', 'accountId'],
  },
  { method: 'DELETE', path: /^\/api\/v1\/subscriptions\/devices\/pairings\/[^/]+$/ },
  // The owner may pair runners, constrain access and decide pending requests. Runner transport
  // and file transfer endpoints are deliberately absent from the browser change allowlist.
  { method: 'POST', path: /^\/api\/v1\/ssh\/pair$/, fields: [] },
  { method: 'POST', path: /^\/api\/v1\/ssh\/runners$/, fields: ['runnerId', 'action'] },
  {
    method: 'POST',
    path: /^\/api\/v1\/ssh\/grants$/,
    fields: ['targetId', 'clientId', 'actions', 'services', 'read', 'write', 'replace', 'export', 'expiresAt'],
  },
  { method: 'POST', path: /^\/api\/v1\/ssh\/revoke$/, fields: ['grantId'] },
  { method: 'POST', path: /^\/api\/v1\/ssh\/decide$/, fields: ['jobId', 'decision'] },
  {
    method: 'POST',
    path: /^\/api\/v1\/ssh\/preapprovals$/,
    fields: ['grantId', 'actionId', 'serviceId', 'definition', 'approved'],
  },
  // Swarm: control a run, answer it, raise its cap, decide a start, lower a limit, stop an app or
  // everything and lift that. The route itself refuses to raise or remove a limit, and the one that
  // can is left out on purpose.
  // Starting stays with the agent that asked, so it is not here.
  {
    method: 'POST',
    path: /^\/api\/v1\/swarm\/channels$/,
    fields: [
      'action',
      'name',
      'runIds',
      'requestId',
      'runId',
      'channelId',
      'unlink',
      'after',
      'to',
      'kind',
      'text',
      'replyTo',
      'timeoutMs',
    ],
  },
  {
    method: 'POST',
    path: /^\/api\/v1\/swarm\/runs\/[^/]+\/commands$/,
    fields: ['action', 'requestId', 'decision', 'capMicros', 'issue', 'before', 'text'],
  },
  { method: 'POST', path: /^\/api\/v1\/swarm\/runs\/[^/]+\/preview$/, fields: ['action', 'assignmentId'] },
  { method: 'POST', path: /^\/api\/v1\/swarm\/approvals\/[^/]+\/decision$/, fields: ['decision'] },
  { method: 'POST', path: /^\/api\/v1\/swarm\/controls\/(?:stop|resume)$/, fields: [] },
  { method: 'POST', path: /^\/api\/v1\/swarm\/clients\/[^/]+\/(?:revoke|allow)$/, fields: [] },
  {
    method: 'POST',
    path: /^\/api\/v1\/swarm\/limits\/lower$/,
    fields: ['perRunMicros', 'perDayMicros', 'perMonthMicros', 'clientId', 'repositoryId', 'projectRepositoryIds'],
  },
  {
    method: 'POST',
    path: /^\/api\/v1\/swarm\/cloudflare$/,
    fields: ['action', 'accountId', 'apiToken', 'runtimeKey', 'runtime'],
  },
  { method: 'POST', path: /^\/api\/v1\/swarm\/providers$/, fields: ['action', 'provider', 'apiKey', 'loginId'] },
  { method: 'POST', path: /^\/api\/v1\/swarm\/github\/connect$/, fields: ['updatesDraft', 'reviewFeedback'] },
  { method: 'POST', path: /^\/api\/v1\/swarm\/github\/disconnect$/, fields: [] },
  { method: 'POST', path: /^\/api\/v1\/swarm\/github\/complete$/, fields: ['code', 'state'] },
  // Triggers (ADR 0070): make a rule, which without `activate` only estimates, and end or pause it.
  {
    method: 'POST',
    path: /^\/api\/v1\/swarm\/triggers$/,
    fields: [
      'repository',
      'triggers',
      'actors',
      'perRunMicros',
      'perDayMicros',
      'perMonthMicros',
      'expiresInDays',
      'activate',
      'updatesDraft',
    ],
  },
  { method: 'POST', path: /^\/api\/v1\/swarm\/triggers\/[^/]+\/(?:pause|resume|revoke)$/, fields: [] },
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
export function bodyFieldsAllowed(
  text: string,
  fields: readonly string[] | undefined,
  offOnly: readonly string[] = [],
): boolean {
  if (!fields) return true;
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return true;
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return true;
  return Object.entries(body).every(
    ([key, value]) => fields.includes(key) && (!offOnly.includes(key) || value === false),
  );
}

const SessionBody = z.object({ token: z.string().min(1) }).strict();

export interface ConsoleRouteDeps {
  /** The name community sign-in knows this person by. */
  accountName?: (principal: Principal) => Promise<string | undefined>;
  skillxFetch?: (url: string, init: RequestInit) => Promise<Response>;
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
  /** Charge a verified principal for sign-in or public catalog discovery, using separate limits. */
  chargeConsole: (
    principal: Principal,
    action: 'console.session.create' | 'console.catalog.read',
  ) => Promise<ManagementChargeDecision>;
  /** Unix seconds; tests pin it. */
  now?: () => number;
  /** Fetch for the authorization server when `CONSOLE_OAUTH_CLIENT_ID` is set (tests inject a fake one). */
  fetch?: typeof fetch;
}

/** What the signed-out page needs to offer the sign-in methods this gateway supports. */
export interface ConsoleSignInOptions {
  /** Whether "Sign in with AgentKit" (`/console/login`) is available. */
  authorizationServer: boolean;
  /** Community sign-in providers, by name; absent when people sign in with AgentKit. */
  providers?: string[];
  /** The scopes "Sign in with AgentKit" asks for; never a quota scope or `mcp:invoke`. */
  scopes: string[];
}

/** Why a sign-in did not open a session, with the HTTP status the pasted-token route answers. */
interface SignInRefusal {
  status: ContentfulStatusCode;
  error: ConsoleSigninError;
  message: string;
  retryAfter?: string;
}

/** A refresh's result: the renewed session, the session's end, or a server that could not be asked. */
type RefreshOutcome = { session: ConsoleSession; sealed: string } | 'ended' | 'unavailable';

/** What the browser learns about its session; never the token. */
export interface ConsoleSessionView {
  accountLabel?: string;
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
  sharedSkills?: { builtin: string[]; configured: string[] };
  /** Present with SWARM_GITHUB_ENABLED: the Swarm page then offers to connect GitHub. */
  swarmGitHub?: true;
  /** Present unless SWARM_LIVE_OUTPUT_ENABLED is off: the run page then offers to watch coding agents. */
  swarmLiveOutput?: true;
  /** Present unless SWARM_TRANSCRIPT_ENABLED is off: the run page then shows what the agents said and did. */
  swarmTranscript?: true;
  /** Present with SWARM_GITHUB_TRIGGERS_ENABLED: the console then offers rules for GitHub events. */
  swarmGitHubTriggers?: true;
  /** Present with SWARM_PREVIEW_DOMAIN: the run page then offers the previews that agents start. */
  swarmPreview?: true;
  /**
   * Whether the access token must be renewed (`POST /console/session/refresh`) before the next API
   * request; always false for a session without a refresh token.
   */
  refreshRequired: boolean;
}

const sessionView = (session: ConsoleSession, config: GatewayConfig, refreshRequired = false): ConsoleSessionView => ({
  subject: session.subject,
  ...(session.accountLabel && { accountLabel: session.accountLabel }),
  clientId: session.clientId,
  scopes: session.scopes,
  expiresAt: session.expiresAt,
  csrf: session.csrf,
  approvalPageUrl: config.approvalPageUrl,
  resourceUrl: config.resourceUrl,
  ...(session.scopes.includes(SCOPES.mcpManage) && {
    sharedSkills: {
      builtin: Object.keys(builtinSkillFiles(config))
        .filter((path) => path.endsWith('/SKILL.md'))
        .map((path) => path.split('/')[0] as string),
      configured: (config.skillx?.packages ?? []).map((pin) => pin.split('@sha256:')[0] as string),
    },
  }),
  ...(config.swarmGitHubEnabled && { swarmGitHub: true as const }),
  ...(config.swarmLiveOutputEnabled && { swarmLiveOutput: true as const }),
  ...(config.swarmTranscriptEnabled && { swarmTranscript: true as const }),
  ...(config.swarmGitHubTriggersEnabled && { swarmGitHubTriggers: true as const }),
  ...(config.swarmPreviewDomain !== undefined && { swarmPreview: true as const }),
  refreshRequired,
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

/** What the console asks for when a person signs in. */
export function consoleSigninScopes(config: GatewayConfig): string[] {
  return [
    ...consoleOAuthScopes(config.subscriptionsEnabled, config.swarmEnabled, config.enabledModules.includes('ssh')),
    ...(config.gatewayClient && config.accountApiAudience ? [SCOPES.accountRead] : []),
    ...(config.gatewayClient && config.kitSkills ? [SCOPES.skillsRead] : []),
  ];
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
  const loginSealer = createConsoleLoginSealer(
    { keys, ...(config.dataEncryptionKeyId ? { currentKeyId: config.dataEncryptionKeyId } : {}) },
    config.resourceUrl,
  );
  const origins = consoleOrigins(config.resourceUrl);
  const subscriptions = config.subscriptionsEnabled;
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  const loginScopes = consoleSigninScopes(config);
  const issuer = config.signin?.issuer ?? config.issuer;
  const clientId = config.signin ? SIGNIN_CONSOLE_CLIENT_ID : config.consoleOAuthClientId;
  const authorization: ConsoleAuthorizationClient | undefined = clientId
    ? createConsoleAuthorizationClient({
        issuer,
        clientId,
        redirectUri: `${new URL(config.resourceUrl).origin}${CONSOLE_PATH}/callback`,
        resource: config.resourceUrl,
        scopes: loginScopes,
        ...(deps.fetch ? { fetch: deps.fetch } : {}),
        now: () => now() * 1000,
      })
    : undefined;
  /** Refreshes in flight or just settled, keyed by a digest of the refresh token they used. */
  const refreshes = new Map<string, { outcome: Promise<RefreshOutcome>; until: number }>();
  /** Digests of refresh tokens given back in the last {@link REFRESH_SHARE_MS}. */
  const revokedRefreshes = new Map<string, { until: number }>();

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

  /**
   * Whether the session's access token must be renewed before use: it has a refresh token and the
   * access token is expired or within {@link CONSOLE_REFRESH_MARGIN_SECONDS} of it.
   */
  const needsRefresh = (session: ConsoleSession) =>
    session.refreshToken !== undefined && (session.accessExpiresAt ?? 0) - now() <= CONSOLE_REFRESH_MARGIN_SECONDS;

  /**
   * The answer to a request whose access token must be renewed first. The cookie is kept: the page
   * renews through `POST /console/session/refresh`, once per browser, then retries. The gateway
   * never renews on its own, because the authorization server rotates refresh tokens and revokes
   * the whole grant when an old one is presented again, so two renewals racing on different
   * isolates would end the session.
   */
  const refreshRequired = (c: Context) =>
    fail(c, 401, 'session_refresh_required', 'Renew the console session, then retry');

  /** Hex SHA-256 of a refresh token: how the isolate's refresh bookkeeping names it. */
  async function digestOf(refreshToken: string): Promise<string> {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(refreshToken)));
    return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
  }

  /** Drops expired entries of a bounded map keyed by digest, then the oldest past the bound. */
  function prune<V extends { until: number }>(map: Map<string, V>, clock: number, limit: number): void {
    for (const [k, entry] of map) if (entry.until <= clock) map.delete(k);
    while (map.size >= limit) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  /**
   * Marks a refresh token as given back (sign-out, a replaced session, a rejected renewal), so a
   * shared refresh outcome whose renewed session holds it is no longer handed to a copied, older
   * cookie presenting the refresh token that outcome is keyed by.
   */
  async function forget(refreshToken: string): Promise<void> {
    const key = await digestOf(refreshToken);
    const clock = Date.now();
    prune(revokedRefreshes, clock, MAX_REVOKED_REFRESHES);
    revokedRefreshes.set(key, { until: clock + REFRESH_SHARE_MS });
  }

  /**
   * Gives a refresh token back: revokes it at the authorization server (best effort) and marks it
   * revoked in this isolate. The marker is set even when the revocation fails.
   */
  async function giveBack(refreshToken: string): Promise<void> {
    try {
      await authorization?.revoke(refreshToken);
    } catch (error) {
      logFailure('console', 'refresh_token_revoke_failed', error);
    }
    await forget(refreshToken);
  }

  /** One refresh per refresh token, shared by every request presenting it for a short while. */
  async function sharedRefresh(session: ConsoleSession): Promise<RefreshOutcome> {
    const key = await digestOf(session.refreshToken ?? '');
    const clock = Date.now();
    const shared = refreshes.get(key);
    if (shared && shared.until > clock) {
      const outcome = await shared.outcome;
      // The renewed session was signed out (or replaced) since: a copied older cookie gets nothing.
      if (typeof outcome === 'object' && outcome.session.refreshToken) {
        const renewedKey = await digestOf(outcome.session.refreshToken);
        if ((revokedRefreshes.get(renewedKey)?.until ?? 0) > Date.now()) return 'ended';
      }
      return outcome;
    }
    prune(refreshes, clock, MAX_SHARED_REFRESHES);
    const outcome = refresh(session);
    refreshes.set(key, { outcome, until: clock + REFRESH_SHARE_MS });
    // An unavailable server is asked again by the next request rather than remembered.
    outcome.then(
      (result) => {
        if (result === 'unavailable') refreshes.delete(key);
      },
      () => refreshes.delete(key),
    );
    return outcome;
  }

  /**
   * Renews the session's access token. The new token is checked with the same rules as a sign-in
   * and must name the same person; it is not charged or audited again, since it is the same grant.
   */
  async function refresh(session: ConsoleSession): Promise<RefreshOutcome> {
    if (!authorization || !session.refreshToken) return 'ended';
    let tokens: ConsoleTokens;
    try {
      tokens = await authorization.refresh(session.refreshToken);
    } catch (error) {
      if (error instanceof ConsoleAuthorizationError && error.kind === 'unavailable') return 'unavailable';
      return 'ended';
    }
    // From here the old refresh token is spent: any refusal gives the new grant back, since the
    // cookie that would hold it is cleared.
    const live = tokens.refreshToken ?? session.refreshToken;
    const end = async (reason: string): Promise<RefreshOutcome> => {
      logFailure('console', 'session_refresh_rejected', new Error(reason));
      await giveBack(live);
      return 'ended';
    };
    if (tokens.accessToken.length > CONSOLE_MAX_TOKEN_LENGTH) return end('token_too_large');
    const principal = await verify(tokens.accessToken);
    if ('error' in principal) {
      // Verification being down is not a rejection, but the session still ends: the server has
      // already rotated (spent) the old refresh token, so keeping the cookie would only present it
      // again, and reuse detection would revoke the grant anyway. The new grant is given back.
      if (principal.status === 503) {
        logFailure('console', 'session_refresh_verify_unavailable', new Error(principal.error));
        await giveBack(live);
        return 'ended';
      }
      return end(principal.error);
    }
    if (principal.subject !== session.subject) return end('subject_changed');
    if (principal.clientId !== session.clientId) return end('client_changed');
    const refusal = ruleRefusal(principal);
    if (refusal) return end(refusal.error);
    if (principal.expiresAt - now() <= CONSOLE_REFRESH_MARGIN_SECONDS) return end('access_token_lifetime_too_short');
    const renewed: ConsoleSession = {
      ...session,
      token: tokens.accessToken,
      refreshToken: live,
      accessExpiresAt: principal.expiresAt,
      scopes: principal.scopes,
    };
    if (!principal.scopes.includes(SCOPES.accountRead)) delete renewed.accountLabel;
    const sealed = await sealer.seal(renewed);
    if (!consoleCookieFits(config.resourceUrl, sealed)) return end('cookie_too_large');
    return { session: renewed, sealed };
  }

  /** The authorization server could not renew the access token; the session is kept for a retry. */
  const refreshUnavailable = (c: Context) => {
    c.header('Retry-After', '5');
    return fail(
      c,
      503,
      'temporarily_unavailable',
      'The console session could not be renewed right now; try again shortly',
    );
  };

  function checkCsrf(c: Context, session: ConsoleSession): Response | null {
    const presented = c.req.header(CONSOLE_CSRF_HEADER);
    if (presented && timingSafeEqual(presented, session.csrf)) return null;
    return fail(c, 403, 'csrf_failed', `Reload the console: this request needs the ${CONSOLE_CSRF_HEADER} header`);
  }

  /** The verified principal of `token`, or why it is not accepted. */
  async function verify(token: string): Promise<Principal | SignInRefusal> {
    const probe = new Request(config.resourceUrl, { headers: { authorization: `Bearer ${token}` } });
    let auth: AuthInfo | Response;
    try {
      auth = await deps.authenticate(probe);
    } catch {
      auth = new Response(null, { status: 401 });
    }
    if (auth instanceof Response) {
      if (auth.status === 503) {
        return {
          status: 503,
          error: 'temporarily_unavailable',
          message: 'Token verification is unavailable; try again shortly',
          retryAfter: auth.headers.get('retry-after') ?? '5',
        };
      }
      return {
        status: 401,
        error: 'invalid_token',
        message: `The token is not valid for this gateway: it must be an unexpired access token for ${config.resourceUrl}`,
      };
    }
    return principalOf(auth) ?? { status: 401, error: 'invalid_token', message: 'The token names no principal' };
  }

  /**
   * Why `principal` may not hold a console session, or null. Browser and agent authority stay
   * apart: only a person signed in directly gets a session, and never with a token that can invoke
   * tools.
   */
  function ruleRefusal(principal: Principal): SignInRefusal | null {
    if (principal.kind !== 'user') {
      return {
        status: 403,
        error: 'principal_not_allowed',
        message:
          'Sign in with a token issued to you directly; service, delegated and enterprise tokens cannot open a console session',
      };
    }
    if (principal.scopes.some((scope) => scope === SCOPES.sshRun || scope.startsWith('ssh:files:'))) {
      return {
        status: 403,
        error: 'separation_of_duties',
        message: 'Use a console token without SSH execution or file access',
      };
    }
    if (principal.scopes.includes(SCOPES.mcpInvoke)) {
      return {
        status: 403,
        error: 'separation_of_duties',
        message: `Use a token without ${SCOPES.mcpInvoke}: the console is a management client, not an agent`,
      };
    }
    // With subscriptions on, a token holding only subscriptions:manage opens a session too: the
    // owner's decision surface needs nothing else.
    const enough = [
      SCOPES.mcpManage,
      SCOPES.observabilityRead,
      ...(config.enabledModules.includes('ssh') ? [SCOPES.sshManage] : []),
      ...(subscriptions ? [SCOPES.subscriptionsManage] : []),
    ];
    if (!enough.some((scope) => principal.scopes.includes(scope))) {
      return {
        status: 403,
        error: 'insufficient_scope',
        message: `The console needs a token with ${enough.join(', ')} or several of them`,
      };
    }
    return null;
  }

  const tooLarge = (): SignInRefusal => ({
    status: 400,
    error: 'token_too_large',
    message: `The console accepts tokens up to ${CONSOLE_MAX_TOKEN_LENGTH} characters`,
  });

  /**
   * Opens a session for `token` (and the refresh token from signing in through the authorization
   * server): verified exactly like a bearer token, charged to the person's management rate limit,
   * checked against the console's principal and scope rules, sealed, and recorded durably.
   */
  async function openSession(
    token: string,
    refreshToken: string | undefined,
  ): Promise<{ session: ConsoleSession; sealed: string } | SignInRefusal> {
    if (token.length > CONSOLE_MAX_TOKEN_LENGTH) return tooLarge();
    const principal = await verify(token);
    if ('error' in principal) return principal;
    // Every attempt with a verified token costs one management change, refused or not, so a valid
    // token cannot grow the audit log without bound by signing in over and over.
    let charge: ManagementChargeDecision;
    try {
      charge = await deps.chargeConsole(principal, 'console.session.create');
    } catch (error) {
      logFailure('console', 'rate_limit_failed', error);
      return {
        status: 503,
        error: 'temporarily_unavailable',
        message: 'The sign-in cannot be checked right now; try again shortly',
        retryAfter: '5',
      };
    }
    if (!charge.ok) {
      return { status: 429, error: 'rate_limited', message: charge.message, retryAfter: String(charge.retryAfter) };
    }
    const refusal = ruleRefusal(principal);
    if (refusal) {
      await deps.audit(principal, {
        action: 'console.session.create',
        outcome: 'denied',
        detail: { reason: refusal.error },
      });
      return refusal;
    }
    const label = (await deps.accountName?.(principal)) ?? (await accountLabel(config, principal, token, deps.fetch));
    const issuedAt = now();
    const cap = issuedAt + CONSOLE_SESSION_MAX_SECONDS;
    const session: ConsoleSession = {
      token,
      csrf: newCsrfToken(),
      ...(label && { accountLabel: label }),
      subject: principal.subject,
      clientId: principal.clientId,
      scopes: principal.scopes,
      // With a refresh token the session outlives its access token, up to the cap.
      expiresAt: refreshToken ? cap : Math.min(principal.expiresAt, cap),
      issuedAt,
      ...(refreshToken ? { refreshToken, accessExpiresAt: principal.expiresAt } : {}),
    };
    if (session.expiresAt <= issuedAt) return { status: 401, error: 'invalid_token', message: 'The token has expired' };
    // A token that would need renewing at once would make the page renew on every request.
    if (refreshToken && principal.expiresAt - issuedAt <= CONSOLE_REFRESH_MARGIN_SECONDS) {
      logFailure('console', 'sign_in_rejected', new Error('access_token_lifetime_too_short'));
      return { status: 401, error: 'invalid_token', message: 'The access token expires too soon to use' };
    }
    let sealed = await sealer.seal(session);
    if (session.accountLabel && !consoleCookieFits(config.resourceUrl, sealed)) {
      delete session.accountLabel;
      sealed = await sealer.seal(session);
    }
    if (!consoleCookieFits(config.resourceUrl, sealed)) return tooLarge();
    // The session is the grant: it is issued only once its audit record is stored.
    try {
      await deps.recordSignIn(principal, {
        action: 'console.session.create',
        outcome: 'success',
        detail: { expiresAt: session.expiresAt },
      });
    } catch (error) {
      if (!(error instanceof AuditWriteError)) throw error;
      return {
        status: 503,
        error: 'audit_unavailable',
        message: 'The sign-in could not be recorded in the audit log, so no session was opened; try again later',
      };
    }
    return { session, sealed };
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
    const opened = await openSession(token, undefined);
    if ('error' in opened) {
      if (opened.retryAfter) c.header('Retry-After', opened.retryAfter);
      if (opened.status === 429) {
        secure(c, NO_STORE);
        return c.json(
          { error: opened.error, message: opened.message, retryAfter: Number(opened.retryAfter) },
          opened.status,
        );
      }
      return fail(c, opened.status, opened.error, opened.message);
    }
    secure(c, NO_STORE);
    c.header('Set-Cookie', consoleCookie(config.resourceUrl, opened.sealed, opened.session.expiresAt - now()));
    return c.json({ session: sessionView(opened.session, config) }, 201);
  });

  app.get(`${CONSOLE_PATH}/session/options`, (c) => {
    const refused = crossSite(c, false);
    if (refused) return refused;
    secure(c, NO_STORE);
    const providers = PROVIDER_IDS.filter((id) => config.signin?.providers[id]).map((id) => PROVIDER_NAMES[id]);
    const options: ConsoleSignInOptions = {
      authorizationServer: authorization !== undefined,
      ...(providers.length ? { providers } : {}),
      scopes: loginScopes,
    };
    return c.json(options);
  });

  /** Back to the console page with a sign-in error code; never any token material. */
  const signinFailed = (c: Context, error: ConsoleSigninError) => {
    secure(c, NO_STORE);
    c.header('Set-Cookie', consoleLoginCookie(config.resourceUrl, null), { append: true });
    return c.redirect(`${CONSOLE_PATH}?signin_error=${error}`, 303);
  };

  // Sign in with AgentKit: authorization code with PKCE. The verifier and state are sealed into a
  // short-lived login cookie; nothing is stored on the server.
  //
  // It needs no origin check or rate limit: it grants nothing, verifies nothing and writes nothing
  // but this browser's own login cookie, so a cross-site link to it is no worse than a link to the
  // authorization server itself, and a forged callback is stopped by the sealed state. A new login
  // replaces any earlier one in the same browser, which only cancels that unfinished sign-in.
  app.get(`${CONSOLE_PATH}/login`, async (c) => {
    if (!authorization) return fail(c, 404, 'not_found', 'No such route');
    const { verifier, challenge } = await pkcePair();
    const state = newLoginState();
    let location: string;
    try {
      location = await authorization.authorizeUrl({ state, codeChallenge: challenge });
    } catch (error) {
      if (!(error instanceof ConsoleAuthorizationError)) throw error;
      return signinFailed(c, 'temporarily_unavailable');
    }
    // The page the person was on (a decision link, say) is opened again after signing in, never
    // anything but a console page of this origin.
    const returnTo = consoleReturnPath(c.req.query('return_to'));
    const sealed = await loginSealer.seal({
      state,
      verifier,
      expiresAt: now() + CONSOLE_LOGIN_MAX_SECONDS,
      ...(returnTo ? { returnTo } : {}),
    });
    secure(c, NO_STORE);
    c.header('Set-Cookie', consoleLoginCookie(config.resourceUrl, sealed));
    return c.redirect(location, 302);
  });

  // The authorization server sends the browser back here, cross-site by design, so the usual
  // same-origin check does not apply: the sealed login cookie and its state are the binding.
  app.get(`${CONSOLE_PATH}/callback`, async (c) => {
    if (!authorization) return fail(c, 404, 'not_found', 'No such route');
    const raw = readConsoleLoginCookie(c.req.raw, config.resourceUrl);
    const login = raw ? await loginSealer.open(raw, now()) : null;
    if (!login) return signinFailed(c, 'login_expired');
    const state = c.req.query('state') ?? '';
    if (state.length > MAX_CALLBACK_PARAM_LENGTH || !timingSafeEqual(state, login.state)) {
      return signinFailed(c, 'state_mismatch');
    }
    // RFC 9207: when the server names itself, it must be the configured issuer.
    const iss = c.req.query('iss');
    if (iss !== undefined && iss.replace(/\/$/, '') !== issuer) return signinFailed(c, 'authorization_failed');
    const denied = c.req.query('error');
    if (denied !== undefined) {
      return signinFailed(c, denied === 'access_denied' ? 'authorization_denied' : 'authorization_failed');
    }
    const code = c.req.query('code') ?? '';
    if (code.length === 0 || code.length > MAX_CALLBACK_PARAM_LENGTH) return signinFailed(c, 'authorization_failed');
    let tokens: ConsoleTokens;
    try {
      tokens = await authorization.exchangeCode({ code, verifier: login.verifier });
    } catch (error) {
      if (!(error instanceof ConsoleAuthorizationError)) throw error;
      return signinFailed(c, error.kind === 'refused' ? 'exchange_failed' : 'temporarily_unavailable');
    }
    // Until the session cookie is set, the refresh token just issued is given back on any failure,
    // an unexpected one included.
    let granted = false;
    try {
      const opened = await openSession(tokens.accessToken, tokens.refreshToken);
      if ('error' in opened) return signinFailed(c, opened.error);
      // A session this browser already holds is replaced: its grant is given back first.
      const previous = await currentSession(c);
      if (previous?.refreshToken) {
        await giveBack(previous.refreshToken);
      }
      secure(c, NO_STORE);
      c.header('Set-Cookie', consoleLoginCookie(config.resourceUrl, null));
      c.header('Set-Cookie', consoleCookie(config.resourceUrl, opened.sealed, opened.session.expiresAt - now()), {
        append: true,
      });
      granted = true;
    } catch (error) {
      logFailure('console', 'sign_in_failed', error);
      return signinFailed(c, 'temporarily_unavailable');
    } finally {
      if (!granted && tokens.refreshToken) await authorization.revoke(tokens.refreshToken);
    }
    return c.redirect(login.returnTo ?? CONSOLE_PATH, 303);
  });

  app.get(`${CONSOLE_PATH}/session`, async (c) => {
    const refused = crossSite(c, false);
    if (refused) return refused;
    // Answers even when the access token needs renewing (`refreshRequired`), so the page learns
    // its CSRF token and whether another tab already renewed the shared cookie.
    const session = await currentSession(c);
    if (!session) {
      if (readConsoleCookie(c.req.raw, config.resourceUrl))
        c.header('Set-Cookie', consoleCookie(config.resourceUrl, null));
      return fail(c, 401, 'no_session', 'Sign in to the console');
    }
    secure(c, NO_STORE);
    return c.json({ session: sessionView(session, config, needsRefresh(session)) });
  });

  // Renews the access token with the sealed refresh token. The page calls it once per browser
  // (under a Web Lock shared by its tabs) when a request answers `session_refresh_required`.
  app.post(`${CONSOLE_PATH}/session/refresh`, async (c) => {
    const refused = crossSite(c, true);
    if (refused) return refused;
    const session = await currentSession(c);
    if (!session) {
      if (readConsoleCookie(c.req.raw, config.resourceUrl))
        c.header('Set-Cookie', consoleCookie(config.resourceUrl, null));
      return fail(c, 401, 'no_session', 'Your console session ended; sign in again');
    }
    const csrf = checkCsrf(c, session);
    if (csrf) return csrf;
    // Already renewed (by another tab, say): nothing to do, and the refresh token is not spent.
    if (!needsRefresh(session)) {
      secure(c, NO_STORE);
      return c.json({ session: sessionView(session, config, false) });
    }
    const outcome = await sharedRefresh(session);
    if (outcome === 'unavailable') return refreshUnavailable(c);
    if (outcome === 'ended') {
      c.header('Set-Cookie', consoleCookie(config.resourceUrl, null));
      return fail(c, 401, 'no_session', 'Your console session ended; sign in again');
    }
    secure(c, NO_STORE);
    c.header('Set-Cookie', consoleCookie(config.resourceUrl, outcome.sealed, outcome.session.expiresAt - now()));
    return c.json({ session: sessionView(outcome.session, config, false) });
  });

  // Sign out clears the cookie and, for a session made through the authorization server, revokes
  // its refresh token there (best effort, briefly bounded), so a copied cookie cannot renew itself.
  // Nothing is stored here, so a copy stays usable until its access token expires. The audit
  // record is best effort too: signing out must always work, so the cookie is cleared even when
  // the record cannot be stored or the revocation fails.
  app.delete(`${CONSOLE_PATH}/session`, async (c) => {
    const refused = crossSite(c, true);
    if (refused) return refused;
    const session = await currentSession(c);
    if (session) {
      const csrf = checkCsrf(c, session);
      if (csrf) return csrf;
      await deps.audit(sessionPrincipal(session), { action: 'console.session.end', outcome: 'success' });
      if (session.refreshToken && authorization) {
        await giveBack(session.refreshToken);
      }
    }
    secure(c, NO_STORE);
    c.header('Set-Cookie', consoleCookie(config.resourceUrl, null));
    return c.body(null, 204);
  });

  // Only public metadata leaves this gateway. Recheck the same direct-user grant on each read.
  async function catalogRead(c: Context, load: (url: URL) => Promise<Response>) {
    const denied = crossSite(c, false);
    if (denied) return denied;
    const session = await currentSession(c);
    if (!session) return fail(c, 401, 'no_session', 'Sign in again to browse catalogs');
    if (needsRefresh(session)) return refreshRequired(c);
    const principal = await verify(session.token);
    if ('error' in principal) return fail(c, principal.status, principal.error, principal.message);
    if (ruleRefusal(principal) || !principal.scopes.includes(SCOPES.mcpManage))
      return fail(c, 403, 'insufficient_scope', 'Sign in with mcp:manage to browse catalogs');
    secure(c, NO_STORE);
    try {
      const charge = await deps.chargeConsole(principal, 'console.catalog.read');
      if (!charge.ok) {
        c.header('Retry-After', String(charge.retryAfter));
        return fail(c, 429, 'rate_limited', charge.message);
      }
      return await load(new URL(c.req.url));
    } catch {
      return fail(c, 503, 'registry_unavailable', 'Catalog unavailable. Try again shortly.');
    }
  }
  app.get('/console/server-catalog', (c) => catalogRead(c, serverCatalog));
  app.get('/console/skill-catalog', (c) =>
    catalogRead(c, async (url) =>
      config.skillLibrary
        ? skillCatalog(url, config.skillLibrary.baseUrl, deps.skillxFetch)
        : fail(c, 404, 'skill_library_unavailable', 'The operator has not enabled the skill library'),
    ),
  );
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
    if (needsRefresh(session)) return refreshRequired(c);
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
    // The console removes one Workers AI entry at a time. Never proxy an unscoped delete of the chain.
    if (
      method === 'DELETE' &&
      target.pathname === '/api/v1/decisions/provider' &&
      (!target.searchParams.has('workersAiIndex') ||
        !target.searchParams.has('revision') ||
        !target.searchParams.has('providerVersion'))
    ) {
      return fail(c, 400, 'invalid_request', 'Select a Workers AI provider and revision');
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
    let body: string | Uint8Array<ArrayBuffer> | undefined;
    if (change?.binary) {
      // A zip is forwarded as bytes: decoding it as text would corrupt it.
      if (contentType !== change.binary) {
        return fail(c, 400, 'invalid_request', `This route takes ${change.binary}`);
      }
      headers.set('content-type', contentType);
      const maxBytes = change.maxBytes ?? MAX_BODY_BYTES;
      const bytes = await readCappedBytes(c.req.raw, maxBytes);
      if (bytes === null) return fail(c, 413, 'payload_too_large', `Request body exceeds ${maxBytes} bytes`);
      body = bytes as Uint8Array<ArrayBuffer>;
    } else if (change) {
      if (contentType) headers.set('content-type', contentType);
      const maxBytes = change.importDocument ? IMPORT_LIMITS.maxRequestBytes : (change.maxBytes ?? MAX_BODY_BYTES);
      const text = await readCappedText(c.req.raw, maxBytes);
      if (text === null) return fail(c, 413, 'payload_too_large', `Request body exceeds ${maxBytes} bytes`);
      if (!bodyFieldsAllowed(text, change.fields, change.offOnly)) {
        return fail(
          c,
          403,
          'field_not_allowed',
          `The console may send only ${change.fields?.join(', ')} to this route; make other changes through the management API`,
        );
      }
      if (method === 'PUT' && target.pathname === '/api/v1/decisions/provider') {
        try {
          const edit: unknown = JSON.parse(text);
          if (!edit || typeof edit !== 'object' || !('revision' in edit) || !('providerVersion' in edit))
            return fail(c, 400, 'invalid_request', 'Refresh the provider settings before saving');
        } catch {
          return fail(c, 400, 'invalid_request', 'Invalid provider settings');
        }
      }
      body = text;
    }
    const upstream =
      (change?.artifactOrigin ? await artifactOriginRefusal(c, change, target, headers) : null) ??
      (await deps.dispatch(new Request(target, { method, headers, ...(body !== undefined ? { body } : {}) }), c));
    const answer = new Headers(upstream.headers);
    answer.delete('set-cookie');
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) answer.set(name, value);
    // A policy of the route itself, such as the sandbox of a file, applies as well. A browser enforces
    // every policy it gets, so a second one can only forbid more.
    const ownPolicy = upstream.headers.get('content-security-policy');
    if (ownPolicy) answer.append('Content-Security-Policy', ownPolicy);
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
    if (file.encoding !== 'base64') return c.body(file.body);
    return c.body(Uint8Array.from(atob(file.body), (char) => char.charCodeAt(0)));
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
  // Finishing an upstream OAuth authorization with the console session; registered only when
  // "Sign in with AgentKit" is configured, since a person without a session must be able to sign in.
  if (authorization) {
    registerOAuthFinishRoutes(app, {
      config,
      finishSealer: createOAuthFinishSealer(
        { keys, ...(config.dataEncryptionKeyId ? { currentKeyId: config.dataEncryptionKeyId } : {}) },
        config.resourceUrl,
      ),
      currentSession,
      needsRefresh,
      refresh: sharedRefresh,
      dispatch: deps.dispatch,
      now,
      origins,
    });
  }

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
