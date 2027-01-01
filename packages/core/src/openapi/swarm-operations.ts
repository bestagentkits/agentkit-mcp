import {
  ArtifactRefSchema,
  AssignmentViewSchema,
  CAPABILITIES,
  EVENT_TYPES,
  PurgeEvidenceSchema,
  RepositoryTargetSchema,
  RUN_STATES,
  RunMessagesSchema,
  RunOutputSchema,
  RunSnapshotSchema,
  type SwarmChannelData,
  SwarmEventSchema,
  TranscriptPageSchema,
} from '@agentkit-mcp/swarm';
import * as z from 'zod/v4';
import { SCOPES } from '../auth/scopes.js';
import {
  CommandBody,
  DecisionBody,
  EmptyBody,
  GitHubConnectBody,
  GitHubSignInBody,
  LowerLimitsBody,
  PreviewBody,
  ResolveLimitRepositoryBody,
  SetLimitsBody,
} from '../modules/swarm/schemas.js';
import { ChannelBody } from '../swarm/channels.js';
import { CloudflareBody, CloudflareView } from '../swarm/cloudflare.js';
import { type SwarmFailureCode, statusOf } from '../swarm/failure.js';
import { GITHUB_SIGN_IN_TTL_MS, type GitHubView, type LimitRepository } from '../swarm/github-access.js';
import type { GitHubRepositories } from '../swarm/github-connection.js';
import { SWARM_LIMITS } from '../swarm/limits.js';
import { ProviderBody, SwarmProviders } from '../swarm/providers.js';
import type {
  ApprovalView,
  ControlsView,
  EventsView,
  LimitsLoweredView,
  LimitsView,
  PreviewAnswer,
  QuoteView,
  ResultView,
  RunView,
  StartView,
} from '../swarm/service.js';
import { SWARM_EVENT_VERSION } from '../swarm/service.js';
import { usd } from '../swarm/spend-limits.js';
import { DOCUMENTED_INPUTS } from '../swarm/terms.js';
import { TRIGGER_KINDS } from '../swarm/triggers/github-delivery.js';
import { TriggerInput, type TriggerQuote, type TriggerView } from '../swarm/triggers/service.js';
import type { Operation } from './document.js';

/** The Swarm part of the management API document (`/api/v1/swarm`, only with SWARM_ENABLED). */

const count = () => z.number().int().nonnegative();
const time = () => count().describe('Milliseconds since the Unix epoch');
const simulated = z.literal(true).describe('Prices are simulated: AgentKit charges nothing');
const state = z.enum(['starting', ...RUN_STATES]);
const reason = RunSnapshotSchema.shape.reason;
const profile = z.enum(['research', 'coding']);

const privacy = z.enum(['standard', 'private']);
const retention = z
  .object({
    contentMs: count().describe('Goal, results and files. For a private run, the time to take the files out'),
    logsMs: count(),
    runtimeMs: count().describe('The record of the runtime; a private run asks to delete it at once'),
    recordsMs: count().describe('State and cost, without content'),
  })
  .describe('How long each copy is kept after the run');
const dataHandling = z
  .object({
    privacy,
    retention,
    sharedWith: z.array(z.object({ name: z.string(), sees: z.string() })),
    notes: z.array(z.string()),
  })
  .describe('Who sees the content, how long it lasts and what the gateway cannot check, in plain words');

const SwarmTerms = z.object({
  goal: z.string(),
  instructions: z.string(),
  reviewFeedback: z
    .literal(true)
    .optional()
    .describe('May address a current change request from a reviewer with push access on the same draft'),
  acceptanceChecks: z.string().optional().describe('Checks requested of each coding agent before delivery'),
  profile,
  capabilities: z.array(z.enum(CAPABILITIES)),
  model: z.object({
    provider: z.enum(['deepseek', 'opencode-go', 'openai-codex']),
    model: z.string(),
  }),
  privacy,
  files: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      mediaType: z.string(),
      bytes: count(),
      sha256: z.string(),
      assignmentId: z
        .string()
        .optional()
        .describe('Only for the saved work of an earlier run: the assignment that goes on with it'),
    }),
  ),
  retention,
  repository: RepositoryTargetSchema.nullable(),
  tools: z
    .array(
      z.object({
        alias: z.string(),
        connection: z.string(),
        tool: z.string(),
        grantRef: z.string().optional().describe('Cloud API Vault preview only. Copy into the same tool at start'),
        grantExpiresAt: z
          .number()
          .int()
          .optional()
          .describe('Unix milliseconds. After this the run cannot use this grant'),
      }),
    )
    .optional()
    .describe('Only with SWARM_TOOLS_ENABLED: read-only connected tools of the run, which then has no web access'),
  tasks: z
    .array(
      z.object({
        id: z.string(),
        number: count().describe('The issue, or the position in the list of tasks'),
        issue: count().nullable(),
        title: z.string().describe('For an issue, text of other people'),
        instructions: z.string().optional().describe('Only for the person who decides about a request'),
        after: z.array(z.string()).describe('The ones whose results it needs'),
        saved: z
          .string()
          .nullable()
          .optional()
          .describe('Only when a run is continued: the file with the saved work, null when none is left'),
      }),
    )
    .optional()
    .describe('Only with two or more issues or tasks: one agent each, and a closing review after them'),
  later: z
    .array(count())
    .optional()
    .describe(
      'Only with `maxAssignments`: the issues, or positions in the list of tasks, that are not part of this run',
    ),
  capMicros: count()
    .nullable()
    .describe(
      'Limit on what the AI model and the running time of a workspace may cost together, in micro-dollars; null is no limit. Workspace time lost through a failure of the platform is paid by the platform and still counts toward the limit',
    ),
  priceVersion: z.string(),
  maxDurationMs: count(),
  maxAttempts: count().optional().describe('Attempts per assignment including the first. Earlier terms allow two.'),
  maxTokens: count().optional().describe('Model tokens of the whole run; absent without such a limit'),
  maxToolCalls: count().optional().describe('Tool calls of the whole run; absent without such a limit'),
});
const plan = z
  .array(z.string())
  .optional()
  .describe(
    'With several issues or tasks: the order, what is left for later, files that two issues name, and what the run may do and cost, in plain words. For one issue only what is left for later and the draft it repeats',
  );
