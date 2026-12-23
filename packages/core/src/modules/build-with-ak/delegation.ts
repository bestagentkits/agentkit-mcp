import type { ServerContext } from '@modelcontextprotocol/server';
import type { AuditSink } from '../../audit/audit.js';
import type { Scope } from '../../auth/scopes.js';
import { createTokenExchanger, TokenExchangeError, type TokenExchanger } from '../../auth/token-exchange.js';
import type { Principal } from '../../auth/verifier.js';
import type { GatewayConfig } from '../../config.js';
import { createDohResolver, type Resolver } from '../../net/dns.js';
import { SafeFetchError } from '../../net/errors.js';
import { createSafeFetch } from '../../net/safe-fetch.js';
import { isStopped, STOPPED_BY_OWNER, STOPPED_HINT, STOPPED_MESSAGE } from '../../policy/owner-stop.js';
import { mayHaveChanged } from '../../policy/risk.js';
import { traceTokenExchange } from '../../telemetry/instrument.js';
import { traceOf } from '../../telemetry/tracer.js';
import { destinationPolicyFor } from '../gateway/context.js';
import type { ModuleServices } from '../module.js';
import {
  type ApiRequest,
  apiError,
  type BuildWithAkApiClient,
  BuildWithAkApiError,
  createApiClient,
} from './api-client.js';

/** Options for {@link createBuildWithAkModule}. Production uses the defaults. */
export interface BuildWithAkModuleOptions {
  /** Underlying fetch for the authorization server, the Build with AK API and media uploads (tests). */
  fetch?: typeof fetch;
  /** DNS check for presigned media upload URLs; defaults to DNS over HTTPS (tests inject a stub). */
  resolver?: Resolver;
  /** Clock in Unix milliseconds. */
  now?: () => number;
}

/** Upload PUT budget: the presigned URL is short-lived and the body is at most a few MiB. */
const UPLOAD_TIMEOUT_MS = 60_000;

/** What every Build with AK call shares on one runtime: built once, so delegated tokens stay cached. */
export interface BuildWithAkContext {
  config: GatewayConfig;
  audit: AuditSink;
  exchanger: TokenExchanger;
  api: BuildWithAkApiClient;
  /** SSRF-guarded fetch for presigned upload URLs: public destinations only, no redirects. */
  uploadFetch: typeof fetch;
  now: () => number;
  /** Whether the owner stopped every agent (ADR 0061). */
  stopped(principal: Principal): Promise<boolean>;
}

export function contextLoader(options: BuildWithAkModuleOptions): (services: ModuleServices) => BuildWithAkContext {
  const cache = new WeakMap<ModuleServices, BuildWithAkContext>();
  return (services) => {
    let context = cache.get(services);
    if (!context) {
      const { config } = services;
      const fetchOption = options.fetch ? { fetch: options.fetch } : {};
      const now = options.now ?? Date.now;
      context = {
        config,
        audit: services.audit,
        exchanger: createTokenExchanger(config, { ...fetchOption, now }),
        api: createApiClient({ baseUrl: config.buildWithAkApiUrl, ...fetchOption }),
        uploadFetch: createSafeFetch({
          ...destinationPolicyFor(config, options.resolver ?? createDohResolver()),
          maxRedirects: 0,
          timeoutMs: UPLOAD_TIMEOUT_MS,
          maxResponseBytes: 64 * 1024,
          ...fetchOption,
        }),
        now,
        stopped: (principal) => isStopped(services.db, principal),
      };
      cache.set(services, context);
    }
    return context;
  };
}

/** One delegated call's access to the API and to presigned uploads, with the request count. */
export interface DelegatedSession {
  call(request: ApiRequest): Promise<unknown>;
  /** PUT bytes to a presigned upload URL, with no credential of ours. */
  upload(url: string, bytes: Uint8Array, mimeType: string): Promise<void>;
}

/** A failure of a delegated operation, as every caller reports it. */
export interface DelegationFailure {
  code: string;
  message: string;
  remediation: string;
  extra: Record<string, unknown>;
}

/** The typed failure for an error thrown by a delegated operation. Unknown errors are logged by name only. */
export function describeDelegationFailure(error: unknown): DelegationFailure {
  if (error instanceof TokenExchangeError) {
    return {
      code: error.code,
      message: error.message,
      remediation: error.remediation,
      extra: error.retryable ? { retryable: true } : {},
    };
  }
  if (error instanceof BuildWithAkApiError) {
    return { code: error.code, message: error.message, remediation: error.remediation, extra: { ...error.extra } };
  }
  console.error('build_with_ak call failed', error instanceof Error ? error.name : 'unknown');
  return {
    code: 'internal_error',
    message: 'The gateway could not complete this Build with AK call',
    remediation: 'Retry later; if it persists, report it.',
    extra: {},
  };
}

