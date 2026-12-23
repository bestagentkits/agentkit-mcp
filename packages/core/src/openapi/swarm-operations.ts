import {
  ArtifactRefSchema,
  AssignmentViewSchema,
  CAPABILITIES,
  EVENT_TYPES,
  PurgeEvidenceSchema,
  RepositoryTargetSchema,
  RUN_STATES,
  RunSnapshotSchema,
  SwarmEventSchema,
} from '@agentkit-mcp/swarm';
import * as z from 'zod/v4';
import { SCOPES } from '../auth/scopes.js';
import { CommandBody, DecisionBody, EmptyBody, GitHubSignInBody, LowerLimitsBody } from '../modules/swarm/schemas.js';
import { type SwarmFailureCode, statusOf } from '../swarm/failure.js';
import { GITHUB_SIGN_IN_TTL_MS, type GitHubView } from '../swarm/github-access.js';
import { SWARM_LIMITS } from '../swarm/limits.js';
import type {
  ApprovalView,
  EventsView,
  LimitsLoweredView,
  LimitsView,
  QuoteView,
  ResultView,
  RunView,
  StartView,
} from '../swarm/service.js';
import { DOCUMENTED_INPUTS } from '../swarm/terms.js';
import type { Operation } from './document.js';

/** The Swarm part of the management API document (`/api/v1/swarm`, only with SWARM_ENABLED). */

