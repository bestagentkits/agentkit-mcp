import {
  type Capability,
  CONTRACT_LIMITS,
  type DocumentSource,
  EXTENDED_READS,
  type RepositoryTarget,
  RepositoryTargetSchema,
  type RunRequest,
  reviewReserve,
} from '@agentkit-mcp/swarm';
import * as z from 'zod/v4';
import { canonicalJson } from '../policy/canonical-json.js';
import type { JobPrincipal } from '../tasks/job-store.js';
import {
  type ModelPreset,
  type RetentionSettings,
  SWARM_CAPABILITIES,
  SWARM_LIMITS,
  SWARM_MODEL_PRESET,
  SWARM_OPENCODE_PRESET,
} from './limits.js';
import type { EarlierDraft } from './team.js';
import { ConnectedToolsInput, type PinnedTool, readToolInputs } from './tool-inputs.js';

export const RunId = z.string().regex(/^swr_[0-9a-f]{32}$/);

/** Longest list a caller may send. Whether this gateway takes that many is answered with the rest of the problems. */
const LISTED = CONTRACT_LIMITS.assignments - 1;
const after = z.array(z.number().int().positive()).max(LISTED).optional();

/** What a caller says about the work. Everything else is a preset. */
const work = {
  goal: z.string().trim().min(1).max(CONTRACT_LIMITS.goalChars).describe('The outcome wanted.'),
  instructions: z
    .string()
    .trim()
    .min(1)
    .max(CONTRACT_LIMITS.instructionChars)
    .optional()
    .describe('Defaults to the goal.'),
  profile: z
    .enum(['research', 'coding'])
    .default('research')
    .describe('research reads the web; coding needs `repository`.'),
  workspace: z
    .enum(['standard-1', 'standard-3', 'standard-4'])
    .optional()
    .describe('Optional pinned build size for a coding run. Preview to see the rate and supported image.'),
  repository: RepositoryTargetSchema.optional().describe('Coding only.'),
  tasks: z
    .array(z.object({ task: z.string().trim().min(1).max(CONTRACT_LIMITS.goalChars), after }).strict())
    .min(1)
    .max(LISTED)
    .optional()
    .describe('Research only: one agent each. `after`: positions (from 1) it needs.'),
  fileReading: z
    .literal('text-v1')
    .optional()
    .describe(
      'Coding only. Permit offline PDF text and screenshot OCR from your uploads. The model receives cited text.',
    ),
  files: z
    .array(z.string().max(64))
    .max(CONTRACT_LIMITS.inputs)
    .refine((ids) => new Set(ids).size === ids.length, 'Each file once')
    .default([])
    .describe('Ids of your uploads.'),
  privacy: z.enum(['standard', 'private']).default('standard').describe('private: all content is deleted soon after.'),
  capMicros: z
    .number()
    .int()
    .min(1)
    .max(SWARM_LIMITS.largestLimitMicros)
    .optional()
    // Not a default: a repeated call must be able to tell "left out" from an amount.
    .describe(
      'Cost limit for model and workspace, 1000000 = 1 USD, only if the person names one. Left out: what their limits leave, or no limit.',
    ),
  maxTokens: z
    .number()
    .int()
    .min(SWARM_LIMITS.smallestTokenLimit)
    .max(CONTRACT_LIMITS.runTokens)
    .optional()
    .describe('If asked.'),
  maxToolCalls: z.number().int().min(1).max(CONTRACT_LIMITS.runToolCalls).optional().describe('If asked.'),
  maxAssignments: z.number().int().min(1).max(LISTED).optional().describe('List cap.'),
};
const skillsField = z
  .array(z.string().max(512))
  .max(CONTRACT_LIMITS.skills)
  .refine((uris) => new Set(uris).size === uris.length, 'Each skill once')
  .optional()
  .describe('Skill URIs. Omit for AgentKit MCP and snapshots. [] disables.');
const toolsField = ConnectedToolsInput.optional().describe(
  'Reads. Coding needs preview grantRef and returns patches only.',
);
const repositoryFits = (input: { profile: string; repository?: unknown }) =>
  (input.profile === 'coding') === (input.repository !== undefined);
const REPOSITORY_ISSUE = {
  path: ['repository'],
  message: 'coding needs a repository and research takes none',
};

const tasksFit = (input: { profile: string; tasks?: unknown }) =>
  input.profile === 'research' || input.tasks === undefined;
