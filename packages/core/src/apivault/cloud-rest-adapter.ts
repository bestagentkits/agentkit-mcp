import type { CallToolResult } from '@modelcontextprotocol/server';
import { markCatalogStale } from '../catalog/refresh-state.js';
import type { GatewayContext } from '../modules/gateway/context.js';
import { SafeFetchError } from '../net/errors.js';
import { logFailure } from '../observability/log-line.js';
import { credentialSecrets, type UpstreamCredential } from '../upstream/credential.js';
import { noteToolCallFailure, scrubUpstreamContent, stripSecrets, UpstreamError } from '../upstream/upstream-error.js';
import type { ExecutionAdapter, ExecutionInput, PrepareRefusal, SendOptions } from './execution-adapter.js';
import { API_VAULT_LIMITS } from './model.js';
import { type BuiltRequest, buildRestRequest, RequestRefusal } from './request-builder.js';
import { operationFingerprint } from './rest-catalog.js';
import { connectionSecretRef, createApiVaultStore } from './store.js';

/** A REST call ready to send: the built request and the credential values to scrub from its answer. */
export interface PreparedRestCall {
  connectionId: string;
  request: BuiltRequest;
  credential: UpstreamCredential;
  secrets: string[];
  timeoutMs: number;
}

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

/** Every string of a parsed JSON value scrubbed (keys too), or null when it is nested too deep. */
function scrubJson(value: unknown, secrets: readonly string[], depth = 0): { value: unknown } | null {
  if (depth > MAX_BODY_DEPTH) return null;
  if (typeof value === 'string') return { value: scrubUpstreamContent(value, secrets) };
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
      out[scrubUpstreamContent(key, secrets)] = scrubbed.value;
    }
    return { value: out };
  }
  return { value };
}

/** The response body as the agent sees it: parsed JSON, text, or null with the reason. */
function bodyOf(
  bytes: Uint8Array,
  contentType: string,
  secrets: readonly string[],
): { body: unknown; bodyOmitted?: 'binary' | 'empty' } {
  if (bytes.byteLength === 0) return { body: null, bodyOmitted: 'empty' };
  const textual = contentType === '' || JSON_TYPE.test(contentType) || TEXT_TYPE.test(contentType);
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: !textual || contentType === '' }).decode(bytes);
  } catch {
    // Not UTF-8 text: binary content is not passed on in this release (nothing in it could be
    // checked for the credential).
    return { body: null, bodyOmitted: 'binary' };
  }
  if (!textual) return { body: null, bodyOmitted: 'binary' };
  // Raw text first, so a secret is gone even where JSON escapes would have hidden it from a string
  // check; then every parsed string, which catches a secret only the escapes spelled out.
  const scrubbedText = scrubUpstreamContent(text, secrets);
  if (JSON_TYPE.test(contentType)) {
    try {
      const parsed = scrubJson(JSON.parse(scrubbedText), secrets);
      if (parsed) return { body: parsed.value };
    } catch {
      // Not valid JSON despite its type: passed on as text.
    }
  }
  return { body: scrubbedText };
}

function headersOf(response: Response, secrets: readonly string[]): Record<string, string> {
  const kept: Record<string, string> = {};
  for (const [name, value] of response.headers) {
    if (!RESPONSE_HEADERS.has(name)) continue;
    kept[name] = scrubUpstreamContent(value, secrets).slice(0, MAX_HEADER_VALUE_CHARS);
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

    async prepare({ owner, connection, tool, arguments: args }: ExecutionInput) {
      if (!ctx.config.apiVaultEnabled) {
        return refusal('api_vault_disabled', 'REST connections are turned off on this gateway', 'Ask the operator.');
      }
      const [operation, environment] = await Promise.all([
        store.getOperation(owner, connection.id, tool.name),
        store.activeEnvironment(owner, connection.id),
      ]);
      if (!environment) {
        return refusal('no_environment', 'The REST connection has no active environment', 'Ask a manager to add one.');
      }
      if (environment.secretRef !== connectionSecretRef(connection.id)) {
        return refusal('credential_unusable', "The environment's secret reference cannot be resolved");
      }
      const current = operation ? await operationFingerprint(operation, environment) : null;
      if (current !== tool.fingerprint) {
        // The catalog lags behind an edit: mark it stale so the scheduler rebuilds it.
        await markCatalogStale(ctx.db, owner, connection.id, ctx.now()).catch(() => undefined);
        return refusal(
          'stale_definition',
          'The operation or its environment changed after this tool was catalogued, so the call was not sent',
          'A manager must refresh the connection and approve the changed tool; then inspect it again with mcp_get_tool.',
        );
      }
      let credential: UpstreamCredential | null;
      try {
        credential = await ctx.connections.getCredential(owner, connection.id, { reseal: true });
      } catch (error) {
        logFailure('gateway.apivault', 'credential_unreadable', error, { connectionId: connection.id });
        credential = null;
      }
      if (!credential) {
        return refusal(
          'auth_required',
          'The connection has no readable stored credential',
          'Ask a manager to set one.',
        );
      }
      let request: BuiltRequest;
      try {
        request = buildRestRequest(operation as NonNullable<typeof operation>, environment, args, credential);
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
          timeoutMs: operation?.timeoutMs ?? API_VAULT_LIMITS.defaultTimeoutMs,
        },
      };
    },

    async send(call: PreparedRestCall, options: SendOptions): Promise<CallToolResult> {
      const { request, secrets } = call;
      // No redirect is ever followed: a 3xx answer is refused, so neither the credential nor the
      // request can be moved to another origin or path. Private destinations follow the operator's
      // opt-in like every upstream connection; the guard checks the address again at send time.
      const fetch = options.instrument(
        ctx.upstreamFetch(request.credentialHeaders, {
          maxRedirects: 0,
          timeoutMs: call.timeoutMs,
          maxResponseBytes: ctx.config.upstreamMaxResultBytes,
        }),
      );
      let response: Response;
      let bytes: Uint8Array;
      try {
        response = await fetch(request.url.href, {
          method: request.method,
          headers: request.headers,
          body: request.body,
          signal: options.signal,
        });
        if (response.status === 401) {
          await response.body?.cancel().catch(() => undefined);
          throw new UpstreamError(
            'auth_required',
            'Upstream server requires authentication (HTTP 401); check or replace the stored credential',
            401,
          );
        }
        bytes = new Uint8Array(await response.arrayBuffer());
      } catch (error) {
        throw sendFailure(error, options.signal);
      }
      const contentType = (response.headers.get('content-type') ?? '').trim();
      const structured = {
        status: response.status,
        headers: headersOf(response, secrets),
        ...bodyOf(bytes, contentType, secrets),
      };
      // Every string was scrubbed already. The serialized text is checked once more: if any form of
      // the credential still shows (one only JSON escaping spelled out), the answer is withheld
      // rather than patched, so the result never depends on a replacement inside JSON syntax.
      let serialized = JSON.stringify(structured);
      let result: Record<string, unknown> = structured;
      if (stripSecrets(serialized, secrets) !== serialized) {
        result = { status: response.status, headers: {}, body: null, bodyOmitted: 'redacted' };
        serialized = JSON.stringify(result);
      }
      const ok = response.status >= 200 && response.status < 300;
      return {
        content: [{ type: 'text', text: serialized }],
        structuredContent: result,
        ...(ok ? {} : { isError: true }),
      };
    },
  };
}
