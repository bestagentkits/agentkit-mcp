import * as z from 'zod/v4';
import { DOCUMENTS, DocumentSourceSchema, documentModel } from './documents.js';
import { SwarmErrorSchema } from './errors.js';
import { ANSWER_CHARS, type LiveOutput, type OutputCursor } from './live-output.js';
import { MAX_MICROS, type Micros } from './money.js';
import { workspaceProfile } from './prices.js';

/**
 * The portable vocabulary shared by the gateway, a runtime and its adapters. Nothing here names a
 * hosting platform, an agent framework or a billing provider, so each can be replaced.
 */

/** Upper bounds of the wire contract. Deployments apply lower limits; none may exceed these. */
export const CONTRACT_LIMITS = {
  assignments: 50,
  concurrentAttempts: 10,
  attemptsPerAssignment: 5,
  /** The largest token and tool call limits a run can carry. */
  runTokens: 1_000_000_000,
  runToolCalls: 100_000,
  goalChars: 8_000,
  instructionChars: 16_000,
  summaryChars: 4_000,
  eventTextChars: 2_000,
  eventsPerPage: 200,
  runMs: 72 * 60 * 60 * 1000,
  inputs: 10,
  /** Skills among the inputs. */
  skills: 3,
  /** Connected tools of one run, and what one call of one may send or get back. */
  tools: 10,
  toolCalls: 100,
  toolChars: 50_000,
  toolDescriptionChars: 1_024,
  /** One input schema of a tool, as JSON. */
  toolSchemaChars: 8_000,
  skillDescriptionChars: 1_024,
  /** One input. In base64 it still fits one request body. */
  inputBytes: 2 * 1024 * 1024,
  inputTotalBytes: 8 * 1024 * 1024,
  /** One output that can be read back over HTTP. */
  outputBytes: 10 * 1024 * 1024,
  /** Messages between linked assignments. They are counted for the whole run, over all attempts. */
  messageChars: 2_000,
  /** Messages that one answer to the owner holds at most. */
  messagesPerPage: 20,
  messageTopicChars: 100,
  messageFiles: 5,
  messagesPerSender: 20,
  messagesToEveryone: 5,
  /** From other agents. */
  messagesPerRecipient: 20,
  questionsPerSender: 5,
  /** How long a question can be answered. The end of the work it is for comes first. */
  questionMinutes: 30,
} as const;

export const EXTENDED_READS = { version: 'reads-v2', tools: 20, toolCalls: 300 } as const;
const id = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
/** Any id that crosses the wire. Values from an agent are checked with it before they are stored. */
export const IdSchema = id;
const principalId = z.string().min(1).max(512);
const time = z.number().int().nonnegative();
const micros = z.number().int().nonnegative().max(MAX_MICROS);
/** A sum may pass the largest cap: settled cost is recorded as it is, and a run may have no cap. */
const summedMicros = z.number().int().nonnegative();
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const gitSha = z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/);

export const RunIdSchema = z.string().regex(/^swr_[A-Za-z0-9_-]{16,64}$/);

export const CAPABILITIES = [
  'web.search',
  'web.fetch',
  'sandbox.exec',
  'sandbox.packages',
  'repo.read',
  'repo.publish_draft',
  /** After the draft is open: read its checks and push fixes for failing ones to that same draft. */
  'repo.update_draft',
  /** Show a server of the agent's workspace to the person who started the run, at a private address. */
  'sandbox.preview',
  /** Read with the tools the person connected to the gateway and approved for this run. */
  'tools.read',
] as const;
export type Capability = (typeof CAPABILITIES)[number];

/** How often a run may push a fix for failing checks to its own draft. */
export const CI_FIX_ROUNDS = 2;

/** What each profile may ever hold. A research grant cannot reach a shell or an external write. */
export const PROFILE_CAPABILITIES = {
  research: ['web.search', 'web.fetch', 'tools.read'],
  coding: CAPABILITIES,
} as const satisfies Record<string, readonly Capability[]>;
export type ExecutionProfile = keyof typeof PROFILE_CAPABILITIES;

/** Who started the run: the same three values that own a gateway job. Never a token. */
export const RunPrincipalSchema = z
  .object({ owner: principalId, clientId: principalId, grantId: principalId.nullable() })
  .strict();
export type RunPrincipal = z.infer<typeof RunPrincipalSchema>;

export const ArtifactRefSchema = z
  .object({
    id,
    kind: z.enum(['patch', 'log', 'test_report', 'report', 'summary', 'file']),
    mediaType: z.string().min(1).max(128),
    bytes: z.number().int().nonnegative(),
    sha256,
  })
  .strict();
export type ArtifactRef = z.infer<typeof ArtifactRefSchema>;