const TASKS_ISSUE = { path: ['tasks'], message: 'tasks are for research; coding takes issues of its repository' };

const previewFields = z.object(work).strict();
const startFields = z
  .object({
    idempotencyKey: z
      .string()
      .regex(/^[\x21-\x7e]{1,128}$/)
      .describe('Your id for this work; repeat with it after a lost answer.'),
    ...work,
  })
  .strict();

export const PreviewInput = previewFields.refine(repositoryFits, REPOSITORY_ISSUE).refine(tasksFit, TASKS_ISSUE);
export const StartInput = startFields.refine(repositoryFits, REPOSITORY_ISSUE).refine(tasksFit, TASKS_ISSUE);
export type PreviewInput = z.infer<typeof PreviewInput>;
export type StartInput = z.infer<typeof StartInput>;

/** A repository by name, where a connected GitHub account finds out the rest. */
const RepositoryPick = z
  .object({
    repository: RepositoryTargetSchema.shape.repository.describe('owner/name'),
    issue: z.number().int().positive().optional().describe('An open issue.'),
    issues: z
      .array(z.object({ issue: z.number().int().positive(), after }).strict())
      .min(1)
      .max(LISTED)
      .optional()
      .describe('Replaces `issue`. One agent each. `after` lists prerequisite issues.'),
    baseBranch: RepositoryTargetSchema.shape.baseBranch.optional().describe('Defaults to the default branch.'),
    continueRun: RunId.optional().describe('A finished run to go on from.'),
    secondDraft: z.literal(true).optional().describe('If the person wants another draft.'),
  })
  .strict()
  .refine((pick) => pick.issue === undefined || pick.issues === undefined, {
    path: ['issues'],
    message: 'Name either issue or issues',
  })
  .refine((pick) => !pick.continueRun || pick.issue !== undefined || pick.issues !== undefined, {
    path: ['issues'],
    message: 'Name the issues to continue',
  });
export type RepositoryPick = z.infer<typeof RepositoryPick>;

const toolsFit = (input: { profile: string; tools?: unknown; repository?: object | undefined }) =>
  input.profile === 'research' ||
  input.tools === undefined ||
  (!!input.repository && !('continueRun' in input.repository) && !('secondDraft' in input.repository));
const TOOLS_ISSUE = {
  path: ['tools'],
  message: 'coding tools need a fresh repository checkout and only return patches',
};

/** What the service takes: a repository by name with GitHub connections on, a full target without. */
export type WorkInput = Omit<PreviewInput, 'repository'> & {
  repository?: RepositoryTarget | RepositoryPick | undefined;
  /** Only with SWARM_SKILLS_ENABLED. */
  skills?: string[] | undefined;
  /** Only with SWARM_TOOLS_ENABLED. */
  tools?: ConnectedToolsInput | undefined;
};
export type WorkStart = WorkInput & Pick<StartInput, 'idempotencyKey'>;

const inputsWith = <T extends RepositoryTarget | RepositoryPick>(
  repository: z.ZodType<T>,
  skills = false,
  tools = false,
  extended = false,
) => {
  const field = {
    repository: repository.optional().describe('Coding only.'),
    ...(skills ? { skills: skillsField } : {}),
    ...(tools
      ? {
          tools: extended
            ? readToolInputs(EXTENDED_READS.tools)
                .optional()
                .describe(toolsField.description ?? 'Read tools')
            : toolsField,
        }
      : {}),
  };
  return {
    preview: previewFields
      .extend(field)
      .refine(repositoryFits, REPOSITORY_ISSUE)
      .refine(tasksFit, TASKS_ISSUE)
      .refine(toolsFit, TOOLS_ISSUE) as z.ZodType<WorkInput>,
    start: startFields
      .extend(field)
      .refine(repositoryFits, REPOSITORY_ISSUE)
      .refine(tasksFit, TASKS_ISSUE)
      .refine(toolsFit, TOOLS_ISSUE) as z.ZodType<WorkStart>,
  };
};
const TARGET_INPUTS: ReturnType<typeof inputsWith> = { preview: PreviewInput, start: StartInput };
const PICK_INPUTS = inputsWith(RepositoryPick);
/** The inputs of this gateway. Without GitHub connections, skills and tools they are what they were before them. */
export const inputsFor = (github: boolean, skills = false, tools = false, extended = false) => {
  if (!skills && !tools) return github ? PICK_INPUTS : TARGET_INPUTS;
  return github
    ? inputsWith(RepositoryPick, skills, tools, extended)
    : inputsWith(RepositoryTargetSchema, skills, tools, extended);
};
/** Both forms, for the one API document of all deployments. */
export const DOCUMENTED_INPUTS = inputsWith(
  z.union([
    RepositoryPick.describe('A repository the connected GitHub account may push to.'),
    RepositoryTargetSchema.describe('Without SWARM_GITHUB_ENABLED.'),
  ]),
  true,
  true,
);

