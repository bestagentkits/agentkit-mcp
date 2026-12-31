import { SWARM_ERRORS, type SwarmError, type SwarmErrorCode } from '@agentkit-mcp/swarm';
import { SWARM_LIMITS } from './limits.js';
import type { LimitName } from './spend-limits.js';

/** Refusals of the gateway itself, with their HTTP status and what to do next. */
const GATEWAY_FAILURES = {
  insufficient_scope: {
    status: 403,
    remediation: 'Sign in again, approve the scope the message names, then repeat this call.',
  },
  principal_not_allowed: { status: 403, remediation: 'Only a person, or an agent acting for one, can use Swarm.' },
  separation_of_duties: {
    status: 403,
    remediation: 'Open the gateway console and sign in there. A client that runs agents cannot make this decision.',
  },
  self_approval: { status: 403, remediation: 'Approve it from the console, not from the client that asked.' },
  approval_expired: { status: 409, remediation: 'Ask again with a new idempotencyKey.' },
  approval_mismatch: {
    status: 409,
    remediation: 'The approval covers other terms. Send the approved ones, or ask again with a new idempotencyKey.',
  },
  already_decided: { status: 409, remediation: 'Nothing to do: this request already has another decision.' },
  emergency_stopped: {
    status: 409,
    remediation:
      'Do not retry. The owner can lift their own stop in the gateway console. An operator must release an operator stop.',
  },
  run_limit: { status: 409, remediation: 'Wait for the running run to end or cancel it, then repeat this call.' },
  app_stopped: {
    status: 403,
    remediation: 'The person stopped this app on the Swarm page of the gateway console. Only they can allow it again.',
  },
  gateway_limit: {
    status: 429,
    remediation:
      'Ask for less with a smaller `capMicros`, or start again after 00:00 UTC. Only the operator of this gateway can change this limit; an approval does not lift it.',
  },
  limit_not_lowered: {
    status: 403,
    remediation:
      'Limits can only be made lower here. Only the person can raise or remove one, on the page the operator of this gateway set up for it. No link to such a page is known here: ask whoever runs the gateway.',
  },
  limits_changed: { status: 409, remediation: 'Read the limits again, then decide with the current ones.' },
  too_many_approvals: {
    status: 409,
    remediation: `Have the waiting requests decided first, then repeat this call. If the console shows none, they are from before a limit was lowered: repeat this call in ${SWARM_LIMITS.approvalTtlMs / 60_000} minutes.`,
  },
  owner_paused: { status: 409, remediation: 'The owner paused this run. Only they can resume it.' },
  not_finished: {
    status: 409,
    remediation:
      'Check the status again later: the result comes with the end of the run. A run that still works has to be cancelled before its content can be deleted.',
  },
  private_unavailable: {
    status: 409,
    remediation:
      'Nothing was sent. Ask the person whether a standard run is acceptable: its goal and results can be deleted on request, but its content goes to the model provider. Otherwise do not run it here.',
  },
  files_unavailable: {
    status: 409,
    remediation: 'This gateway cannot hand files to an agent. Put what matters into the instructions.',
  },
  file_not_usable: {
    status: 400,
    remediation: 'Attach files this client uploaded and finalized, that are ready and not expired.',
  },
  tools_unavailable: {
    status: 409,
    remediation: 'This gateway cannot give a run connected tools. Leave `tools` out.',
  },
  tool_not_usable: {
    status: 400,
    remediation: 'Name tools of your connected servers that only read, or leave `tools` out.',
  },
  file_holds_secret: { status: 400, remediation: 'Remove the credential from the file and upload it again.' },
  github_not_connected: {
    status: 409,
    remediation:
      'Give the person the link in this message. Once they have connected GitHub, repeat this call unchanged.',
  },
  github_sign_in_failed: { status: 409, remediation: 'Nothing was connected. Start again from the Swarm page.' },
  repository_not_allowed: {
    status: 403,
    remediation: 'Ask the person to check this on GitHub, then repeat this call, or name another repository.',
  },
  issue_not_usable: { status: 409, remediation: 'Name an open issue of this repository, or leave the issue out.' },
  request_not_usable: {
    status: 409,
    remediation:
      'Tell the person every entry of `problems`. If they agree, send `correctedCall`; without one, change the request first.',
  },
  branch_not_found: { status: 409, remediation: 'Name another base branch, or leave it out for the default one.' },
  github_unavailable: { status: 503, remediation: 'Nothing was started. Repeat the same call in a moment.' },
  coding_unavailable: {
    status: 409,
    remediation: 'Research runs work. The operator of this gateway has to set up its GitHub App for coding runs.',
  },
  content_deleted: {
    status: 410,
    remediation: 'It was deleted on schedule or on request and cannot be restored. Start a new run if you need it.',
  },
} as const satisfies Record<string, { status: number; remediation: string }>;

