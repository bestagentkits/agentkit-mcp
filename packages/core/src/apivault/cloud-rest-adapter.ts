import type { CallToolResult } from '@modelcontextprotocol/server';
import type { Principal } from '../auth/principal.js';
import { markCatalogStale } from '../catalog/refresh-state.js';
import { MAX_UPSTREAM_MAX_RESULT_BYTES } from '../config.js';
import type { GatewayContext } from '../modules/gateway/context.js';
import { budgetScope } from '../modules/gateway/service-tenants.js';
import { SafeFetchError } from '../net/errors.js';
import { logFailure } from '../observability/log-line.js';
import { toolError } from '../tools/tool-results.js';
import { credentialSecrets, type UpstreamCredential } from '../upstream/credential.js';
import { noteToolCallFailure, revealsSecret, scrubDecodedContent, UpstreamError } from '../upstream/upstream-error.js';
import { storeBinaryResult } from './binary-result.js';
import { pageParams, type RestCallControls } from './call-controls.js';
import type { ExecutionAdapter, ExecutionInput, PrepareRefusal, SendOptions } from './execution-adapter.js';
import { API_VAULT_LIMITS, type EnvironmentInvoke, type RestEnvironment, type RestOperation } from './model.js';
import { INITIAL_PAGINATION_STATE, nextPage, type PaginationSpec, type PaginationState } from './pagination.js';
import { type CompiledProjection, compileProjection, isProjectionError } from './projection.js';
import { type BuiltRequest, buildRestRequest, RequestRefusal } from './request-builder.js';
import { credentialPlacement, operationFingerprint } from './rest-catalog.js';
import { readEnvironmentCredential } from './rest-connection-ops.js';
import { connectionSecretRef, createApiVaultStore, environmentSecretRef } from './store.js';

/** A REST call ready to send: the built request and the credential values to scrub from its answer. */
export interface PreparedRestCall {
  connectionId: string;
  request: BuiltRequest;
  credential: UpstreamCredential;
  secrets: string[];
  timeoutMs: number;
  /**
   * The fingerprint an approval of this call binds: the catalog row's for the active environment,
   * otherwise the operation's fingerprint in the selected environment, so an approval for one
   * environment is never valid for another, and any change of the selected environment's
   * destination or secret reference voids it.
   */
  fingerprint: string;
  /** The environment the call is sent in, and its call policy binding. */
  environment: { id: string; name: string; invoke: EnvironmentInvoke; active: boolean };
  /** Who called: the owner of an artifact a binary or oversized answer is stored as. */
  principal: Principal;
  projection?: CompiledProjection;
  /** Pagination of a `read` operation that declares a spec and a call that asked for pages. */
  paging?: { spec: PaginationSpec; params: Record<string, string>; follow: number };
  /** The operation's pagination spec, to tell the caller how to continue (no pages followed). */
  pagination?: PaginationSpec;
  /** The query parameter the credential travels in, when it does. */
  credentialQuery: string | null;
}

/**
 * How many times the result cap a projected call may read before projecting: the answer is only
 * returned once its projection fits the cap, so a filter may reduce a body a little larger than it.
 */
const PROJECTION_READ_FACTOR = 4;
/** `_meta` an artifact result carries so the response cache never stores a download target. */
const NO_STORE_META = { 'best.agentkit/cache-control': 'no-store' };

/**
 * Response headers an answer may carry back to the agent, lower case. Everything else (cookies,
 * server internals, auth challenges) is dropped; kept values are scrubbed and capped.
 */
const RESPONSE_HEADERS = new Set([
  'content-type',
  'content-length',
  'content-language',
  'etag',
  'last-modified',
  'cache-control',
  'retry-after',
  'link',
  'location',
  'x-request-id',
  'request-id',
  'x-ratelimit-limit',
  'x-ratelimit-remaining',
  'x-ratelimit-reset',
  'ratelimit',
  'ratelimit-limit',
  'ratelimit-remaining',
  'ratelimit-reset',
  'ratelimit-policy',
  'x-total-count',
]);
const MAX_HEADER_VALUE_CHARS = 512;
/** JSON nested deeper than this is passed on as scrubbed text instead of a parsed value. */
const MAX_BODY_DEPTH = 64;