export interface TermsFile {
  /** Source metadata for the text in this input, without a run id until the owner starts it. */
  source?: Omit<DocumentSource, 'runId' | 'owner'>;
  /** The artifact the caller uploaded. */
  id: string;
  name: string;
  mediaType: string;
  bytes: number;
  sha256: string;
  /** Only for the saved work of an earlier run: the assignment that goes on with it. */
  assignmentId?: string;
  /** Only for the snapshot of a skill, whose name is `name`. */
  kind?: 'skill';
  description?: string;
  uri?: string;
}
/** How long each copy lasts, counted from the end of the run. */
export interface TermsRetention {
  /** Goal, results and files in the gateway. For a private run, the time to take the files out. */
  contentMs: number;
  logsMs: number;
  /** The runtime's own record. A private run asks the runtime to delete it at once. */
  runtimeMs: number;
  /** State, cost and approval, without content. */
  recordsMs: number;
}

export function retentionOf(privacy: SwarmTerms['privacy'], settings: RetentionSettings): TermsRetention {
  const contentMs = privacy === 'private' ? settings.exportMs : settings.filesMs;
  return {
    contentMs,
    logsMs: Math.min(contentMs, settings.logsMs),
    runtimeMs: SWARM_LIMITS.retentionMs,
    recordsMs: settings.recordsMs,
  };
}

/** One of several pieces of work in a run: an agent of its own, and for an issue a draft of its own. */
export interface TeamTask {
  /** Its assignment. */
  id: string;
  /** What callers name it by: the issue, or the position in the list of tasks. */
  number: number;
  /** Null for a research task. */
  issue: number | null;
  /** From GitHub for an issue: text of other people. */
  title: string;
  instructions: string;
  /** The assignments whose results it needs. */
  after: string[];
  /** Only when an earlier run is continued: the file with its saved work, null when there is none. */
  saved?: string | null;
}

/** The same request goes to the owner and to each agent making a change, before any quoted issue. */
export const CODING_CHECKS =
  'Unless the owner asks otherwise, build, lint, check types and run relevant tests where available. Inspect the diff. Report what passed, what failed and what you skipped and why.';

/** What a run does and may cost. Where a person is asked first, they approve exactly this. */
export interface SwarmTerms {
  /** Bind consent to the selected runtime without disclosing its internal id. */
  cloudId?: string;
  /** The trusted runtime can query the scoped skills server while the grant is valid. */
  agentkitMcp?: true;
  goal: string;
  instructions: string;
  /** Requested checks, not results. Absent for research and earlier approvals. */
  acceptanceChecks?: string;
  /** Extra consent for a reviewer with push permission to request fixes on this draft. */
  reviewFeedback?: true;
  profile: RunRequest['profile'];
  capabilities: RunRequest['capabilities'];
  model: RunRequest['model'];
  privacy: RunRequest['privacy'];
  /** The files the agent gets. */
  files: TermsFile[];
  retention: TermsRetention;
  repository: RepositoryTarget | null;
  /** Read-only connected tools, pinned as shown. Only with SWARM_TOOLS_ENABLED. */
  tools?: PinnedTool[];
  /** Only with two or more; a closing review of their results follows. */
  tasks?: TeamTask[];
  /** Only with `maxAssignments`: the issues, or positions in the list of tasks, that are not part of this run. */
  later?: number[];
  /** Only when a second draft is asked for: the pull requests these issues have already. */
  drafts?: EarlierDraft[];
  /** Null for a run nothing limits. What a person approves always names an amount. */
  capMicros: number | null;
  priceVersion: string;
  maxDurationMs: number;
  /** Absent on earlier approvals. Those always retain their original two attempts. */
  maxAttempts?: number;
  /** Only when the caller named one; both count all agents of the run together. */
  maxTokens?: number;
  maxToolCalls?: number;
}