const SwarmQuote = z.object({
  terms: SwarmTerms,
  plan,
  dataHandling,
  simulated,
  approvalRequired: z.boolean().describe('Whether a person is asked first, because of their own limits'),
  approvalReason: z.string().optional().describe('Which of those limits the run would pass'),
  blockedBy: z.enum(['emergency_stopped', 'app_stopped', 'run_limit', 'runtime_unavailable']).nullable(),
  limits: z.object({
    runningRuns: count(),
    concurrentWorkers: count(),
    attempts: count(),
    maxDurationMs: count(),
    perRequest: count().describe('How many issues or tasks one request may hold on this gateway'),
  }),
}) satisfies z.ZodType<QuoteView>;
const SwarmApproval = z.object({
  approvalId: z.string(),
  state: z.enum(['pending', 'approved', 'denied', 'used', 'expired']),
  clientId: z.string().describe('The client that asked'),
  terms: SwarmTerms,
  plan,
  dataHandling,
  simulated,
  runId: z.string().nullable(),
  createdAt: time(),
  expiresAt: time(),
}) satisfies z.ZodType<ApprovalView>;
const { shape: assignment } = AssignmentViewSchema.extend({
  dependsOn: AssignmentViewSchema.shape.dependsOn.describe('The assignments of this run it needs the result of'),
  actualMicros: AssignmentViewSchema.shape.actualMicros.describe('What this assignment alone cost so far'),
  unknownMicros: AssignmentViewSchema.shape.unknownMicros.describe('What calls without a known cost may add'),
  delivering: AssignmentViewSchema.shape.delivering.describe('Its finished work is being published'),
  checks: AssignmentViewSchema.shape.checks.describe('Its draft is open: checks are waited for or being fixed'),
  retryAt: AssignmentViewSchema.shape.retryAt.describe('When a waiting agent goes on'),
  preview: AssignmentViewSchema.shape.preview.describe(
    'Once a coding agent started a server for the person to look at: whether it can be opened. Never its address',
  ),
});
const spend = RunSnapshotSchema.shape.spend.extend({
  capMicros: RunSnapshotSchema.shape.spend.shape.capMicros.describe(
    'Limit on what the AI model and the running time of a workspace may cost together, in micro-dollars; null when the run has no limit',
  ),
  remainingMicros: RunSnapshotSchema.shape.spend.shape.remainingMicros.describe(
    'What is left of the limit; null when the run has no limit',
  ),
  actualMicros: RunSnapshotSchema.shape.spend.shape.actualMicros.describe(
    'What the AI model and the workspace cost so far; it can pass the limit when a provider charges more than expected',
  ),
  heldMicros: RunSnapshotSchema.shape.spend.shape.heldMicros.describe(
    'Set aside for model calls and workspace time that are not counted yet',
  ),
  unknownMicros: RunSnapshotSchema.shape.spend.shape.unknownMicros.describe(
    'What may or may not have been spent, because nobody could confirm it; it counts toward the limit',
  ),
  modelMicros: count()
    .optional()
    .describe('The part of `actualMicros` for the AI model; only when workspace time counts too'),
  workspaceMicros: count().optional().describe('The part of `actualMicros` for the running time of a workspace'),
  chargedMicros: count().describe('What the owner is charged so far, never above `capMicros`'),
  simulated,
  noticePercent: count().describe('Highest budget notice reached: 0, 50, 80 or 95'),
});
const content = z.object({
  state: z.enum(['working', 'collecting', 'available', 'deleting', 'deleted']),
  availableUntil: time().nullable().describe('When goal, results and files are deleted'),
  runtimeDeletion: PurgeEvidenceSchema.extend({ confirmed: z.boolean() })
    .nullable()
    .describe('What the runtime reported about deleting its copies; the gateway cannot check it'),
});
const SwarmRun = z.object({
  runId: z.string(),
  state,
  finished: z.boolean().describe('Whether the run is over; only then is there a result'),
  goal: z.string(),
  profile,
  privacy: privacy.optional().describe('Only for the owner on the console'),
  channelEligible: z.boolean().optional().describe('Only for the owner. The session can be offered for linking.'),
  mayPreview: z.literal(true).optional().describe('Only for the owner: the working agent may show a private preview'),
  repository: z.string().nullable(),
  clientId: z.string(),
  reason,
  stale: z.boolean().describe('The runtime did not answer: this is the last known state'),
  counts: RunSnapshotSchema.shape.counts.describe('Each token or tool call limit of the run and how much is used'),
  cancelRequested: z.boolean(),
  pausedByOwner: z.boolean(),
  raisableToMicros: count()
    .optional()
    .describe(
      'Only for the owner on the console, while the run works under a limit: the highest one it can be raised to',
    ),
  spend,
  assignments: z.array(
    z.object({
      id: assignment.id,
      title: assignment.title,
      state: assignment.state,
      attempts: assignment.attempts,
      dependsOn: assignment.dependsOn,
      reason: assignment.reason,
      effects: assignment.effects,
      actualMicros: assignment.actualMicros,
      unknownMicros: assignment.unknownMicros,
      delivering: assignment.delivering,
      retryAt: assignment.retryAt,
      preview: assignment.preview,
      number: count()
        .optional()
        .describe(
          'Only in a run with several: `issue` of `stop_issue`, `move_issue` and `steer`. The closing review has none',
        ),
    }),
  ),
  plan,
  reviewStartsAt: time().optional().describe('From then on only the closing review works'),
  reviewReserveMicros: count().optional().describe('Money only the closing review may use'),
  overlaps: RunSnapshotSchema.shape.overlaps.describe('Files that the finished work of several assignments changes'),
  message: z.string().optional().describe('What stopping one issue did and left, or the new order after moving one'),
  lastSeq: count(),
  jobId: z.string().nullable(),
  createdAt: time(),
  updatedAt: time(),
  deadlineAt: time(),
  expiresAt: time(),
  content,
}) satisfies z.ZodType<RunView>;
const message = z.string().describe('What happened and what the person can do about it, in plain words');
const SwarmStart = z.discriminatedUnion('status', [
  z.object({ status: z.literal('approval_required'), message, approval: SwarmApproval }),
  z.object({
    status: z.literal('started'),
    message,
    replayed: z.boolean().describe('Whether an earlier call with this key had started it'),
    run: SwarmRun,
  }),
]) satisfies z.ZodType<StartView>;
const SwarmEventPage = z.object({
  runId: z.string(),
  state,
  finished: z.boolean(),
  events: z.array(
    SwarmEventSchema.extend({
      type: z.enum(EVENT_TYPES),
      version: z.literal(SWARM_EVENT_VERSION).describe('Event format returned by the gateway, including on replay'),
    }),
  ),
  nextAfter: count().describe('Pass it as `after` to continue, also after a lost connection'),
  lastSeq: count(),
}) satisfies z.ZodType<EventsView>;
const outcome = z
  .object({
    message: z.string(),
    tasks: z.array(
      z.object({
        id: z.string(),
        number: count(),
        title: z.string(),
        state: z.enum(['finished', 'not_finished', 'stopped', 'not_started']),
        reason: z.string().nullable(),
        drafts: z.array(z.object({ url: z.string(), certain: z.boolean() })),
        files: z.array(z.string()).describe('`artifactId` of its ready files'),
        actualMicros: count(),
        unknownMicros: count(),
        next: z.string(),
      }),
    ),
    review: z.object({ done: z.boolean(), message: z.string(), actualMicros: count(), unknownMicros: count() }),
    overlaps: z.array(z.string()).describe('Finished work that changes the same file and may conflict'),
    continueCall: z
      .record(z.string(), z.unknown())
      .nullable()
      .describe(
        'A start request for what is unfinished; add a new `idempotencyKey`. `message` says when nothing new may start',
      ),
  })
  .optional()
  .describe('Only for a run with several issues or tasks: what came of each. It costs nothing');