const JSON_TYPE = /^application\/(?:[\w.+-]+\+)?json\b|^[^;]*\+json\b/i;
const TEXT_TYPE =
  /^(text\/|application\/(xml|yaml|x-yaml|toml|javascript|ecmascript|graphql|sql|x-www-form-urlencoded|x-ndjson)\b|[^;]*\+(xml|yaml)\b)/i;

const refusal = (code: string, message: string, hint?: string): PrepareRefusal => ({
  ok: false,
  code,
  message,
  ...(hint !== undefined ? { hint } : {}),
});

/** A failure after the request may have reached the upstream: its outcome is unknown. */
function mayHaveRun(error: UpstreamError): UpstreamError {
  noteToolCallFailure(error);
  return error;
}

/**
 * Map a failed send to a gateway-written `UpstreamError`. A refusal by the SSRF guard before the
 * request left (a blocked or unresolvable destination) proves nothing ran; anything after (a
 * redirect answer, a timeout, a cut or oversized answer, a cancellation) leaves the outcome open.
 * The original error is never surfaced or logged with its message: it may name the request URL,
 * which can carry the credential in a query parameter.
 */
function sendFailure(error: unknown, signal: AbortSignal): UpstreamError {
  if (error instanceof UpstreamError) return error;
  if (error instanceof SafeFetchError) {
    switch (error.code) {
      case 'blocked_destination':
      case 'insecure_scheme':
      case 'dns_failed':
        // The guard's messages name at most scheme://host.
        return new UpstreamError(
          'blocked_destination',
          `Upstream destination refused (${error.code}): ${error.message}`,
        );
      case 'too_many_redirects':
      case 'cross_origin_redirect':
        return mayHaveRun(
          new UpstreamError(
            'transport_error',
            'The upstream answered with a redirect, which REST operations never follow; the redirect target was not contacted',
          ),
        );
      case 'timeout':
        return mayHaveRun(new UpstreamError('timeout', 'Upstream server did not answer in time'));
      case 'response_too_large':
        return mayHaveRun(new UpstreamError('too_large', 'Upstream response was too large'));
    }
  }
  if (signal.aborted) return mayHaveRun(new UpstreamError('cancelled', 'Upstream request was cancelled'));
  return mayHaveRun(new UpstreamError('transport_error', 'Upstream server could not be reached'));
}

/** A string as the agent may see it: scrubbed, or `[redacted]` when a secret shows once decoded. */
function scrubString(text: string, secrets: readonly string[]): string {
  return scrubDecodedContent(text, secrets) ?? '[redacted]';
}

/**
 * Every string of a parsed JSON value scrubbed (keys too), on the decoded form `JSON.parse` gives,
 * or null when it is nested too deep to be returned as a value.
 */
function scrubJson(value: unknown, secrets: readonly string[], depth = 0): { value: unknown } | null {
  if (depth > MAX_BODY_DEPTH) return null;
  if (typeof value === 'string') return { value: scrubString(value, secrets) };
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const entry of value) {
      const scrubbed = scrubJson(entry, secrets, depth + 1);
      if (!scrubbed) return null;
      out.push(scrubbed.value);
    }
    return { value: out };
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      const scrubbed = scrubJson(entry, secrets, depth + 1);
      if (!scrubbed) return null;
      out[scrubString(key, secrets)] = scrubbed.value;
    }
    return { value: out };
  }
  return { value };
}

/** Why a body is null: not text, empty, stored or too large, or withheld because it held the secret. */
type BodyOmitted = 'binary' | 'empty' | 'redacted';

/**
 * The response body as the agent sees it: parsed JSON, text, or null with the reason. Scrubbing
 * works on a decoded form, so an escape can never carry the credential past it: a JSON body is
 * parsed (which decodes its escapes) and every string and key scrubbed; text, and JSON that does not
 * parse or is nested deeper than {@link MAX_BODY_DEPTH}, is scrubbed as text and withheld
 * (`redacted`) when any decoding of it (JSON, HTML or percent escapes) still shows the credential.
 */
