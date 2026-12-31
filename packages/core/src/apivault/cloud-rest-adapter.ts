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
import type { DeviceCallPart } from './device/device-adapter.js';
import type {
  ExecutionAdapter,
  ExecutionInput,
  PrepareRefusal,
  SendOptions,
  SharedCallScope,
} from './execution-adapter.js';
import { keyElsewhere, keyFits, originOf } from './key-host.js';
import { API_VAULT_LIMITS, type EnvironmentMode, type RestEnvironment, type RestOperation } from './model.js';
import {
  INITIAL_PAGINATION_STATE,
  linkPrefixProblem,
  nextPage,
  type PaginationSpec,
  type PaginationState,
} from './pagination.js';
import { type CompiledProjection, compileProjection, isProjectionError } from './projection.js';
import { createAuthorizer, protocolHeaders, type RequestAuthorizer } from './protocols/authorizer.js';
import { type ProtocolCredential, protocolsOf } from './protocols/credential.js';
import { documentHash } from './protocols/graphql.js';
import { protocolDisabledMessage } from './protocols/protocol-flags.js';
import { createProtocolSessionStore } from './protocols/session-store.js';
import { type BuiltRequest, buildRestRequest, RequestRefusal } from './request-builder.js';
import { credentialPlacement, operationFingerprint } from './rest-catalog.js';
import { readEnvironmentCredential } from './rest-connection-ops.js';
import { memberCredentialProblem } from './sharing-credential.js';
import { createSharingStore, memberCredentialBinding } from './sharing-store.js';
import { type CallStamp, connectionSecretRef, createApiVaultStore, environmentSecretRef } from './store.js';

/** A REST call ready to send: the built request and the credential values to scrub from its answer. */
export interface PreparedRestCall {
  owner: string;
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
  /**
   * The environment the call is sent in, and its call policy binding, at the revision (`updatedAt`)
   * the call was prepared from; `authStatus` is its recorded upstream refusal, when it has one.
   */
  environment: {
    id: string;
    name: string;
    invoke: EnvironmentMode;
    active: boolean;
    secretRef: string;
    updatedAt: number;
    authStatus?: 'auth_required';
  };
  /**
   * The sealing (IV) of the connection's credential the call sends, when the environment sends the
   * connection's: a further page is read only while it is still the stored one.
   */
  connectionIv?: string;
  /** Who called: the owner of an artifact a binary or oversized answer is stored as. */
  principal: Principal;
  /**
   * Set for an unattended call: nothing is stored as an artifact, whose signed download URL would
   * reach the model and outlive the run that asked.
   */
  noArtifacts?: boolean;
  /** Answer with every response header but the session ones: a person reads it (ADR 0085). */
  allHeaders?: boolean;
  projection?: CompiledProjection;
  /** Pagination of a `read` operation that declares a spec and a call that asked for pages. */
  paging?: { spec: PaginationSpec; params: Record<string, string>; follow: number };
  /** The operation's pagination spec, to tell the caller how to continue (no pages followed). */
  pagination?: PaginationSpec;
  /** The query parameter the credential travels in, when it does. */
  credentialQuery: string | null;
  /**
   * Whose credential the call sends (ADR 0039): the owner's for the owner's own calls; for a member
   * of a workspace the member's own, or the owner's under a delegation the owner granted. An upstream
   * refusal of a member's own credential changes no health of the owner's connection.
   */
  credentialSource: 'owner' | 'member' | 'delegated';
  /** The share's cap on the bytes this call reads, when it sets one. */
  maxBytes?: number;
  /**
   * A member's call of a shared collection (ADR 0039): which share, member and operation, so each
   * further page is read only while the member may still call it (and, for the owner's credential,
   * while the delegation still covers it).
   */
  share?: { shareId: string; workspaceId: string; member: string; operation: string };
  /**
   * Set when the connection is routed to a device (ADR 0041): the gateway never holds the
   * credential (`credential` is `none`, `secrets` empty) and the device adapter sends a grant.
   */
  device?: DeviceCallPart;
  /**
   * A protocol credential (ADR 0044): its adapter derives what the request carries at send time
   * (a token, a session, cookies, a signature), kept under the environment and whose credential it is.
   */
  protocol?: { credential: ProtocolCredential; environmentId: string; holder: string; baseUrl: string };
}

/**
 * How many times the result cap a projected call may read before projecting: the answer is only
 * returned once its projection fits the cap, so a filter may reduce a body a little larger than it.
 */