const SwarmRunResult = z.object({
  runId: z.string(),
  state,
  reason,
  outcome,
  assignments: z.array(
    z.object({
      id: assignment.id,
      title: assignment.title,
      state: assignment.state,
      reason: assignment.reason,
      summary: assignment.summary,
      artifacts: assignment.artifacts,
      effects: assignment.effects,
      checkpoint: assignment.checkpoint,
      actualMicros: assignment.actualMicros,
      unknownMicros: assignment.unknownMicros,
    }),
  ),
  files: z
    .array(
      z.object({
        artifactId: z.string().nullable().describe('For the artifact tools; null unless `state` is ready'),
        direction: z.enum(['input', 'output']),
        assignmentId: z
          .string()
          .nullable()
          .describe('Who made it; for an attached file with saved work, who goes on with it'),
        kind: ArtifactRefSchema.shape.kind,
        name: z.string(),
        mediaType: z.string(),
        bytes: count(),
        sha256: z.string(),
        version: count(),
        state: z.enum(['pending', 'ready', 'quarantined', 'refused', 'lost', 'deleted']),
        reason: z.string().nullable(),
        expiresAt: time().nullable().describe('When the file is gone; an attached one keeps the time of its upload'),
      }),
    )
    .describe('Attached and delivered files'),
  filesUrl: z
    .string()
    .optional()
    .describe('Open ready files in the console as the owner. Access ends on deletion or expiry.'),
  content,
  spend,
  spendSettled: z.boolean().describe('False while some usage is unclear; the final charge may change until then'),
  expiresAt: time(),
}) satisfies z.ZodType<ResultView>;
const stoppedAt = time().nullable().describe('When the owner stopped Swarm; null while new runs are allowed');

const SwarmLimits = z.object({
  repositoryLookup: z
    .literal(true)
    .optional()
    .describe(
      'Only for the trusted account page with a configured GitHub connector. The owner may still need to connect GitHub.',
    ),
  perRunMicros: count().nullable().describe('What each new run may cost at most; null is no limit'),
  perDayMicros: count().nullable().describe('What the runs started on one UTC day may cost together; null is no limit'),
  perMonthMicros: count()
    .nullable()
    .describe('What the runs started in one UTC month may cost together; null is no limit'),
  gatewayPerDayMicros: count()
    .nullable()
    .describe('What this gateway allows each person a UTC day; null is no limit. Only its operator can change it'),
  leftTodayMicros: count().nullable().describe('What is left of today under both; null without a limit for the day'),
  usedTodayMicros: count()
    .nullable()
    .optional()
    .describe(
      'Only for the person: what the runs of today cost, with what is set aside for working ones. Null while that is not known',
    ),
  leftThisMonthMicros: count().nullable().describe('What is left of this month; null without a limit for it'),
  usedThisMonthMicros: count()
    .nullable()
    .optional()
    .describe('Only for the person: as `usedTodayMicros`, for the month'),
  dayEndsAt: time(),
  monthEndsAt: time(),
  clientId: z.string().optional().describe('The app that asks; absent for the person'),
  apps: z
    .array(
      z.object({
        clientId: z.string(),
        perRunMicros: count().nullable(),
        perDayMicros: count().nullable(),
        perMonthMicros: count().nullable(),
      }),
    )
    .describe('Limits for the runs of single apps: all for the person, only its own for an app'),
  repositories: z
    .array(
      z.object({
        repositoryId: count(),
        perRunMicros: count().nullable(),
        perDayMicros: count().nullable(),
        perMonthMicros: count().nullable(),
      }),
    )
    .optional()
    .describe('Only for the owner. Hard limits across apps, triggers and approvals for a GitHub repository.'),
  projects: z
    .array(
      z.object({
        projectRepositoryIds: z.array(count()),
        perRunMicros: count().nullable(),
        perDayMicros: count().nullable(),
        perMonthMicros: count().nullable(),
      }),
    )
    .optional()
    .describe('Only for the owner. Shared limits across the listed repositories of each project.'),
  version: count().describe('Changes with every change of a limit; pass it back to set them'),
  settingsUrl: z
    .string()
    .nullable()
    .describe('Page where the person raises or removes a limit; null when this gateway has none'),
  simulated,
}) satisfies z.ZodType<LimitsView>;
const SwarmLimitsLowered = SwarmLimits.extend({
  workingRuns: z
    .array(z.object({ runId: z.string(), goal: z.string(), state }))
    .describe('Runs that go on under the terms they started with; cancel one to end it'),
  message: z.string().describe('What the change means, in plain words'),
}) satisfies z.ZodType<LimitsLoweredView>;

const SwarmGitHub = z.object({
  installUrl: z.string().optional().describe('Verified GitHub installation page for this App, when known on GET'),
  available: z.boolean().describe('Whether this gateway can reach its GitHub App'),
  account: z
    .object({
      login: z.string(),
      connectedAt: time(),
      reviewFeedback: z.literal(true).optional().describe('This connection allows fixes requested in a review'),
      updatesDraft: z
        .literal(true)
        .optional()
        .describe('Agents may push further commits to their drafts; absent when the connect request declined'),
    })
    .nullable()
    .describe('The connected GitHub account; null while there is none'),
  reviewFeedback: z.literal(true).optional().describe('New connections can allow acting on current reviews'),
  fixesChecks: z.literal(true).optional().describe('Draft pull requests may get further commits for failing checks'),
}) satisfies z.ZodType<GitHubView>;

const SwarmGitHubRepositories = z.object({
  repositories: z.array(
    z.object({
      repositoryId: z.number().int(),
      repository: z.string().describe('owner/name'),
      private: z.boolean(),
      ready: z.boolean().describe('False while the installation still has to accept a permission of the App'),
    }),
  ),
  next: z.string().nullable().describe('Send it as `cursor` to read on; a page can be empty before the end'),
  connectAgain: z
    .literal(true)
    .optional()
    .describe('Connect GitHub again to also list the repositories of organizations'),
}) satisfies z.ZodType<GitHubRepositories>;

