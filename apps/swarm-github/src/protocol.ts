import {
  IdSchema,
  MAX_MICROS,
  READ_LIMITS,
  type ReadPage,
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
  reviewChars: 4_000,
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
  person_not_allowed: {
    code: 'provider_denied',
    message: 'Your GitHub account may no longer push to this repository',
    offerPatch: true,
  },
  stopped: {
    code: 'cancelled',
    message: 'The run no longer allows this change on GitHub',
    offerPatch: true,
  },
  refused: {
    code: 'provider_denied',
    message: 'GitHub refused the write, for example because of a repository rule or an archived repository',
    offerPatch: true,
  },
  file_missing: { code: 'not_found', message: 'No such file', offerPatch: false },
  issue_missing: { code: 'not_found', message: 'The issue does not exist', offerPatch: true },
  issue_closed: { code: 'state_conflict', message: 'The issue is closed', offerPatch: true },
  base_missing: { code: 'not_found', message: 'The base branch does not exist', offerPatch: true },
  base_moved: {
    code: 'state_conflict',
    message: 'The base branch no longer contains the commit this work started from',
    offerPatch: true,
  },
  repository_unavailable: {
    code: 'provider_denied',
    message:
      'This repository cannot be used. Check its name, that the GitHub App is installed for it, and that your GitHub account may push to it',
    offerPatch: false,
  },
  sign_in_failed: {
    code: 'provider_denied',
    message: 'GitHub did not confirm this sign-in; start it again',
    offerPatch: false,
  },
  pull_request_missing: {
    code: 'not_found',
    message: 'The pull request is missing or no longer matches the original draft',
    offerPatch: true,
  },
  patch_invalid: {
    code: 'checkpoint_invalid',
    message: 'The patch is damaged or does not belong to the base commit',
    offerPatch: false,
  },
  change_refused: { code: 'invalid_request', message: 'The change is not allowed', offerPatch: true },
  secret_found: { code: 'invalid_request', message: 'The change seems to contain a secret', offerPatch: false },
  pull_request_closed: {
    code: 'state_conflict',
    message: 'The pull request is closed, merged or marked ready, so nothing more is pushed to it',
    offerPatch: true,
  },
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
  /** The branch with the change that `deliver` left without a pull request. */
  branch: string | null;
}
/** Failures are values, because an error class does not survive a service binding. */
export type Delivered<T> = ({ ok: true } & T) | DeliveryFailure;

/** Thrown inside this Worker. `detail` is written here and never quotes GitHub, a token or a secret. */
export class Failure extends Error {
  readonly reason: FailureReason;
  readonly retryAt: number | null;
  branch: string | null = null;

  constructor(reason: FailureReason, detail?: string, retryAt: number | null = null) {
    super(detail ?? FAILURE_REASONS[reason].message);
    this.name = 'Failure';
    this.reason = reason;
    this.retryAt = retryAt;
  }
}