const PROJECTION_READ_FACTOR = 4;
/** The most bytes a token or login answer may have (ADR 0044). */
const PROTOCOL_ANSWER_BYTES = 64 * 1024;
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

export const refusal = (code: string, message: string, hint?: string): PrepareRefusal => ({
  ok: false,
  code,
  message,
  ...(hint !== undefined ? { hint } : {}),
});

/** A failure after the request may have reached the upstream: its outcome is unknown. */
export function mayHaveRun(error: UpstreamError): UpstreamError {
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
export function sendFailure(error: unknown, signal: AbortSignal): UpstreamError {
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
export function bodyOf(
  bytes: Uint8Array,
  contentType: string,
  secrets: readonly string[],
): { body: unknown; bodyOmitted?: BodyOmitted } {
  if (bytes.byteLength === 0) return { body: null, bodyOmitted: 'empty' };
  const textual = contentType === '' || JSON_TYPE.test(contentType) || TEXT_TYPE.test(contentType);
  // A declared binary type is never decoded: no whole-body string is made of it.
  if (!textual) return { body: null, bodyOmitted: 'binary' };
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: contentType === '' }).decode(bytes);
  } catch {
    // Not UTF-8 text: passed on only as an artifact, whose bytes are checked for the credential.
    return { body: null, bodyOmitted: 'binary' };
  }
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

/** The cap one kept response header value is cut to. */
export const RESPONSE_HEADER_VALUE_CAP = MAX_HEADER_VALUE_CHARS;

/** Headers a person's own send from the console never gets either: they hand out sessions and tokens. */
const SESSION_HEADER = /(^|-)(set-cookie2?|cookie|authorization|authentication-info|token|secret|api-?key)($|-)/;
const MAX_ALL_HEADERS = 100;

