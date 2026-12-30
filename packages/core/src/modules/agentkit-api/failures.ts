import { SCOPES } from '../../auth/scopes.js';
import type { DelegationFailure } from '../first-party-api/delegation.js';

/**
 * The agent operations API answers many different website routes, so its failures need their own next
 * steps: an operation's own refusal is not a sign-in problem, and no idempotency key promises that a
 * change will not run twice, because not every route honors one.
 */

/** What the failed call was. */
export interface FailedCall {
  tool: string;
  access: 'read' | 'write';
  /** Whether the request that could change something left the gateway. */
  sent: boolean;
  operationId: string;
  held: readonly string[];
}

/** Failures after which nobody can say whether a change happened. */
const UNCLEAR: readonly string[] = [
  'timeout',
  'cancelled',
  'transport_error',
  'protocol_error',
  'upstream_unavailable',
  'upstream_error',
  'too_large',
  'internal_error',
];
const UNCLEAR_CHANGE =
  'The change may or may not have happened: check the current state with agentkit_api_read before repeating it. If you repeat it, send the same idempotencyKey: an operation that honors the key runs once, another runs again.';

const READ_SCOPE_NAMES: readonly string[] = [SCOPES.siteRead, SCOPES.siteAdminRead];
const WRITE_SCOPE_NAMES: readonly string[] = [SCOPES.siteWrite, SCOPES.siteAdminWrite];
const ADMIN_SCOPE_NAMES: readonly string[] = [SCOPES.siteAdminRead, SCOPES.siteAdminWrite];

function scopeHint(scope: string, call: FailedCall): string {
  if (call.access === 'write' && READ_SCOPE_NAMES.includes(scope)) {
    return 'This operation only reads: run it with agentkit_api_read.';
  }
  if (call.access === 'read' && WRITE_SCOPE_NAMES.includes(scope)) {
    return 'This operation changes things: run it with agentkit_api_write.';
  }
  if (ADMIN_SCOPE_NAMES.includes(scope) && !call.held.includes(scope)) {
    return `Repeat the call with admin: true and approve the ${scope} scope when asked.`;
  }
  return `Sign in again and approve the ${scope} scope.`;
}

function unavailableHint(details: unknown): string {
  const facts = typeof details === 'object' && details !== null ? (details as Record<string, unknown>) : {};
  if (typeof facts.tool === 'string') return `Use the ${facts.tool} tool instead; do not retry this one.`;
  if (typeof facts.websiteUrl === 'string') {
    return 'Agents cannot run this operation: give the person the websiteUrl in the details. Do not retry.';
  }
  return 'Agents cannot run this operation; do not retry.';
}

export function agentApiFailure(failure: DelegationFailure, call: FailedCall): DelegationFailure {
  const extra = { ...failure.extra };
  const status = typeof extra.status === 'number' ? extra.status : 0;
  const operationFailed = extra.apiCode === 'operation_failed';
  const unclear =
    call.access === 'write' && call.sent && (operationFailed ? status >= 500 : UNCLEAR.includes(failure.code));
  // A change whose outcome is unknown is never marked safe to repeat as it is.
  if (unclear) delete extra.retryable;
  const say = (code: string, remediation: string) => ({ code, message: failure.message, remediation, extra });

  if (operationFailed) {
    if (unclear) return say('operation_failed', UNCLEAR_CHANGE);
    if (status === 429) return say('operation_failed', 'Wait before repeating the call.');
    if (status === 502) {
      return say(
        'operation_failed',
        'Read the message: narrow the request if the answer was too large, else retry later.',
      );
    }
    if (status >= 500) return say('operation_failed', 'Retry later; if it persists, report it.');
    return say(
      'operation_failed',
      'The website refused the operation: read the message and details, then fix the arguments or do not retry.',
    );
  }
  if (extra.apiCode === 'operation_not_found')
    return say(failure.code, 'Find the operation id with agentkit_api_search.');
  if (extra.apiCode === 'operation_unavailable') return say('operation_unavailable', unavailableHint(extra.details));
  if (unclear) return say(failure.code, UNCLEAR_CHANGE);
  if (failure.code === 'insufficient_scope' && typeof extra.scope === 'string') {
    return say(failure.code, scopeHint(extra.scope, call));
  }
  if (failure.code === 'forbidden') {
    return say(
      failure.code,
      'This account may not do this (admin operations need the admin role on the website). Do not retry.',
    );
  }
  if (failure.code === 'confirmation_stale') {
    return say(
      failure.code,
      'Call agentkit_api_write again without confirmationToken for a new preview, show it to the person, and confirm only if they approve.',
    );
  }
  if (failure.code === 'not_found' || failure.code === 'feature_disabled') {
    return say(
      failure.code,
      call.tool === 'agentkit_api_action'
        ? 'No such action for this account: use the actionId agentkit_api_write returned.'
        : 'This is not available on this deployment; do not retry.',
    );
  }
  return say(failure.code, failure.remediation);
}