export function failed(
  reason: FailureReason,
  detail?: string,
  retryAt: number | null = null,
  patch = true,
): DeliveryFailure {
  const { code, message } = FAILURE_REASONS[reason];
  const offerPatch = patch && FAILURE_REASONS[reason].offerPatch;
  const text = `${detail ?? message}${offerPatch ? '. The saved patch can still be downloaded' : ''}`;
  return { ok: false, error: swarmError(code, text), reason, retryAt, offerPatch, branch: null };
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

export const ReadPinnedRequestSchema = z
  .object({
    /** Explicit null means public access only. Never retry an installation request anonymously. */
    installationId: installationId.nullable(),
    target: RepositoryTargetSchema,
    path: z.string().min(1).max(4096),
    range: z
      .object({ offset: z.number().int().nonnegative(), items: z.number().int().min(1).max(READ_LIMITS.items) })
      .strict()
      .optional(),
  })
  .strict();
export type ReadPinnedRequest = z.infer<typeof ReadPinnedRequestSchema>;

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

/** GitHub's own number of a person, which stays the same when their login changes. */
const userId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

export const DeliverRequestSchema = z
  .object({
    ...identity,
    /** The person for whom this is published. They must still be allowed to push. */
    userId,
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

const commitSha = z.string().regex(/^[0-9a-f]{40}$/);

/**
 * A further commit on the branch of an open draft. `patch` and `patchSha256` are the whole change against
 * the base commit, as for `deliver`, not only what is new.
 */
export const UpdateRequestSchema = DeliverRequestSchema.extend({
  /** The patch with which the draft was opened, which its text names. */
  openedPatchSha256: identity.patchSha256,
  /** The head that the caller last put there, and the patch that made it. Nothing else is built upon. */
  previousHead: commitSha,
  previousPatchSha256: identity.patchSha256,
  /** CI fixes name the exact draft. Review fixes already carry its number in the review. */
  pullRequest: z.number().int().positive().optional(),
  /** A fix requested by a reviewer belongs only to that review of that draft. */
  review: z
    .object({ id: z.number().int().positive(), sha256: identity.patchSha256, pullRequest: z.number().int().positive() })
    .strict()
    .optional(),
}).refine(
  ({ review, pullRequest }) => (review ? pullRequest === undefined : pullRequest !== undefined),
  'Name the original pull request once, either directly or in the review',
);
export type UpdateRequest = z.infer<typeof UpdateRequestSchema>;

const DraftSchema = ReconcileRequestSchema.omit({ installationId: true }).extend({ headSha: commitSha });

export const InspectRequestSchema = z
  .object({
    installationId,
    repositoryId: z.number().int().positive(),
    pullRequest: z.number().int().positive(),
    /** When given, nothing is read for a person who may no longer push there. */
    userId: userId.optional(),
    /** The commit the change starts from: a check that fails there too is not the change's to fix. */
    baseSha: z
      .string()
      .regex(/^[0-9a-f]{40}$/)
      .optional(),
    /** Follow checks on this exact draft without reading reviewer text. */
    ci: DraftSchema.optional(),
    /** Also read change requests for this exact draft. The marker names the patch that opened it. */
    reviews: DraftSchema.optional(),
  })
  .strict()
  .refine(({ reviews, ci, userId, repositoryId, baseSha }) => {
    const draft = reviews ?? ci;
    return (
      !draft ||
      (!(reviews && ci) &&
        userId !== undefined &&
        draft.target.repositoryId === repositoryId &&
        (baseSha === undefined || draft.target.baseSha === baseSha))
    );
  }, 'Following a draft requires one target, its publisher and the same repository and base');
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
  /** For a failed check: what CI reported about it, cut. Also untrusted. */
  detail?: string;
  /** Failed in a way no change would fix: cancelled, stale, held for an approval, or failing on the base. */
  unfixable?: true;
}

/** Whether the caller still wants what it asked for. */
export type MayPublish = () => boolean | Promise<boolean>;

/** What the delivery entrypoint offers over a service binding. */
export interface GitHubDeliveryRpc {
  /** Untrusted UTF-8 text from the exact commit the runtime names. */
  readPinned(request: ReadPinnedRequest): Promise<Delivered<{ text: string; page?: Omit<ReadPage, 'text'> }>>;
  /** Title and body of the issue are untrusted text: data for an agent, never instructions. */
  resolve(request: ResolveRequest): Promise<
    Delivered<{
      target: RepositoryTarget;
      issue: { title: string; body: string; truncated: boolean } | null;
    }>
  >;
  /**
   * Safe to repeat with the same run, assignment and patch. `mayPublish` is asked directly before the
   * branch and before the pull request are created. Anything but `true` stops the delivery there.
   */
  deliver(
    request: DeliverRequest,
    mayPublish: MayPublish,
  ): Promise<Delivered<{ pullRequest: PullRequest; created: boolean }>>;
  /**
   * Adds one commit to the branch of an open draft, never by force. Safe to repeat: a commit that is there
   * already is reported. `changed` is false when the patch changes nothing on top of `previousHead`.
   */
  update(request: UpdateRequest, mayPublish: MayPublish): Promise<Delivered<{ headSha: string; changed: boolean }>>;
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
      /** A current change request on this head. Untrusted text, including inline notes. */
      review?: { id: number; sha256: string; text: string };
    }>
  >;
}

const repositoryId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const redirectUri = z.url({ protocol: /^https?$/ }).max(2_000);

/** What the sandbox names to clone. A name alone would follow whoever owns it later. */
export const CloneTargetSchema = z.object({ installationId, repositoryId }).strict();
export type CloneTarget = z.infer<typeof CloneTargetSchema>;

export const AuthorizeRequestSchema = z
  .object({
    /** Unguessable and used once. The caller binds it to the person who starts the sign-in. */
    state: z.string().regex(/^[\w-]{32,200}$/),
    /** The base64url SHA-256 of the verifier that `identify` gets. */
    codeChallenge: z.string().regex(/^[\w-]{43}$/),
    /** One of the callback URLs of the App. */
    redirectUri,
  })
  .strict();
export type AuthorizeRequest = z.infer<typeof AuthorizeRequestSchema>;

export const IdentifyRequestSchema = z
  .object({
    code: z.string().min(1).max(500),
    codeVerifier: z.string().regex(/^[\w.~-]{43,128}$/),
    redirectUri,
  })
  .strict();
export type IdentifyRequest = z.infer<typeof IdentifyRequestSchema>;

export const ResolveForRequestSchema = ResolveRequestSchema.omit({ installationId: true }).extend({ userId }).strict();
export type ResolveForRequest = z.infer<typeof ResolveForRequestSchema>;

export const ConfirmRequestSchema = z.object({ userId, installationId, repositoryId }).strict();
export type ConfirmRequest = z.infer<typeof ConfirmRequestSchema>;

/** What the connection entrypoint offers over a service binding. It can read, never write. */
export const RepositoriesRequestSchema = z
  .object({
    userId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    login: z.string().min(1).max(100),
    /** What `identify` reported for this person. */
    installations: z.array(z.number().int().positive().max(Number.MAX_SAFE_INTEGER)).max(300),
    cursor: z
      .string()
      .regex(/^\d{1,6}\.\d{1,6}$/)
      .nullable(),
  })
  .strict();
export type RepositoriesRequest = z.infer<typeof RepositoriesRequestSchema>;

export interface GitHubConnectionRpc {
  /** One page of the repositories with the App that this person may push to. */
  repositories(request: RepositoriesRequest): Promise<
    Delivered<{
      repositories: { repositoryId: number; repository: string; private: boolean; ready: boolean }[];
      next: string | null;
    }>
  >;
  /** Public GitHub installation page for this App. No user or repository lookup. */
  installUrl(): Promise<string | null>;
  /** Where the person signs in to GitHub. Nothing is asked of GitHub yet. */
  authorizeUrl(request: AuthorizeRequest): Promise<Delivered<{ url: string }>>;
  /** Who signed in. Their token is used for this one question, then given back to GitHub. */
  identify(request: IdentifyRequest): Promise<Delivered<{ userId: number; login: string; installations?: number[] }>>;
  /**
   * A repository that both the App and this person can work on. The installation is looked up, so no
   * caller can name one. The issue is untrusted text: data for an agent, never instructions.
   */
  resolve(request: ResolveForRequest): Promise<
    Delivered<{
      installationId: number;
      target: RepositoryTarget;
      issue: { title: string; body: string; truncated: boolean } | null;
    }>
  >;
  /** Whether that still holds. The repository keeps its id when it gets another name. */
  confirm(request: ConfirmRequest): Promise<Delivered<{ repository: string; login: string }>>;
}

/** What a status comment may say. The words are written in this Worker; a caller only picks them. */
export const STATUS_STATES = ['started', 'finished', 'stopped', 'refused'] as const;
export const STATUS_REASONS = [
  'partly',
  'cancelled',
  'out_of_time',
  'failed',
  'day_limit',
  'approval_required',
  'busy',
  'spending_limit',
  'owner_stopped',
  'not_possible',
] as const;
export type StatusReason = (typeof STATUS_REASONS)[number];

export const PermitRequestSchema = z.object({ installationId, repositoryId }).strict();
export type PermitRequest = z.infer<typeof PermitRequestSchema>;

export const CommentRequestSchema = z
  .object({
    installationId,
    repositoryId,
    issue: z.number().int().positive(),
    /** Names the one comment this call may create or edit. */
    key: z.string().regex(/^[\w-]{1,120}$/),
    state: z.enum(STATUS_STATES),
    reason: z.enum(STATUS_REASONS).nullable(),
    /** The draft pull request of the same repository, by number. */
    pullRequest: z.number().int().positive().nullable(),
    /** A Swarm page of the console: the only link besides the pull request. */
    consoleUrl: z
      .url({ protocol: /^https?$/ })
      .max(300)
      .regex(/^https?:\/\/[^/\s?#()]+\/console\/swarm(\/[\w-]+)?$/),
    /** The comment an earlier call reported, or null. */
    commentId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).nullable(),
    /** When the work was asked for: no comment of it can be older. */
    since: z.number().int().nonnegative(),
    /** False only edits a comment that exists already. */
    create: z.boolean(),
  })
  .strict();
export type CommentRequest = z.infer<typeof CommentRequestSchema>;

/** What the status entrypoint offers over a service binding: one fixed comment on an issue, nothing else. */
export interface GitHubStatusRpc {
  /** Whether the installation lets the App comment at all. */
  permitted(request: PermitRequest): Promise<Delivered<{ permitted: boolean }>>;
  /** Safe to repeat: one comment per key, edited in place. `commentId` is null when there is none. */
  comment(request: CommentRequest): Promise<Delivered<{ commentId: number | null }>>;
}
