import type { ServerContext } from '@modelcontextprotocol/server';
import type { AuditSink } from '../../audit/audit.js';
import type { Scope } from '../../auth/scopes.js';
import { createTokenExchanger, TokenExchangeError, type TokenExchanger } from '../../auth/token-exchange.js';
import type { Principal } from '../../auth/verifier.js';
import type { GatewayConfig } from '../../config.js';
import { isStopped, STOPPED_BY_OWNER, STOPPED_HINT, STOPPED_MESSAGE } from '../../policy/owner-stop.js';
import { mayHaveChanged } from '../../policy/risk.js';
import { traceTokenExchange } from '../../telemetry/instrument.js';
import { traceOf } from '../../telemetry/tracer.js';
import type { ModuleServices } from '../module.js';
import {
  API_TIMEOUT_MS,
  type ApiRequest,
  type ApiResponse,
  createApiClient,
  type FirstPartyApiClient,
  FirstPartyApiError,
} from './api-client.js';

/** Options for the account and contributor modules. Production uses the defaults. */
export interface FirstPartyApiModuleOptions {
  /** Underlying fetch for the authorization server and the API (tests). */
  fetch?: typeof fetch;
  /** Clock in Unix milliseconds. */
  now?: () => number;
  /** Per-request API budget in milliseconds (tests); defaults to {@link API_TIMEOUT_MS}. */
  timeoutMs?: number;
}

/** Which first-party API a module calls and where its configuration lives. */
export interface FirstPartyApiTarget {
  /** Module id, also the audit action prefix (`<id>.tool.call`). */
  moduleId: string;
  /** Human name used in messages, e.g. `Account API`. */
  label: string;
  /** Environment variable naming the audience, for messages. */
  audienceVariable: string;
  baseUrl(config: GatewayConfig): string;
  audience(config: GatewayConfig): string | undefined;
}

/** What every call of one module shares on one runtime: built once, so delegated tokens stay cached. */
export interface FirstPartyApiContext {
  target: FirstPartyApiTarget;
  config: GatewayConfig;
  audit: AuditSink;
  exchanger: TokenExchanger;
  api: FirstPartyApiClient;
  now: () => number;
  /** Whether the owner stopped every agent (ADR 0061). */
  stopped(principal: Principal): Promise<boolean>;
}

export function contextLoader(
  target: FirstPartyApiTarget,
  options: FirstPartyApiModuleOptions,
): (services: ModuleServices) => FirstPartyApiContext {
  const cache = new WeakMap<ModuleServices, FirstPartyApiContext>();
  return (services) => {
    let context = cache.get(services);
    if (!context) {
      const { config } = services;
      const fetchOption = options.fetch ? { fetch: options.fetch } : {};
      const now = options.now ?? Date.now;
      context = {
        target,
        config,
        audit: services.audit,
        exchanger: createTokenExchanger(config, { ...fetchOption, now }),
        api: createApiClient({
          label: target.label,
          baseUrl: target.baseUrl(config),
          timeoutMs: options.timeoutMs ?? API_TIMEOUT_MS,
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

/** One delegated call's access to the API. */
export interface DelegatedSession {
  call(request: ApiRequest): Promise<ApiResponse>;
}

/** A failure of a delegated operation, as every caller reports it. */
export interface DelegationFailure {
  code: string;
  message: string;
  remediation: string;
  extra: Record<string, unknown>;
}

/**
 * The typed failure for an error thrown by a delegated operation. An unknown error is logged by name
 * only, unless `log` is false: the audit path describes the same error as the tool reply, which logs it.
 */
export function describeDelegationFailure(error: unknown, label: string, log = true): DelegationFailure {
  if (error instanceof TokenExchangeError) {
    return {
      code: error.code,
      message: error.message,
      remediation: error.remediation,
      extra: error.retryable ? { retryable: true } : {},
    };
  }
  if (error instanceof FirstPartyApiError) {
    return { code: error.code, message: error.message, remediation: error.remediation, extra: { ...error.extra } };
  }
  if (log) console.error(`${label} call failed`, error instanceof Error ? error.name : 'unknown');
  return {
    code: 'internal_error',
    message: `The gateway could not complete this ${label} call`,
    remediation: 'Retry later; if it persists, report it.',
    extra: {},
  };
}

/** The caller's verified bearer token for this request, which the exchange trades. */
function subjectToken(request: ServerContext): string | undefined {
  const token = request.http?.authInfo?.token;
  return typeof token === 'string' && token.length > 0 ? token : undefined;
}

/** Non-sensitive facts one tool call adds to its audit event. */
export type AuditDetail = Record<string, string | number | boolean | null>;

/**
 * Run `operation` with a session holding a delegated API token for exactly `scopes`: the caller's
 * token is exchanged (or a cached exchange reused) for the module's audience, then every API call
 * carries that token. One audit event records the outcome, the scopes, the number of API requests
 * and the API status or error code, plus `detail`; never arguments, results, idempotency keys,
 * confirmation tokens or access tokens. Throws {@link TokenExchangeError} or
 * {@link FirstPartyApiError} for the caller to report.
 */
export async function withDelegation<T>(
  ctx: FirstPartyApiContext,
  principal: Principal,
  request: ServerContext,
  audit: { target: string; detail?: AuditDetail },
  scopes: readonly Scope[],
  operation: (session: DelegatedSession) => Promise<T>,
): Promise<T> {
  const { target } = ctx;
  const startedAt = ctx.now();
  let apiRequests = 0;
  const record = (outcome: 'success' | 'error' | 'denied', detail: AuditDetail = {}) =>
    ctx.audit
      .record(principal, {
        action: `${target.moduleId}.tool.call`,
        outcome,
        target: audit.target,
        detail: {
          scope: scopes.join(' '),
          apiRequests,
          durationMs: ctx.now() - startedAt,
          ...audit.detail,
          ...detail,
        },
      })
      .catch((error: unknown) => {
        console.error(`${target.moduleId} audit failed`, error instanceof Error ? error.name : 'unknown');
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
    const audience = target.audience(ctx.config);
    if (!audience) {
      // Unreachable while the module is available; refuse rather than guess an audience.
      throw new TokenExchangeError(
        'exchange_not_configured',
        `The ${target.label} audience is not configured on this gateway`,
        `The operator must set ${target.audienceVariable} to the audience the authorization server issues for.`,
      );
    }
    const delegated = await traceTokenExchange(traceOf(request.http?.authInfo), (onCache) =>
      ctx.exchanger.exchange({ subjectToken: subject, principal, audience, scopes: scopes, onCache }),
    );
    const secrets = [delegated.accessToken, subject];
    const signal = request.mcpReq.signal;
    const session: DelegatedSession = {
      call(apiRequest) {
        apiRequests += 1;
        return ctx.api.call(apiRequest, { token: delegated.accessToken, secrets, signal });
      },
    };
    const result = await operation(session);
    await record('success');
    return result;
  } catch (error) {
    // Not logged here: the caller reports this error and logs it once.
    const failure = describeDelegationFailure(error, target.label, false);
    const status = typeof failure.extra.status === 'number' ? failure.extra.status : null;
    const apiCode = typeof failure.extra.apiCode === 'string' ? failure.extra.apiCode : null;
    const unknown = mayHaveChanged({ effect: audit.detail?.effect, sent: apiRequests, code: failure.code, status });
    await record(failure.code === STOPPED_BY_OWNER ? 'denied' : 'error', {
      code: failure.code,
      status,
      apiCode,
      ...(unknown ? { outcomeUnknown: true } : {}),
    });
    throw error;
  }
}