function bodyOf(
  bytes: Uint8Array,
  contentType: string,
  secrets: readonly string[],
): { body: unknown; bodyOmitted?: BodyOmitted } {
  if (bytes.byteLength === 0) return { body: null, bodyOmitted: 'empty' };
  const textual = contentType === '' || JSON_TYPE.test(contentType) || TEXT_TYPE.test(contentType);
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: !textual || contentType === '' }).decode(bytes);
  } catch {
    // Not UTF-8 text: passed on only as an artifact, whose bytes are checked for the credential.
    return { body: null, bodyOmitted: 'binary' };
  }
  if (!textual) return { body: null, bodyOmitted: 'binary' };
  if (JSON_TYPE.test(contentType)) {
    let parsed: unknown;
    let valid = true;
    try {
      parsed = JSON.parse(text);
    } catch {
      // Not valid JSON despite its type (or too deep for the parser): handled as text below.
      valid = false;
    }
    if (valid) {
      const scrubbed = scrubJson(parsed, secrets);
      if (scrubbed) return { body: scrubbed.value };
    }
  }
  const scrubbed = scrubDecodedContent(text, secrets);
  return scrubbed === null ? { body: null, bodyOmitted: 'redacted' } : { body: scrubbed };
}

function headersOf(response: Response, secrets: readonly string[]): Record<string, string> {
  const kept: Record<string, string> = {};
  for (const [name, value] of response.headers) {
    if (!RESPONSE_HEADERS.has(name)) continue;
    kept[name] = scrubString(value, secrets).slice(0, MAX_HEADER_VALUE_CHARS);
  }
  return kept;
}

/**
 * The cloud REST adapter: the gateway sends the operation's request itself. `prepare` refuses,
 * sending nothing, when the instance flag is off, the operation or the active environment is gone,
 * the environment binds a secret reference this release cannot resolve, the stored definitions no
 * longer give the catalog row's fingerprint (an edit not yet reflected in the catalog, which the
 * caller's policy decision and approval were not about), the credential is missing or unreadable,
 * or the arguments cannot be placed safely. `send` uses the SSRF-guarded upstream fetch with no
 * redirect followed, the operation's timeout and the instance's result byte cap.
 */
export function cloudRestAdapter(ctx: GatewayContext): ExecutionAdapter<PreparedRestCall> {
  const store = createApiVaultStore(ctx.db, ctx.now);
  return {
    runtime: 'cloud',

    async prepare({ owner, principal, connection, tool, arguments: args, controls }: ExecutionInput) {
      if (!ctx.config.apiVaultEnabled) {
        return refusal('api_vault_disabled', 'REST connections are turned off on this gateway', 'Ask the operator.');
      }
      const [operation, active] = await Promise.all([
        store.getOperation(owner, connection.id, tool.name),
        store.activeEnvironment(owner, connection.id),
      ]);
      if (!active) {
        return refusal('no_environment', 'The REST connection has no active environment', 'Ask a manager to add one.');
      }
      const selected = await selectEnvironment(store, owner, connection.id, active, controls?.environment);
      if ('ok' in selected) return selected;
      const environment = selected;
      const stale = async () => {
        // The catalog lags behind an edit: mark it stale so the scheduler rebuilds it.
        await markCatalogStale(ctx.db, owner, connection.id, ctx.now()).catch(() => undefined);
        return refusal(
          'stale_definition',
          'The operation or its environment changed after this tool was catalogued, so the call was not sent',
          'A manager must refresh the connection and approve the changed tool; then inspect it again with mcp_get_tool.',
        );
      };
      if (!operation) return stale();
      if (environment.invoke === 'deny') {
        return refusal(
          'policy_denied',
          `Calls in environment "${environment.name}" are not allowed (environment_deny)`,
          'Ask a manager to change the environment, or call without selecting it.',
        );
      }
      const resolved = await resolveCredential(ctx, store, owner, connection.id, environment);
      if ('ok' in resolved) return resolved;
      // The binding joins where the active environment's credential travels (never its value).
      const activeCredential =
        environment.id === active.id
          ? resolved.credential
          : await readEnvironmentCredential(ctx, store, owner, connection.id, active).catch(() => null);
      const current = await operationFingerprint(operation, active, credentialPlacement(activeCredential));
      if (current !== tool.fingerprint) return stale();
      const credential = resolved.credential;

      let projection: CompiledProjection | undefined;
      if (controls?.projection) {
        try {
          projection = compileProjection(controls.projection.syntax, controls.projection.expression);
        } catch (error) {
          if (!isProjectionError(error)) throw error;
          return refusal(
            error.code,
            `The projection is refused: ${error.message}`,
            'Simplify or correct the expression.',
          );
        }
      }
      const paged = pagingFor(operation, controls?.page);
      if ('ok' in paged) return paged;

      let request: BuiltRequest;
      try {
        request = buildRestRequest(operation, environment, args, credential, paged.params ?? {});
      } catch (error) {
        if (error instanceof RequestRefusal) return refusal(error.code, error.message);
        throw error;
      }
      return {
        ok: true,
        call: {
          connectionId: connection.id,
          request,
          credential,
          secrets: credentialSecrets(credential),
          timeoutMs: operation.timeoutMs ?? API_VAULT_LIMITS.defaultTimeoutMs,
          fingerprint:
            environment.id === active.id
              ? tool.fingerprint
              : await operationFingerprint(operation, environment, credentialPlacement(credential)),
          environment: {
            id: environment.id,
            name: environment.name,
            invoke: environment.invoke,
            active: environment.id === active.id,
          },
          principal,
          credentialQuery: environment.credentialQuery,
          ...(projection ? { projection } : {}),
          ...(paged.spec && paged.params
            ? { paging: { spec: paged.spec, params: paged.params, follow: paged.follow } }
            : {}),
          ...(operation.pagination ? { pagination: operation.pagination } : {}),
        },
      };
    },

    async send(call: PreparedRestCall, options: SendOptions): Promise<CallToolResult> {
      return sendRest(ctx, call, options);
    },
  };
}

