import {
  CONTRACT_LIMITS,
  EVENT_TYPES,
  IdSchema,
  OutputCursorSchema,
  RepositoryTargetSchema,
} from '@agentkit-mcp/swarm';
import * as z from 'zod/v4';
import { SWARM_LIMITS } from '../../swarm/limits.js';
import { RunId } from '../../swarm/terms.js';

/** The inputs both interfaces share: the MCP tools and the REST routes under `/api/v1/swarm`. */

export { RunId };
export const ApprovalId = z.string().regex(/^swa_[0-9a-f]{32}$/);
/** Short enough to stay a valid command id behind a prefix. */
const RequestId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/);

export const ListQuery = z
  .object({
    limit: z.number().int().min(1).max(SWARM_LIMITS.listPageMax).default(SWARM_LIMITS.listPageDefault),
    offset: z.number().int().min(0).max(1_000_000).default(0),
  })
  .strict();
const eventsPage = {
  after: z.number().int().min(0).default(0).describe('`nextAfter` of the previous page.'),
  limit: z.number().int().min(1).max(SWARM_LIMITS.eventsPageMax).default(SWARM_LIMITS.eventsPageDefault),
};
const eventTypes = z.array(z.enum(EVENT_TYPES)).min(1).max(EVENT_TYPES.length);
const eventAssignment = IdSchema.describe('Only events of this assignment, by its `id` in the status.');
/** In a query the types are one value, separated by commas. */
export const EventsQuery = z
  .object({
    ...eventsPage,
    assignmentId: eventAssignment.optional(),
    types: z
      .string()
      .max(500)
      .transform((value) => value.split(','))
      .pipe(eventTypes)
      .optional()
      .describe('Only these event types, separated by commas.'),
  })
  .strict();
/** Where to go on reading output: both values of the last answer, or neither for the latest text. */
export const OutputQuery = z
  .object({
    epoch: OutputCursorSchema.shape.epoch.optional(),
    after: OutputCursorSchema.shape.after.optional(),
  })
  .strict()
  .superRefine(({ epoch, after }, context) => {
    if ((epoch === undefined) === (after === undefined)) return;
    context.addIssue({ code: 'custom', path: [epoch === undefined ? 'epoch' : 'after'], message: 'Send both' });
  });
export const MessagesQuery = z.object({ after: eventsPage.after }).strict();
export const TranscriptQuery = z.object({ after: eventsPage.after }).strict();
export const EventsInput = z
  .object({
    runId: RunId,
    ...eventsPage,
    assignmentId: eventAssignment.optional(),
    types: eventTypes.optional(),
  })
  .strict();
export const RunInput = z.object({ runId: RunId }).strict();
export const StatusInput = z.object({ runId: RunId.optional() }).strict();

/** A name only. No caller-selected ID, issue or branch crosses this boundary. */
export const ResolveLimitRepositoryBody = z.strictObject({
  repository: RepositoryTargetSchema.shape.repository
    .refine((name) => name.split('/').every((part) => part !== '.' && part !== '..'))
    .describe('GitHub owner/name'),
});

const steerText = z.string().trim().min(1).max(CONTRACT_LIMITS.summaryChars);
const issue = z.number().int().positive();
const requestId = RequestId.optional().describe('Your id, to repeat this safely.');

export const GitHubConnectBody = z
  .object({
    reviewFeedback: z
      .boolean()
      .optional()
      .describe(
        'Also allow fixes for changes requested on the current draft by a reviewer with push access. Requires draft updates and explicit consent.',
      ),
    updatesDraft: z
      .boolean()
      .optional()
      .describe(
        'On by default: agents may push further commits to their drafts when checks fail. Send false to decline',
      ),
  })
  .strict();

/** What GitHub sent the person back with. The console passes on nothing else of that address. */
export const GitHubSignInBody = z
  .object({ code: z.string().min(1).max(500), state: z.string().regex(/^[\w-]{43}$/) })
  .strict();

const namesOne = (action: string) => action === 'stop_issue' || action === 'move_issue';

/** One flat object rather than a union: hosts show and fill it more reliably. */
export const ControlToolInput = z
  .object({
    runId: RunId,
    action: z.enum(['pause', 'resume', 'cancel', 'steer', 'stop_issue', 'move_issue', 'purge']),
    text: steerText.optional().describe('For steer: what to do differently.'),
    issue: issue.optional().describe('The issue or task position to steer, stop or move.'),
    before: issue.optional().describe('Move it before this one. Left out: to the end.'),
    requestId,
  })
  .strict()
  .refine((input) => (input.action === 'steer') === (input.text !== undefined), {
    path: ['text'],
    message: 'steer needs text and the other actions take none',
  })
  .refine(({ action, issue }) => action === 'steer' || namesOne(action) === (issue !== undefined), {
    path: ['issue'],
    message: 'stop_issue and move_issue need issue; besides them only steer takes one',
  })
  .refine(({ action, before }) => action === 'move_issue' || before === undefined, {
    path: ['before'],
    message: 'Only move_issue takes before',
  });