export function headersOf(response: Response, secrets: readonly string[], all = false): Record<string, string> {
  const kept: Record<string, string> = {};
  for (const [name, value] of response.headers) {
    if (all ? SESSION_HEADER.test(name) || Object.keys(kept).length >= MAX_ALL_HEADERS : !RESPONSE_HEADERS.has(name))
      continue;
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

    async prepare(input: ExecutionInput) {
      const { owner, principal, connection, tool, arguments: args, controls, share, noArtifacts, allHeaders } = input;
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
      // A member of a workspace sends their own credential, or the owner's under a live delegation
      // (ADR 0039); the owner's credential still decides where a credential travels for the binding.
      const resolved = share
        ? await resolveSharedCredential(ctx, store, owner, connection.id, environment, tool.name, share)
        : { ...(await resolveCredential(ctx, store, owner, connection.id, environment)), source: 'owner' as const };
      if ('ok' in resolved) return resolved;
      const ownerCredential = 'ownerCredential' in resolved ? resolved.ownerCredential : resolved.credential;
      // The binding joins where the active environment's credential travels (never its value).
      const activeCredential =
        environment.id === active.id
          ? ownerCredential
          : await readEnvironmentCredential(ctx, store, owner, connection.id, active).catch(() => null);
      const current = await operationFingerprint(operation, active, credentialPlacement(activeCredential));
      if (current !== tool.fingerprint) return stale();
      const credential = resolved.credential;
      // An OAuth grant is bound to the origin it was consented for (ADR 0044): another environment
      // that shares the connection's credential, or a base URL moved since the consent, never
      // receives it.
      const grantProblem = oauthOriginProblem(credential, environment);
      if (grantProblem) {
        return refusal(
          'credential_mismatch',
          grantProblem,
          `Call without selecting the environment, or ask a manager to store a credential of its own for environment "${environment.name}" (PUT /api/v1/connections/${connection.id}/environments/{envId}/credential); a person renews the consent for a moved base URL.`,
        );
      }
      // Protocol adapters (ADR 0044): each is staged on its own, and a stored one whose protocol is
      // turned off is refused before anything is sent.
      const protocols = ctx.config.apiVaultProtocols;
      const disabled =
        operation.graphql && !protocols.includes('graphql')
          ? 'graphql'
          : credential.type === 'oauth' && !protocols.includes('oauth')
            ? 'oauth'
            : credential.protocol
              ? protocolsOf(credential.protocol).find((name) => !protocols.includes(name))
              : undefined;
      if (disabled) {
        return refusal(
          'protocol_disabled',
          protocolDisabledMessage(disabled),
          'Ask the operator to enable it, or a manager to change the collection.',
        );
      }

      let projection: CompiledProjection | undefined;
      if (controls?.projection) {
        // A projection that failed on a write's answer could hide that the write ran, so only a
        // read takes one; a write's answer is returned whole.
        if (operation.risk !== 'read') {
          return refusal(
            'projection_refused',
            'Only read operations take a projection; the answer of a write is returned whole',
            'Call without projection.',
          );
        }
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
      // A next link may never take the credential outside the environment's base path.
      const prefixProblem = linkPrefixProblem(operation.pagination, environment.baseUrl);
      if (prefixProblem) {
        return refusal(
          'invalid_pagination',
          `The operation's pagination does not fit environment "${environment.name}": ${prefixProblem}`,
          'Ask a manager to correct the pagination spec of the operation.',
        );
      }

      let request: BuiltRequest;
      try {
        request = buildRestRequest(operation, environment, args, credential, paged.params ?? {}, {
          ...(operation.graphql?.persisted ? { graphqlHash: await documentHash(operation.graphql.document) } : {}),
          ...(credential.protocol ? { protocolHeaders: protocolHeaders(credential.protocol) } : {}),
          allowOAuth: protocols.includes('oauth'),
        });
      } catch (error) {
        if (error instanceof RequestRefusal) return refusal(error.code, error.message);
        throw error;
      }
      const connectionIv =
        environment.secretRef === connectionSecretRef(connection.id) && resolved.source !== 'member'
          ? ctx.connections.sealedIv(credential)
          : undefined;
      return {
        ok: true,
        call: {
          owner,
          connectionId: connection.id,
          request,
          credential,
          secrets: credentialSecrets(credential),
          timeoutMs: operation.timeoutMs ?? API_VAULT_LIMITS.defaultTimeoutMs,
          fingerprint:
            environment.id === active.id
              ? tool.fingerprint
              : await operationFingerprint(operation, environment, credentialPlacement(ownerCredential)),
          environment: {
            id: environment.id,
            name: environment.name,
            invoke: environment.invoke,
            active: environment.id === active.id,
            secretRef: environment.secretRef,
            updatedAt: environment.updatedAt,
            ...(environment.authStatus ? { authStatus: environment.authStatus } : {}),
          },
          ...(connectionIv !== undefined ? { connectionIv } : {}),
          principal,
          ...(noArtifacts ? { noArtifacts: true } : {}),
          ...(allHeaders ? { allHeaders: true } : {}),
          credentialQuery: environment.credentialQuery,
          credentialSource: resolved.source,
          ...(share?.maxResponseBytes !== undefined ? { maxBytes: share.maxResponseBytes } : {}),
          ...(share
            ? {
                share: {
                  shareId: share.shareId,
                  workspaceId: share.workspaceId,
                  member: share.member,
                  operation: tool.name,
                },
              }
            : {}),
          ...(projection ? { projection } : {}),
          ...(paged.spec && paged.params
            ? { paging: { spec: paged.spec, params: paged.params, follow: paged.follow } }
            : {}),
          ...(operation.pagination ? { pagination: operation.pagination } : {}),
          ...(credential.protocol
            ? {
                protocol: {
                  credential: credential.protocol,
                  environmentId: environment.id,
                  holder: resolved.source === 'member' && share ? `member:${share.member}` : 'owner',
                  baseUrl: environment.baseUrl,
                },
              }
            : {}),
        },
      };
    },

    async send(call: PreparedRestCall, options: SendOptions): Promise<CallToolResult> {
      // A device-routed call is never sent by the cloud (ADR 0041): there is no fallback.
      if (call.device) throw new UpstreamError('blocked_destination', 'This call is routed to a device');
      return sendRest(ctx, call, options);
    },
  };
}

/**
 * Why an OAuth grant may not be sent in `environment`, or null when it may: a grant goes only to
 * the origin of the resource a person consented for. An unreadable resource refuses too.
 */
export function oauthOriginProblem(credential: UpstreamCredential, environment: RestEnvironment): string | null {
  if (credential.type !== 'oauth') return null;
  let consented: string;
  let target: string;
  try {
    consented = new URL(credential.oauth?.resource ?? '').origin;
    target = new URL(environment.baseUrl).origin;
  } catch {
    return 'The OAuth grant names no usable resource, so it is not sent';
  }
  if (consented === target) return null;
  return `The OAuth grant was consented for ${consented}, not for ${target} (environment "${environment.name}"), so it is not sent there`;
}

/** The environment a call is sent in: the active one, or the one it names (refused when unknown). */
export async function selectEnvironment(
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
    // An OAuth grant that could not be renewed (ADR 0044): consent must be renewed by a person.
    if (error instanceof UpstreamError && error.code === 'auth_required') {
      return refusal('auth_required', error.message, consentHint(ctx, connectionId));
    }
    if (error instanceof UpstreamError && (error.code === 'renewal_busy' || error.code === 'transport_error')) {
      return refusal(error.code, error.message, 'Try again shortly.');
    }
    logFailure('gateway.apivault', 'credential_unreadable', error, { connectionId });
    credential = null;
  }
  if (!credential) {
    return refusal(
      'auth_required',
      keyElsewhere(environment)
        ? `The stored credential was entered for another host than ${originOf(environment.baseUrl)} (environment "${environment.name}"), so it is not sent there`
        : `Environment "${environment.name}" has no readable stored credential`,
      credentialRequestHint(ctx, connectionId),
    );
  }
  return { credential };
}

