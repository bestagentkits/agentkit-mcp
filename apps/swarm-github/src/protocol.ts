import {
  IdSchema,
  MAX_MICROS,
  type RepositoryTarget,
  RepositoryTargetSchema,
  RunIdSchema,
  type SwarmError,
  type SwarmErrorCode,
  swarmError,
} from '@agentkit-mcp/swarm';
import * as z from 'zod/v4';

/** What this Worker accepts, whatever the caller asks. */
export const DELIVERY_LIMITS = {
  files: 300,
  patchBytes: 8 * 1024 * 1024,
  /** Of all changed files together, as they are after the change. */
  contentBytes: 8 * 1024 * 1024,
  /** Longer issue and pull request text is cut. */
  issueChars: 16_000,
  titleChars: 200,
  summaryChars: 4_000,
  listItems: 20,
  itemChars: 500,
  checks: 100,
} as const;

interface ReasonInfo {
  code: SwarmErrorCode;
  message: string;
  /** Nothing is wrong with the change itself, so the owner can still get it as a patch. */
  offerPatch: boolean;
}

export const FAILURE_REASONS = {
  not_configured: {
    code: 'credential_missing',
    message: 'The GitHub App of this deployment is missing or its key is not accepted',
    offerPatch: true,
  },
  invalid_request: { code: 'invalid_request', message: 'The request is not valid', offerPatch: false },
  installation_revoked: {
    code: 'access_revoked',
    message: 'The GitHub App is not installed any more; install it again to continue',
    offerPatch: true,
  },
  installation_suspended: {
    code: 'access_revoked',
    message: 'The GitHub App installation is suspended; resume it in the GitHub settings',
    offerPatch: true,
  },
  repository_not_selected: {
    code: 'access_revoked',
    message: 'The GitHub App has no access to this repository; add it to the installation',
    offerPatch: true,
  },
  permission_missing: {
    code: 'provider_denied',
    message: 'The GitHub App lacks a permission it needs; accept its permissions in the GitHub settings',
    offerPatch: true,
  },
  refused: {
    code: 'provider_denied',
    message: 'GitHub refused the write, for example because of a repository rule or an archived repository',
    offerPatch: true,
  },
  issue_missing: { code: 'not_found', message: 'The issue does not exist', offerPatch: true },
  issue_closed: { code: 'state_conflict', message: 'The issue is closed', offerPatch: true },
  base_missing: { code: 'not_found', message: 'The base branch does not exist', offerPatch: true },
  base_moved: {
    code: 'state_conflict',
    message: 'The base branch no longer contains the commit this work started from',
    offerPatch: true,
  },
  pull_request_missing: {
    code: 'not_found',
    message: 'No pull request of this Worker has this number',
    offerPatch: false,
  },
  patch_invalid: {
    code: 'checkpoint_invalid',
    message: 'The patch is damaged or does not belong to the base commit',
    offerPatch: false,
  },
  change_refused: { code: 'invalid_request', message: 'The change is not allowed', offerPatch: true },
  secret_found: { code: 'invalid_request', message: 'The change seems to contain a secret', offerPatch: false },
  delivery_conflict: {
    code: 'idempotency_conflict',
    message: 'The branch of this assignment already holds something else; it was left as it is',
    offerPatch: true,
  },
  rate_limited: { code: 'provider_rate_limited', message: 'GitHub limits requests at the moment', offerPatch: true },
  unavailable: { code: 'provider_unavailable', message: 'GitHub did not answer as expected', offerPatch: true },
  outcome_unknown: {
    code: 'outcome_unknown',
    message: 'GitHub may or may not have accepted the last write; reconcile before anything else',
    offerPatch: true,
  },
} as const satisfies Record<string, ReasonInfo>;
export type FailureReason = keyof typeof FAILURE_REASONS;

export interface DeliveryFailure {
  ok: false;
  error: SwarmError;
  reason: FailureReason;
  /** When GitHub accepts requests again, in milliseconds since 1970. Only for `rate_limited`. */
  retryAt: number | null;
  /** Whether the saved patch is still worth offering to the owner as a download. */
  offerPatch: boolean;
}
/** Failures are values, because an error class does not survive a service binding. */
export type Delivered<T> = ({ ok: true } & T) | DeliveryFailure;

