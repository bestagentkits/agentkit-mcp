import type { SwarmTranscriptEntry, SwarmTranscriptView } from '@agentkit-mcp/core/console-api';
import type { ApiResult, Failure } from './api.js';
import type { SwarmEvent } from './swarm.js';
import { backoffMs, inTime } from './swarm-feed.js';

/**
 * What the console knows about the conversation of a run: the entries read so far and what is derived
 * from them. All text in them is untrusted. A value the provider or runtime did not give stays null.
 */

export type MessageEntry = Extract<SwarmTranscriptEntry, { kind: 'message' }>;
export type ToolEntry = Extract<SwarmTranscriptEntry, { kind: 'tool' }>;
export type StatusEntry = Extract<SwarmTranscriptEntry, { kind: 'status' }>;
export type Usage = NonNullable<MessageEntry['usage']>;
export type Changes = NonNullable<StatusEntry['changes']>;

export interface Transcript {
  /** Oldest first. */
  entries: SwarmTranscriptEntry[];
  link: 'loading' | 'connected' | 'reconnecting' | 'unavailable';
  /** Older entries were left out by the gateway. */
  trimmed: boolean;
}

export const NO_TRANSCRIPT: Transcript = { entries: [], link: 'loading', trimmed: false };

const keyOf = ({ attemptId, id }: SwarmTranscriptEntry) => `${attemptId}\u0000${id}`;

/** Writing the same entry of an attempt again replaces it; its place stays. */
export function mergeEntries(
  entries: readonly SwarmTranscriptEntry[],
  page: readonly SwarmTranscriptEntry[],
): SwarmTranscriptEntry[] {
  const all = new Map(entries.map((entry) => [keyOf(entry), entry]));
  for (const entry of page) {
    const held = all.get(keyOf(entry));
    if (!held || held.seq <= entry.seq) all.set(keyOf(entry), entry);
  }
  return [...all.values()].sort((a, b) => a.at - b.at);
}

export interface FollowPorts {
  read: (after: number, signal: AbortSignal) => Promise<ApiResult<SwarmTranscriptView>>;
  /** Whether the run works now, or is over. */
  run: () => { working: boolean; finished: boolean };
  visible: () => boolean;
  now: () => number;
  onChange: (next: Transcript) => void;
  onSignedOut: () => void;
}

const WORKING_MS = 1_000;
const WAITING_MS = 4_000;

/** Asking again cannot help: this gateway or runtime keeps no transcript. */
const unavailable = ({ code, kind, status }: Failure) =>
  code === 'capability_denied' || (status === 404 && kind === 'unavailable');
const lost = ({ code, kind }: Failure) =>
  kind === 'signed_out' || kind === 'denied' || kind === 'missing' || code === 'content_deleted' || code === 'expired';

/** Reads the transcript while the tab is visible, until the run is over and everything was read. */
export function followTranscript(ports: FollowPorts): { poke: () => void; stop: () => void } {
  let state = NO_TRANSCRIPT;
  let after = 0;
  let failures = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let request: AbortController | null = null;
  let over = false;

  const show = (next: Transcript) => {
    state = next;
    ports.onChange(next);
  };
  const later = (ms: number) => {
    clearTimeout(timer);
    if (!over) timer = setTimeout(turn, ms);
  };
  async function turn(): Promise<void> {
    clearTimeout(timer);
    if (over || request || !ports.visible()) return;
    const { finished } = ports.run();
    request = new AbortController();
    const answer = await inTime((signal) => ports.read(after, signal), ports.now, request.signal);
    request = null;
    if (over) return;
    if (!answer.ok) {
      if (answer.kind === 'signed_out') ports.onSignedOut();
      if (unavailable(answer) || lost(answer)) {
        over = true;
        show({ ...NO_TRANSCRIPT, link: 'unavailable' });
        return;
      }
      failures += 1;
      if (state.link !== 'loading') show({ ...state, link: 'reconnecting' });
      later(backoffMs(failures, answer));
      return;
    }
    failures = 0;
    const { entries, next, more, trimmed } = answer.data;
    const changed = entries.length > 0 || state.link !== 'connected' || (trimmed && !state.trimmed);
    after = Math.max(after, next);
    if (changed) {
      show({ entries: mergeEntries(state.entries, entries), link: 'connected', trimmed: state.trimmed || trimmed });
    }
    if (more && entries.length > 0) later(0);
    // Only a read that began after the run ended is known to hold its last words.
    else if (finished) over = true;
    else later(ports.run().working ? WORKING_MS : WAITING_MS);
  }
  void turn();
  return {
    poke: () => void turn(),
    stop: () => {
      over = true;
      clearTimeout(timer);
      request?.abort();
    },
  };
}