/** The caller's verified bearer token for this request, which the exchange trades. */
function subjectToken(request: ServerContext): string | undefined {
  const token = request.http?.authInfo?.token;
  return typeof token === 'string' && token.length > 0 ? token : undefined;
}

/**
 * Run `operation` with a session holding a delegated Build with AK token for exactly `scope`: the
 * caller's token is exchanged (or a cached exchange reused) for the Build with AK audience, then
 * every API call carries that token. One audit event records the outcome, the number of API
 * requests and the API status or error code; never arguments, results or tokens. Throws
 * {@link TokenExchangeError} or {@link BuildWithAkApiError} for the caller to report.
 */
export async function withDelegation<T>(
  ctx: BuildWithAkContext,
  principal: Principal,
  request: ServerContext,
  audit: { action: string; target: string; detail?: Record<string, string> },
  scope: Scope,
  operation: (session: DelegatedSession) => Promise<T>,
): Promise<T> {
  const startedAt = ctx.now();
  let apiRequests = 0;
  const record = (
    outcome: 'success' | 'error' | 'denied',
    detail: Record<string, string | number | boolean | null> = {},
  ) =>
    ctx.audit
      .record(principal, {
        action: audit.action,
        outcome,
        target: audit.target,
        detail: { scope, apiRequests, durationMs: ctx.now() - startedAt, ...audit.detail, ...detail },
      })
      .catch((error: unknown) => {
        console.error('build_with_ak audit failed', error instanceof Error ? error.name : 'unknown');
      });
  try {
    if (await ctx.stopped(principal)) {
      throw new TokenExchangeError(STOPPED_BY_OWNER, STOPPED_MESSAGE, STOPPED_HINT);
    }
    const subject = subjectToken(request);
    if (!subject) {
      throw new TokenExchangeError(
        'auth_required',
        'This operation needs a signed-in AgentKit MCP session',
        'Sign in to AgentKit MCP and repeat the call.',
      );
    }
    const audience = ctx.config.buildWithAkAudience;
    if (!audience) {
      // Unreachable while the module is available; refuse rather than guess an audience.
      throw new TokenExchangeError(
        'exchange_not_configured',
        'The Build with AK audience is not configured on this gateway',
        'The operator must set BUILD_WITH_AK_AUDIENCE to the audience the authorization server issues for.',
      );
    }
    const delegated = await traceTokenExchange(traceOf(request.http?.authInfo), (onCache) =>
      ctx.exchanger.exchange({ subjectToken: subject, principal, audience, scopes: [scope], onCache }),
    );
    const secrets = [delegated.accessToken, subject];
    const signal = request.mcpReq.signal;
    const session: DelegatedSession = {
      call(apiRequest) {
        apiRequests += 1;
        return ctx.api.call(apiRequest, { token: delegated.accessToken, secrets, signal });
      },
      async upload(url, bytes, mimeType) {
        apiRequests += 1;
        await presignedPut(ctx.uploadFetch, url, bytes, mimeType, signal);
      },
    };
    const result = await operation(session);
    await record('success');
    return result;
  } catch (error) {
    const failure = describeDelegationFailure(error);
    const status = typeof failure.extra.status === 'number' ? failure.extra.status : null;
    const unknown = mayHaveChanged({ effect: audit.detail?.effect, sent: apiRequests, code: failure.code, status });
    await record(failure.code === STOPPED_BY_OWNER ? 'denied' : 'error', {
      code: failure.code,
      status,
      ...(unknown ? { outcomeUnknown: true } : {}),
    });
    throw error;
  }
}

/** The PUT to a presigned storage URL: no Authorization header, the URL itself is the credential. */
async function presignedPut(
  uploadFetch: typeof fetch,
  url: string,
  bytes: Uint8Array,
  mimeType: string,
  signal: AbortSignal,
): Promise<void> {
  let response: Response;
  try {
    response = await uploadFetch(url, {
      method: 'PUT',
      headers: { 'content-type': mimeType },
      body: bytes as unknown as BodyInit, // Justified cast: a Uint8Array is a valid body; the DOM lib types omit it.
      signal,
    });
  } catch (error) {
    // The standalone server answers every failed storage PUT, an aborted one included, with
    // R2_UPLOAD_FAILED, so only the gateway's own code says it was cancelled.
    if (signal.aborted) {
      throw apiError('cancelled', 'The media upload was cancelled', { legacyCode: 'R2_UPLOAD_FAILED' });
    }
    // The guard's messages name at most scheme://host, never the presigned query.
    const reason = error instanceof SafeFetchError ? ` (${error.code}: ${error.message})` : '';
    throw apiError('upload_failed', `The media upload to storage failed${reason}`, { legacyCode: 'R2_UPLOAD_FAILED' });
  }
  await response.body?.cancel().catch(() => undefined);
  if (!response.ok) {
    throw apiError('upload_failed', `Storage rejected the media upload (HTTP ${response.status})`, {
      status: response.status,
      legacyCode: 'R2_UPLOAD_REJECTED',
    });
  }
}