const count = () => z.number().int().nonnegative();
const time = () => count().describe('Milliseconds since the Unix epoch');
const simulated = z.literal(true).describe('Prices are simulated: nobody is charged');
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
  profile,
  capabilities: z.array(z.enum(CAPABILITIES)),
  model: z.object({ provider: z.literal('deepseek'), model: z.string() }),
  privacy,
  files: z.array(
    z.object({ id: z.string(), name: z.string(), mediaType: z.string(), bytes: count(), sha256: z.string() }),
  ),
  retention,
  repository: RepositoryTargetSchema.nullable(),
  capMicros: count().describe('Cap on what the AI model may cost, in micro-dollars; sandbox time is not counted yet'),
  priceVersion: z.string(),
  maxDurationMs: count(),
});
const SwarmQuote = z.object({
  terms: SwarmTerms,
  dataHandling,
  simulated,
  approvalRequired: z.literal(true),
  blockedBy: z.enum(['emergency_stopped', 'run_limit']).nullable(),
  limits: z.object({
    runningRuns: count(),
    concurrentWorkers: count(),
    attempts: count(),
    maxDurationMs: count(),
  }),
}) satisfies z.ZodType<QuoteView>;
const SwarmApproval = z.object({
  approvalId: z.string(),
  state: z.enum(['pending', 'approved', 'denied', 'used', 'expired']),
  clientId: z.string().describe('The client that asked'),
  terms: SwarmTerms,
  dataHandling,
  simulated,
  runId: z.string().nullable(),
  createdAt: time(),
  expiresAt: time(),
}) satisfies z.ZodType<ApprovalView>;
const assignment = AssignmentViewSchema.shape;
const spend = RunSnapshotSchema.shape.spend.extend({
  capMicros: RunSnapshotSchema.shape.spend.shape.capMicros.describe(
    'Cap on what the AI model may cost, in micro-dollars; null when the run has no limit',
  ),
  remainingMicros: RunSnapshotSchema.shape.spend.shape.remainingMicros.describe(
    'What is left of the cap; null when the run has no limit',
  ),
  actualMicros: RunSnapshotSchema.shape.spend.shape.actualMicros.describe(
    'What providers reported; it can pass the cap when one charges more than expected',
  ),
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
  repository: z.string().nullable(),
  clientId: z.string(),
  reason,
  stale: z.boolean().describe('The runtime did not answer: this is the last known state'),
  cancelRequested: z.boolean(),
  pausedByOwner: z.boolean(),
  spend,
  assignments: z.array(
    z.object({
      id: assignment.id,
      title: assignment.title,
      state: assignment.state,
      attempts: assignment.attempts,
      reason: assignment.reason,
    }),
  ),
  lastSeq: count(),
  jobId: z.string().nullable(),
  createdAt: time(),
  updatedAt: time(),
  deadlineAt: time(),
  expiresAt: time(),
  content,
}) satisfies z.ZodType<RunView>;
const SwarmStart = z.discriminatedUnion('status', [
  z.object({ status: z.literal('approval_required'), approval: SwarmApproval }),
  z.object({
    status: z.literal('started'),
    replayed: z.boolean().describe('Whether an earlier call with this key had started it'),
    run: SwarmRun,
  }),
]) satisfies z.ZodType<StartView>;
const SwarmEventPage = z.object({
  runId: z.string(),
  state,
  finished: z.boolean(),
  events: z.array(SwarmEventSchema.extend({ type: z.enum(EVENT_TYPES) })),
  nextAfter: count().describe('Pass it as `after` to continue, also after a lost connection'),
  lastSeq: count(),
}) satisfies z.ZodType<EventsView>;
const SwarmRunResult = z.object({
  runId: z.string(),
  state,
  reason,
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
    }),
  ),
  files: z
    .array(
      z.object({
        artifactId: z.string().nullable().describe('For the artifact tools; null unless `state` is ready'),
        direction: z.enum(['input', 'output']),
        assignmentId: z.string().nullable(),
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
  content,
  spend,
  spendSettled: z.boolean().describe('False while some usage is unclear; the final charge may change until then'),
  expiresAt: time(),
}) satisfies z.ZodType<ResultView>;
const stoppedAt = time().nullable().describe('When the owner stopped Swarm; null while new runs are allowed');

const SwarmLimits = z.object({
  perRunMicros: count().nullable().describe('What each new run may cost at most; null is no limit'),
  perDayMicros: count().nullable().describe('What the runs started on one UTC day may cost together; null is no limit'),
  gatewayPerDayMicros: count()
    .nullable()
    .describe('What this gateway allows each person a UTC day; null is no limit. Only its operator can change it'),
  leftTodayMicros: count().nullable().describe('What is left of today under both; null without a limit for the day'),
  dayEndsAt: time(),
  simulated,
}) satisfies z.ZodType<LimitsView>;
const SwarmLimitsLowered = SwarmLimits.extend({
  workingRuns: z
    .array(z.object({ runId: z.string(), goal: z.string(), state }))
    .describe('Runs that go on under the terms they started with; cancel one to end it'),
  message: z.string().describe('What the change means, in plain words'),
}) satisfies z.ZodType<LimitsLoweredView>;

const SwarmGitHub = z.object({
  available: z.boolean().describe('Whether this gateway can reach its GitHub App'),
  account: z
    .object({ login: z.string(), connectedAt: time() })
    .nullable()
    .describe('The connected GitHub account; null while there is none'),
}) satisfies z.ZodType<GitHubView>;

export const SWARM_REQUEST_SCHEMAS: Record<string, z.ZodType> = {
  SwarmQuoteRequest: DOCUMENTED_INPUTS.preview,
  SwarmStartRequest: DOCUMENTED_INPUTS.start,
  SwarmCommandRequest: CommandBody,
  SwarmDecisionRequest: DecisionBody,
  SwarmLowerLimitsRequest: LowerLimitsBody,
  SwarmGitHubSignInRequest: GitHubSignInBody,
  SwarmEmptyRequest: EmptyBody,
};
export const SWARM_RESPONSE_SCHEMAS: Record<string, z.ZodType> = {
  SwarmQuote,
  SwarmApproval,
  SwarmApprovalList: z.object({ approvals: z.array(SwarmApproval) }),
  SwarmRun,
  SwarmRunList: z.object({ runs: z.array(SwarmRun) }),
  SwarmStart,
  SwarmEventPage,
  SwarmRunResult,
  SwarmControls: z.object({ stoppedAt }),
  SwarmLimits,
  SwarmLimitsLowered,
  SwarmGitHub,
  SwarmGitHubSignIn: z.object({ url: z.string().describe('The GitHub page the person signs in on') }),
  SwarmStopped: z.object({ stoppedAt, runs: count().describe('Runs being ended') }),
  SwarmClientRevoked: z.object({ runs: count().describe('Runs being ended') }),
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
  swarmAfter: {
    name: 'after',
    in: 'query',
    required: false,
    description: '`nextAfter` of the previous page; 0 reads from the start',
    schema: { type: 'integer', minimum: 0, default: 0 },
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
  'github_not_connected',
  'repository_not_allowed',
  'issue_not_usable',
  'branch_not_found',
  'github_unavailable',
  'coding_unavailable',
] as const;
const REPOSITORY_NOTE = `With \`SWARM_GITHUB_ENABLED\`, \`repository\` names a repository the connected GitHub account may push to; the gateway looks up its latest commit and the issue. The answer quotes the issue, so naming a repository always takes \`${SCOPES.swarmRun}\`.`;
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

export const SWARM_OPERATIONS: readonly Operation[] = [
  {
    ...agent(SCOPES.swarmRead),
    method: 'post',
    path: '/swarm/quotes',
    operationId: 'quoteSwarmRun',
    summary: 'Show the terms, cap and limits a run would have; starts and spends nothing',
    description: `${REPOSITORY_NOTE} Only a call that names one is rate limited.`,
    body: 'SwarmQuoteRequest',
    ok: { 200: 'SwarmQuote' },
    buckets: ['tool_call', 'api_mutation'],
    errors: errors(
      'spend_limit',
      'gateway_limit',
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
    summary: 'Ask for a run, or start it once a person approved exactly these terms',
    description: `Answers 202 \`approval_required\` until a person approved the request from the console; then the same call starts the run and answers 200. Repeating it with the same \`idempotencyKey\` never starts or holds twice. At most ${SWARM_LIMITS.runningRunsPerOwner} run works per person. Tool approval modes never count as approval to spend. A limit of the person or of the gateway is never passed: a \`capMicros\` above what is left is refused, and without one the run gets what is left when that is less than the approved cap. ${REPOSITORY_NOTE} The approved commit stays; the push permission is checked again when the run starts.`,
    body: 'SwarmStartRequest',
    ok: { 200: 'SwarmStart', 202: 'SwarmStart' },
    buckets: ['tool_call', 'api_mutation'],
    errors: errors(
      'approval_denied',
      'approval_expired',
      'approval_mismatch',
      'idempotency_conflict',
      'emergency_stopped',
      'run_limit',
      'spend_limit',
      'gateway_limit',
      'limit_reached',
      'too_many_approvals',
      'private_unavailable',
      'files_unavailable',
      'file_not_usable',
      'file_holds_secret',
      'runtime_unavailable',
      ...REPOSITORY_ERRORS,
    ),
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
    description: `Reading from any earlier cursor again is always possible, so a lost connection loses nothing. ${OWNER_ALSO}`,
    query: ['swarmAfter', 'swarmEventsLimit'],
    ok: { 200: 'SwarmEventPage' },
    errors: errors(...RUN_ERRORS, 'runtime_unavailable', 'content_deleted'),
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
      'Pause, resume, cancel or steer a run, or delete the content of a finished one; the owner also raises its cap and answers its requests',
    description: `\`raise_cap\` and \`resolve_approval\` need a person's \`${SCOPES.swarmManage}\` token from the console, which works for the other actions too. \`purge\` deletes goal, results and files of a finished run now and cannot be undone.`,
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
    summary: 'Read whether the emergency stop is on',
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
    description: OWNER_ALSO,
    ok: { 200: 'SwarmLimits' },
  },
  {
    ...agent(SCOPES.swarmRun),
    method: 'post',
    path: '/swarm/limits/lower',
    operationId: 'lowerSwarmLimits',
    summary: 'Set a limit that is new or smaller, at once; never raises or removes one',
    description: `Applies to runs that start from now on; the answer names a run that is still working. A request that was asked for under the earlier limits has to be asked for again. ${OWNER_ALSO}`,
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
    method: 'post',
    path: '/swarm/github/connect',
    operationId: 'connectSwarmGitHub',
    summary: 'Start the GitHub sign-in: open the returned page',
    description: `${ONLY_WITH_GITHUB} The sign-in works once, for ${GITHUB_SIGN_IN_TTL_MS / 60_000} minutes and only for the person who started it. GitHub returns them to the console.`,
    body: 'SwarmEmptyRequest',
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
    description: `${ONLY_WITH_GITHUB} Runs that already started go on; no new one can use a repository.`,
    body: 'SwarmEmptyRequest',
    ok: { 200: 'SwarmGitHub' },
    buckets: ['api_mutation'],
  },
  {
    ...person,
    method: 'post',
    path: '/swarm/clients/{clientId}/revoke',
    operationId: 'revokeSwarmClient',
    summary: 'End the runs of one client and void its approvals',
    description: 'Never rate limited.',
    body: 'SwarmEmptyRequest',
    ok: { 200: 'SwarmClientRevoked' },
  },
];

export const SWARM_TAGS = [
  {
    name: 'swarm',
    description: 'Swarm runs: agents that work in the background within an approved budget (only with SWARM_ENABLED)',
  },
  {
    name: 'swarm-owner',
    description:
      "The owner's side of Swarm: approvals to spend, the connected GitHub account, the emergency stop and ending a client's runs (swarm:manage of a person from the console, only with SWARM_ENABLED)",
  },
];