/** What this deployment has switched on beside the basics. */
export interface Offered {
  g2Limits?: boolean;
  previews?: boolean;
  /** Skills may go into a run. */
  skills?: boolean;
  /** Connected tools may be given to a run. */
  tools?: boolean;
  /** Fixes for failing checks may be pushed to the own draft. */
  ciFix?: boolean;
  reviewFeedback?: boolean;
}

/** What a person reads about the skills of a run before it starts, and nothing without any. */
export function skillLines({ files, model }: Pick<SwarmTerms, 'files' | 'model'>): string[] {
  // A library skill is named with its publisher: its own name alone does not say whose text it is.
  const names = files.flatMap(({ kind, name, uri }) => {
    if (kind !== 'skill') return [];
    const source = /^skill:\/\/([^/]+\/[^/]+)\/SKILL\.md$/.exec(uri ?? '')?.[1];
    return [source ? `${name} (${source} from your library)` : name];
  });
  return names.length === 0
    ? []
    : [
        `Skills for the agent: ${names.join(', ')}. They are guidance and add no rights; their text goes to the AI model, ${modelInWords(model)}.`,
      ];
}

/** A spending approval cannot extend a tool grant. A running agent can keep using its other tools. */
export function firstGrantExpiry({ tools }: Pick<SwarmTerms, 'tools'>): number {
  return Math.min(...(tools ?? []).map(({ grantExpiresAt }) => grantExpiresAt ?? Infinity));
}

/** What a person reads about connected tools before a run starts, and nothing without any. */
export function toolLines({ tools, model, profile }: Pick<SwarmTerms, 'tools' | 'model' | 'profile'>): string[] {
  if (!tools) return [];
  return [
    `Connected tools for the agent, read only: ${tools.map(({ connection, tool }) => `${connection}/${tool}`).join(', ')}. What they answer goes to the AI model, ${modelInWords(model)}, and is kept with the run. The agents have no web tools, but a connected server itself may reach outside. Removing the app's access at your account does not end these calls; stopping the run does.`,
    ...(profile === 'coding'
      ? [
          'Patch only. Calls take no arguments. No package downloads, live preview or pull request. Check the patch for private data before sharing it.',
        ]
      : []),
    ...tools.flatMap(({ connection, tool, grantExpiresAt }) =>
      grantExpiresAt === undefined
        ? []
        : [
            `The API Vault grant for ${connection}/${tool} expires at ${new Date(grantExpiresAt).toISOString()}. The run may continue without this tool.`,
          ],
    ),
  ];
}

/** Without the installation of the GitHub App there is nobody to publish as. */
const capabilitiesOf = (
  profile: SwarmTerms['profile'],
  hasInstallation: boolean,
  { previews, ciFix }: Offered,
): Capability[] => [
  ...SWARM_CAPABILITIES[profile],
  ...(profile === 'coding' && hasInstallation ? (['repo.publish_draft'] as const) : []),
  ...(profile === 'coding' && hasInstallation && ciFix ? (['repo.update_draft'] as const) : []),
  ...(profile === 'coding' && previews ? (['sandbox.preview'] as const) : []),
];

const ceilingOf = (tasks: readonly unknown[] | undefined, offered: Offered) =>
  !tasks ? SWARM_LIMITS.runCeilingMs : offered.g2Limits ? SWARM_LIMITS.g2.teamRunMs : SWARM_LIMITS.team.runMs;

/** How many pieces wait for each other in a row, which no number of workers can do at once. */
function longestChain(tasks: readonly Pick<TeamTask, 'id' | 'after'>[]): number {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const known = new Map<string, number>();
  const length = (id: string): number => {
    const found = known.get(id);
    if (found !== undefined) return found;
    const made = 1 + Math.max(0, ...(byId.get(id)?.after ?? []).map(length));
    known.set(id, made);
    return made;
  };
  return Math.max(0, ...tasks.map(({ id }) => length(id)));
}
/** A chain of pieces takes one agent; only what can happen beside it takes more. */
export const workersOf = ({ tasks }: { tasks?: readonly Pick<TeamTask, 'id' | 'after'>[] }): number =>
  tasks
    ? Math.min(SWARM_LIMITS.team.workers, tasks.length - longestChain(tasks) + 1)
    : SWARM_LIMITS.maxConcurrentWorkers;

