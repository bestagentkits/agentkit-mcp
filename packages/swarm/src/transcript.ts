import { z } from 'zod/v4';

/**
 * What the owner reads on the console about one attempt: the agent's replies, its tool calls with what
 * went in and came out, and its current state. Every text in it is untrusted and has known secrets
 * removed before it leaves the agent. It is deleted with the content of the run, and a private run
 * keeps it in memory only. Never returned to MCP clients.
 */
export const TRANSCRIPT_LIMITS = {
  messageChars: 32 * 1024,
  inputChars: 8 * 1024,
  outputChars: 16 * 1024,
  diffChars: 128 * 1024,
  todos: 50,
  todoChars: 300,
  /** Entries of one write from an agent. */
  batch: 20,
  /** Stored characters of one assignment. The oldest entries go first. */
  assignmentChars: 2 * 1024 * 1024,
  /** Entries in one answer to a reader. */
  page: 100,
} as const;

const count = z.number().int().nonnegative().safe();
/** Stable within one attempt, also when the agent writes the entry again. */
const entryId = z.string().min(1).max(100);

const TextSchema = (max: number) => z.string().max(max);

/** Token counts as the provider reported them, and how long the answer took as the runtime measured it. */
export const TranscriptUsageSchema = z
  .object({
    inputUnits: count,
    cachedInputUnits: count,
    outputUnits: count,
    durationMs: count,
  })
  .strict();
export type TranscriptUsage = z.infer<typeof TranscriptUsageSchema>;

export const TRANSCRIPT_TOOL_STATES = ['running', 'completed', 'failed'] as const;
export const TODO_STATES = ['pending', 'in_progress', 'completed'] as const;
/** The parts of the context that the runtime can tell apart. Their sizes are estimates. */
export const CONTEXT_PARTS = ['instructions', 'tools', 'messages', 'tool_results'] as const;

const TodoSchema = z.object({ text: TextSchema(TRANSCRIPT_LIMITS.todoChars), state: z.enum(TODO_STATES) }).strict();
export type TranscriptTodo = z.infer<typeof TodoSchema>;

const base = { id: entryId, at: count };

export const TranscriptDraftSchema = z.discriminatedUnion('kind', [
  z
    .object({
      ...base,
      kind: z.literal('message'),
      text: TextSchema(TRANSCRIPT_LIMITS.messageChars),
      /** False while the model is still writing it. */
      done: z.boolean(),
      /** Null while it is written, and when the provider reported no usage. */
      usage: TranscriptUsageSchema.nullable(),
    })
    .strict(),
  z
    .object({
      ...base,
      kind: z.literal('tool'),
      name: z.string().min(1).max(128),
      /** JSON or plain text. */
      input: TextSchema(TRANSCRIPT_LIMITS.inputChars),
      /** Null while the call runs. */
      output: TextSchema(TRANSCRIPT_LIMITS.outputChars).nullable(),
      state: z.enum(TRANSCRIPT_TOOL_STATES),
      durationMs: count.nullable(),
      /** Part of the input or output was left out. */
      truncated: z.boolean(),
    })
    .strict(),
  z
    .object({
      ...base,
      kind: z.literal('status'),
      model: z
        .object({
          provider: z.string().max(64),
          model: z.string().max(128),
          /** The reasoning effort the runtime asks for; null when it asks for none. */
          effort: z.string().max(32).nullable(),
        })
        .strict(),
      /** Of the last model request; null before the first answer. */
      context: z
        .object({
          usedTokens: count,
          windowTokens: count,
          /** Shares of `usedTokens`, estimated from the length of each part. */
          estimate: z.array(z.object({ part: z.enum(CONTEXT_PARTS), tokens: count }).strict()).max(8),
        })
        .strict()
        .nullable(),
      todos: z.array(TodoSchema).max(TRANSCRIPT_LIMITS.todos),
      /** MCP servers whose tools this attempt may call, with how many of them. */
      connectors: z.array(z.object({ name: z.string().max(128), tools: count }).strict()).max(50),
    })
    .strict(),
  // Apart from the status, which changes far more often than the patch.
  z
    .object({
      ...base,
      kind: z.literal('changes'),
      /** Of the last saved change against the base; written only when it differs from the one before. */
      files: count,
      added: count,
      removed: count,
      diff: TextSchema(TRANSCRIPT_LIMITS.diffChars),
      truncated: z.boolean(),
    })
    .strict(),
]);
/** What an agent writes. Writing the same `id` again replaces the entry. */
export type TranscriptDraft = z.infer<typeof TranscriptDraftSchema>;

/** One stored entry. `seq` is new with every change, so a reader asks for what is after its last one. */
export type TranscriptEntry = TranscriptDraft & { assignmentId: string; attemptId: string; seq: number };

export interface TranscriptPage {
  entries: TranscriptEntry[];
  /** Where the next read goes on. */
  next: number;
  /** There is more after `next` already. */
  more: boolean;
  /** Older entries of some assignment were left out to stay within the limit. */
  trimmed: boolean;
}

const stored = { assignmentId: z.string().max(128), attemptId: z.string().max(128), seq: count };
const [message, tool, status, changes] = TranscriptDraftSchema.options;

export const TranscriptPageSchema = z
  .object({
    entries: z
      .array(
        z.discriminatedUnion('kind', [
          message.extend(stored),
          tool.extend(stored),
          status.extend(stored),
          changes.extend(stored),
        ]),
      )
      .max(TRANSCRIPT_LIMITS.page),
    next: count,
    more: z.boolean(),
    trimmed: z.boolean(),
  })
  .strict();

/** A page as the run answers it: `began` when it is the first to hand out entries since somebody began to watch. */
export type TranscriptRead = TranscriptPage & { began: boolean };