export type GatewayFailureCode = keyof typeof GATEWAY_FAILURES;
export type SwarmFailureCode = GatewayFailureCode | SwarmErrorCode;

/** Refusals of the runtime that a caller of this gateway can meet, where the status is not 409. */
const RUNTIME_STATUS: Partial<Record<SwarmErrorCode, number>> = {
  invalid_request: 400,
  not_found: 404,
  expired: 410,
  capability_denied: 403,
  access_revoked: 403,
  limit_reached: 429,
  internal: 500,
  provider_unavailable: 503,
  sandbox_unavailable: 503,
  runtime_unavailable: 503,
};
const RUNTIME_REMEDIATION: Partial<Record<SwarmErrorCode, string>> = {
  access_revoked: 'Ask the owner: results, files and controls of this run are in the gateway console.',
  not_found: 'List the runs this client started and use one of their ids.',
  expired: 'The records of this run were deleted. Start a new one if you still need the result.',
  idempotency_conflict: 'Use a new idempotencyKey for different work.',
  approval_denied:
    'A person refused it, or it was withdrawn by a stop or a revocation. Ask what they want, then ask again with a new idempotencyKey.',
  state_conflict: 'Read the status of the run and act on what it says.',
  runtime_unavailable: 'Nothing was lost. Repeat the same call in a moment.',
};

export interface SwarmFailure {
  code: SwarmFailureCode;
  message: string;
  retryable: boolean;
  remediation?: string;
  /** Which of the owner's limits a start that may not ask ran into. */
  limit?: LimitName;
  /** The scope an `insufficient_scope` refusal asks for. */
  scope?: string;
  /** Everything a `request_not_usable` refusal found, all at once. */
  problems?: RequestProblem[];
  /** The same call without what cannot be used, ready to send. Left out when that is not enough. */
  correctedCall?: Record<string, unknown>;
}
/** What one refused request can have wrong, next to a failure code of its own for a single issue or file. */
export const PROBLEM_CODES = [
  'duplicate',
  'unknown_after',
  'waits_in_a_circle',
  'waits_for_left_out',
  'too_many',
  'too_many_files',
  'limit_too_low',
  'draft_exists',
  'already_finished',
  'not_in_that_run',
] as const;
export interface RequestProblem {
  /** The issue, or the position of the task, it is about. */
  issue?: number;
  code: (typeof PROBLEM_CODES)[number] | SwarmFailureCode;
  message: string;
}
export type SwarmResult<T> = { ok: true; value: T } | { ok: false; error: SwarmFailure };

/** Every code a caller can get from the gateway's Swarm operations. */
export const SWARM_FAILURE_CODES = [...Object.keys(GATEWAY_FAILURES), ...Object.keys(SWARM_ERRORS)] as [
  SwarmFailureCode,
  ...SwarmFailureCode[],
];

const RETRYABLE: ReadonlySet<GatewayFailureCode> = new Set([
  'run_limit',
  'too_many_approvals',
  'not_finished',
  'github_unavailable',
]);
const isGatewayCode = (code: SwarmFailureCode): code is GatewayFailureCode => Object.hasOwn(GATEWAY_FAILURES, code);

/** A refusal with the next step of its code, or the one named here where that does not fit. */
export function fail(
  code: SwarmFailureCode,
  message: string,
  remediation: string | undefined = isGatewayCode(code)
    ? GATEWAY_FAILURES[code].remediation
    : RUNTIME_REMEDIATION[code],
): { ok: false; error: SwarmFailure } {
  const retryable = isGatewayCode(code) ? RETRYABLE.has(code) : SWARM_ERRORS[code].retryable;
  return { ok: false, error: { code, message, retryable, ...(remediation ? { remediation } : {}) } };
}
export const failWith = (error: SwarmError) => fail(error.code, error.message);
/** One answer for a run that does not exist and for one of somebody else. */
export const notFound = (what = 'run') => fail('not_found', `No such ${what}`);

export function statusOf(code: SwarmFailureCode): number {
  return isGatewayCode(code) ? GATEWAY_FAILURES[code].status : (RUNTIME_STATUS[code] ?? 409);
}