export function termsOf(
  input: WorkInput,
  work: Pick<SwarmTerms, 'instructions' | 'repository' | 'tasks' | 'drafts' | 'later'> & {
    installationId: number | null;
  },
  files: TermsFile[],
  settings: RetentionSettings,
  preset: ModelPreset,
  capMicros: number | null,
  offered: Offered = {},
  pins?: PinnedTool[],
): SwarmTerms {
  return {
    goal: input.goal,
    instructions: work.instructions,
    ...(work.repository && { acceptanceChecks: CODING_CHECKS }),
    ...(!pins &&
      work.installationId !== null &&
      offered.ciFix &&
      offered.reviewFeedback && { reviewFeedback: true as const }),
    profile: input.profile,
    // Tools instead of the web, never with it: a tool result and a web request are a way out for data.
    capabilities: pins
      ? input.profile === 'coding'
        ? ['repo.read', 'sandbox.exec', 'tools.read']
        : ['tools.read']
      : capabilitiesOf(input.profile, work.installationId !== null, offered),
    ...(pins ? { tools: pins } : {}),
    model: preset.model,
    privacy: input.privacy,
    files,
    retention: retentionOf(input.privacy, settings),
    repository: work.repository,
    ...(work.tasks ? { tasks: work.tasks } : {}),
    ...(work.drafts ? { drafts: work.drafts } : {}),
    ...(work.later ? { later: work.later } : {}),
    capMicros,
    priceVersion: preset.priceVersion,
    maxDurationMs: ceilingOf(work.tasks, offered),
    ...(offered.g2Limits && { maxAttempts: SWARM_LIMITS.g2.maxAttempts }),
    ...countLimitsOf(input),
  };
}

export type CountLimits = Pick<SwarmTerms, 'maxTokens' | 'maxToolCalls'>;
/** Only the limits that were named, so that terms and digests without them stay as they were. */
export const countLimitsOf = ({
  maxTokens,
  maxToolCalls,
}: {
  maxTokens?: number | undefined;
  maxToolCalls?: number | undefined;
}): CountLimits => ({
  ...(maxTokens !== undefined && { maxTokens }),
  ...(maxToolCalls !== undefined && { maxToolCalls }),
});

/** The model and who runs it, as a person reads it before they agree. */
export function modelInWords({ provider, model }: SwarmTerms['model']): string {
  if (provider === 'openai-codex')
    return `${model === 'gpt-6-luna' ? 'GPT-6 Luna' : model} through your ChatGPT account`;
  if (provider === 'opencode-go') {
    const name = model === SWARM_OPENCODE_PRESET.model.model ? 'DeepSeek V4.1 Flash' : model;
    return `${name} through your own OpenCode Go subscription`;
  }
  return `${model === SWARM_MODEL_PRESET.model.model ? 'DeepSeek Flash' : model} from DeepSeek`;
}

/** Terms the gateway fills in. They can change between two calls of the same request. */
export type PresetTerms = Pick<SwarmTerms, 'capabilities' | 'model' | 'priceVersion' | 'maxDurationMs' | 'capMicros'> &
  CountLimits;

/**
 * Whether a run on stored terms would still be accepted: the model and prices of today, within the
 * limits of today. A person approves an amount, so terms without a cap are not runnable.
 */
export const stillRunnable = (
  terms: Omit<SwarmTerms, 'tasks' | 'tools'> & { tasks?: readonly unknown[] },
  preset: ModelPreset,
  issuesPerRun: number,
  offered: Offered = {},
): boolean =>
  terms.model.provider === preset.model.provider &&
  terms.model.credentialId === preset.model.credentialId &&
  terms.model.model === preset.model.model &&
  terms.priceVersion === preset.priceVersion &&
  terms.capabilities.every(
    (capability) =>
      (capability === 'tools.read' && offered.tools === true) ||
      capabilitiesOf(terms.profile, true, offered).includes(capability),
  ) &&
  terms.maxDurationMs <= ceilingOf(terms.tasks, offered) &&
  (terms.maxAttempts ?? SWARM_LIMITS.maxAttempts) <=
    (offered.g2Limits ? SWARM_LIMITS.g2.maxAttempts : SWARM_LIMITS.maxAttempts) &&
  (terms.tasks?.length ?? 1) <= issuesPerRun &&
  (offered.skills === true || !terms.files?.some(({ kind }) => kind === 'skill')) &&
  terms.capMicros !== null &&
  terms.capMicros <= SWARM_LIMITS.largestLimitMicros;