export interface AgentState {
  /** The newest state written by the agent. */
  status: StatusEntry;
  /** The last saved changes, also when a newer attempt saved none yet. */
  changes: Changes | null;
}

export function statusByAgent(entries: readonly SwarmTranscriptEntry[]): Map<string, AgentState> {
  const agents = new Map<string, AgentState>();
  const statuses = entries
    .filter((entry): entry is StatusEntry => entry.kind === 'status')
    .sort((a, b) => a.seq - b.seq);
  for (const status of statuses) {
    const before = agents.get(status.assignmentId);
    agents.set(status.assignmentId, { status, changes: status.changes ?? before?.changes ?? null });
  }
  return agents;
}

export const count = (value: number): string => value.toLocaleString('en-US');

/**
 * The figures of one answer. `inputUnits` are the tokens not served from the cache, so all that was
 * read is both added up. A figure that cannot be worked out is null.
 */
export function usageFigures(usage: Usage) {
  const read = usage.inputUnits + usage.cachedInputUnits;
  return {
    read,
    written: usage.outputUnits,
    perSecond: usage.durationMs > 0 ? usage.outputUnits / (usage.durationMs / 1_000) : null,
    cacheHit: read > 0 ? (usage.cachedInputUnits / read) * 100 : null,
  };
}

export function usageLine(usage: Usage | null): string {
  if (!usage) return 'Token count not available';
  const { read, written, perSecond, cacheHit } = usageFigures(usage);
  const speed = perSecond === null ? 'speed not available' : `${perSecond.toFixed(perSecond < 10 ? 1 : 0)} tokens/s`;
  const cache = cacheHit === null ? 'cache use not available' : `${Math.round(cacheHit)}% from cache`;
  return `${count(read)} tokens read · ${count(written)} written · ${speed} · ${cache}`;
}

export const percent = (part: number, whole: number): string => {
  if (whole <= 0) return 'Not available';
  const value = (part / whole) * 100;
  return value > 0 && value < 1 ? 'under 1%' : `${Math.round(value)}%`;
};

export const durationLabel = (ms: number | null): string => {
  if (ms === null) return 'Time not available';
  if (ms < 1_000) return `${ms} ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(ms < 10_000 ? 1 : 0)} s`;
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes} min ${Math.floor((ms % 60_000) / 1_000)} s`;
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
};

/** A tool name in words: `web.search` reads "Web search". */
export function toolTitle(name: string): string {
  const words = name.replace(/[._\-/:]+/g, ' ').trim() || name;
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** JSON laid out for reading; other text as it is. */
export function laidOut(text: string): string {
  if (!/^\s*[[{]/.test(text)) return text;
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

/** A short line of what went into a call, for its closed row. */
export function inputPreview(input: string): string {
  let shown = input;
  try {
    const parsed: unknown = JSON.parse(input);
    if (parsed && typeof parsed === 'object') {
      shown = Object.values(parsed)
        .filter((value) => typeof value === 'string' || typeof value === 'number')
        .join(' · ');
    }
  } catch {
    // Plain text is shown as it is.
  }
  const line = shown.replace(/\s+/g, ' ').trim();
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
}

export type Item =
  | { key: string; at: number; event: SwarmEvent; entry?: undefined }
  | { key: string; at: number; entry: MessageEntry | ToolEntry; event?: undefined };

/** The agents whose own words the transcript holds; their activity lines would only repeat them. */
export function spokenFor(entries: readonly SwarmTranscriptEntry[]): Set<string> {
  return new Set(entries.filter((entry) => entry.kind !== 'status').map((entry) => entry.assignmentId));
}

/** Replies, tool calls and the steps of the run, in the order they happened. */
export function conversationOf(events: readonly SwarmEvent[], entries: readonly SwarmTranscriptEntry[]): Item[] {
  const spoken = spokenFor(entries);
  const items: Item[] = events
    .filter((event) => !(event.type === 'activity' && event.assignmentId && spoken.has(event.assignmentId)))
    .map((event) => ({ key: `event-${event.seq}`, at: event.at, event }));
  for (const entry of entries) {
    if (entry.kind === 'status' || (entry.kind === 'message' && !entry.text && entry.done)) continue;
    items.push({ key: keyOf(entry), at: entry.at, entry });
  }
  return items.sort((a, b) => a.at - b.at);
}
