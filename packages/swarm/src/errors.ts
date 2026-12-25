import * as z from 'zod/v4';

/**
 * Typed failures. `retryable` says whether repeating the same call may help; it never authorizes
 * paid work to run again. That decision belongs to the coordinator and the approved limits.
 */
export const SWARM_ERRORS = {
  invalid_request: { retryable: false },
  unauthenticated: { retryable: false },
  not_found: { retryable: false },
  expired: { retryable: false },
  idempotency_conflict: { retryable: false },
  state_conflict: { retryable: false },
  stale_writer: { retryable: false },
  access_revoked: { retryable: false },
  authority_lapsed: { retryable: true },
  capability_denied: { retryable: false },
  paused: { retryable: true },
  cancelled: { retryable: false },
  /** A cancel of the whole run ended this work, not a stop of the work itself. */
  run_cancelled: { retryable: false },
  budget_exhausted: { retryable: false },
  limit_reached: { retryable: true },
  token_limit_reached: { retryable: false },
  tool_call_limit_reached: { retryable: false },
  deadline_exceeded: { retryable: false },
  dependency_failed: { retryable: false },
  approval_denied: { retryable: false },
  credential_missing: { retryable: false },
  provider_denied: { retryable: false },
  provider_quota: { retryable: false },
  provider_rate_limited: { retryable: true },
  provider_timeout: { retryable: true },
  provider_unavailable: { retryable: true },
  sandbox_unavailable: { retryable: true },
  checkpoint_invalid: { retryable: false },
  attempt_lost: { retryable: true },
  no_progress: { retryable: false },
  outcome_unknown: { retryable: false },
  runtime_unavailable: { retryable: true },
  internal: { retryable: false },
} as const satisfies Record<string, { retryable: boolean }>;

export type SwarmErrorCode = keyof typeof SWARM_ERRORS;
export const SWARM_ERROR_CODES = Object.keys(SWARM_ERRORS) as [SwarmErrorCode, ...SwarmErrorCode[]];

export const SwarmErrorSchema = z
  .object({
    code: z.enum(SWARM_ERROR_CODES),
    /** Safe to show: never provider output, prompts or credentials. */
    message: z.string().min(1).max(500),
    retryable: z.boolean(),
  })
  .strict();
export type SwarmError = z.infer<typeof SwarmErrorSchema>;

export type Result<T> = ({ ok: true } & T) | { ok: false; error: SwarmError };

export function swarmError(code: SwarmErrorCode, message: string): SwarmError {
  return {
    code,
    message: message.slice(0, 500) || 'No further detail is available',
    retryable: SWARM_ERRORS[code].retryable,
  };
}

export function refuse(code: SwarmErrorCode, message: string): { ok: false; error: SwarmError } {
  return { ok: false, error: swarmError(code, message) };
}

/** Names the field that is wrong, never its value. */
export function describeIssues(error: z.ZodError): string {
  const issue = error.issues[0];
  return issue ? `${issue.path.join('.') || 'request'}: ${issue.message}` : 'Invalid request';
}
