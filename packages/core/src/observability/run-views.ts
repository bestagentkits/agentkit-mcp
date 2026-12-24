import * as z from 'zod/v4';
import { windowed, windowFields } from './views.js';

/**
 * What a person reads after their agents worked without them (ADR 0062): one entry per run, and what
 * still needs the person. Shared by the MCP tool, the REST route, the console and the OpenAPI
 * contract. It counts and names tools; it never carries arguments, results or ids of the audit log.
 */

/** Calls of one app further apart than this belong to different runs. */
export const RUN_GAP_MINUTES = 30;
export const DEFAULT_RUNS = 20;
export const MAX_RUNS = 50;
/** Newest audit records one summary reads; older ones in the window are left out and reported. */
export const MAX_RUN_RECORDS = 20_000;
/** Newest audit records of one service client that a summary reads. */
export const MAX_SERVICE_RUN_RECORDS = 2_000;
/** Service clients of one person a summary reads, as many as the authorization server lets one person have. */
export const MAX_SERVICE_CLIENTS = 20;
/** Changes, and problems, one run names; its counts still cover all of them. */
export const MAX_RUN_ITEMS = 10;
/** Entries of saved workflows one run names; runs that went the same way are one entry. */
export const MAX_RUN_WORKFLOWS = 10;
/** Things of one kind that need the person which the answer names; the count covers all of them. */
export const MAX_NEEDS_NAMES = 5;

export const RunsQuery = z
  .object({
    ...windowFields,
    limit: z.number().int().min(1).max(MAX_RUNS).optional().describe(`Runs to return (default ${DEFAULT_RUNS})`),
  })
  .strict();
export type RunsQuery = z.infer<typeof RunsQuery>;

const Count = z.number().int();
const toolFields = {
  server: z.string().nullable().describe('The server as the person named it; null when it no longer exists'),
  tool: z.string(),
  count: Count,
};

export const RunChange = z.object({
  ...toolFields,
  certain: z.boolean().describe('False when the server does not say whether the tool changes anything'),
});

export const RunProblem = z.object({
  kind: z
    .enum(['tool', 'workflow', 'function', 'code'])
    .describe('What had the problem; `tool` then holds the name of the workflow or function, or `code`'),
  ...toolFields,
  outcome: z
    .enum(['failed', 'refused', 'unclear'])
    .describe('`refused`: never sent. `unclear`: sent, but nobody knows whether it was done; check before repeating'),
  code: z.string(),
});

export const RunWorkflow = z.object({
  name: z.string(),
  status: z.enum(['running', 'blocked', 'completed', 'failed']).describe('`blocked`: waiting for an approval'),
  count: Count.describe('Runs that went this way'),
  failedStep: z.string().nullable(),
  errorCode: z.string().nullable(),
  lastAt: z.string().describe('When the latest of them ended, or was last taken up'),
});

const runFields = {
  headline: z.string().describe('The run in one plain sentence, ready to show'),
  startedAt: z.string().describe('First activity in the window; the run may have begun before it'),
  lastActivityAt: z.string(),
  ongoing: z
    .boolean()
    .describe(
      `Not known to have ended: a Swarm run still at work, or an app active in the last ${RUN_GAP_MINUTES} minutes`,
    ),
};

export const AgentRun = z.object({
  kind: z.literal('agent'),
  ...runFields,
  app: z
    .string()
    .nullable()
    .describe('The app that worked, when its client id names one, or the name of the service client'),
  serviceClient: z.boolean().describe('Whether a service client of the person did it, under its own access'),
  calls: z.object({
    total: Count.describe('Tool calls, without those that only waited for an approval'),
    succeeded: Count,
    failed: Count,
    refused: Count,
    unclear: Count,
    waited: Count.describe('Calls held for an approval, each once however often it was tried'),
  }),
  changed: Count.describe('Successful calls that changed something, or may have'),
  changes: z.array(RunChange).describe(`The ${MAX_RUN_ITEMS} most frequent`),
  problems: z.array(RunProblem).describe(`The ${MAX_RUN_ITEMS} most frequent`),
  workflows: z.array(RunWorkflow).describe('Saved workflows it ran or resumed, latest first'),
});
export type AgentRun = z.infer<typeof AgentRun>;

export const SwarmRunSummary = z.object({
  kind: z.literal('swarm'),
  ...runFields,
  state: z.string().describe('waiting_approval or waiting_budget as soon as any of its work waits for the person'),
  spentMicros: Count.nullable().describe(
    'Simulated cost in micro-dollars, AgentKit charges nothing; null while unknown',
  ),
  url: z.string().nullable().describe('Its console page, for the person'),
});
export type SwarmRunSummary = z.infer<typeof SwarmRunSummary>;

export const RunNeed = z.object({
  kind: z.enum(['approval', 'sign_in', 'swarm_approval', 'swarm_budget']),
  count: Count,
  names: z.array(z.string()).describe(`At most ${MAX_NEEDS_NAMES}`),
  message: z.string().describe('What the person has to do, in one plain sentence'),
  url: z.string().nullable().describe('The console page where the person does it; null without a console'),
});
export type RunNeed = z.infer<typeof RunNeed>;

export const RunSummary = z.object({
  ...windowed,
  stoppedAt: z.string().nullable().describe('When the person stopped every agent; null while agents may work'),
  needsYou: z.array(RunNeed).describe('What waits for the person now, whatever the window'),
  swarm: z
    .enum(['included', 'own', 'hidden', 'off'])
    .describe(
      'Which Swarm runs are listed: `included` all, `own` those of the calling app, `hidden` none because the token lacks a Swarm scope, `off` none because Swarm is off',
    ),
  serviceClients: z
    .enum(['included', 'hidden'])
    .describe(
      "Whether runs of the person's service clients are listed: only for the person on the console, `hidden` for every other token",
    ),
  runs: z.array(z.discriminatedUnion('kind', [AgentRun, SwarmRunSummary])).describe('Latest activity first'),
});
export type RunSummary = z.infer<typeof RunSummary>;