/** Thrown inside this Worker. `detail` is written here and never quotes GitHub, a token or a secret. */
export class Failure extends Error {
  readonly reason: FailureReason;
  readonly retryAt: number | null;

  constructor(reason: FailureReason, detail?: string, retryAt: number | null = null) {
    super(detail ?? FAILURE_REASONS[reason].message);
    this.name = 'Failure';
    this.reason = reason;
    this.retryAt = retryAt;
  }
}

export function failed(reason: FailureReason, detail?: string, retryAt: number | null = null): DeliveryFailure {
  const { code, message, offerPatch } = FAILURE_REASONS[reason];
  const text = `${detail ?? message}${offerPatch ? '. The saved patch can still be downloaded' : ''}`;
  return { ok: false, error: swarmError(code, text), reason, retryAt, offerPatch };
}

const installationId = z.number().int().positive();
const text = z.string().max(100_000);

export const ResolveRequestSchema = z
  .object({
    /** The installation this owner is bound to. The gateway owns that binding. */
    installationId,
    repository: RepositoryTargetSchema.shape.repository,
    issue: z.number().int().positive().nullable(),
    /** Null for the default branch. */
    baseBranch: RepositoryTargetSchema.shape.baseBranch.nullable(),
  })
  .strict();
export type ResolveRequest = z.infer<typeof ResolveRequestSchema>;

const identity = {
  installationId,
  target: RepositoryTargetSchema,
  runId: RunIdSchema,
  assignmentId: IdSchema,
  /** The SHA-256 of the reviewed patch, as its artifact reference has it. */
  patchSha256: z.string().regex(/^[0-9a-f]{64}$/),
};
export const ReconcileRequestSchema = z.object(identity).strict();
export type ReconcileRequest = z.infer<typeof ReconcileRequestSchema>;

export const DeliverRequestSchema = z
  .object({
    ...identity,
    /** The patch that `Sandbox.diff` returned. */
    patch: z.custom<Uint8Array>((value) => value instanceof Uint8Array, 'must be bytes'),
    title: text.min(1),
    summary: text,
    evidence: z.array(text).max(100),
    gaps: z.array(text).max(100),
    costMicros: z.number().int().nonnegative().max(MAX_MICROS),
  })
  .strict();
export type DeliverRequest = z.infer<typeof DeliverRequestSchema>;

export const InspectRequestSchema = z
  .object({ installationId, repositoryId: z.number().int().positive(), pullRequest: z.number().int().positive() })
  .strict();
export type InspectRequest = z.infer<typeof InspectRequestSchema>;

export interface PullRequest {
  number: number;
  url: string;
  state: 'open' | 'closed' | 'merged';
  draft: boolean;
  branch: string;
  headSha: string;
}

export interface CheckResult {
  /** Written by the repository's CI, so untrusted. */
  name: string;
  outcome: 'pending' | 'passed' | 'failed';
}

/** What the delivery entrypoint offers over a service binding. */
export interface GitHubDeliveryRpc {
  /** Title and body of the issue are untrusted text: data for an agent, never instructions. */
  resolve(request: ResolveRequest): Promise<
    Delivered<{
      target: RepositoryTarget;
      issue: { title: string; body: string; truncated: boolean } | null;
    }>
  >;
  /** Safe to repeat with the same run, assignment and patch. */
  deliver(request: DeliverRequest): Promise<Delivered<{ pullRequest: PullRequest; created: boolean }>>;
  /** Only looks. `branch` without a pull request means that `deliver` can finish the work. */
  reconcile(
    request: ReconcileRequest,
  ): Promise<Delivered<{ state: 'nothing' | 'branch' | 'delivered'; pullRequest: PullRequest | null }>>;
  inspect(request: InspectRequest): Promise<
    Delivered<{
      pullRequest: PullRequest;
      /** `unknown` when there are more checks than this Worker reads and none of them failed. */
      ci: 'none' | 'pending' | 'passed' | 'failed' | 'unknown';
      checks: CheckResult[];
    }>
  >;
}