/** The environment a call is sent in: the active one, or the one it names (refused when unknown). */
async function selectEnvironment(
  store: ReturnType<typeof createApiVaultStore>,
  owner: string,
  connectionId: string,
  active: RestEnvironment,
  name: string | undefined,
): Promise<RestEnvironment | PrepareRefusal> {
  if (name === undefined || name === active.name) return active;
  const named = await store.environmentByName(owner, connectionId, name);
  if (!named) {
    return refusal(
      'environment_not_found',
      `The connection has no environment named "${name}"`,
      'Call without an environment to use the active one, or ask a manager which environments exist.',
    );
  }
  return named;
}

/**
 * The credential the environment's secret reference names: the connection's own sealed credential
 * (`connection:<id>`), or the environment's own slot (`environment:<id>`), opened under the owner,
 * connection and environment. An empty slot, an unreadable one, or any other reference refuses the
 * call before anything is sent; it never falls back to another secret.
 */
async function resolveCredential(
  ctx: GatewayContext,
  store: ReturnType<typeof createApiVaultStore>,
  owner: string,
  connectionId: string,
  environment: RestEnvironment,
): Promise<{ credential: UpstreamCredential } | PrepareRefusal> {
  if (
    environment.secretRef !== connectionSecretRef(connectionId) &&
    environment.secretRef !== environmentSecretRef(environment.id)
  ) {
    return refusal('credential_unusable', "The environment's secret reference cannot be resolved");
  }
  let credential: UpstreamCredential | null = null;
  try {
    credential = await readEnvironmentCredential(ctx, store, owner, connectionId, environment, { reseal: true });
  } catch (error) {
    logFailure('gateway.apivault', 'credential_unreadable', error, { connectionId });
    credential = null;
  }
  if (!credential) {
    return refusal(
      'auth_required',
      `Environment "${environment.name}" has no readable stored credential`,
      'Ask a manager to set one.',
    );
  }
  return { credential };
}

/**
 * The paging a call asked for under its operation's spec, or the refusal: pages are read only for a
 * `read` operation (repeating a write to read more would repeat its effect) that declares a spec.
 */
function pagingFor(
  operation: RestOperation,
  page: RestCallControls['page'],
): { spec?: PaginationSpec; params?: Record<string, string>; follow: number } | PrepareRefusal {
  if (!page) return { follow: 0 };
  if (operation.risk !== 'read') {
    return refusal(
      'pagination_refused',
      'Only read operations can be paged; a write is never repeated to read more',
      'Call without page.',
    );
  }
  if (!operation.pagination) {
    return refusal('pagination_unsupported', 'This operation declares no pagination', 'Call without page.');
  }
  const params = pageParams(operation.pagination, page);
  if (!params.ok) return refusal('invalid_arguments', params.message);
  return { spec: operation.pagination, params: params.params, follow: page.follow ?? 0 };
}

/** The pagination summary a result carries: pages read, items counted, and how to continue. */
interface PaginationSummary {
  pages: number;
  items?: number;
  /** The `page` control that reads the next page, when the API reported one. */
  next: { cursor: string } | { page: number } | { offset: number } | null;
  /** Whether more pages follow (for a `link` API, continue with `page.follow`). */
  more: boolean;
  stop?: string;
}

