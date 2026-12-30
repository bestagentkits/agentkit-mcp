import type { SwarmRunView, SwarmTranscriptEntry } from '@agentkit-mcp/core/console-api';
import { agentStatus, describeEvent, hasEnded, type SwarmEvent, titleOf } from './swarm.js';
import { durationLabel, inputPreview, interruptedIn, spokenFor, toolTitle } from './swarm-transcript.js';

/**
 * The run as a Gantt chart: one row for each agent, with when it worked or waited (from the events of
 * the run) and what it did (from the transcript). Only recorded times are drawn.
 */

export interface Bar {
  key: string;
  /** `state` is the lane of working and waiting; tools and replies have their own; `mark` is a single moment. */
  lane: 'state' | 'reply' | 'tool' | 'mark';
  tone: 'work' | 'wait' | 'tool' | 'reply' | 'ok' | 'warn' | 'error';
  from: number;
  to: number;
  label: string;
  detail: string;
}

export interface Row {
  id: string;
  title: string;
  bars: Bar[];
}

export interface Gantt {
  start: number;
  end: number;
  rows: Row[];
}

const WHOLE_RUN = 'run';

/**
 * The line of each box within its lane, so that no box covers another and each can be clicked. Boxes are
 * in pixels and in the order of their starts.
 */
export function stack(boxes: readonly { left: number; width: number }[]): number[] {
  const ends: number[] = [];
  return boxes.map(({ left, width }) => {
    const free = ends.findIndex((end) => end <= left);
    const line = free < 0 ? ends.length : free;
    ends[line] = left + width;
    return line;
  });
}

/** Where a part of time lies on the chart, in percent of its width. */
export function place({ start, end }: Pick<Gantt, 'start' | 'end'>, from: number, to: number) {
  const span = Math.max(1, end - start);
  const left = Math.min(100, Math.max(0, ((from - start) / span) * 100));
  return { left, width: Math.max(0, Math.min(100 - left, ((to - Math.max(from, start)) / span) * 100)) };
}

export function ganttOf(
  run: Pick<SwarmRunView, 'createdAt' | 'finished' | 'assignments'>,
  events: readonly SwarmEvent[],
  entries: readonly SwarmTranscriptEntry[],
  now: number,
): Gantt {
  const times = [
    ...events.map((event) => event.at),
    ...entries.map((entry) => entry.at + ((entry.kind === 'tool' && entry.durationMs) || 0)),
  ];
  const start = Math.min(run.createdAt, ...times);
  const end = Math.max(start + 1_000, run.finished ? start : now, ...times);
  const rows = new Map<string, Row>(
    run.assignments.map((agent) => [agent.id, { id: agent.id, title: titleOf(agent.title), bars: [] }]),
  );
  const rowOf = (id: string | null | undefined): Row => {
    const key = id && rows.has(id) ? id : WHOLE_RUN;
    let row = rows.get(key);
    if (!row) {
      row = { id: key, title: 'Whole run', bars: [] };
      rows.set(key, row);
    }
    return row;
  };
  /** The part of working or waiting that is still open, one for each agent. */
  const open = new Map<string, { row: Row; bar: Bar }>();
  const close = (id: string, at: number) => {
    const held = open.get(id);
    if (!held) return;
    held.bar.to = Math.max(held.bar.from, at);
    held.bar.detail = `${held.bar.label} for ${durationLabel(held.bar.to - held.bar.from)}`;
    held.row.bars.push(held.bar);
    open.delete(id);
  };
  const begin = (event: SwarmEvent, id: string, tone: 'work' | 'wait', label: string) => {
    if (open.get(id)?.bar.label === label) return;
    close(id, event.at);
    open.set(id, {
      row: rowOf(id),
      bar: { key: `state-${event.seq}`, lane: 'state', tone, from: event.at, to: event.at, label, detail: '' },
    });
  };
  // Where the transcript shows what an agent did, its short notes would only repeat it, many to a moment.
  const spoken = spokenFor(entries);
  for (const event of events) {
    const id = event.assignmentId;
    if (id && event.type === 'attempt.started') begin(event, id, 'work', 'Working');
    else if (id && event.type === 'assignment.state') {
      const state = event.data.state as Parameters<typeof agentStatus>[0];
      if (state === 'running') begin(event, id, 'work', 'Working');
      else if (state === 'pending' || hasEnded(state)) close(id, event.at);
      else begin(event, id, 'wait', agentStatus(state).label);
      if (!hasEnded(state)) continue;
      const { label, tone } = agentStatus(state);
      rowOf(id).bars.push({
        key: `mark-${event.seq}`,
        lane: 'mark',
        tone: tone === 'error' ? 'error' : tone === 'ok' ? 'ok' : 'warn',
        from: event.at,
        to: event.at,
        label,
        detail: label,
      });
    } else if (event.type !== 'run.state' && !(event.type === 'activity' && id && spoken.has(id))) {
      const { title, detail, tone } = describeEvent(event);
      rowOf(id).bars.push({
        key: `mark-${event.seq}`,
        lane: 'mark',
        tone: tone === 'warn' || tone === 'error' ? tone : 'ok',
        from: event.at,
        to: event.at,
        label: title,
        detail: detail ?? title,
      });
    }
  }
  for (const id of [...open.keys()]) close(id, end);
  const interrupted = interruptedIn(run, events, entries);
  for (const entry of entries) {
    if (entry.kind !== 'message' && entry.kind !== 'tool') continue;
    const key = `${entry.attemptId}-${entry.id}`;
    if (entry.kind === 'tool') {
      const running = entry.state === 'running' && !interrupted(entry);
      const length = running ? Math.max(0, now - entry.at) : (entry.durationMs ?? 0);
      const unfinished = entry.state === 'running' ? 'Not finished' : 'Done';
      const state = entry.state === 'failed' ? 'Failed' : running ? 'Running' : unfinished;
      rowOf(entry.assignmentId).bars.push({
        key,
        lane: 'tool',
        tone: entry.state === 'failed' ? 'error' : 'tool',
        from: entry.at,
        to: entry.at + length,
        label: toolTitle(entry.name),
        detail: [state, running ? 'still going' : durationLabel(entry.durationMs), inputPreview(entry.input)]
          .filter(Boolean)
          .join(' · '),
      });
    } else {
      const length = entry.usage?.durationMs ?? 0;
      rowOf(entry.assignmentId).bars.push({
        key,
        lane: 'reply',
        tone: 'reply',
        from: entry.at,
        to: entry.at + length,
        label: 'Reply',
        detail: [
          entry.done
            ? durationLabel(entry.usage?.durationMs ?? null)
            : interrupted(entry)
              ? 'Not finished'
              : 'Being written',
          inputPreview(entry.text),
        ]
          .filter(Boolean)
          .join(' · '),
      });
    }
  }
  for (const row of rows.values()) row.bars.sort((a, b) => a.from - b.from);
  return { start, end, rows: [...rows.values()] };
}