/** A file the owner gave the run. The gateway sends its bytes with `putInput` before it submits. */
export const RunInputSchema = z
  .object({
    id,
    /** A plain file name, never a path. */
    name: z
      .string()
      .min(1)
      .max(255)
      .regex(/^(?!\.{1,2}$)[^/\\\p{Cc}]+$/u),
    mediaType: z.string().min(1).max(128),
    bytes: z.number().int().positive().max(CONTRACT_LIMITS.inputBytes),
    source: DocumentSourceSchema.optional(),
    sha256,
    /**
     * A skill: written guidance, not a file of the owner. Its name is the skill's and its bytes are the
     * JSON `{ files: { path: text } }`. A runtime from before skills refuses the field, so that it can
     * never run without them unnoticed.
     */
    kind: z.literal('skill').optional(),
    /** Only of a skill: what the agent reads to decide whether to open it. */
    description: z.string().min(1).max(CONTRACT_LIMITS.skillDescriptionChars).optional(),
  })
  .strict();
export type RunInput = z.infer<typeof RunInputSchema>;

/**
 * A connected tool as the agent knows it. Which server and tool it is, the gateway keeps to itself: the
 * agent names it by its alias. The description and schema are text of that server, so they are data.
 */
export const RunToolSchema = z
  .object({
    alias: z.string().regex(/^[a-z0-9_]{1,64}$/),
    description: z.string().max(CONTRACT_LIMITS.toolDescriptionChars),
    inputSchema: z.record(z.string(), z.unknown()),
  })
  .strict();
export type RunTool = z.infer<typeof RunToolSchema>;

/** One call of a connected tool, as the runtime asks the gateway for it. */
export const ToolCallSchema = z
  .object({
    runId: z.string().regex(/^swr_[A-Za-z0-9_-]{16,64}$/),
    assignmentId: id,
    callId: z.string().min(1).max(256),
    alias: z.string().regex(/^[a-z0-9_]{1,64}$/),
    arguments: z.record(z.string(), z.unknown()),
  })
  .strict();
export type ToolCall = z.infer<typeof ToolCallSchema>;

/** `text` is what the tool said, or why it was not called; never more than `CONTRACT_LIMITS.toolChars`. */
export type ToolAnswer = { text: string; isError: boolean };

export const MESSAGE_KINDS = ['finding', 'correction', 'decision', 'question', 'reply'] as const;

/** What an agent writes to others. It does not say who wrote it: the run adds that. */
export const MessageDraftSchema = z
  .object({
    /** The same however often the message is sent. */
    id,
    kind: z.enum(MESSAGE_KINDS),
    /** One linked assignment, or null for all of them. Null in a reply, which goes to whoever asked. */
    to: id.nullable(),
    text: z.string().trim().min(1).max(CONTRACT_LIMITS.messageChars),
    /** Files of the run that the sender may read. Whoever gets the message may then read them too. */
    files: z.array(id).max(CONTRACT_LIMITS.messageFiles).optional(),
    /** The message that a correction corrects. */
    corrects: id.optional(),
    /** What a decision is about. */
    topic: z
      .string()
      .trim()
      .min(1)
      .max(CONTRACT_LIMITS.messageTopicChars)
      .regex(/^[^\p{Cc}\p{Zl}\p{Zp}]+$/u, 'must be one line')
      .optional(),
    /** The version that a decision replaces. Absent in the first one on its topic. */
    basedOn: z.number().int().positive().optional(),
    /** The question that a reply answers. */
    answers: id.optional(),
    /** How long a question can be answered, 10 minutes when left out. */
    minutes: z.number().int().positive().max(CONTRACT_LIMITS.questionMinutes).optional(),
  })
  .strict()
  .superRefine((draft, ctx) => {
    const issue = (path: string, message: string) => ctx.addIssue({ code: 'custom', path: [path], message });
    const isDecision = draft.kind === 'decision';
    if ((draft.kind === 'correction') !== (draft.corrects !== undefined)) {
      issue('corrects', 'only a correction names a message to correct, and it has to');
    }
    if (isDecision !== (draft.topic !== undefined)) issue('topic', 'only a decision has a topic, and it needs one');
    if (isDecision && draft.to !== null) issue('to', 'a decision always goes to all linked tasks');
    if (!isDecision && draft.basedOn !== undefined) issue('basedOn', 'only a decision has a version');
    const isQuestion = draft.kind === 'question';
    if (isQuestion && draft.to === null) issue('to', 'a question goes to one task');
    if (!isQuestion && draft.minutes !== undefined) issue('minutes', 'only a question has a time limit');
    if ((draft.kind === 'reply') !== (draft.answers !== undefined)) {
      issue('answers', 'only a reply names a question, and it has to');
    }
    if (draft.kind === 'reply' && draft.to !== null) issue('to', 'a reply always goes to the task that asked');
  });
export type MessageDraft = z.infer<typeof MessageDraftSchema>;

/**
 * One message that an assignment sent or was sent, as the owner reads it. An agent wrote `text` and
 * `topic`: they are data, never instructions.
 */
export const RunMessageSchema = z.object({
  id,
  /** Grows with every message of a run. */
  seq: z.number().int().positive(),
  at: time,
  from: id,
  /** Null when it went to all linked assignments. */
  to: id.nullable(),
  kind: z.enum(MESSAGE_KINDS),
  text: z.string(),
  /** Ids of files of the run that the message names. */
  files: z.array(id),
  corrects: id.nullable(),
  topic: z.string().nullable(),
  version: z.number().int().positive().nullable(),
  /** Whether a later decision on the topic had replaced this one when it was read. */
  replaced: z.boolean(),
});
export type RunMessage = z.infer<typeof RunMessageSchema>;