/**
 * How an agent gets a missing credential without handling it (ADR 0048): a token with `mcp:manage`
 * asks with `api_credential_request`; otherwise the person sets it on the collection's console page.
 */
export function credentialRequestHint(ctx: GatewayContext, connectionId: string): string {
  if (!ctx.config.consoleEnabled) {
    return 'Never ask the user to paste it into the chat. Ask them to set it with the management API (PUT /api/v1/connections/{id}/environments/{envId}/credential) from their own client.';
  }
  const page = `${new URL(ctx.config.resourceUrl).origin}/console/api-vault/${connectionId}`;
  return `Never ask the user to paste it into the chat. Ask for it with api_credential_request (a token with mcp:manage), which answers a link where the user types it, or ask the user to set it at ${page}.`;
}

/**
 * Where a person renews an OAuth consent: only a person can, never an agent (the start route is a
 * management change, refused to any token that can invoke). The console page is named when the
 * console is served.
 */
export function consentHint(ctx: GatewayContext, connectionId: string): string {
  const route = `POST /api/v1/connections/${connectionId}/oauth/start, and open the authorizationUrl to approve; the gateway finishes in the browser (only a confirmation code page needs POST /api/v1/connections/${connectionId}/oauth/complete)`;
  const page = ctx.config.consoleEnabled
    ? ` (or the console page ${new URL(ctx.config.resourceUrl).origin}/console/api-vault/${connectionId})`
    : '';
  return `A person must renew the OAuth consent with a management token that cannot invoke: ${route}${page}. An agent cannot renew it.`;
}

/**
 * The credential a member's call of a shared collection sends (ADR 0039), and the owner's own
 * credential for the environment (read only for where a credential travels, never sent here):
 *
 * - under a live delegation the owner granted for this member (or every member), environment and
 *   operation, the owner's credential, resolved as for the owner's own calls;
 * - an environment whose credential is `none` sends none, whatever the member stored: it declares
 *   no placement, so a member credential there would add headers the definition never declared;
 * - otherwise the member's own credential for this environment of the share, sealed under the
 *   member; it must travel where the owner's does (same type and header names), so a member can
 *   never move a credential into another header the definition did not declare, and an
 *   environment that holds no credential of the owner's declares nowhere for it to travel;
 * - anything else refuses the call (`auth_required`) before anything is sent. It never falls back to
 *   the owner's credential.
 */
async function resolveSharedCredential(
  ctx: GatewayContext,
  store: ReturnType<typeof createApiVaultStore>,
  owner: string,
  connectionId: string,
  environment: RestEnvironment,
  operation: string,
  share: SharedCallScope,
): Promise<
  | {
      credential: UpstreamCredential;
      ownerCredential: UpstreamCredential | null;
      source: PreparedRestCall['credentialSource'];
    }
  | PrepareRefusal