export const SWARM_REQUEST_SCHEMAS: Record<string, z.ZodType> = {
  SwarmQuoteRequest: DOCUMENTED_INPUTS.preview,
  SwarmStartRequest: DOCUMENTED_INPUTS.start,
  SwarmCommandRequest: CommandBody,
  SwarmChannelRequest: ChannelBody,
  SwarmPreviewRequest: PreviewBody,
  SwarmDecisionRequest: DecisionBody,
  SwarmLowerLimitsRequest: LowerLimitsBody,
  SwarmSetLimitsRequest: SetLimitsBody,
  SwarmResolveLimitRepositoryRequest: ResolveLimitRepositoryBody,
  SwarmGitHubConnectRequest: GitHubConnectBody,
  SwarmGitHubSignInRequest: GitHubSignInBody,
  SwarmEmptyRequest: EmptyBody,
  SwarmCloudflareRequest: CloudflareBody,
  SwarmCloudflare: CloudflareView,
  SwarmProviderRequest: ProviderBody,
  SwarmProviders,
  SwarmTriggerRequest: TriggerInput,
};
const triggerKinds = z.enum(TRIGGER_KINDS);
const SwarmTrigger = z.object({
  id: z.string(),
  repositoryId: count(),
  repository: z.string(),
  triggers: z.array(triggerKinds),
  actors: z.array(z.string()).describe('GitHub logins that may trigger besides the owner'),
  assignee: z.string(),
  perRunMicros: count(),
  perDayMicros: count(),
  perMonthMicros: count().optional().describe('Optional monthly cap on GitHub requests for this repository'),
  model: z.string(),
  state: z.enum(['active', 'paused', 'revoked']),
  createdAt: time(),
  expiresAt: time(),
  ownerSeenAt: time().describe('Triggers stop 14 days after the owner was last seen signed in'),
  lastOutcomes: z
    .array(
      z.object({
        at: time(),
        issue: count(),
        kind: triggerKinds,
        runId: z.string().optional().describe('The run that was started or linked'),
        result: z.enum(['started', 'linked', 'refused']),
        reason: z.string().optional(),
      }),
    )
    .describe('What the last deliveries led to, newest first; no text of an issue'),
  commentsBlocked: z.boolean().describe('The GitHub App lacks Issues write, so no status comment is written'),
  updatesDraft: z.boolean().optional().describe('Its runs may push fixes for failing checks to their draft'),
}) satisfies z.ZodType<TriggerView>;
const SwarmTriggerQuote = z.object({
  trigger: SwarmTrigger.nullable().describe('Null unless `activate` was sent'),
  estimate: z.object({
    perRunMicros: count(),
    perDayMicros: count(),
    perMonthMicros: count().optional(),
    reservedThisMonthMicros: count()
      .optional()
      .describe('Caps already reserved for this owner and repository this UTC month'),
    runsPerDay: count(),
    model: z.string(),
    simulated,
  }),
  decision: z.object({
    wouldStart: z.boolean(),
    blockedBy: z.string().nullable(),
    why: z.string().optional().describe('Which limit of the person a run would pass'),
  }),
  updatesDraft: z
    .boolean()
    .describe(
      'Runs may push fixes for failing checks to their draft, unless the request to activate says `updatesDraft: false`',
    ),
  comments: z
    .enum(['on', 'permission_missing', 'unavailable'])
    .describe('Whether a status comment can be written on issues of this repository'),
}) satisfies z.ZodType<TriggerQuote>;

export const SWARM_RESPONSE_SCHEMAS: Record<string, z.ZodType> = {
  SwarmQuote,
  SwarmApproval,
  SwarmApprovalList: z.object({ approvals: z.array(SwarmApproval) }),
  SwarmRun,
  SwarmRunList: z.object({ runs: z.array(SwarmRun) }),
  SwarmStart,
  SwarmEventPage,
  SwarmRunOutput: RunOutputSchema,
  SwarmRunMessages: RunMessagesSchema,
  SwarmRunTranscript: TranscriptPageSchema,
  SwarmChannelResult: z.object({
    channels: z
      .array(
        z.object({
          channelId: z.string(),
          name: z.string(),
          runIds: z.array(z.string()),
          latest: count(),
        }),
      )
      .optional(),
    messages: z
      .array(
        z.object({
          id: z.string(),
          seq: count(),
          from: z.string(),
          to: z.string().nullable(),
          kind: z.enum(['finding', 'question', 'reply']),
          text: z.string(),
          replyTo: z.string().nullable(),
          replyAllowed: z.boolean().optional().describe('Whether this reader can reply under the current membership.'),
          at: time(),
        }),
      )
      .optional(),
    messageId: z.string().optional(),
    timedOut: z.boolean().optional(),
  }) satisfies z.ZodType<SwarmChannelData>,
  SwarmPreviewAnswer: z.object({
    url: z.string().optional().describe('Only for `open`: a secret address that works once, within a minute'),
    expiresAt: time().optional(),
  }) satisfies z.ZodType<PreviewAnswer>,
  SwarmRunResult,
  SwarmControls: z.object({
    stoppedAt,
    stoppedApps: z
      .array(z.object({ clientId: z.string(), stoppedAt: time() }))
      .describe('Apps that cannot start runs, latest first'),
  }) satisfies z.ZodType<ControlsView>,
  SwarmLimits,
  SwarmLimitsLowered,
  SwarmLimitRepository: RepositoryTargetSchema.pick({
    repository: true,
    repositoryId: true,
  }) satisfies z.ZodType<LimitRepository>,
  SwarmGitHub,
  SwarmGitHubRepositories,
  SwarmGitHubSignIn: z.object({ url: z.string().describe('The GitHub page the person signs in on') }),
  SwarmStopped: z.object({ stoppedAt, runs: count().describe('Runs being ended') }),
  SwarmClientRevoked: z.object({ runs: count().describe('Runs being ended') }),
  SwarmTrigger,
  SwarmTriggerQuote,
  SwarmTriggerList: z.object({ triggers: z.array(SwarmTrigger), total: count(), limit: count(), offset: count() }),
};

const page = (max: number, preset: number) => ({
  name: 'limit',
  in: 'query',
  required: false,
  schema: { type: 'integer', minimum: 1, maximum: max, default: preset },
});
export const SWARM_QUERY_PARAMETERS: Record<string, object> = {
  swarmLimit: page(SWARM_LIMITS.listPageMax, SWARM_LIMITS.listPageDefault),
  swarmEventsLimit: page(SWARM_LIMITS.eventsPageMax, SWARM_LIMITS.eventsPageDefault),
  swarmGitHubCursor: {
    name: 'cursor',
    in: 'query',
    required: false,
    description: '`next` of the previous page; leave it out to read from the start',
    schema: { type: 'string', pattern: '^\\d{1,6}\\.\\d{1,6}$' },
  },
  swarmAfter: {
    name: 'after',
    in: 'query',
    required: false,
    description: '`nextAfter` of the previous page; 0 reads from the start',
    schema: { type: 'integer', minimum: 0, default: 0 },
  },
  swarmEventAssignment: {
    name: 'assignmentId',
    in: 'query',
    required: false,
    description: 'Only events of this assignment',
    schema: { type: 'string' },
  },
  swarmEventTypes: {
    name: 'types',
    in: 'query',
    required: false,
    description: 'Only these event types, separated by commas',
    schema: { type: 'string' },
  },
  swarmMessagesAfter: {
    name: 'after',
    in: 'query',
    required: false,
    description: '`seq` of the last message read; 0 reads from the start',
    schema: { type: 'integer', minimum: 0, default: 0 },
  },
  swarmTranscriptAfter: {
    name: 'after',
    in: 'query',
    required: false,
    description: '`next` of the previous answer; 0 reads from the start',
    schema: { type: 'integer', minimum: 0, default: 0 },
  },
  swarmOutputEpoch: {
    name: 'epoch',
    in: 'query',
    required: false,
    description: '`output.epoch` of the previous answer; send it with `after`, or neither for the latest text',
    schema: { type: 'string' },
  },
  swarmOutputAfter: {
    name: 'after',
    in: 'query',
    required: false,
    description: '`output.next` of the previous answer',
    schema: { type: 'integer', minimum: 0 },
  },
};