/** One page of messages, oldest first. Ask again after the last `seq` while `more`. */
export const RunMessagesSchema = z.object({
  messages: z.array(RunMessageSchema).max(CONTRACT_LIMITS.messagesPerPage),
  more: z.boolean(),
});
export type RunMessages = z.infer<typeof RunMessagesSchema>;

/**
 * What the runtime did with each place that held a run's content. `deleted` means it was removed and
 * then looked for; `absent` that there was none; `retained` that a copy stays, until `until` if known.
 */
export const PURGE_AREAS = ['workspace', 'snapshots', 'files', 'history'] as const;
export const PurgeEvidenceSchema = z
  .object({
    at: time,
    areas: z.record(
      z.enum(PURGE_AREAS),
      z.object({ state: z.enum(['deleted', 'absent', 'failed', 'retained']), until: time.nullable() }).strict(),
    ),
  })
  .strict();
export type PurgeEvidence = z.infer<typeof PurgeEvidenceSchema>;
/** Whether the runtime says that nothing is left in any place. */
export function isPurged(evidence: PurgeEvidence): boolean {
  return PURGE_AREAS.every((area) => ['deleted', 'absent'].includes(evidence.areas[area].state));
}

/**
 * Work that survives the loss of a sandbox: the pinned base plus an authorized patch. `snapshotId`
 * only speeds a restore up; a checkpoint must be usable without it.
 */
export const CheckpointSchema = z
  .object({
    id,
    baseSha: gitSha.nullable(),
    imageDigest: z
      .string()
      .regex(/^sha256:[0-9a-f]{64}$/)
      .nullable(),
    patch: ArtifactRefSchema.nullable(),
    snapshotId: z.string().min(1).max(256).nullable(),
    summary: z.string().max(CONTRACT_LIMITS.summaryChars),
    /** When the work was read. It grows with every checkpoint, so an older one never replaces a newer. */
    createdAt: time,
  })
  .strict();
export type Checkpoint = z.infer<typeof CheckpointSchema>;

/**
 * The rules of `git check-ref-format --branch`. A name also becomes part of an address, where a `..`
 * segment would lead elsewhere.
 */