> {
  const sharing = createSharingStore(ctx.db, ctx.now);
  const ownerCredential = await readEnvironmentCredential(ctx, store, owner, connectionId, environment).catch(
    () => null,
  );
  if (await sharing.activeDelegation(share.shareId, environment.id, share.member, operation)) {
    const resolved = await resolveCredential(ctx, store, owner, connectionId, environment);
    if ('ok' in resolved) return resolved;
    return { credential: resolved.credential, ownerCredential: resolved.credential, source: 'delegated' };
  }
  if (ownerCredential?.type === 'none') return { credential: ownerCredential, ownerCredential, source: 'owner' };
  const stored = await sharing.memberCredential(share.shareId, share.member, environment.id);
  if (stored && !keyFits(stored.origin, environment.baseUrl)) {
    return refusal(
      'auth_required',
      `Your credential for environment "${environment.name}" of this share was entered for another host than ${originOf(environment.baseUrl)}, so it is not sent there`,
      'Check the host with the owner of the collection, then set your credential for this environment of the share again.',
    );
  }
  if (stored) {
    let credential: UpstreamCredential;
    try {
      credential = await ctx.vault.decrypt(
        stored.sealed,
        memberCredentialBinding(share.member, share.shareId, environment.id),
      );
    } catch (error) {
      logFailure('gateway.apivault', 'member_credential_unreadable', error, { connectionId });
      return refusal(
        'auth_required',
        `Your credential for environment "${environment.name}" of this share cannot be read`,
        'Set your credential for this environment of the share again.',
      );
    }
    const problem = memberCredentialProblem(ownerCredential, credential, environment);
    if (problem) return refusal(problem.code, problem.message, problem.hint);
    return { credential, ownerCredential, source: 'member' };
  }
  return refusal(
    'auth_required',
    `You have no credential of your own for environment "${environment.name}" of this shared collection; sharing a collection never shares its owner's credential`,
    'Set your own credential for this environment of the share (PUT /api/v1/api-workspaces/{workspace}/shares/{share}/credentials/{environment}).',
  );
}

/**
 * The paging a call asked for under its operation's spec, or the refusal: pages are read only for a
 * `read` operation (repeating a write to read more would repeat its effect) that declares a spec.
 */