function nextControl(spec: PaginationSpec, params: Record<string, string> | undefined): PaginationSummary['next'] {
  if (!params) return null;
  switch (spec.style) {
    case 'cursor':
      return params[spec.cursorParam] === undefined ? null : { cursor: params[spec.cursorParam] as string };
    case 'page':
      return params[spec.pageParam] === undefined ? null : { page: Number(params[spec.pageParam]) };
    case 'offset':
      return params[spec.offsetParam] === undefined ? null : { offset: Number(params[spec.offsetParam]) };
    default:
      return null;
  }
}

/** A page as read: status, kept headers, and the body as the agent would see it. */
interface ReadPage {
  status: number;
  headers: Record<string, string>;
  rawHeaders: Headers;
  bytes: Uint8Array;
  contentType: string;
  shaped: { body: unknown; bodyOmitted?: BodyOmitted };
}

/** Whether this instance stores binary and oversized answers as artifacts for this caller. */
function artifactsFor(ctx: GatewayContext, principal: Principal): boolean {
  return ctx.config.artifactsEnabled && ctx.artifacts !== undefined && principal.kind !== 'enterprise';
}

/**
 * Send the prepared call and shape its answer (ADR 0033, 0034). One request, or with `page.follow`
 * up to that many more for a `read` operation, all under one deadline (the operation's timeout),
 * the call's request budget (each page is one request) and one byte budget. Each answer is scrubbed
 * as it is read; then, in order: pages are merged into one item list, the projection is applied,
 * and a body that is binary or still larger than the result cap is stored as an artifact of the
 * caller (when this instance serves artifacts) or withheld or refused.
 */
