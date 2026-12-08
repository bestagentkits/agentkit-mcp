import { ProtocolError, ProtocolErrorCode, ResourceNotFoundError } from '@modelcontextprotocol/server';
import type { Scope } from '../../auth/scopes.js';
import { logFailure } from '../../observability/log-line.js';
import { INSUFFICIENT_SCOPE_ERROR_CODE } from '../../skills/skill-provider.js';
import { GatewayUnavailableError } from './context.js';

/**
 * Server-defined JSON-RPC error code (implementation range) for a gateway refusal or upstream
 * failure on `resources/read`, `prompts/get` or `completion/complete`. `data.error` carries the same
 * machine-readable code a tool call reports in its error envelope (`policy_denied`, `rate_limited`,
 * `too_large`, `budget_exceeded`, `auth_required`, ...), with `remediation` and, where it applies,
 * `retryAfter` or `retryable`.
 */
export const GATEWAY_ERROR_CODE = -32010;

type Extra = Record<string, string | number | boolean>;

function body(code: string, remediation: string | undefined, extra: Extra | undefined) {
  return { ...extra, error: code, ...(remediation ? { remediation } : {}) };
}

/** A governance refusal or upstream failure. Never carries a secret or upstream text not already scrubbed. */
export function gatewayError(code: string, message: string, remediation?: string, extra?: Extra): ProtocolError {
  return new ProtocolError(GATEWAY_ERROR_CODE, message, body(code, remediation, extra));
}

/** A request the gateway refuses as malformed for the item (unknown argument, missing value). */
export function invalidParams(code: string, message: string, remediation?: string, extra?: Extra): ProtocolError {
  return new ProtocolError(ProtocolErrorCode.InvalidParams, message, body(code, remediation, extra));
}

/** The protocol's resource-not-found error, also for an item the caller may not see. */
export function resourceNotFound(uri: string): ProtocolError {
  return new ResourceNotFoundError(uri);
}

/** The SDK's own answer for an unknown prompt, also for one the caller may not see. */
export function promptNotFound(name: string): ProtocolError {
  return new ProtocolError(ProtocolErrorCode.InvalidParams, `Prompt ${name} not found`);
}

/** In-band refusal for a missing scope, where the HTTP challenge did not already answer. */
export function insufficientScope(scopes: readonly Scope[]): ProtocolError {
  const list = scopes.join(' ');
  return new ProtocolError(
    INSUFFICIENT_SCOPE_ERROR_CODE,
    `This operation requires the ${list} scope${scopes.length > 1 ? 's' : ''}. Sign in again and approve it.`,
    { error: 'insufficient_scope', scope: list },
  );
}

/**
 * Run one content handler, passing protocol errors through and turning an unusable gateway (the
 * keyring) or an unexpected failure into a JSON-RPC error that names no internals.
 */
export async function guardedContent<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof ProtocolError) throw error;
    if (error instanceof GatewayUnavailableError) {
      throw gatewayError('gateway_unavailable', error.message, 'Retry later; the operator must fix the deployment.');
    }
    logFailure('gateway.content', 'request_failed', error);
    throw gatewayError('internal_error', 'The gateway could not complete this request');
  }
}