async function hashed(value: unknown): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonicalJson(value))));
  return `sha256:${Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

/** The repository as it was named: what GitHub said about it, like its latest commit, does not count. */
function namedRepository(repository: WorkInput['repository']) {
  if (!repository || 'provider' in repository) return repository ?? null;
  const { issue = null, issues, baseBranch = null, continueRun } = repository;
  // What came later counts only when it is used, so the digests of earlier releases stay the same.
  return {
    repository: repository.repository,
    issue,
    baseBranch,
    ...(issues ? { issues: issues.map(({ issue, after = [] }) => ({ issue, after })) } : {}),
    ...(continueRun ? { continueRun } : {}),
  };
}

/** A coding read is for this job and pinned checkout only. Never bind the references to themselves. */
export const codingGrantScope = (
  input: WorkInput,
  repository: SwarmTerms['repository'],
  installationId: number | null,
) =>
  hashed({
    request: askedFor(
      { ...input, tools: input.tools?.map(({ connection, tool }) => ({ connection, tool })) },
      { capMicros: null },
    ),
    repository,
    installationId,
  });

/** What the caller asked for. A cap left out means the one the request already has. */
const askedFor = (input: WorkInput, { capMicros, ...stored }: Pick<PresetTerms, 'capMicros'> & CountLimits) => ({
  goal: input.goal,
  instructions: input.instructions ?? input.goal,
  profile: input.profile,
  privacy: input.privacy,
  ...(input.workspace && { workspace: input.workspace }),
  repository: namedRepository(input.repository),
  capMicros: input.capMicros ?? capMicros,
  files: input.files,
  ...(input.fileReading && { fileReading: input.fileReading }),
  ...(input.skills ? { skills: input.skills } : {}),
  ...(input.tools ? { tools: input.tools } : {}),
  // Like the cap, one left out means the one the request already has.
  ...countLimitsOf({ ...stored, ...countLimitsOf(input) }),
  ...(input.tasks ? { tasks: input.tasks.map(({ task, after = [] }) => ({ task, after })) } : {}),
  ...(input.maxAssignments !== undefined && { maxAssignments: input.maxAssignments }),
});

/**
 * `sha256:<hex>` of what the caller asked for, whatever order the fields were given in. Files count
 * by id, whose bytes never change. What the gateway decides (model, prices, capabilities, time and
 * retention) does not count: the approval and the run keep the terms that were shown, so a repeated
 * call still finds them after a preset, a file or a setting changed.
 */
export const digestOf = (input: WorkInput, terms: Pick<PresetTerms, 'capMicros'> & CountLimits): Promise<string> =>
  hashed(askedFor(input, { ...countLimitsOf(terms), capMicros: terms.capMicros }));

/** Whether a call repeats a stored request, given the digest and the terms stored with it. */
export async function repeats(input: WorkInput, digest: string, stored: PresetTerms): Promise<boolean> {
  if ((await digestOf(input, stored)) === digest) return true;
  // Digests stored by earlier releases also covered the presets of their time.
  const { capabilities, model, priceVersion, maxDurationMs } = stored;
  const presets = { capabilities, model, priceVersion, maxDurationMs };
  return (await hashed({ ...askedFor(input, stored), ...presets })) === digest;
}

/** The preset terms a run was started with. They stay readable after its content was deleted. */
export const presetTermsOf = (request: RunRequest): PresetTerms => ({
  capMicros: request.budget.capMicros,
  capabilities: request.capabilities,
  model: request.model,
  priceVersion: request.budget.priceVersion,
  maxDurationMs: request.deadlineAt - request.createdAt,
  ...countLimitsOf(request.limits),
});

/** An artifact id may start with a character the runtime does not take at the start of an id. */
const INPUT_PREFIX = 'in:';
const inputId = (artifactId: string) => `${INPUT_PREFIX}${artifactId}`;
export const artifactIdOf = (input: { id: string }) => input.id.slice(INPUT_PREFIX.length);

/** The assignment of a run with one piece of work. */
export const MAIN_ID = 'main';
/** The assignment that reads the results of all others. */
export const REVIEW_ID = 'review';
/** Without this, a review takes its own unchanged checkout, or a draft that is not open yet, for a failure. */
const REVIEWS_CHANGES =
  'Each change reaches you as a patch file of its result; your own workspace does not contain it. When a change is to become a draft pull request, the system opens it, not the agent, and names its link in the result once it is open. Do not report as missing that an agent did not commit, push or open one, that a link is not there yet, or that you cannot open the link. Do report it when a result says that there is no draft pull request or that it is unclear. ';
const reviewInstructions = (goal: string, changesCode: boolean) =>
  `The request was:\n${goal}\n\nOther agents worked on its parts, each on its own. Read every result and what was delivered. ${changesCode ? REVIEWS_CHANGES : ''}Say for each part whether it does what was asked and what is missing, whether the parts fit together, and what the person should look at first. Change and publish nothing.`;

function assignmentsOf(terms: SwarmTerms): RunRequest['assignments'] {
  const { tasks, repository } = terms;
  const base = { dependsOn: [], checkpoint: null, target: repository };
  if (!tasks) {
    return [{ ...base, id: MAIN_ID, title: terms.goal.slice(0, 200), instructions: terms.instructions }];
  }
  return [
    ...tasks.map(({ id, title, instructions, issue, after }) => ({
      ...base,
      id,
      // The agent reads this as its owner's words, so the title of an issue stays in the quoted text.
      title: issue === null ? title : `Issue #${issue}`,
      instructions,
      target: repository && { ...repository, issue },
      dependsOn: after,
    })),
    {
      ...base,
      id: REVIEW_ID,
      title: 'Closing review',
      instructions: reviewInstructions(terms.goal, repository !== null),
    },
  ];
}