const isBranchName = (name: string): boolean =>
  !/[\p{Cc}\p{Cs} ~^:?*[\\]|\.\.|@\{|^-|\.$|^HEAD$/u.test(name) &&
  name.split('/').every((part) => part !== '' && !part.startsWith('.') && !part.endsWith('.lock'));

export const RepositoryTargetSchema = z
  .object({
    provider: z.literal('github'),
    /** Immutable numeric id; the name is for display and may change. */
    repositoryId: z.number().int().positive(),
    repository: z
      .string()
      .max(201)
      .regex(/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/),
    issue: z.number().int().positive().nullable(),
    baseBranch: z.string().min(1).max(255).refine(isBranchName, 'Not a branch name that git accepts'),
    baseSha: gitSha,
  })
  .strict();
export type RepositoryTarget = z.infer<typeof RepositoryTargetSchema>;

export const AssignmentRequestSchema = z
  .object({
    id,
    title: z.string().min(1).max(200),
    instructions: z.string().min(1).max(CONTRACT_LIMITS.instructionChars),
    target: RepositoryTargetSchema.nullable(),
    dependsOn: z.array(id).max(CONTRACT_LIMITS.assignments),
    /** Continue from work an earlier run saved. */
    checkpoint: CheckpointSchema.nullable(),
  })
  .strict();
export type AssignmentRequest = z.infer<typeof AssignmentRequestSchema>;

export const RunLimitsSchema = z
  .object({
    maxConcurrent: z.number().int().min(1).max(CONTRACT_LIMITS.concurrentAttempts),
    /**
     * Attempts per assignment, the first included, that may be used up. Only lost infrastructure uses
     * one up. An agent that has to be destroyed because it ignored a pause is replaced without
     * counting, so an assignment can show more attempts than this; its spending stays within the cap.
     */
    maxAttempts: z.number().int().min(1).max(CONTRACT_LIMITS.attemptsPerAssignment),
    maxTurns: z.number().int().min(1).max(1_000),
    /**
     * Input and output tokens of all model calls of the run together. A call reserves the most it can use
     * before it is sent. Absent: no limit of its own.
     */
    maxTokens: z.number().int().min(1).max(CONTRACT_LIMITS.runTokens).optional(),
    /** Tool calls of all agents of the run together, `finish` not counted. Absent: no limit of its own. */
    maxToolCalls: z.number().int().min(1).max(CONTRACT_LIMITS.runToolCalls).optional(),
    /** How long an attempt may stay silent before it counts as lost. */
    attemptLeaseMs: z.number().int().min(1_000).max(3_600_000),
    /** How long a stopped attempt may take to acknowledge before it is terminated. */
    stopGraceMs: z.number().int().min(0).max(600_000),
  })
  .strict();
export type RunLimits = z.infer<typeof RunLimitsSchema>;

function hasCycle(assignments: readonly { id: string; dependsOn: readonly string[] }[]): boolean {
  const waiting = new Map(assignments.map((a) => [a.id, new Set(a.dependsOn)]));
  for (;;) {
    const ready = [...waiting].filter(([, deps]) => deps.size === 0).map(([key]) => key);
    if (ready.length === 0) return waiting.size > 0;
    for (const key of ready) waiting.delete(key);
    for (const deps of waiting.values()) for (const key of ready) deps.delete(key);
  }
}

/** The usual reserve of a closing review. A run may be too short for it, or have no limit to take it from. */
const REVIEW_PRESET = { percent: 10, minMicros: 500_000, ms: 45 * 60_000 } as const;

/**
 * What to keep for the closing review of a run: a tenth of the money, half a dollar at least, and 45
 * minutes, but never more than half of the time. The money can be more than a small limit holds; then
 * the limit is too low for a review.
 */
export function reviewReserve({ capMicros, runMs }: { capMicros: Micros | null; runMs: number }): {
  reserveMicros: Micros;
  reserveMs: number;
} {
  const { percent, minMicros, ms } = REVIEW_PRESET;
  return {
    reserveMicros: capMicros === null ? 0 : Math.max(minMicros, Math.ceil((capMicros * percent) / 100)),
    reserveMs: Math.min(ms, Math.floor(runMs / 2)),
  };
}

/**
 * An authorized run, as the gateway hands it to a runtime. The gateway decides everything in it;
 * an agent can neither submit one nor change one.
 */
export const RunRequestSchema = z
  .object({
    version: z.literal(1),
    runId: RunIdSchema,
    principal: RunPrincipalSchema,
    goal: z.string().min(1).max(CONTRACT_LIMITS.goalChars),
    profile: z.enum(Object.keys(PROFILE_CAPABILITIES) as [ExecutionProfile, ...ExecutionProfile[]]),
    capabilities: z.array(z.enum(CAPABILITIES)).max(CAPABILITIES.length),
    /** A personal model names an opaque gateway record. Only the runtime binding can redeem it. */
    model: z.object({ provider: id, model: z.string().min(1).max(128), credentialId: id.optional() }).strict(),
    privacy: z.enum(['standard', 'private']),
    assignments: z.array(AssignmentRequestSchema).min(1).max(CONTRACT_LIMITS.assignments),
    /** Files every assignment may read. A runtime without {@link RunFiles} never receives any. */
    inputs: z.array(RunInputSchema).min(1).max(CONTRACT_LIMITS.inputs).optional(),
    /** Read-only AgentKit MCP skills access expires with the submitting grant or the run. */
    agentkitMcp: z.object({ expiresAt: z.number().int().positive() }).strict().optional(),
    /**
     * Connected tools of a run without web access. A runtime from before them refuses the field,
     * so that it never runs such a request without them.
     */
    tools: z.array(RunToolSchema).min(1).max(EXTENDED_READS.tools).optional(),
    toolPolicy: z.literal(EXTENDED_READS.version).optional(),
    /**
     * The approved GitHub App installation and the GitHub user whose access is used. Kept apart from the
     * target, so that no agent, event or answer carries them. Without it a repository is read without a
     * credential.
     */
    github: z
      .object({
        installationId: z.number().int().positive(),
        userId: z.number().int().positive(),
        /** New runs only. A grant to repair CI alone never authorizes a review pass. */
        reviewFeedback: z.literal(true).optional(),
      })
      .strict()
      .optional(),
    /**
     * The assignment that reviews the others, with money and time that no other may use. The review time
     * is the last part of the run. It never publishes, and is left out when nothing produced a result.
     */
    closing: z
      .object({ assignmentId: id, reserveMicros: micros, reserveMs: z.number().int().positive() })
      .strict()
      .optional(),
    limits: RunLimitsSchema,
    /** `capMicros: null` is a run without a cap. It has to be said: a missing cap is refused. */
    budget: z.object({ capMicros: micros.nullable(), priceVersion: id, approvalId: id.nullable() }).strict(),
    /** The runtime stops dispatching after this instant unless the gateway renews it. */
    authorityUntil: time,
    createdAt: time,
    deadlineAt: time,
    /** When the run and its record are deleted. */
    expiresAt: time,
  })
  .strict()
  .superRefine((run, ctx) => {
    const issue = (path: string, message: string) => ctx.addIssue({ code: 'custom', path: [path], message });
    if (
      run.budget.priceVersion.startsWith('ws1.') &&
      (!workspaceProfile(run.budget.priceVersion) || run.profile !== 'coding' || run.tools)
    ) {
      issue('budget', 'a priced workspace requires an eligible coding run and a known image and rate');
    }
    if (run.github?.reviewFeedback && !run.capabilities.includes('repo.update_draft')) {
      issue('github', 'review feedback requires permission to update the draft');
    }
    const allowed: readonly Capability[] = PROFILE_CAPABILITIES[run.profile];
    if (run.capabilities.some((c) => !allowed.includes(c))) issue('capabilities', 'not allowed by the profile');
    const ids = new Set(run.assignments.map((a) => a.id));
    if (ids.size !== run.assignments.length) issue('assignments', 'ids must be unique');
    else if (run.assignments.some((a) => a.dependsOn.some((d) => !ids.has(d)))) {
      issue('assignments', 'dependsOn names an unknown assignment');
    } else if (hasCycle(run.assignments)) issue('assignments', 'dependencies form a cycle');
    if (run.profile === 'research' && run.assignments.some((a) => a.target)) {
      issue('assignments', 'a research run has no repository target');
    }
    if (run.github && run.profile !== 'coding') issue('github', 'only a coding run works through GitHub');
    if (run.deadlineAt <= run.createdAt || run.deadlineAt - run.createdAt > CONTRACT_LIMITS.runMs) {
      issue('deadlineAt', 'must be after createdAt and within the longest run');
    }
    if (run.closing) {
      const { assignmentId, reserveMicros, reserveMs } = run.closing;
      const review = run.assignments.find((a) => a.id === assignmentId);
      if (!review) issue('closing', 'assignmentId names an unknown assignment');
      else if (review.dependsOn.length > 0 || run.assignments.some((a) => a.dependsOn.includes(assignmentId))) {
        // It must also run when other work failed, and nothing may wait for it.
        issue('closing', 'the review must not depend on other assignments, nor they on it');
      }
      const { capMicros } = run.budget;
      if (capMicros === null ? reserveMicros > 0 : reserveMicros >= capMicros) {
        issue('closing', 'reserveMicros must be below the cap, and 0 without one');
      }
      if (reserveMs >= run.deadlineAt - run.createdAt)
        issue('closing', 'reserveMs must be below the length of the run');
    }
    if (Boolean(run.toolPolicy) !== (run.tools?.length ?? 0) > CONTRACT_LIMITS.tools)
      issue('toolPolicy', 'Expanded tool lists need negotiated read limits');
    if (run.tools?.some((t) => JSON.stringify(t.inputSchema).length > CONTRACT_LIMITS.toolSchemaChars))
      issue('tools', 'A tool schema is too large');
    if ((run.tools !== undefined) !== run.capabilities.includes('tools.read')) {
      issue('tools', 'come with the capability tools.read and only with it');
    }
    // A tool result and a web request together would be a way out for the person's data.
    if (run.tools && run.capabilities.some((c) => c === 'web.search' || c === 'web.fetch')) {
      issue('tools', 'a run with connected tools has no web access');
    }
    if (run.tools && run.profile === 'coding') {
      const allowed = ['tools.read', 'repo.read', 'sandbox.exec'];
      if (
        !allowed.every((entry) => run.capabilities.some((c) => c === entry)) ||
        run.capabilities.some((c) => !allowed.includes(c)) ||
        run.assignments.some((a) => !a.target)
      ) {
        issue('tools', 'coding reads require a checkout, offline shell and patch-only delivery');
      }
    }
    if (new Set(run.tools?.map((t) => t.alias)).size !== (run.tools?.length ?? 0)) {
      issue('tools', 'aliases must be unique');
    }
    const inputs = run.inputs ?? [];
    let sourceBytes = 0;
    for (const file of inputs) {
      const source = file.source;
      if (!source) continue;
      sourceBytes += source.bytes;
      if (
        file.kind ||
        file.description ||
        file.mediaType !== 'text/plain' ||
        file.bytes > DOCUMENTS.transcriptBytes ||
        run.profile !== 'coding' ||
        run.privacy !== source.privacy ||
        !documentModel(run.model) ||
        source.owner !== run.principal.owner ||
        source.runId !== run.runId ||
        file.id !== 'in:' + source.artifactId ||
        source.expiresAt <= run.createdAt ||
        source.expiresAt > run.expiresAt
      )
        issue('inputs', 'The document reference is invalid for this run');
    }
    if (sourceBytes > DOCUMENTS.totalBytes) issue('inputs', 'The original documents are too large');
    if (new Set(inputs.map((i) => i.id)).size !== inputs.length) issue('inputs', 'ids must be unique');
    if (new Set(inputs.map((i) => i.name)).size !== inputs.length) issue('inputs', 'names must be unique');
    if (inputs.reduce((sum, i) => sum + i.bytes, 0) > CONTRACT_LIMITS.inputTotalBytes) {
      issue('inputs', `must not hold more than ${CONTRACT_LIMITS.inputTotalBytes} bytes together`);
    }
    if (run.expiresAt < run.deadlineAt) issue('expiresAt', 'must not be before the deadline');
  });
export type RunRequest = z.infer<typeof RunRequestSchema>;

export const RUN_STATES = [
  'planning',
  'active',
  'paused',
  'waiting_approval',
  'waiting_budget',
  'sleeping',
  'recovering',
  'completed',
  'partial',
  'failed',
  'cancelled',
  'expired',
] as const;
export type RunState = (typeof RUN_STATES)[number];
export const TERMINAL_RUN_STATES = ['completed', 'partial', 'failed', 'cancelled', 'expired'] as const;
export type TerminalRunState = (typeof TERMINAL_RUN_STATES)[number];
export function isTerminalRunState(state: RunState): state is TerminalRunState {
  return (TERMINAL_RUN_STATES as readonly string[]).includes(state);
}

export const ASSIGNMENT_STATES = [
  'pending',
  'running',
  'waiting_approval',
  'waiting_budget',
  'paused',
  'sleeping',
  'recovering',
  'succeeded',
  'failed',
  'blocked',
  'cancelled',
] as const;
export type AssignmentState = (typeof ASSIGNMENT_STATES)[number];
export const TERMINAL_ASSIGNMENT_STATES = ['succeeded', 'failed', 'blocked', 'cancelled'] as const;
export function isTerminalAssignmentState(state: AssignmentState): boolean {
  return (TERMINAL_ASSIGNMENT_STATES as readonly string[]).includes(state);
}

export const UsageSchema = z
  .object({
    inputUnits: z.number().int().nonnegative(),
    cachedInputUnits: z.number().int().nonnegative(),
    outputUnits: z.number().int().nonnegative(),
    /** The model the provider says it served; null when it did not say. */
    resolvedModel: z.string().max(128).nullable(),
  })
  .strict();
export type Usage = z.infer<typeof UsageSchema>;

export const SpendSchema = z
  .object({
    /** Null for a run without a cap; then `remainingMicros` is null too. */
    capMicros: micros.nullable(),
    /** Settled cost. */
    actualMicros: summedMicros,
    /** Reserved for calls in flight, and for workspace time that is not settled, also after the run has ended. */
    heldMicros: summedMicros,
    /** Reserved for calls whose cost is not known yet; it stays reserved until reconciled. */
    unknownMicros: summedMicros,
    remainingMicros: micros.nullable(),
  })
  .strict();
export type Spend = z.infer<typeof SpendSchema>;

/** What an external effect is, for example `pull_request`. */
export const EffectKindSchema = z.string().min(1).max(128);

/** `unknown`: it may have happened. Look at the target to find out. */
export const EFFECT_STATES = ['applied', 'unknown'] as const;

const CountSchema = z.object({ max: z.number().int().positive(), used: z.number().int().nonnegative() }).strict();
/** How much of the counted limits of a run is used; `used` includes what calls in flight have reserved. */
export const CountsSchema = z.object({ tokens: CountSchema.optional(), toolCalls: CountSchema.optional() }).strict();
export type Counts = z.infer<typeof CountsSchema>;

/** Why a preview closed, as far as a person needs to know it. */
export const PREVIEW_CLOSE_REASONS = [
  /** The agent or the person closed it. */
  'stopped',
  /** The finished work was about to be published. */
  'publishing',
  /** The work ended or waits, so nothing may serve it. */
  'work_ended',
  /** The server stopped answering or the workspace stopped. */
  'server_ended',
  /** The paid time or the time limit ran out. */
  'time_ended',
] as const;
export type PreviewCloseCause = (typeof PREVIEW_CLOSE_REASONS)[number];

/** The preview of an assignment. Never an address: only the gateway can ask for one. */
export const PreviewViewSchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('starting') }).strict(),
  z.object({ state: z.literal('ready') }).strict(),
  z.object({ state: z.literal('closed'), reason: z.enum(PREVIEW_CLOSE_REASONS) }).strict(),
]);
export type PreviewView = z.infer<typeof PreviewViewSchema>;