export function pagingFor(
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
 * caller (when this instance serves artifacts and the call is attended) or withheld or refused.
 *
 * A 401 is a refusal of the credential: in the active environment it marks the connection
 * `auth_required`, in another environment only that environment. A 403 is a refusal of this
 * request, not of the credential: it is returned as `upstream_forbidden` and changes no health.
 * Once the request was sent, a failure is never reported with a code that means "nothing was
 * sent": a projection that cannot apply is `projection_failed_after_send`, with the status and
 * `outcome: "sent"`.
 */
async function sendRest(ctx: GatewayContext, call: PreparedRestCall, options: SendOptions): Promise<CallToolResult> {
  const { request, secrets } = call;
  const store = createApiVaultStore(ctx.db, ctx.now);
  // A share's data limit (ADR 0039) caps what the call reads, its pages and artifacts included.
  const inlineCap = Math.min(ctx.config.upstreamMaxResultBytes, call.maxBytes ?? Number.MAX_SAFE_INTEGER);
  const artifacts = !call.noArtifacts && artifactsFor(ctx, call.principal);
  const ceiling = Math.min(
    MAX_UPSTREAM_MAX_RESULT_BYTES,
    artifacts ? ctx.config.artifactsMaxBytes : Number.MAX_SAFE_INTEGER,
  );
  // Bytes one call may read in all: the result cap, more when the answer may be reduced by a
  // projection or stored as an artifact (never past the hard ceiling); every page draws from it.
  let byteBudget = Math.min(
    Math.max(
      inlineCap,
      Math.min(ceiling, Math.max(call.projection ? inlineCap * PROJECTION_READ_FACTOR : 0, artifacts ? ceiling : 0)),
    ),
    call.maxBytes ?? Number.MAX_SAFE_INTEGER,
  );
  const deadline = Date.now() + call.timeoutMs;
  // A protocol credential's adapter (ADR 0044) authorizes every request just before it leaves; its
  // token and login requests share the call's deadline and request budget and never follow redirects.
  const authorizer: RequestAuthorizer | undefined = call.protocol
    ? createAuthorizer(call.protocol.credential, {
        sessions: createProtocolSessionStore(ctx.db, ctx.vault, ctx.now),
        key: {
          owner: call.owner,
          connectionId: call.connectionId,
          environmentId: call.protocol.environmentId,
          holder: call.protocol.holder,
          sid: call.protocol.credential.sid,
          origin: new URL(call.protocol.baseUrl).origin,
        },
        baseUrl: call.protocol.baseUrl,
        now: ctx.now,
        fetch: options.instrument(
          ctx.upstreamFetch([], {
            maxRedirects: 0,
            timeoutMs: Math.max(1, deadline - Date.now()),
            maxResponseBytes: PROTOCOL_ANSWER_BYTES,
          }),
          'auth',
        ) as typeof fetch,
        signal: options.signal,
        secrets,
      })
    : undefined;

  let pagesStarted = 0;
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
      pagesStarted++ === 0 ? 'send' : 'page',
    );
    let response: Response;
    let bytes: Uint8Array;
    try {
      for (;;) {
        // Each attempt is authorized afresh: a signature covers this very request, a token or
        // session may have been renewed after a refusal.
        const outgoing = {
          url: new URL(url),
          method: request.method,
          headers: new Headers(request.headers),
          body: request.body,
        };
        await authorizer?.authorize(outgoing);
        response = await fetch(outgoing.url.href, {
          method: request.method,
          headers: outgoing.headers,
          body: request.body,
          signal: options.signal,
        });
        await authorizer?.absorb(response, outgoing.url);
        // The API refused the session or token: obtain a fresh one and try once more (the request
        // was refused, so it did not act).
        if (response.status === 401 && authorizer && (await authorizer.refused())) {
          await response.body?.cancel().catch(() => undefined);
          continue;
        }
        break;
      }
      if (response.status === 401) {
        await response.body?.cancel().catch(() => undefined);
        // A member's own credential is theirs: its refusal marks nothing of the owner's (ADR 0039).
        if (call.credentialSource === 'member') {
          throw new UpstreamError(
            'auth_required',
            `Upstream server refused your credential for environment "${call.environment.name}" (HTTP 401); check or replace it`,
            401,
          );
        }
        if (!call.environment.active) await noteEnvironmentRefused(store, call);
        throw new UpstreamError(
          'auth_required',
          call.environment.active
            ? 'Upstream server refused the stored credential (HTTP 401); check or replace it'
            : `Upstream server refused the credential of environment "${call.environment.name}" (HTTP 401); check or replace it`,
          401,
        );
      }
      // A 403 forbids this request; its body is not read (it may describe the credential).
      if (response.status === 403) {
        await response.body?.cancel().catch(() => undefined);
        bytes = new Uint8Array(0);
      } else {
        bytes = await readBody(response, byteBudget);
      }
    } catch (error) {
      throw sendFailure(error, options.signal);
    }
    byteBudget -= bytes.byteLength;
    if (options.metrics) {
      options.metrics.bytes += bytes.byteLength;
      options.metrics.pages += 1;
    }
    const contentType = (response.headers.get('content-type') ?? '').trim();
    return {
      status: response.status,
      headers: headersOf(response, secrets, call.allHeaders),
      rawHeaders: response.headers,
      bytes,
      contentType,
      shaped: response.status === 403 ? { body: null, bodyOmitted: 'empty' } : bodyOf(bytes, contentType, secrets),
    };
  };

  const first = await readPage(request.url.href);
  if (first.status === 403) {
    return toolError(
      'upstream_forbidden',
      'The upstream refused this request (HTTP 403): the credential was read, but it is not allowed to do this',
      'Check the arguments and what the credential may access; the connection itself is unchanged.',
      { status: 403, outcome: 'sent' },
    );
  }
  let page = first;
  let body: unknown = first.shaped.body;
  let bodyOmitted: 'binary' | 'empty' | 'too_large' | 'redacted' | undefined = first.shaped.bodyOmitted;
  let pagination: PaginationSummary | undefined;
  let merged = false;
  const spec = call.paging?.spec ?? call.pagination;
  if (spec && bodyOmitted === undefined && first.status >= 200 && first.status < 300) {
    const stillCurrent = async () =>
      callStillCurrent(call, await store.callStamp(call.owner, call.connectionId, call.environment.id)) &&
      (await shareStillCurrent(ctx, call));
    const followed = await followPages(spec, call, first, readPage, deadline, () => byteBudget, stillCurrent);
    page = followed.last;
    pagination = followed.summary;
    if (followed.items) {
      body = followed.items;
      merged = true;
    }
  }

  const ok = page.status >= 200 && page.status < 300;
  let artifact: Record<string, unknown> | undefined;
  // Sent: whatever fails from here, the request reached the upstream.
  const afterSend = (reason: string, message: string) =>
    toolError(
      'projection_failed_after_send',
      `The request was sent and answered HTTP ${page.status}, but the projection could not be applied: ${message}`,
      'The call ran upstream; do not repeat it to retry the filter. Call again without projection, or with another one, to read the answer.',
      { status: page.status, outcome: 'sent', reason },
    );
  if (call.projection && ok) {
    if (bodyOmitted !== undefined) {
      return afterSend(bodyOmitted, `the body is ${bodyOmitted === 'redacted' ? 'withheld' : bodyOmitted}, not JSON`);
    }
    if (!JSON_TYPE.test(first.contentType) && !merged) return afterSend('not_json', 'the body is not JSON');
    try {
      body = call.projection.evaluate(body);
    } catch (error) {
      if (!isProjectionError(error)) throw error;
      return afterSend(error.code, error.message);
    }
  }
  // One serialization of the body: measured, and stored as it is when it is too large to inline.
  let encoded: Uint8Array | undefined;
  let size = first.bytes.byteLength;
  if (bodyOmitted === undefined) {
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    size = utf8Length(text);
    if (size > inlineCap && artifacts) encoded = new TextEncoder().encode(text);
  }
  if (bodyOmitted === 'binary' || (bodyOmitted === undefined && size > inlineCap)) {
    if (!artifacts) {
      if (bodyOmitted !== 'binary') {
        throw mayHaveRun(new UpstreamError('too_large', 'Upstream response was too large'));
      }
    } else {
      const stored = await storeAnswer(
        ctx,
        call,
        bodyOmitted === 'binary'
          ? { bytes: first.bytes, contentType: first.contentType || null }
          : {
              bytes: encoded as Uint8Array,
              contentType: typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/json',
            },
      );
      encoded = undefined;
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
          outcome: 'sent',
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
      ? {
          notice: call.noArtifacts
            ? 'A binary body cannot be taken by this call'
            : 'Binary bodies are returned as artifacts only where this gateway serves artifacts',
        }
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

/** The UTF-8 length of `text`, without encoding it. */
function utf8Length(text: string): number {
  let length = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x80) length += 1;
    else if (code < 0x800) length += 2;
    else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        length += 4;
        index += 1;
      } else length += 3;
    } else length += 3;
  }
  return length;
}