/** What may be asked of a run over REST. The last two are the owner's alone. */
export const PreviewBody = z.object({ action: z.enum(['open', 'keep', 'close']), assignmentId: IdSchema }).strict();

export const CommandBody = z.discriminatedUnion('action', [
  z.object({ action: z.literal('pause'), requestId }).strict(),
  z.object({ action: z.literal('resume'), requestId }).strict(),
  z.object({ action: z.literal('cancel'), requestId }).strict(),
  z.object({ action: z.literal('purge'), requestId }).strict(),
  z
    .object({
      action: z.literal('steer'),
      text: steerText,
      issue: issue.optional().describe('Required when the run has several issues or tasks'),
      requestId,
    })
    .strict(),
  z
    .object({
      action: z.literal('stop_issue'),
      issue: issue.describe('The issue, or the position of a task'),
      requestId,
    })
    .strict(),
  z
    .object({
      action: z.literal('move_issue'),
      issue: issue.describe('The issue, or the position of a task, that has not started'),
      before: issue.optional().describe('The one it goes before, not started either. Left out, it goes to the end'),
      requestId,
    })
    .strict(),
  z
    .object({
      action: z.literal('raise_cap'),
      capMicros: z.number().int().min(1).max(SWARM_LIMITS.largestLimitMicros),
    })
    .strict(),
  z
    .object({
      action: z.literal('resolve_approval'),
      requestId: RequestId,
      decision: z.enum(['approved', 'denied']),
    })
    .strict(),
]);
export const DecisionBody = z.object({ decision: z.enum(['approved', 'denied']) }).strict();
export const ClientId = z.string().regex(/^[\x21-\x7e]{1,255}$/);
const repositoryLimitId = z
  .number()
  .int()
  .positive()
  .optional()
  .describe('GitHub repository ID. Only the owner can set these limits. Do not combine with clientId.');
const projectIds = z
  .array(z.number().int().positive())
  .min(2)
  .max(SWARM_LIMITS.repositoriesPerProjectMax)
  .refine((ids) => new Set(ids).size === ids.length)
  .optional()
  .describe('Shared project ceiling across these distinct GitHub repository IDs. Choose only one scope.');
const scope = (input: {
  clientId?: string | undefined;
  repositoryId?: number | undefined;
  projectRepositoryIds?: number[] | undefined;
}) => [input.clientId, input.repositoryId, input.projectRepositoryIds].filter((v) => v !== undefined).length <= 1;
const limitAmount = z
  .number()
  .int()
  .min(SWARM_LIMITS.smallestLimitMicros)
  .max(SWARM_LIMITS.largestLimitMicros)
  .nullable();
const limit = (what: string) =>
  limitAmount.optional().describe(`${what}, in micro-dollars (1000000 = 1 USD). Left out, it stays as it is.`);
/** Null is taken here and refused by the service, which says where a limit can be removed. */
export const LowerLimitsBody = z
  .object({
    repositoryId: repositoryLimitId,
    projectRepositoryIds: projectIds,
    perRunMicros: limit('What each run may cost at most'),
    perDayMicros: limit('What the runs started on one UTC day may cost together'),
    perMonthMicros: limit('What the runs started in one UTC month may cost together'),
    clientId: ClientId.optional().describe(
      'The limits for the runs of this app alone; an app can name only itself. Left out: those for all runs',
    ),
  })
  .strict()
  .refine(scope, { path: ['repositoryId'] })
  .refine(
    (input) => [input.perRunMicros, input.perDayMicros, input.perMonthMicros].some((amount) => amount !== undefined),
    // A refused body is answered with paths only, so the path says what is missing.
    { path: ['at least one of perRunMicros, perDayMicros, perMonthMicros'] },
  )
  .meta({ minProperties: 1 });
/** The limit of a run and of a day, always: a limit is removed by saying null, never by leaving it out. */
export const SetLimitsBody = z
  .object({
    perRunMicros: limitAmount.describe('What each run may cost at most, in micro-dollars; null is no limit'),
    perDayMicros: limitAmount.describe(
      'What the runs started on one UTC day may cost together, in micro-dollars; null is no limit',
    ),
    perMonthMicros: limitAmount
      .optional()
      .describe(
        'What the runs started in one UTC month may cost together, in micro-dollars; null is no limit. Left out, it stays',
      ),
    repositoryId: repositoryLimitId,
    projectRepositoryIds: projectIds,
    clientId: ClientId.optional().describe('Set these as the limits for the runs of this app alone'),
    version: z.number().int().min(0).describe('`version` of the limits the person saw'),
  })
  .strict()
  .refine(scope, { path: ['repositoryId'] });
/** For an agent: nothing reads the limits, an amount lowers one. */
export const LimitsToolInput = z
  .object({
    perRunMicros: limitAmount.optional().describe('New limit for each run, 1000000 = 1 USD.'),
    perDayMicros: limitAmount.optional().describe('New limit for one UTC day.'),
    perMonthMicros: limitAmount.optional().describe('New limit for one UTC month.'),
    clientId: ClientId.optional().describe('Only for this app: your `clientId`.'),
  })
  .strict();
export const EmptyBody = z.object({}).strict();