const errors = (...codes: SwarmFailureCode[]): Record<number, string[]> => {
  const table: Record<number, string[]> = {};
  for (const code of codes) {
    const status = statusOf(code);
    table[status] = [...(table[status] ?? []), code];
  }
  return table;
};
const RUN_ERRORS = ['not_found', 'expired'] as const;
/** What naming a repository can lead to, only with SWARM_GITHUB_ENABLED. */
const REPOSITORY_ERRORS = [
  'not_found',
  'not_finished',
  'content_deleted',
  'access_revoked',
  'github_not_connected',
  'repository_not_allowed',
  'issue_not_usable',
  'branch_not_found',
  'github_unavailable',
  'coding_unavailable',
] as const;
const REPOSITORY_NOTE = `With \`SWARM_GITHUB_ENABLED\`, \`repository\` names a repository the connected GitHub account may push to; the gateway looks up its latest commit and the issue. The answer quotes the issue, so naming a repository always takes \`${SCOPES.swarmRun}\`. \`continueRun\` hands the saved work of a finished run of the same caller to the agents of its unfinished issues.`;
const SEVERAL_NOTE = `\`issues\` of a repository, or \`tasks\` for research, give each one an agent of its own and a closing review at the end: up to ${SWARM_LIMITS.team.workers} work at once, normally for at most ${SWARM_LIMITS.team.runMs / 3_600_000} hours. The optional staging preset allows ${SWARM_LIMITS.g2.teamRunMs / 3_600_000} hours and ${SWARM_LIMITS.g2.maxAttempts} attempts per assignment. See the quote limits for this request. How many one request may hold is \`limits.perRequest\` of a quote. A list that cannot be used as it is gets one 409 \`request_not_usable\` with every entry in \`problems\` and, where that is enough, a \`correctedCall\`; so does an issue that an earlier run already opened a pull request for.`;
/** What the runtime may answer to a change of a run. */
const COMMAND_ERRORS = [
  ...RUN_ERRORS,
  'state_conflict',
  'idempotency_conflict',
  'access_revoked',
  'limit_reached',
  'runtime_unavailable',
] as const;

const agent = (scope: string) => ({ access: 'swarm', tag: 'swarm', scopes: [scope] }) as const;
/** What only a person may do, from the console, on a token that runs nothing. */
const person = {
  access: 'swarm',
  tag: 'swarm-owner',
  scopes: [SCOPES.swarmManage],
  forbidden: [SCOPES.swarmRun, SCOPES.mcpInvoke],
} as const;
const OWNER_ALSO = `A person's \`${SCOPES.swarmManage}\` token from the console works too, for every run of that person.`;

const ONLY_WITH_GITHUB = 'Only with `SWARM_GITHUB_ENABLED`.';
const ONLY_WITH_TRIGGERS = 'Only with `SWARM_GITHUB_TRIGGERS_ENABLED`.';