async function sendRest(ctx: GatewayContext, call: PreparedRestCall, options: SendOptions): Promise<CallToolResult> {
  const { request, secrets } = call;
  const inlineCap = ctx.config.upstreamMaxResultBytes;
  const artifacts = artifactsFor(ctx, call.principal);
  const ceiling = Math.min(
    MAX_UPSTREAM_MAX_RESULT_BYTES,
    artifacts ? ctx.config.artifactsMaxBytes : Number.MAX_SAFE_INTEGER,
  );
  // Bytes one call may read in all: the result cap, more when the answer may be reduced by a
  // projection or stored as an artifact (never past the hard ceiling); every page draws from it.
  let byteBudget = Math.max(
    inlineCap,
    Math.min(ceiling, Math.max(call.projection ? inlineCap * PROJECTION_READ_FACTOR : 0, artifacts ? ceiling : 0)),
  );
  const deadline = Date.now() + call.timeoutMs;

  const readPage = async (url: string): Promise<ReadPage> => {
    // No redirect is ever followed: a 3xx answer is refused, so neither the credential nor the
    // request can be moved to another origin or path. Private destinations follow the operator's
    // opt-in like every upstream connection; the guard checks the address again at send time.
    const fetch = options.instrument(
      ctx.upstreamFetch(request.credentialHeaders, {
        maxRedirects: 0,
        timeoutMs: Math.max(1, deadline - Date.now()),
        maxResponseBytes: byteBudget,
      }),
    );
    let response: Response;
    let bytes: Uint8Array;
    try {
      response = await fetch(url, {
        method: request.method,
        headers: request.headers,
        body: request.body,
        signal: options.signal,
      });
      if (response.status === 401 || response.status === 403) {
        await response.body?.cancel().catch(() => undefined);
        throw new UpstreamError(
          'auth_required',
          `Upstream server refused the stored credential (HTTP ${response.status}); check or replace it`,
          response.status,
        );
      }
      bytes = new Uint8Array(await response.arrayBuffer());
    } catch (error) {
      throw sendFailure(error, options.signal);
    }
    byteBudget -= bytes.byteLength;
    const contentType = (response.headers.get('content-type') ?? '').trim();
    return {
      status: response.status,
      headers: headersOf(response, secrets),
      rawHeaders: response.headers,
      bytes,
      contentType,
      shaped: bodyOf(bytes, contentType, secrets),
    };
  };

  const first = await readPage(request.url.href);
  let page = first;
  let body: unknown = first.shaped.body;
  let bodyOmitted: 'binary' | 'empty' | 'too_large' | 'redacted' | undefined = first.shaped.bodyOmitted;
  let pagination: PaginationSummary | undefined;
  let merged = false;
  const spec = call.paging?.spec ?? call.pagination;
  if (spec && bodyOmitted === undefined && first.status >= 200 && first.status < 300) {
    const followed = await followPages(spec, call, first, readPage, deadline, () => byteBudget);
    page = followed.last;
    pagination = followed.summary;
    if (followed.items) {
      body = followed.items;
      merged = true;
    }
  }

  const ok = page.status >= 200 && page.status < 300;
  let artifact: Record<string, unknown> | undefined;
  if (call.projection && ok && bodyOmitted === undefined) {
    if (!JSON_TYPE.test(first.contentType) && !merged) {
      return toolError(
        'invalid_projection',
        'The response body is not JSON, so the projection cannot apply',
        undefined,
        {
          status: page.status,
        },
      );
    }
    try {
      body = call.projection.evaluate(body);
    } catch (error) {
      if (!isProjectionError(error)) throw error;
      return toolError(error.code, `The projection could not be applied: ${error.message}`);
    }
  }
  const size =
    bodyOmitted === undefined ? new TextEncoder().encode(JSON.stringify(body)).byteLength : first.bytes.byteLength;
  if (bodyOmitted === 'binary' || (bodyOmitted === undefined && size > inlineCap)) {
    if (!artifacts) {
      if (bodyOmitted !== 'binary') {
        throw mayHaveRun(new UpstreamError('too_large', 'Upstream response was too large'));
      }
    } else {
      const stored = await storeAnswer(ctx, call, bodyOmitted === 'binary' ? first : null, body);
      if (stored.ok) {
        artifact = stored.artifact;
        body = null;
        bodyOmitted = bodyOmitted === 'binary' ? 'binary' : 'too_large';
      } else if (stored.redacted) {
        body = null;
        bodyOmitted = 'redacted';
      } else {
        return toolError(stored.code, stored.message, 'The upstream answered; the gateway could not store its body.', {
          status: page.status,
        });
      }
    }
  }
  const structured: Record<string, unknown> = {
    status: page.status,
    headers: page.headers,
    body,
    ...(bodyOmitted ? { bodyOmitted } : {}),
    ...(bodyOmitted === 'binary' && !artifact
      ? { notice: 'Binary bodies are returned as artifacts only where this gateway serves artifacts' }
      : {}),
    ...(artifact ? { artifact } : {}),
    ...(pagination ? { pagination } : {}),
  };
  // Every string was scrubbed already. The serialized text is checked once more, decoded too: if
  // any form of the credential still shows, the answer is withheld rather than patched, so the
  // result never depends on a replacement inside JSON syntax.
  let serialized = JSON.stringify(structured);
  let result: Record<string, unknown> = structured;
  if (revealsSecret(serialized, secrets)) {
    result = { status: page.status, headers: {}, body: null, bodyOmitted: 'redacted' };
    serialized = JSON.stringify(result);
  }
  return {
    content: [{ type: 'text', text: serialized }],
    structuredContent: result,
    ...(ok ? {} : { isError: true }),
    ...(artifact ? { _meta: NO_STORE_META } : {}),
  };
}

/**
 * Read further pages under the spec: only for a call that asked to follow (and so only a `read`
 * operation), within its deadline and byte budget. Without `follow` it only tells the caller how to
 * continue. With it, each page's items are merged into one list; the walk stops at the API's last
 * page, at `follow` extra pages, at the spec's caps, when the deadline or byte budget is spent, and
 * at a page that fails, is not JSON or has no item list, keeping what was read before it.
 */