/**
 * Read a response body into one buffer, at most `cap` bytes (the guarded fetch has already capped
 * the stream). Sized from `Content-Length` when the upstream declared one; otherwise grown by
 * doubling, so the body is held once (plus at most the slack of the last doubling), never as a
 * list of chunks and a copy of their concatenation.
 */
export async function readBody(response: Response, cap: number): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array(0);
  const declared = Number(response.headers.get('content-length'));
  let buffer = new Uint8Array(
    Number.isSafeInteger(declared) && declared > 0 ? Math.min(declared, cap) : Math.min(64 * 1024, Math.max(cap, 0)),
  );
  let length = 0;
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (length + value.byteLength > cap) {
      await reader.cancel().catch(() => undefined);
      throw mayHaveRun(new UpstreamError('too_large', 'Upstream response was too large'));
    }
    if (length + value.byteLength > buffer.byteLength) {
      const grown = new Uint8Array(Math.min(cap, Math.max(buffer.byteLength * 2, length + value.byteLength)));
      grown.set(buffer.subarray(0, length));
      buffer = grown;
    }
    buffer.set(value, length);
    length += value.byteLength;
  }
  return length === buffer.byteLength ? buffer : buffer.subarray(0, length);
}

/** Record that the upstream refused a non-active environment's credential (best effort). */
async function noteEnvironmentRefused(store: ReturnType<typeof createApiVaultStore>, call: PreparedRestCall) {
  try {
    await store
      .setEnvironmentAuthStatus(
        call.owner,
        call.connectionId,
        call.environment.id,
        call.environment.updatedAt,
        'auth_required',
      )
      .run();
  } catch (error) {
    logFailure('gateway.apivault', 'environment_status_failed', error, { connectionId: call.connectionId });
  }
}

/**
 * Whether a call may read a further page: its environment still exists at the revision the call
 * was prepared from (an edit, a policy change or a credential set or removed bumps it), is not
 * denied, still names the same secret, the connection is enabled, and, when it sends the
 * connection's credential, that credential is still the sealing the call read (a replaced or
 * removed one is not).
 */
function callStillCurrent(call: PreparedRestCall, stamp: CallStamp | null): boolean {
  if (!stamp?.enabled || stamp.invoke === 'deny') return false;
  if (stamp.updatedAt !== call.environment.updatedAt || stamp.secretRef !== call.environment.secretRef) return false;
  if (call.environment.secretRef !== connectionSecretRef(call.connectionId)) return true;
  // A member's own credential is not the connection's: only the environment stamp binds it.
  if (call.credentialSource === 'member') return true;
  return call.connectionIv !== undefined && stamp.connectionIv === call.connectionIv;
}

/**
 * Whether a member's call of a shared collection may read a further page (ADR 0039): the member
 * still holds `caller` in the workspace, the share's owner is still its admin, and a call that
 * sends the owner's credential is still covered by a live delegation. A revocation, a removed
 * member or a lost role stops the walk before the next page, as it stops the next call.
 */