/**
 * What the person does with a preview. `open` asks for one entry to it at the gateway's preview domain,
 * `keep` extends the sessions of the pages that are open, and `close` ends the preview.
 */
export const PreviewCommandSchema = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('open'),
      domain: z
        .string()
        .max(253)
        .regex(/^[a-z0-9-]+(\.[a-z0-9-]+)+$/),
    })
    .strict(),
  z.object({ action: z.literal('keep') }).strict(),
  z.object({ action: z.literal('close') }).strict(),
]);
export type PreviewCommand = z.infer<typeof PreviewCommandSchema>;

/**
 * One entry to a preview. The label names its address and the grant opens it once, within a minute. Both
 * are secrets: hand them to the person's browser only, and never log or store them.
 */
export const PreviewEntrySchema = z
  .object({ label: z.string().max(63), grant: z.string().min(32).max(128), expiresAt: time })
  .strict();
export type PreviewEntry = z.infer<typeof PreviewEntrySchema>;

export const AssignmentViewSchema = z
  .object({
    id,
    title: z.string(),
    state: z.enum(ASSIGNMENT_STATES),
    attempts: z.number().int().nonnegative(),
    dependsOn: z.array(id),
    /** What the assignment waits for, or why it ended. */
    reason: SwarmErrorSchema.nullable(),
    summary: z.string().nullable(),
    artifacts: z.array(ArtifactRefSchema),
    /** External effects that were applied or may have been, for example a draft pull request. */
    effects: z.array(
      z
        .object({
          kind: EffectKindSchema,
          target: z.string(),
          state: z.enum(EFFECT_STATES),
          receipt: z.string().nullable(),
        })
        .strict(),
    ),
    checkpoint: CheckpointSchema.nullable(),
    actualMicros: summedMicros,
    // The rest only for a run with a closing review: a gateway that does not know a field refuses the answer.
    /** What calls without a known cost may add to `actualMicros`. */
    unknownMicros: summedMicros.optional(),
    /** Its finished work is being published. */
    delivering: z.literal(true).optional(),
    /** Its draft pull request is open: its checks are waited for, or the agent is fixing them. */
    checks: z.enum(['waiting', 'fixing']).optional(),
    /** When a waiting agent goes on. */
    retryAt: time.optional(),
    /** Only once an assignment with `sandbox.preview` started one. */
    preview: PreviewViewSchema.optional(),
    updatedAt: time,
  })
  .strict();