/**
 * The request for these terms. What let the run start, the owner's limits or their approval, is its
 * authority until the deadline. Nothing renews or checks a sign-in while it works: what ends it earlier
 * is a cancel, stopping its app, disconnecting GitHub or the emergency stop.
 */
export function runRequest(
  terms: SwarmTerms,
  run: { runId: string; principal: JobPrincipal; approvalId: string | null; github?: RunRequest['github'] },
  now: number,
): RunRequest {
  const deadlineAt = now + terms.maxDurationMs;
  return {
    version: 1,
    runId: run.runId,
    principal: run.principal,
    goal: terms.goal,
    profile: terms.profile,
    capabilities: terms.capabilities,
    model: terms.model,
    privacy: terms.privacy,
    assignments: assignmentsOf(terms),
    ...(terms.tasks
      ? {
          closing: {
            assignmentId: REVIEW_ID,
            ...reviewReserve({ capMicros: terms.capMicros, runMs: terms.maxDurationMs }),
          },
        }
      : {}),
    limits: {
      maxConcurrent: workersOf(terms),
      maxAttempts: terms.maxAttempts ?? SWARM_LIMITS.maxAttempts,
      maxTurns: SWARM_LIMITS.maxTurns,
      attemptLeaseMs: SWARM_LIMITS.attemptLeaseMs,
      stopGraceMs: SWARM_LIMITS.stopGraceMs,
      ...countLimitsOf(terms),
    },
    budget: { capMicros: terms.capMicros, priceVersion: terms.priceVersion, approvalId: run.approvalId },
    authorityUntil: deadlineAt,
    createdAt: now,
    deadlineAt,
    expiresAt: deadlineAt + SWARM_LIMITS.retentionMs,
    ...(terms.tools
      ? {
          ...(terms.tools.length > CONTRACT_LIMITS.tools && { toolPolicy: EXTENDED_READS.version }),
          tools: terms.tools.map(({ alias, description, inputSchema }) => ({ alias, description, inputSchema })),
        }
      : {}),
    ...(terms.files.length > 0
      ? {
          inputs: terms.files.map(({ assignmentId: _, uri: __, source, ...file }) => ({
            ...file,
            id: inputId(file.id),
            ...(source && {
              source: {
                ...source,
                owner: run.principal.owner,
                runId: run.runId,
                expiresAt: Math.min(deadlineAt, source.expiresAt),
              },
            }),
          })),
        }
      : {}),
    ...(run.github
      ? { github: { ...run.github, ...(terms.reviewFeedback && { reviewFeedback: true as const }) } }
      : {}),
  };
}