async function shareStillCurrent(ctx: GatewayContext, call: PreparedRestCall): Promise<boolean> {
  if (!call.share) return true;
  const { shareId, workspaceId, member, operation } = call.share;
  const sharing = createSharingStore(ctx.db, ctx.now);
  if (!(await sharing.callerStillHolds(shareId, workspaceId, member))) return false;
  if (call.credentialSource !== 'delegated') return true;
  return (await sharing.activeDelegation(shareId, call.environment.id, member, operation)) !== null;
}

/**
 * After a call that reached the upstream and was not refused for its credential: clear what an
 * earlier refusal recorded. In the active environment the connection moves back to `connected`
 * (for the connection's own credential through the store that sealed it, for the environment's own
 * while the environment is still at the call's revision); in another environment only that
 * environment's recorded refusal is cleared.
 */
export async function restoreRestHealth(
  ctx: GatewayContext,
  connection: { status: string },
  call: PreparedRestCall,
): Promise<void> {
  const store = createApiVaultStore(ctx.db, ctx.now);
  const { owner, connectionId, environment } = call;
  if (!environment.active) {
    if (environment.authStatus !== 'auth_required') return;
    // Best effort: the answer stands, and the next answered call clears the mark.
    await store
      .setEnvironmentAuthStatus(owner, connectionId, environment.id, environment.updatedAt, null)
      .run()
      .catch((error: unknown) => logFailure('gateway.apivault', 'environment_status_failed', error, { connectionId }));
    return;
  }
  if (connection.status !== 'auth_required') return;
  if (environment.secretRef === connectionSecretRef(connectionId)) {
    await ctx.connections.restoreConnected(owner, connectionId, call.credential);
    return;
  }
  await store.restoreConnectedByEnvironment(owner, connectionId, environment.id, environment.updatedAt).run();
}

/** The spec's own query parameters as the request carries them (from arguments or fixed values). */
function specParams(spec: PaginationSpec, url: URL): Record<string, string> {
  const names =
    spec.style === 'cursor'
      ? [spec.cursorParam]
      : spec.style === 'page'
        ? [spec.pageParam, spec.perPageParam]
        : spec.style === 'offset'
          ? [spec.offsetParam, spec.limitParam]
          : [];
  const params: Record<string, string> = {};
  for (const name of names) {
    const value = url.searchParams.get(name);
    if (value !== null) params[name] = value;
  }
  return params;
}

/**
 * Read further pages under the spec: only for a call that asked to follow (and so only a `read`
 * operation), within its deadline and byte budget. Without `follow` it only tells the caller how to
 * continue, from the page the request actually read (its own page, offset or cursor parameter,
 * whether it came from the page control, an argument or a fixed value). With it, each page's items
 * are merged into one list; before each further page the call is checked to be still current (see
 * {@link callStillCurrent}), so a revoked credential or environment stops the walk (`revoked`). The
 * walk also stops at the API's last page, at `follow` extra pages, at the spec's caps, when the
 * deadline or byte budget is spent, and at a page that fails, is not JSON or has no item list,
 * keeping what was read before it.
 */
async function followPages(
  spec: PaginationSpec,
  call: PreparedRestCall,
  first: ReadPage,
  readPage: (url: string) => Promise<ReadPage>,
  deadline: number,
  bytesLeft: () => number,
  stillCurrent: () => Promise<boolean>,
): Promise<{ last: ReadPage; summary: PaginationSummary; items?: unknown[] }> {
  const original = call.request.url;
  const follow = call.paging?.follow ?? 0;
  let params: Record<string, string> = { ...specParams(spec, original), ...(call.paging?.params ?? {}) };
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
    if (!(await stillCurrent())) return done('revoked', null, false);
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
 * Store an answer as an artifact of the caller: the raw bytes of a binary body, or the one
 * serialization of the scrubbed JSON or text of an oversized one. The same buffer is checked and
 * stored, never copied. Bytes cannot be patched, so a body that holds any form of the credential
 * (escaped JSON, HTML or percent forms decoded, read as Latin-1 and as UTF-8) is withheld instead
 * of stored: no artifact exists unless that final check passed on its bytes.
 */
async function storeAnswer(
  ctx: GatewayContext,
  call: PreparedRestCall,
  answer: { bytes: Uint8Array; contentType: string | null },
): Promise<
  | { ok: true; artifact: Record<string, unknown> }
  | { ok: false; redacted: true }
  | { ok: false; redacted?: false; code: string; message: string }
> {
  const { bytes, contentType } = answer;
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