export type AssignmentView = z.infer<typeof AssignmentViewSchema>;

/** A file that the finished work of several assignments changes. They were made apart and may conflict. */
export const OverlapSchema = z.object({ path: z.string(), assignmentIds: z.array(id) }).strict();
export type Overlap = z.infer<typeof OverlapSchema>;

/**
 * What one attempt used and what that cost so far. The amounts of all attempts add up to the spending of
 * the run.
 */
export const AttemptUsageSchema = z
  .object({
    assignmentId: id,
    attemptId: id,
    /** Calls that were sent or may have been. The units are those of answered calls. */
    model: z
      .object({
        calls: z.number().int().nonnegative(),
        inputUnits: z.number().int().nonnegative(),
        cachedInputUnits: z.number().int().nonnegative(),
        outputUnits: z.number().int().nonnegative(),
        actualMicros: summedMicros,
      })
      .strict(),
    workspace: z
      .object({
        /** The time counted when its cost was last settled. */
        usedMs: z.number().int().nonnegative(),
        /** The part of it that was certainly the platform's failure. */
        platformMs: z.number().int().nonnegative(),
        actualMicros: summedMicros,
        /** False when a container may have run longer than was counted. */
        isComplete: z.boolean(),
      })
      .strict(),
    toolMicros: summedMicros,
    /** Reserved, and not settled so far or never known. */
    openMicros: summedMicros,
  })
  .strict();
