import type { SwarmResultView, SwarmRunView } from '@agentkit-mcp/core/console-api';
import { formatTime, type Tone } from './format.js';
import {
  agentStatus,
  budgetMoney,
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
      title:
        run.repository && assignment.number !== undefined
          ? `#${assignment.number} ${assignment.title}`
          : assignment.title,
      dependsOn: assignment.dependsOn ?? [],
      effects: last?.effects ?? assignment.effects ?? [],
      actualMicros: last?.actualMicros ?? assignment.actualMicros ?? null,
      unknownMicros: last?.unknownMicros ?? assignment.unknownMicros ?? 0,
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

/**
 * What happens with the checks of an open draft. Null when there is nothing to say, also while a fix waits
 * for something else, like a decision, which is then what to show.
 */
export function checksNote({ checks, state }: Pick<Task, 'checks' | 'state'>): { label: string; note: string } | null {
  if (!checks || (state !== 'running' && state !== 'sleeping')) return null;
  return checks === 'fixing'
    ? { label: 'Fixing checks', note: 'Its draft pull request is open, and the agent is fixing checks that failed.' }
    : { label: 'Waiting for checks', note: 'Its draft pull request is open. Waiting for its checks.' };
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
  const checks = checksNote(task);
  if (checks) return say(checks.note, [], checks.label, 'ok');
  if (task.delivering && !task.checks) return say('Its work is done and is being published.', [], 'Publishing', 'ok');
  if (task.retryAt !== undefined && !hasEnded(task.state)) {
    const why = reasonLabel(task.reason);
    return say(`${why ? `${why} ` : ''}It goes on by itself at ${formatTime(task.retryAt)}.`);
  }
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
  { name: 'working', tone: 'ok', labels: ['Working', 'Publishing', 'Recovering'] },
  { name: 'waiting', tone: 'unknown', labels: ['Waiting', 'Paused'] },
  { name: 'stopping', tone: 'warn', labels: ['Stopping'] },
  { name: 'failed', tone: 'error', labels: ['Failed'] },
  { name: 'blocked', tone: 'error', labels: ['Blocked'] },
  { name: 'stopped', tone: 'unknown', labels: ['Stopped'] },
  { name: 'not finished', tone: 'unknown', labels: ['Not finished'] },
  { name: 'finished', tone: 'ok', labels: ['Done'] },
  { name: 'unknown', tone: 'unknown', labels: ['Unknown'] },
];

/** A task reports its own usage. Only the run knows the simulated charge after its shared limit. */
export const costLabel = ({ actualMicros, unknownMicros = 0 }: Pick<Task, 'actualMicros' | 'unknownMicros'>) =>
  actualMicros === null
    ? null
    : `Metered ${budgetMoney(actualMicros)}${unknownMicros > 0 ? ` · up to ${budgetMoney(unknownMicros)} unconfirmed` : ''}`;

/** What the person calls it. */
export const nameOf = ({ number }: Pick<Task, 'number'>, run: SwarmRunView) =>
  run.repository ? `issue #${number}` : `task ${number}`;

/**
 * Whether new directions can reach a task now: only one whose agent is at work or waiting can read them.
 * The closing review of a run with several has no number to name it by.
 */
export function canSteer(task: Task, tasks: readonly Task[], run: SwarmRunView): boolean {
  if (run.finished || run.cancelRequested || run.state === 'starting') return false;
  // A task being recovered has lost its agent, and the next one has not started.
  if (hasEnded(task.state) || task.state === 'pending' || task.state === 'recovering' || task.delivering) return false;
  return tasks.length === 1 || task.number !== undefined;
}

/** The name and the consequences of stopping one issue or task, or null where that is not on offer. */
export function stopOffer(
  task: Task,
  tasks: readonly Task[],
  run: SwarmRunView,
): { label: string; what: string; consequences: string; waits: Task[] } | null {
  if (task.number === undefined || run.finished || run.cancelRequested || hasEnded(task.state)) return null;
  const what = nameOf(task, run);
  const draft = task.effects.some(({ kind }) => kind === 'pull_request');
  return {
    label: `Stop ${what}`,
    what,
    consequences: `It stops for good, and the others go on. What it saved is kept.${draft ? ' Its draft pull request stays open.' : ''}`,
    // The closing review has no number: it reads what there is.
    waits: tasks.filter(
      ({ dependsOn, state, number }) => number !== undefined && dependsOn.includes(task.id) && !hasEnded(state),
    ),
  };
}

/** Where work that has not started can go: before the one ahead of it, and to the end. */
export function moveOffers(task: Task, tasks: readonly Task[], run: SwarmRunView): { up: Task | null; end: boolean } {
  const open = run.finished || run.cancelRequested ? [] : tasks.filter(notStarted);
  const at = open.findIndex(({ id }) => id === task.id);
  if (at < 0) return { up: null, end: false };
  const ahead = open[at - 1];
  const behind = open.slice(at + 1);
  return {
    // It cannot pass work it needs, or work that needs it.
    up: ahead && !task.dependsOn.includes(ahead.id) ? ahead : null,
    end: behind.length > 0 && !behind.some(({ dependsOn }) => dependsOn.includes(task.id)),
  };
}
/** The closing review has no number and always comes last. */
const notStarted = ({ state, attempts, number }: Task) => state === 'pending' && attempts === 0 && number !== undefined;

/** Which finished tasks change the same file, so that their drafts may conflict. */
export const overlapsOf = (run: SwarmRunView): string[] =>
  (run.overlaps ?? []).map(({ path, assignmentIds }) => {
    const names = assignmentIds.map((id) => {
      const task = run.assignments.find((other) => other.id === id);
      return task?.number === undefined ? id : run.repository ? `#${task.number}` : `task ${task.number}`;
    });
    return `${names.slice(0, -1).join(', ')} and ${names.at(-1)} change the same file, ${path}. Their drafts may conflict.`;
  });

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