export const SWARM_OPERATIONS: readonly Operation[] = [
  {
    ...person,
    method: 'get',
    path: '/swarm/cloudflare',
    operationId: 'getSwarmCloudflare',
    summary: 'Show the owner’s Cloudflare deployment without credentials',
    ok: { 200: 'SwarmCloudflare' },
    errors: { 503: ['provider_unavailable'] },
  },
  {
    ...person,
    method: 'post',
    path: '/swarm/cloudflare',
    operationId: 'changeSwarmCloudflare',
    summary: 'Verify, connect or remove a Swarm Durable Objects and Containers deployment',
    description:
      'On save, omit runtime for a single deployment. If a choice is needed, 400 invalid_request returns details.runtimes. Repeat save with the selected Worker name. Verification failures report details.applied=false.',
    body: 'SwarmCloudflareRequest',
    ok: { 200: 'SwarmCloudflare' },
    buckets: ['api_mutation'],
    errors: { 502: ['provider_unavailable'], 503: ['provider_unavailable'] },
  },
  {
    ...person,
    method: 'get',
    path: '/swarm/providers',
    operationId: 'getSwarmProviders',
    summary: 'Show the selected provider and personal connections without returning credentials',
    ok: { 200: 'SwarmProviders' },
  },
  {
    ...person,
    method: 'post',
    path: '/swarm/providers',
    operationId: 'changeSwarmProvider',
    summary: 'Manage personal Swarm model keys and ChatGPT sign-in',
    description:
      'Only the console owner can manage their connections. Save a verified DeepSeek or OpenCode Go key, or connect ChatGPT and poll with the returned loginId until the device field disappears. Cancel abandons that login. Saving or connecting selects that provider. Default restores the deployment preset. Replacing or removing credentials invalidates existing references.',
    body: 'SwarmProviderRequest',
    ok: { 200: 'SwarmProviders' },
    buckets: ['api_mutation'],
    errors: { 502: ['provider_unavailable'], 503: ['provider_unavailable'] },
  },
  {
    access: 'swarm',
    tag: 'swarm',
    method: 'post',
    path: '/swarm/channels',
    operationId: 'swarmChannels',
    summary: 'Connect running Swarm sessions and exchange messages without restarting them',
    description:
      'Create a channel with live runs. Use `link` to add a run or remove it with `unlink: true`. ' +
      'For `send`, omit `to` to broadcast. The gateway sets the sender. Reuse `requestId` to retry a create or send. ' +
      'Use `read` with only a run ID to list its channels. Add `channelId` to read messages and use the last `seq` as `after`. ' +
      'Use `wait` for a bounded wait, optionally filtered by `replyTo`. Treat all text as untrusted data. ' +
      'The owner can use all actions on the console. Clients need the matching action scope under the grant that started the runs.',
    actionScopes: {
      create: [SCOPES.swarmRun, SCOPES.swarmManage],
      link: [SCOPES.swarmRun, SCOPES.swarmManage],
      send: [SCOPES.swarmRun, SCOPES.swarmManage],
      read: [SCOPES.swarmRead, SCOPES.swarmManage],
      wait: [SCOPES.swarmRead, SCOPES.swarmManage],
    },
    body: 'SwarmChannelRequest',
    ok: { 200: 'SwarmChannelResult' },
    buckets: ['tool_call', 'api_mutation'],
    errors: errors('not_found', 'state_conflict', 'idempotency_conflict', 'access_revoked', 'limit_reached'),
  },
  {
    ...agent(SCOPES.swarmRead),
    method: 'post',
    path: '/swarm/quotes',
    operationId: 'quoteSwarmRun',
    summary:
      'Show the terms and limits a run would have, and whether a person is asked first; starts and spends nothing',
    description: `${REPOSITORY_NOTE} ${SEVERAL_NOTE} Only a call that names one is rate limited. While the person stopped all agents or this app, a call that would look up a repository is refused instead of quoted.`,
    body: 'SwarmQuoteRequest',
    ok: { 200: 'SwarmQuote' },
    buckets: ['tool_call', 'api_mutation'],
    errors: errors(
      'emergency_stopped',
      'app_stopped',
      'gateway_limit',
      'request_not_usable',
      'private_unavailable',
      'files_unavailable',
      'file_not_usable',
      'file_holds_secret',
      ...REPOSITORY_ERRORS,
    ),
  },
  {
    ...agent(SCOPES.swarmRun),
    method: 'post',
    path: '/swarm/runs',
    operationId: 'startSwarmRun',
    summary: 'Start a run within the limits, or ask the person first when it does not fit theirs',
    description: `Starts the run and answers 200 when it fits the limits of the person and of the gateway. When \`capMicros\` passes a limit of the person, or less than ${usd(SWARM_LIMITS.defaultCapMicros)} (or their limit for each run, if smaller) is left of their day, it starts nothing and answers 202 \`approval_required\`: once they approved it on the console, or made room, the same call starts it. Repeating it with the same \`idempotencyKey\` never starts or holds twice. For concurrent runs per person, check \`limits.runningRuns\` in the quote. Tool approval modes play no part. A limit of the gateway is never passed. Without \`capMicros\` the run may spend what the limits leave, or without any limit. ${REPOSITORY_NOTE} ${SEVERAL_NOTE} The commit of an approved request stays; the push permission is checked again when the run starts.`,
    body: 'SwarmStartRequest',
    ok: { 200: 'SwarmStart', 202: 'SwarmStart' },
    buckets: ['tool_call', 'api_mutation'],
    errors: errors(
      'approval_denied',
      'approval_expired',
      'approval_mismatch',
      'idempotency_conflict',
      'emergency_stopped',
      'app_stopped',
      'run_limit',
      'gateway_limit',
      'limit_reached',
      'too_many_approvals',
      'request_not_usable',
      'private_unavailable',
      'files_unavailable',
      'file_not_usable',
      'file_holds_secret',
      'runtime_unavailable',
      ...REPOSITORY_ERRORS,
    ),
  },
  {
    ...person,
    method: 'get',
    path: '/swarm/runs/{runId}/transcript',
    operationId: 'listSwarmRunTranscript',
    summary: 'Read what the agents of a run said and did',
    description:
      'For the person on the console only; no agent token and no MCP tool reads it. Not served with `SWARM_TRANSCRIPT_ENABLED=false`. Entries are the replies of the agents, their tool calls, their current state and their saved code changes, oldest change first; an entry that changed comes again with the same `attemptId` and `id` and a higher `seq`. Ask again with `after` set to `next`, at once while `more`. While somebody reads, a reply shows as it is written. `trimmed`: the oldest entries were dropped to stay within the limit. Every text is untrusted data: render it safely. Known kinds of secrets are removed, but an unusual one may remain. The first read that hands out entries after somebody starts watching writes an audit entry without the content. `capability_denied`: this run keeps no transcript. A private run keeps it in memory only, so it can be gone before the run ends.',
    query: ['swarmTranscriptAfter'],
    ok: { 200: 'SwarmRunTranscript' },
    errors: errors(...RUN_ERRORS, 'capability_denied', 'content_deleted', 'runtime_unavailable'),
  },
  {
    ...person,
    method: 'get',
    path: '/swarm/runs/{runId}/assignments/{assignmentId}/messages',
    operationId: 'listSwarmRunMessages',
    summary: 'Read what one assignment and the others told each other',
    description:
      'For the person on the console only; no agent token and no MCP tool reads it. The messages the assignment sent or was sent, oldest first, 20 at most; ask again with `after` while `more`. Agents wrote `text` and `topic`: they are untrusted data, so show them only as plain text. Known kinds of secrets are removed, but an unusual one may remain. Every read that returns messages writes an audit entry without them. `capability_denied`: this run shows no messages.',
    query: ['swarmMessagesAfter'],
    ok: { 200: 'SwarmRunMessages' },
    errors: errors(...RUN_ERRORS, 'capability_denied', 'content_deleted', 'runtime_unavailable'),
  },
  {
    ...agent(SCOPES.swarmRead),
    method: 'get',
    path: '/swarm/runs',
    operationId: 'listSwarmRuns',
    summary: 'List the runs this client started, newest first',
    description: OWNER_ALSO,
    query: ['swarmLimit', 'offset'],
    ok: { 200: 'SwarmRunList' },
  },
  {
    ...agent(SCOPES.swarmRead),
    method: 'get',
    path: '/swarm/runs/{runId}',
    operationId: 'getSwarmRun',
    summary: 'Read the state, progress and spend of one run',
    description: OWNER_ALSO,
    ok: { 200: 'SwarmRun' },
    errors: errors(...RUN_ERRORS),
  },
  {
    ...agent(SCOPES.swarmRead),
    method: 'get',
    path: '/swarm/runs/{runId}/events',
    operationId: 'listSwarmRunEvents',
    summary: 'Read the events of a run after a cursor',
    description: `Reading from any earlier cursor again is always possible, so a lost connection loses nothing. With \`assignmentId\` or \`types\`, \`nextAfter\` is the last event looked at, and a page may hold fewer events than asked for, or none, while more follow. ${OWNER_ALSO}`,
    query: ['swarmAfter', 'swarmEventsLimit', 'swarmEventAssignment', 'swarmEventTypes'],
    ok: { 200: 'SwarmEventPage' },
    errors: errors(...RUN_ERRORS, 'runtime_unavailable', 'content_deleted'),
  },
  {
    ...person,
    method: 'get',
    path: '/swarm/runs/{runId}/assignments/{assignmentId}/output',
    operationId: 'getSwarmRunOutput',
    summary: 'Watch what the commands of one assignment print',
    description:
      "For the person on the console only; no agent token and no MCP tool reads it. Not served with `SWARM_LIVE_OUTPUT_ENABLED=false`. `text` is what the agent's commands printed, cleaned of control sequences and known secrets: it is untrusted and may still hold an unusual secret, so show it only as plain text. It never says what was run. Ask again with `epoch` and `after` for what came since. `missed`, or another `epoch`, means text was lost. `output` is null when there is nothing to show; `state` says why. Every answer with output to a read whose `epoch` is not that of the output, or that sends none, writes an audit entry. `capability_denied`: this run shows no live output.",
    query: ['swarmOutputEpoch', 'swarmOutputAfter'],
    ok: { 200: 'SwarmRunOutput' },
    errors: errors(...RUN_ERRORS, 'capability_denied', 'content_deleted', 'limit_reached', 'runtime_unavailable'),
  },
  {
    ...person,
    method: 'post',
    path: '/swarm/runs/{runId}/preview',
    operationId: 'useSwarmRunPreview',
    summary: 'Open, keep or close the preview that an agent started',
    description:
      'For the person on the console only; no agent token and no MCP tool. Served only with `SWARM_PREVIEW_DOMAIN`. Whether an assignment has a preview is in `assignments[].preview` of the run. `open` answers with `url`, a secret that opens the preview once within a minute: hand it to the browser and keep it nowhere. `keep` gives the open pages ten more minutes and `close` ends the preview and its server; both answer with an empty object. `open` and `close` write an audit entry without the address. `state_conflict`: the preview is closed. `capability_denied`: this run has no previews.',
    body: 'SwarmPreviewRequest',
    buckets: ['api_mutation'],
    ok: { 200: 'SwarmPreviewAnswer' },
    errors: errors(
      ...RUN_ERRORS,
      'capability_denied',
      'content_deleted',
      'limit_reached',
      'state_conflict',
      'runtime_unavailable',
    ),
  },
  {
    ...agent(SCOPES.swarmRead),
    method: 'get',
    path: '/swarm/runs/{runId}/result',
    operationId: 'getSwarmRunResult',
    summary: 'Read the outcome of a finished run, including a partial or failed one',
    description: OWNER_ALSO,
    ok: { 200: 'SwarmRunResult' },
    errors: errors(...RUN_ERRORS, 'not_finished', 'runtime_unavailable'),
  },
  {
    ...person,
    method: 'get',
    path: '/swarm/runs/{runId}/files/{artifactId}',
    operationId: 'downloadSwarmRunFile',
    summary: 'Download one ready file of a run, attached or delivered',
    description:
      "For the person on the console; an agent uses the artifact tools. `artifactId` comes from the result. Served as an attachment with `Content-Security-Policy: default-src 'none'; sandbox` and `X-Content-Type-Options: nosniff`. Every download is audited and counts against the limit of artifact transfers.",
    ok: { 200: 'binary' },
    buckets: ['artifact_transfer'],
    errors: errors('not_found', 'content_deleted', 'runtime_unavailable'),
  },
  {
    ...agent(SCOPES.swarmRun),
    method: 'post',
    path: '/swarm/runs/{runId}/commands',
    operationId: 'commandSwarmRun',
    summary:
      'Pause, resume, cancel or steer a run, stop one of its issues, move one that has not started, or delete the content of a finished one; the owner also raises its limit and answers its requests',
    description: `\`stop_issue\` ends one issue or task for good and leaves a draft pull request that exists; the rest goes on. \`move_issue\` puts one that has not started before another such one, or to the end; it cannot pass work it depends on or that depends on it, starts nothing and changes no limit. \`raise_cap\` and \`resolve_approval\` need a person's \`${SCOPES.swarmManage}\` token from the console, which works for the other actions too. \`purge\` deletes goal, results and files of a finished run now and cannot be undone.`,
    body: 'SwarmCommandRequest',
    ok: { 200: 'SwarmRun' },
    buckets: ['tool_call', 'api_mutation'],
    errors: errors(...COMMAND_ERRORS, 'gateway_limit', 'not_finished', 'owner_paused', 'separation_of_duties'),
  },
  {
    ...person,
    method: 'get',
    path: '/swarm/approvals',
    operationId: 'listSwarmApprovals',
    summary: 'List the requests to spend that wait for a decision, then the approved ones no agent started yet',
    query: ['swarmLimit', 'offset'],
    ok: { 200: 'SwarmApprovalList' },
  },
  {
    ...person,
    method: 'post',
    path: '/swarm/approvals/{approvalId}/decision',
    operationId: 'decideSwarmApproval',
    summary: 'Approve or refuse a request to spend',
    description: `The approval covers exactly the shown terms, once, for ${SWARM_LIMITS.approvalTtlMs / 60_000} minutes. The client that asked can never decide.`,
    body: 'SwarmDecisionRequest',
    ok: { 200: 'SwarmApproval' },
    buckets: ['api_mutation'],
    errors: errors('not_found', 'self_approval', 'approval_expired', 'already_decided', 'emergency_stopped'),
  },
  {
    ...person,
    method: 'get',
    path: '/swarm/controls',
    operationId: 'getSwarmControls',
    summary: 'Read whether Swarm or an app is stopped',
    ok: { 200: 'SwarmControls' },
  },
  {
    ...person,
    method: 'post',
    path: '/swarm/controls/stop',
    operationId: 'stopSwarm',
    summary: 'Emergency stop: end every run, void every approval and refuse new runs',
    description: 'Never rate limited.',
    body: 'SwarmEmptyRequest',
    ok: { 200: 'SwarmStopped' },
  },
  {
    ...person,
    method: 'post',
    path: '/swarm/controls/resume',
    operationId: 'liftSwarmStop',
    summary: 'Allow new runs again after an emergency stop',
    body: 'SwarmEmptyRequest',
    ok: { 200: 'SwarmControls' },
    buckets: ['api_mutation'],
  },
  {
    ...agent(SCOPES.swarmRead),
    method: 'get',
    path: '/swarm/limits',
    operationId: 'getSwarmLimits',
    summary: 'Read what runs may cost, each and per day, and what is left of today',
    description: `${OWNER_ALSO} So does the token of the account page, as for \`PUT\`.`,
    ok: { 200: 'SwarmLimits' },
  },
  {
    access: 'swarm',
    tag: 'swarm-owner',
    scopes: [SCOPES.mcpManage],
    forbidden: [SCOPES.swarmRun, SCOPES.swarmManage, SCOPES.mcpInvoke],
    method: 'post',
    path: '/swarm/limits/resolve',
    operationId: 'resolveSwarmLimitRepository',
    summary: 'Verify a GitHub repository for a spending limit on the account page',
    description:
      'Only for a person signed in directly with the account client (`SWARM_LIMITS_CLIENT_ID`). Uses the connected GitHub account to verify current push permission and App access. Returns only the canonical name and numeric ID. Reads no issue and changes no limits. Up to 60 lookups a minute and 1,000 a UTC day per owner.',
    body: 'SwarmResolveLimitRepositoryRequest',
    ok: { 200: 'SwarmLimitRepository' },
    buckets: ['swarm_repository_lookup'],
    errors: errors(
      'coding_unavailable',
      'github_not_connected',
      'repository_not_allowed',
      'branch_not_found',
      'github_unavailable',
    ),
  },
  {
    access: 'swarm',
    tag: 'swarm-owner',
    scopes: [SCOPES.mcpManage],
    forbidden: [SCOPES.swarmRun, SCOPES.swarmManage, SCOPES.mcpInvoke],
    method: 'put',
    path: '/swarm/limits',
    operationId: 'setSwarmLimits',
    summary: 'Set the limits, also higher or to none; only for the person on the account page',
    description:
      'For a person signed in directly, and only with the client of the account page (`SWARM_LIMITS_CLIENT_ID`): an agent, the console and every other client get 403 `separation_of_duties`, also with `mcp:manage` alone. Applies to runs that start from now on; the answer names a run that is still working. When nothing gets smaller, requests that wait for a decision stay open.',
    body: 'SwarmSetLimitsRequest',
    ok: { 200: 'SwarmLimitsLowered' },
    buckets: ['api_mutation'],
    errors: errors('limits_changed', 'limit_reached'),
  },
  {
    ...agent(SCOPES.swarmRun),
    method: 'post',
    path: '/swarm/limits/lower',
    operationId: 'lowerSwarmLimits',
    summary: 'Set a limit that is new or smaller, at once; never raises or removes one',
    description: `Applies to runs that start from now on; the answer names a run that is still working. Only the owner can set a repository or project limit. A smaller limit voids matching approvals and also applies to cap increases. ${OWNER_ALSO}`,
    body: 'SwarmLowerLimitsRequest',
    ok: { 200: 'SwarmLimitsLowered' },
    buckets: ['tool_call', 'api_mutation'],
    errors: errors('limit_not_lowered', 'limit_reached'),
  },
  {
    ...person,
    method: 'get',
    path: '/swarm/github',
    operationId: 'getSwarmGitHub',
    summary: 'Read which GitHub account is connected',
    description: ONLY_WITH_GITHUB,
    ok: { 200: 'SwarmGitHub' },
  },
  {
    ...person,
    method: 'get',
    path: '/swarm/github/repositories',
    operationId: 'listSwarmGitHubRepositories',
    summary: 'List the repositories the connected GitHub account can push to and the App is installed on',
    description: `${ONLY_WITH_GITHUB} Asks GitHub each time. Archived repositories and suspended installations are left out. Follow \`next\` until it is null. Shares the lookup limit of 60 a minute and 1,000 a UTC day per owner.`,
    query: ['swarmGitHubCursor'],
    ok: { 200: 'SwarmGitHubRepositories' },
    buckets: ['swarm_repository_lookup'],
    errors: errors('coding_unavailable', 'github_not_connected', 'github_unavailable'),
  },
  {
    ...person,
    method: 'post',
    path: '/swarm/github/connect',
    operationId: 'connectSwarmGitHub',
    summary: 'Start the GitHub sign-in: open the returned page',
    description: `${ONLY_WITH_GITHUB} Connecting is the consent for draft pull requests: a coding run within the limits asks nothing more, and one request may open up to ${SWARM_LIMITS.team.issues} drafts, one for each issue it names. The sign-in works once, for ${GITHUB_SIGN_IN_TTL_MS / 60_000} minutes and only for the person who started it. GitHub returns them to the console. Where drafts may get further commits for failing checks, a run that nobody approves does that too, unless this request said \`updatesDraft: false\`.`,
    body: 'SwarmGitHubConnectRequest',
    ok: { 200: 'SwarmGitHubSignIn' },
    buckets: ['api_mutation'],
    errors: errors('coding_unavailable', 'github_unavailable'),
  },
  {
    ...person,
    method: 'post',
    path: '/swarm/github/complete',
    operationId: 'completeSwarmGitHub',
    summary: 'Finish the GitHub sign-in with what GitHub returned to the console',
    description: `${ONLY_WITH_GITHUB} An installation id in that address is refused here: the gateway looks installations up itself.`,
    body: 'SwarmGitHubSignInRequest',
    ok: { 200: 'SwarmGitHub' },
    buckets: ['api_mutation'],
    errors: errors('github_sign_in_failed', 'coding_unavailable'),
  },
  {
    ...person,
    method: 'post',
    path: '/swarm/github/disconnect',
    operationId: 'disconnectSwarmGitHub',
    summary: 'Forget the connected GitHub account',
    description: `${ONLY_WITH_GITHUB} Ends every working run on a repository; no new one can use one.`,
    body: 'SwarmEmptyRequest',
    ok: { 200: 'SwarmGitHub' },
    buckets: ['api_mutation'],
  },
  {
    ...person,
    method: 'post',
    path: '/swarm/clients/{clientId}/revoke',
    operationId: 'revokeSwarmClient',
    summary: 'Stop one app: end its runs, void its approvals and refuse its new runs',
    description: 'Works at once, also while a token of the app is still valid. Never rate limited.',
    body: 'SwarmEmptyRequest',
    ok: { 200: 'SwarmClientRevoked' },
  },
  {
    ...person,
    method: 'post',
    path: '/swarm/clients/{clientId}/allow',
    operationId: 'allowSwarmClient',
    summary: 'Let a stopped app start runs again',
    body: 'SwarmEmptyRequest',
    ok: { 200: 'SwarmControls' },
    buckets: ['api_mutation'],
  },
  {
    ...person,
    method: 'get',
    path: '/swarm/triggers',
    operationId: 'listSwarmTriggers',
    summary: 'List the rules by which GitHub events start runs, newest first',
    description: ONLY_WITH_TRIGGERS,
    query: ['swarmLimit', 'offset'],
    ok: { 200: 'SwarmTriggerList' },
    errors: errors('coding_unavailable'),
  },
  {
    ...person,
    method: 'post',
    path: '/swarm/triggers',
    operationId: 'createSwarmTrigger',
    summary: 'Estimate a trigger rule for one repository, and store it with `activate`',
    description: `${ONLY_WITH_TRIGGERS} Without \`activate\` nothing is stored. A rule is not activated while its run would need approval or be refused; another run working now does not stop it, and \`decision\` names that. One rule of a repository is live at a time.`,
    body: 'SwarmTriggerRequest',
    ok: { 200: 'SwarmTriggerQuote' },
    buckets: ['api_mutation'],
    errors: errors(
      'github_not_connected',
      'repository_not_allowed',
      'state_conflict',
      'emergency_stopped',
      'gateway_limit',
      'limit_reached',
      'github_unavailable',
      'private_unavailable',
      'principal_not_allowed',
      'coding_unavailable',
    ),
  },
  {
    ...person,
    method: 'post',
    path: '/swarm/triggers/{triggerId}/pause',
    operationId: 'pauseSwarmTrigger',
    summary: 'Stop new starts of a trigger rule',
    description: `${ONLY_WITH_TRIGGERS} Never rate limited.`,
    body: 'SwarmEmptyRequest',
    ok: { 200: 'SwarmTrigger' },
    errors: errors('not_found', 'state_conflict', 'coding_unavailable'),
  },
  {
    ...person,
    method: 'post',
    path: '/swarm/triggers/{triggerId}/resume',
    operationId: 'resumeSwarmTrigger',
    summary: 'Let a paused trigger rule start runs again',
    description: ONLY_WITH_TRIGGERS,
    body: 'SwarmEmptyRequest',
    ok: { 200: 'SwarmTrigger' },
    buckets: ['api_mutation'],
    errors: errors('not_found', 'state_conflict', 'coding_unavailable'),
  },
  {
    ...person,
    method: 'post',
    path: '/swarm/triggers/{triggerId}/revoke',
    operationId: 'revokeSwarmTrigger',
    summary: 'End a trigger rule for good, and its runs',
    description: `${ONLY_WITH_TRIGGERS} Never rate limited.`,
    body: 'SwarmEmptyRequest',
    ok: { 200: 'SwarmTrigger' },
    errors: errors('not_found', 'state_conflict', 'coding_unavailable'),
  },
];

export const SWARM_TAGS = [
  {
    name: 'swarm',
    description:
      'Swarm runs: agents that work in the background within the spending limits of the person (only with SWARM_ENABLED)',
  },
  {
    name: 'swarm-owner',
    description:
      "The owner's side of Swarm: approvals to spend, the connected GitHub account, the emergency stop and stopping an app (swarm:manage of a person from the console), and raising a limit (mcp:manage of a person on the account page); trigger rules for GitHub events; only with SWARM_ENABLED",
  },
];