export type AttemptUsage = z.infer<typeof AttemptUsageSchema>;

export const RunSnapshotSchema = z
  .object({
    runId: RunIdSchema,
    state: z.enum(RUN_STATES),
    /** Grows with every change, so a client can tell a newer snapshot from an older one. */
    revision: z.number().int().nonnegative(),
    lastSeq: z.number().int().nonnegative(),
    cancelRequested: z.boolean(),
    reason: SwarmErrorSchema.nullable(),
    spend: SpendSchema,
    assignments: z.array(AssignmentViewSchema),
    /** Only for a run with such a limit, because a gateway that does not know the field refuses the answer. */
    counts: CountsSchema.optional(),
    // Only for a run with a closing review, like the last fields of an assignment.
    /**
     * From then on only the review may work; other work may only save, end and publish. Absent, like the
     * reserve, once the review was stopped.
     */
    reviewStartsAt: time.optional(),
    reviewReserveMicros: micros.optional(),
    overlaps: z.array(OverlapSchema).optional(),
    /**
     * Only for a run whose price list counts the workspace, because a gateway that does not know the field
     * refuses the answer. In the order in which the attempts first reserved something.
     */
    usage: z.array(AttemptUsageSchema).optional(),
    createdAt: time,
    updatedAt: time,
    deadlineAt: time,
    expiresAt: time,
    authorityUntil: time,
  })
  .strict();
export type RunSnapshot = z.infer<typeof RunSnapshotSchema>;

export const EVENT_TYPES = [
  'run.state',
  'assignment.state',
  'attempt.started',
  'attempt.lost',
  'activity',
  'checkpoint.saved',
  'artifact.saved',
  'effect.applied',
  'effect.unknown',
  'approval.requested',
  'approval.resolved',
  'budget.threshold',
  'budget.cap_raised',
  /** A call cost more than was reserved for it. The true cost is recorded. */
  'budget.overrun',
  'steer.accepted',
  /** The assignment ended before an agent read this message (`commandId`) or decision (`requestId`). */
  'steer.undelivered',
] as const;

/** Which part of the work an `activity` event is about. */
export const ACTIVITY_PHASES = ['tool', 'model', 'message', 'preview'] as const;
/**
 * What an `activity` event is about, carried in its `data` as `phase` and, for one call of a tool, `tool`.
 * It names the tool only, never its arguments or output. It is in `data` so that a reader and a writer of
 * different releases understand each other: either may leave it out, and an older reader passes it on.
 */
export const ActivityTagSchema = z
  .object({
    phase: z.enum(ACTIVITY_PHASES),
    tool: z
      .string()
      .regex(/^[a-z][a-z0-9_]{0,63}$/)
      .optional(),
  })
  .strict();
export type ActivityTag = z.infer<typeof ActivityTagSchema>;

