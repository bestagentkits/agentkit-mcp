import {
  TRANSCRIPT_LIMITS,
  type TranscriptDraft,
  type TranscriptTodo,
  type TranscriptUsage,
} from '@agentkit-mcp/swarm';
import type { AssistantMessage, TranscriptContext } from '@earendil-works/pi-ai';
import { cutOff } from './model-gate.js';

type Status = Extract<TranscriptDraft, { kind: 'status' }>;
export type ContextUse = NonNullable<Status['context']>;
export type Changes = Omit<Extract<TranscriptDraft, { kind: 'changes' }>, 'kind' | 'id' | 'at'>;

/** How long one write may take before it is given up. */
const WRITE_MS = 2_000;
/** How often the run is asked whether somebody has begun to watch. */
const ASK_MS = 3_000;

/** The variable of the gateway, read the same way, so that one setting turns both halves off. */
export function recordsTranscript({ SWARM_TRANSCRIPT_ENABLED: value }: { SWARM_TRANSCRIPT_ENABLED?: string }): boolean {
  return !['false', '0'].includes(value?.trim().toLowerCase() ?? '');
}

/** At most `max` characters, never half of one. */
export function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const at = (text.codePointAt(max - 1) ?? 0) > 0xffff ? max - 1 : max;
  return text.slice(0, at);
}

/**
 * Writes what the owner reads, beside the work: nothing waits for it, and what cannot be written is
 * dropped. Entries that are written again before they left are sent once, with their newest content.
 */
export class TranscriptWriter {
  /** Whether somebody read the transcript shortly before the last answer of the run. */
  watched = false;
  private readonly waiting = new Map<string, TranscriptDraft>();
  private pump: Promise<void> | null = null;
  private ask = false;
  private askedAt = 0;

  constructor(
    private readonly send: (drafts: TranscriptDraft[]) => Promise<{ watched: boolean } | null>,
    private readonly keepAlive: (work: Promise<unknown>) => void,
  ) {}

  put(draft: TranscriptDraft): void {
    this.waiting.set(draft.id, draft);
    this.run();
  }

  /** Ask whether somebody watches, without writing anything. */
  probe(): void {
    if (Date.now() - this.askedAt < ASK_MS) return;
    this.ask = true;
    this.run();
  }

  /** Wait for what is on its way, at most as long as one write may take. */
  async flush(): Promise<void> {
    const { pump } = this;
    if (pump) await cutOff(WRITE_MS, undefined, () => pump);
  }

  private run(): void {
    if (this.pump) return;
    const work = (async () => {
      // The other writes of the same step join this one.
      await Promise.resolve();
      while (this.waiting.size > 0 || this.ask) {
        const drafts = [...this.waiting.values()].slice(0, TRANSCRIPT_LIMITS.batch);
        for (const { id } of drafts) this.waiting.delete(id);
        this.ask = false;
        this.askedAt = Date.now();
        const answer = await cutOff(WRITE_MS, undefined, () => this.send(drafts)).catch(() => null);
        if (answer) this.watched = answer.watched;
      }
    })()
      .catch(() => {})
      .finally(() => {
        this.pump = null;
        // Something may have arrived after the last look.
        if (this.waiting.size > 0 || this.ask) this.run();
      });
    this.pump = work;
    this.keepAlive(work);
  }
}

/**
 * The same id for the same request when it is made again after a restart, so the answer replaces the
 * entry. Both parts come from stored messages; how many there are tells apart two of the same moment.
 */
export function answerId(context: TranscriptContext): string {
  const asked = context.messages.flatMap((m) => (m.role === 'user' || m.role === 'toolResult' ? [m.timestamp] : []));
  return `message:${asked.at(-1) ?? 0}:${asked.length}`;
}

export function answerText(answer: AssistantMessage): string {
  return answer.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n');
}

/**
 * A word that is still written may be the start of a secret, which no pattern finds yet. Every known secret
 * is printable ASCII, so only such a run at the end is held back: a language without spaces still streams.
 */
export function wholeWords(text: string): string {
  // From the end, as a pattern anchored there takes far too long on a long word further up.
  let end = text.length;
  while (end > 0 && /[!-~]/.test(text[end - 1] ?? '')) end -= 1;
  return text.slice(0, end);
}

export function usageOf({ usage }: AssistantMessage, durationMs: number): TranscriptUsage | null {
  if (usage.totalTokens <= 0) return null;
  const count = (n: number) => Math.max(0, Math.round(n));
  return {
    inputUnits: count(usage.input + usage.cacheWrite),
    cachedInputUnits: count(usage.cacheRead),
    outputUnits: count(usage.output),
    durationMs: count(durationMs),
  };
}

/**
 * How full the context was after the last answer. The provider counts the whole; the shares of the
 * parts are estimated from their lengths.
 */
export function contextUse(
  context: TranscriptContext,
  answer: AssistantMessage,
  windowTokens: number,
): ContextUse | null {
  const { usage } = answer;
  const usedTokens = usage.input + usage.cacheRead + usage.cacheWrite + usage.output;
  if (usedTokens <= 0) return null;
  const length = (value: unknown) => (value === undefined ? 0 : JSON.stringify(value).length);
  const sizes = { instructions: 0, tools: 0, messages: length(answer.content), tool_results: 0 };
  for (const message of context.messages) {
    if (message.role === 'system') {
      sizes.instructions += length(message.content) + length(message.sections);
      sizes.tools += length(message.toolsAdded);
    } else if (message.role === 'toolResult') sizes.tool_results += length(message.content);
    else sizes.messages += length(message.content);
  }
  const all = Object.values(sizes).reduce((sum, size) => sum + size, 0) || 1;
  const estimate = (Object.keys(sizes) as (keyof typeof sizes)[]).map((part) => ({
    part,
    tokens: Math.floor((usedTokens * sizes[part]) / all),
  }));
  return { usedTokens: Math.round(usedTokens), windowTokens, estimate };
}

/** The files and lines that a unified diff changes, with the diff itself cut to what an entry holds. */
export function changesOf(diff: string): Changes {
  let files = 0;
  let added = 0;
  let removed = 0;
  let inHunk = false;
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) {
      files += 1;
      inHunk = false;
    } else if (line.startsWith('@@')) inHunk = true;
    else if (inHunk && line.startsWith('+')) added += 1;
    else if (inHunk && line.startsWith('-')) removed += 1;
  }
  const kept = clip(diff, TRANSCRIPT_LIMITS.diffChars);
  return { files, added, removed, diff: kept, truncated: kept.length < diff.length };
}

/** The checklist a model sent, or what is wrong with it, for the model. */
export function todosIn(value: unknown): TranscriptTodo[] | string {
  const states = ['pending', 'in_progress', 'completed'] as const;
  if (!Array.isArray(value) || value.length > TRANSCRIPT_LIMITS.todos) {
    return `Send todos as a list of at most ${TRANSCRIPT_LIMITS.todos} items.`;
  }
  const todos: TranscriptTodo[] = [];
  for (const item of value as { text?: unknown; state?: unknown }[]) {
    const state = states.find((each) => each === item?.state);
    const text = typeof item?.text === 'string' ? item.text.trim() : '';
    if (!state || !text) return `Every item needs a text and a state: ${states.join(', ')}.`;
    todos.push({ text, state });
  }
  return todos;
}