async function followPages(
  spec: PaginationSpec,
  call: PreparedRestCall,
  first: ReadPage,
  readPage: (url: string) => Promise<ReadPage>,
  deadline: number,
  bytesLeft: () => number,
): Promise<{ last: ReadPage; summary: PaginationSummary; items?: unknown[] }> {
  const original = call.request.url;
  const follow = call.paging?.follow ?? 0;
  let params: Record<string, string> = { ...(call.paging?.params ?? {}) };
  let path: string | undefined;
  let state: PaginationState = INITIAL_PAGINATION_STATE;
  let current = first;
  const items: unknown[] | undefined = follow > 0 ? (itemsOf(spec, first.shaped.body) ?? undefined) : undefined;
  const done = (stop: string | undefined, next: PaginationSummary['next'], more: boolean) => ({
    last: current,
    summary: {
      pages: state.pages,
      ...(items ? { items: items.length } : state.items > 0 ? { items: state.items } : {}),
      next,
      more,
      ...(stop ? { stop } : {}),
    },
    ...(items ? { items } : {}),
  });
  for (let read = 0; ; read += 1) {
    const step = nextPage(
      spec,
      {
        url: original.href,
        params,
        ...(path ? { path } : {}),
        // A next link never hands the credential's parameter (or any secret) back to the call.
        omit: { credentialParam: call.credentialQuery, secrets: call.secrets },
      },
      { status: current.status, headers: current.rawHeaders, body: current.shaped.body },
      state,
    );
    state = step.state;
    if (step.next === null) return done(step.stop, null, false);
    const nextControlValue = nextControl(spec, step.next.params);
    if (read >= follow || !items) return done(undefined, nextControlValue, true);
    if (Date.now() >= deadline || bytesLeft() <= 0) return done('budget', nextControlValue, true);
    const url = new URL(original.href);
    if (spec.style === 'link') {
      // The link's own query (checked by safeNextLink: same origin, under the path prefix, bounded)
      // replaces the request's. The credential's query parameter, when it travels in one, is set
      // again from the credential, never taken from the answer.
      url.search = '';
      if (step.next.path) url.pathname = step.next.path;
      for (const [key, value] of Object.entries(step.next.params)) url.searchParams.set(key, value);
      if (call.credentialQuery !== null) {
        url.searchParams.set(call.credentialQuery, original.searchParams.get(call.credentialQuery) ?? '');
      }
    } else {
      for (const [key, value] of Object.entries(step.next.params)) url.searchParams.set(key, value);
    }
    params = { ...step.next.params };
    path = step.next.path ?? path;
    current = await readPage(url.href);
    const pageItems = current.shaped.bodyOmitted === undefined ? itemsOf(spec, current.shaped.body) : null;
    if (current.status < 200 || current.status > 299 || !pageItems) {
      state = { pages: state.pages + 1, items: state.items };
      return done(current.status < 200 || current.status > 299 ? 'error_status' : 'items_not_found', null, false);
    }
    const room = spec.maxItems - items.length;
    items.push(...pageItems.slice(0, Math.max(0, room)));
  }
}

/** The item list of a page under the spec (`itemsPath`, or the body itself), or null. */
function itemsOf(spec: PaginationSpec, body: unknown): unknown[] | null {
  if (spec.itemsPath === undefined) return Array.isArray(body) ? body : null;
  try {
    const items = compileProjection('jmespath', spec.itemsPath, { maxExpressionLength: 256 }).evaluate(body);
    return Array.isArray(items) ? items : null;
  } catch (error) {
    if (isProjectionError(error)) return null;
    throw error;
  }
}

/**
 * Store an answer as an artifact of the caller: the raw bytes of a binary body, or the scrubbed
 * JSON or text of an oversized one. Bytes cannot be patched, so a body that holds any form of the
 * credential (decoded too) is withheld instead of stored.
 */
async function storeAnswer(
  ctx: GatewayContext,
  call: PreparedRestCall,
  binary: ReadPage | null,
  body: unknown,
): Promise<
  | { ok: true; artifact: Record<string, unknown> }
  | { ok: false; redacted: true }
  | { ok: false; redacted?: false; code: string; message: string }
> {
  let bytes: Uint8Array;
  let contentType: string | null;
  if (binary) {
    bytes = binary.bytes;
    contentType = binary.contentType || null;
  } else {
    // Already scrubbed string by string; checked again whole, as the agent would read the file.
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    bytes = new TextEncoder().encode(text);
    contentType = typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/json';
  }
  // The store refuses (`redacted`) bytes that hold any form of the credential, decoded too.
  const stored = await storeBinaryResult(
    ctx.artifacts,
    { principal: call.principal, scope: budgetScope(call.principal) },
    bytes,
    { contentType, connectionId: call.connectionId, secrets: call.secrets },
  );
  if (!stored.ok && stored.code === 'redacted') return { ok: false, redacted: true };
  if (!stored.ok) return { ok: false, code: stored.code, message: stored.message };
  return {
    ok: true,
    artifact: {
      artifactId: stored.artifactId,
      bytes: stored.bytes,
      contentType: stored.contentType,
      sha256: stored.sha256,
      expiresAt: stored.expiresAt,
      ...(stored.download ? { download: stored.download } : {}),
    },
  };
}