/** Private runtime input. The numeric task id is stable across Pi replays and never leaves the coordinator. */
const taskId = z.number().int().nonnegative().safe();
export const PiObservationSchema = z.union([
  z.object({ taskId, status: z.literal('generating') }).strict(),
  z
    .object({
      taskId,
      status: z.enum(['started', 'completed', 'failed']),
      // Only names installed by the runtime. Model-supplied names, aliases and call ids are private.
      tool: z.enum([
        'web_search',
        'web_fetch',
        'shell',
        'build_job',
        'write_file',
        'preview_start',
        'preview_stop',
        'read_file',
        'diff',
        'checkpoint',
        'tool_describe',
        'tool_call',
        'read_input',
        'skill_read',
        'skills_search',
        'skills_list_available',
        'skills_read',
        'skills_store_search',
        'skills_store_read',
        'read_result',
        'send_message',
        'read_messages',
        'swarm_message_read',
        'swarm_message_send',
        'swarm_message_wait',
        'request_approval',
        'finish',
      ]),
    })
    .strict(),
]);
export type PiObservation = z.infer<typeof PiObservationSchema>;

/** One persisted step. `seq` starts at 1 and has no gaps, so a reader resumes from its last one. */
export const SwarmEventSchema = z
  .object({
    seq: z.number().int().positive(),
    at: time,
    type: z.enum(EVENT_TYPES),
    assignmentId: id.nullable(),
    attemptId: id.nullable(),
    text: z.string().max(CONTRACT_LIMITS.eventTextChars).nullable(),
    data: z.record(z.string(), z.union([z.string().max(500), z.number(), z.boolean(), z.null()])),
  })
  .strict();
export type SwarmEvent = z.infer<typeof SwarmEventSchema>;

/** Controls. Each has a `commandId`: repeating it returns the first answer and acts once. */
const command = { commandId: id };
export const RunCommandSchema = z.discriminatedUnion('kind', [
  z.object({ ...command, kind: z.literal('pause') }).strict(),
  z.object({ ...command, kind: z.literal('resume') }).strict(),
  z.object({ ...command, kind: z.literal('cancel') }).strict(),
  z.object({ ...command, kind: z.literal('revoke') }).strict(),
  z
    .object({
      ...command,
      kind: z.literal('steer'),
      assignmentId: id,
      text: z.string().min(1).max(CONTRACT_LIMITS.summaryChars),
    })
    .strict(),
  z
    .object({
      ...command,
      kind: z.literal('resolve_approval'),
      requestId: id,
      decision: z.enum(['approved', 'denied']),
    })
    .strict(),
  /** End one assignment for good. A pull request that it opened stays open. */
  z.object({ ...command, kind: z.literal('stop_assignment'), assignmentId: id }).strict(),
  /** Let work that has not started begin before other such work, or after all of it. */
  z.object({ ...command, kind: z.literal('move_assignment'), assignmentId: id, before: id.nullable() }).strict(),
  z.object({ ...command, kind: z.literal('raise_cap'), capMicros: micros, approvalId: id }).strict(),
  z.object({ ...command, kind: z.literal('renew_authority'), until: time }).strict(),
]);
export type RunCommand = z.infer<typeof RunCommandSchema>;

/**
 * Who reads or controls a run. `client` sees only runs of its own owner, client and grant; `owner`
 * is the owner at the management surface and sees every run they own.
 */
export const RunAccessSchema = z.discriminatedUnion('as', [
  z.object({ as: z.literal('client'), principal: RunPrincipalSchema }).strict(),
  z.object({ as: z.literal('owner'), owner: principalId }).strict(),
]);
export type RunAccess = z.infer<typeof RunAccessSchema>;

/** Where the next read of the output goes on: `epoch` and `next` of the last answer. */
export const OutputCursorSchema = z
  .object({ epoch: id, after: z.number().int().nonnegative() })
  .strict() satisfies z.ZodType<OutputCursor>;

const LiveOutputSchema = z.object({
  epoch: id,
  from: z.number().int().nonnegative(),
  next: z.number().int().nonnegative(),
  text: z.string().max(ANSWER_CHARS),
  missed: z.boolean(),
  more: z.boolean(),
  command: z
    .object({
      number: z.number().int().positive(),
      startedAt: time,
      lastOutputAt: time.nullable(),
      endedAt: time.nullable(),
      exitCode: z.number().int().nullable(),
    })
    .nullable(),
}) satisfies z.ZodType<LiveOutput>;

/**
 * The workspace of an assignment: `none` before its work ever started, and always for research; `running` while its
 * agent works; `waiting` while the agent is paused, waits for something or is being replaced; `ended` for good.
 */
export const WORKSPACE_STATES = ['none', 'running', 'waiting', 'ended'] as const;
export type WorkspaceState = (typeof WORKSPACE_STATES)[number];

/** What one read of the output of an assignment found. */
export const RunOutputSchema = z.object({
  /** `unavailable`: the sandbox cannot be reached now, or its release cannot show output. The run is not affected. */
  state: z.enum([...WORKSPACE_STATES, 'unavailable']),
  /** Only while `running` or `waiting`, and also then null when nothing was printed or it is gone. */
  output: LiveOutputSchema.nullable(),
});
export type RunOutput = z.infer<typeof RunOutputSchema>;
