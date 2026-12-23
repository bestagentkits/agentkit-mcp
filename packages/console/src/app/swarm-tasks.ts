import type { SwarmResultView, SwarmRunView } from '@agentkit-mcp/core/console-api';
import type { Tone } from './format.js';
import {
  agentStatus,
  canResume,
  diffsIn,
  hasEnded,
  needsBudget,
  type OpenRequest,
  openRequests,
  reasonLabel,
  type SwarmEvent,
} from './swarm.js';

/** How the console words the tasks of one run and how they hang together: pure display logic. */

type Assignment = SwarmRunView['assignments'][number];
export type Task = Omit<Assignment, 'actualMicros'> & {
  /** Null when the answer does not say what the task cost. */
  actualMicros: number | null;
};

/**
 * The tasks of a run, also from an answer that leaves out what the console wants to show. Costs and
 * published work can still change after the run ended; the result has their last state.
 */
export function tasksOf(run: SwarmRunView, result?: SwarmResultView): Task[] {
  const settled = result && result.runId === run.runId ? result.assignments : [];
  return run.assignments.map((assignment) => {
    const last = settled.find(({ id }) => id === assignment.id);
    return {
      ...assignment,
      dependsOn: assignment.dependsOn ?? [],
      effects: last?.effects ?? assignment.effects ?? [],
      actualMicros: last?.actualMicros ?? assignment.actualMicros ?? null,
    };
  });
}

/** The failed or stopped work that keeps a task from starting, looked for behind blocked work too. */
function failedBefore(task: Task, tasks: readonly Task[]): Task[] {
  const seen = new Set<string>([task.id]);
  const found: Task[] = [];
  const queue = [...task.dependsOn];
  for (const id of queue) {
    if (seen.has(id)) continue;
    seen.add(id);
    const before = tasks.find((other) => other.id === id);
    if (before?.state === 'blocked') queue.push(...before.dependsOn);
    else if (before?.state === 'failed' || before?.state === 'cancelled') found.push(before);
  }
  return found;
}

export interface TaskStatus {
  label: string;
  tone: Tone;
  /** Why it waits or ended, or null when the status says it all. */
  note: string | null;
  /** The tasks the note is about; it ends with their names. */
  on: Task[];
}

export function taskStatus(task: Task, tasks: readonly Task[], run: SwarmRunView): TaskStatus {
  const status = agentStatus(task.state, run);
  const say = (note: string | null, on: Task[] = [], label = status.label, tone = status.tone): TaskStatus => ({
    label,
    tone,
    note,
    on,
  });
  if ((run.finished || run.cancelRequested) && !hasEnded(task.state)) return say(null);
  switch (task.state) {
    case 'pending': {
      if (canResume(run)) return say('It starts after you resume the run.', [], 'Waiting');
      const open = tasks.filter(({ id, state }) => task.dependsOn.includes(id) && state !== 'succeeded');
      return open.length > 0 ? say('Waiting for', open, 'Waiting') : say('Waiting for its turn.', [], 'Waiting');
    }
    case 'waiting_budget':
      if (canResume(run)) {
        return say(
          'Waiting for money. Resume the run first; then it goes on once there is enough.',
          [],
          'Waiting',
          'unknown',
        );
      }
      return needsBudget(run)
        ? say('It goes on when you raise the limit.')
        : say(
            'Waiting for money. It goes on once other tasks leave enough, or when you raise the limit.',
            [],
            'Waiting',
            'unknown',
          );
    case 'waiting_approval':
      return say('Its question is at the top of this page.');
    case 'blocked': {
      const failed = failedBefore(task, tasks);
      return failed.length > 0
        ? say('It could not start, because it needed the result of', failed)
        : say(reasonLabel(task.reason));
    }
    default:
      return say(reasonLabel(task.reason));
  }
}

const COUNTED: readonly { name: string; tone: Tone; labels: readonly string[] }[] = [
  { name: 'needs you', tone: 'warn', labels: ['Needs your answer', 'Needs more budget'] },
  { name: 'working', tone: 'ok', labels: ['Working', 'Recovering'] },
  { name: 'waiting', tone: 'unknown', labels: ['Waiting', 'Paused'] },
  { name: 'stopping', tone: 'warn', labels: ['Stopping'] },
  { name: 'failed', tone: 'error', labels: ['Failed'] },
  { name: 'blocked', tone: 'error', labels: ['Blocked'] },
  { name: 'stopped', tone: 'unknown', labels: ['Stopped'] },
  { name: 'not finished', tone: 'unknown', labels: ['Not finished'] },
  { name: 'finished', tone: 'ok', labels: ['Done'] },
  { name: 'unknown', tone: 'unknown', labels: ['Unknown'] },
];

/** How many tasks are in which state, the ones that need the person first. */
export function taskCounts(run: SwarmRunView): { label: string; tone: Tone }[] {
  const tasks = tasksOf(run);
  const labels = tasks.map((task) => taskStatus(task, tasks, run).label);
  return COUNTED.flatMap(({ name, tone, labels: counted }) => {
    const count = labels.filter((label) => counted.includes(label)).length;
    const words = name === 'needs you' && count > 1 ? 'need you' : name;
    return count > 0 ? [{ label: `${count} ${words}`, tone }] : [];
  });
}

/**
 * The questions a person can still answer. One of a task that ended meanwhile is left out, because
 * nothing waits for the answer; one whose task is not known stays.
 */
export function requestsOf(run: SwarmRunView, events: readonly SwarmEvent[]): OpenRequest[] {
  if (run.finished || run.cancelRequested) return [];
  const ended = new Set(run.assignments.filter(({ state }) => hasEnded(state)).map(({ id }) => id));
  return openRequests(events).filter(({ assignmentId }) => assignmentId === null || !ended.has(assignmentId));
}

/** The last code changes each task shared, in the order the tasks first shared some. */
export function latestDiffs(events: readonly SwarmEvent[]): [assignmentId: string | null, diff: string][] {
  const latest = new Map<string | null, string>();
  for (const { assignmentId, text } of events) {
    const diff = diffsIn(text ?? '').at(-1);
    if (diff) latest.set(assignmentId, diff);
  }
  return [...latest];
}
