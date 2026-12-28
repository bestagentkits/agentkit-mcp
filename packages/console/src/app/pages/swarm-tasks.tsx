import type { SwarmResultView, SwarmRunView } from '@agentkit-mcp/core/console-api';
import { useEffect, useRef } from 'preact/hooks';
import { Status } from '../components.js';
import type { ResourceState } from '../state.js';
import {
  effectLink,
  lastActivity,
  lastCheckpointAt,
  messagesSent,
  outputOf,
  progressLabel,
  proseOf,
  type SwarmEvent,
  titleOf,
} from '../swarm.js';
import {
  canSteer,
  costLabel,
  moveOffers,
  nameOf,
  overlapsOf,
  stopOffer,
  type Task,
  taskCounts,
  taskStatus,
} from '../swarm-tasks.js';
import { AgentExtras } from './swarm-detail.js';
import { Ago, ConfirmButton, OutputView } from './swarm-parts.js';
import { SteerForm } from './swarm-steer.js';

/** Ends one issue or task for good. */
export type StopTask = (what: string, number: number) => void;
/** Sends new directions to one issue or task; answers whether the gateway took them. */
export type SteerTask = (number: number, text: string, requestId: string) => Promise<boolean>;
/** Moves one that has not started before another such one, or to the end. Answers the number of the
 * last event of the run after it, or null when it did not go through. */
export type MoveTask = (task: Task, before: Task | null) => Promise<number | null>;

export const anchorOf = (task: Pick<Task, 'id'>) => `task-${task.id}`;

/** The name of a task, leading to it further down or up the same page. */
export const TaskLink = ({ task }: { task: Task }) => (
  <a href={`#${encodeURIComponent(anchorOf(task))}`}>{titleOf(task.title)}</a>
);

/** A short index for reviewing several issues without opening every agent. Links stay on this page. */
function IssueIndex({ tasks, run, events }: { tasks: Task[]; run: SwarmRunView; events: SwarmEvent[] }) {
  if (!run.repository) return null;
  const issues = tasks.filter(({ number }) => number !== undefined);
  if (issues.length < 2) return null;
  const saved = new Set(events.filter((event) => event.type === 'checkpoint.saved').map((event) => event.assignmentId));
  return (
    <ul class="swarm-issues" aria-label="Jump to an issue">
      {issues.map((task) => {
        const draft = task.effects.some((effect) => effect.kind === 'pull_request' && effect.receipt);
        const { label } = taskStatus(task, tasks, run);
        return (
          <li key={task.id}>
            <a class="swarm-issue-link" href={`#${encodeURIComponent(anchorOf(task))}`}>
              <strong>#{task.number}</strong> {label}
              {draft ? ' · Draft PR' : saved.has(task.id) && task.state !== 'succeeded' ? ' · Saved' : ''}
            </a>
          </li>
        );
      })}
    </ul>
  );
}

/** What a task did outside the run, each with a place to see it where there is one. */
export function EffectLines({ effects, repository }: { effects: Task['effects']; repository: string | null }) {
  return (
    <>
      {effects.map((effect) => {
        const link = effectLink(effect, repository);
        const words = effect.receipt ? 'Done outside the run' : 'May not have gone through';
        return (
          <p key={`${effect.kind} ${effect.target}`}>
            {link ? (
              <a href={link.href} target="_blank" rel="noopener noreferrer">
                {link.label}
              </a>
            ) : (
              `${words}: ${effect.target}`
            )}
            {link && !effect.receipt ? ' (it is unclear whether this went through; check it)' : ''}
          </p>
        );
      })}
    </>
  );
}

function TaskCard({
  task,
  tasks,
  run,
  events,
  result,
  messageCount,
  now,
  busy,
  onStop,
  onMove,
  onSteer,
}: {
  task: Task;
  tasks: Task[];
  run: SwarmRunView;
  events: SwarmEvent[];
  result: ResourceState<SwarmResultView>;
  messageCount: number;
  now: number;
  busy: boolean;
  onStop: StopTask | null;
  onMove: MoveTask | null;
  onSteer: SteerTask | null;
}) {
  const steer = onSteer && canSteer(task, tasks, run) ? task.number : undefined;
  const move = onMove && moveOffers(task, tasks, run);
  const stop = onStop && stopOffer(task, tasks, run);
  const cost = costLabel(task);
  const { label, tone, note, on } = taskStatus(task, tasks, run);
  const title = titleOf(task.title);
  const own = events.filter(({ assignmentId }) => assignmentId === task.id);
  const activity = lastActivity(own, task.id);
  const savedAt = task.state === 'succeeded' ? null : lastCheckpointAt(own);
  const output = outputOf(own, task.id);
  return (
    // A link from another task moves the focus here.
    <li class="swarm-card" id={anchorOf(task)} tabIndex={-1}>
      <div class="swarm-card-head">
        <strong>{title}</strong>
        <Status tone={tone}>{label}</Status>
      </div>
      {note ? (
        <p>
          {note}
          {on.map((other, index) => (
            <span key={other.id}>
              {index > 0 ? ', ' : ' '}
              <TaskLink task={other} />
            </span>
          ))}
          {on.length > 0 ? '.' : ''}
        </p>
      ) : null}
      <EffectLines effects={task.effects} repository={run.repository} />
      {activity ? (
        <p class="meta">
          {titleOf(proseOf(activity.text ?? ''))} · <Ago value={activity.at} now={now} />
        </p>
      ) : null}
      {savedAt === null ? null : (
        <p class="meta">
          Progress saved <Ago value={savedAt} now={now} />
        </p>
      )}
      {cost ? <p class="meta">{cost}</p> : null}
      {output ? (
        <details class="swarm-more">
          <summary aria-label={`Output of ${title}`}>Output</summary>
          <OutputView label={`Output of ${title}`} text={output} />
        </details>
      ) : null}
      <AgentExtras run={run} agentId={task.id} title={title} messageCount={messageCount} result={result} now={now} />
      {onSteer && steer !== undefined ? (
        <SteerForm name={nameOf(task, run)} busy={busy} onSend={(text, id) => onSteer(steer, text, id)} />
      ) : null}
      {stop && task.number !== undefined ? (
        <div class="actions">
          {move?.up ? (
            <button
              type="button"
              disabled={busy}
              aria-label={`Move up ${nameOf(task, run)}`}
              onClick={() => onMove?.(task, move.up)}
            >
              Move up
            </button>
          ) : null}
          {move?.end ? (
            <button
              type="button"
              disabled={busy}
              aria-label={`Move to the end ${nameOf(task, run)}`}
              onClick={() => onMove?.(task, null)}
            >
              Move to the end
            </button>
          ) : null}
          <ConfirmButton
            label={stop.label}
            keepLabel="Keep it running"
            busy={busy}
            consequences={
              <>
                {stop.consequences}
                {stop.waits.length > 0
                  ? ` Without its result, this does not start: ${stop.waits.map((other) => titleOf(other.title)).join(', ')}.`
                  : ''}
              </>
            }
            onConfirm={() => onStop(stop.what, task.number as number)}
          />
        </div>
      ) : null}
    </li>
  );
}

/** Every task of a run that has several: how far they are together, then one card for each in the order given. */
export function Tasks({
  run,
  tasks,
  events,
  result,
  now,
  busy,
  onStop,
  onMove,
  onSteer,
}: {
  run: SwarmRunView;
  tasks: Task[];
  events: SwarmEvent[];
  result: ResourceState<SwarmResultView>;
  now: number;
  busy: boolean;
  /** Null while nothing can be sent. */
  onStop: StopTask | null;
  onMove: MoveTask | null;
  onSteer: SteerTask | null;
}) {
  const moved = useRef<{ id: string; lastSeq: number } | null>(null);
  // Moving a card takes the focus from its button, so the card gets it once the page shows the run as it
  // is after the move. That also ends the wait when the card was in that place already.
  useEffect(() => {
    if (!moved.current || run.lastSeq < moved.current.lastSeq) return;
    document.getElementById(anchorOf(moved.current))?.focus();
    moved.current = null;
  }, [run]);
  const move: MoveTask | null =
    onMove &&
    (async (task, before) => {
      const lastSeq = await onMove(task, before);
      moved.current = lastSeq === null ? null : { id: task.id, lastSeq };
      return lastSeq;
    });
  const messageCount = messagesSent(events);
  return (
    <>
      <p>{progressLabel(run.assignments)}</p>
      <ul class="swarm-counts" aria-label="Tasks by state">
        {taskCounts(run).map(({ label, tone }) => (
          <li key={label}>
            <Status tone={tone}>{label}</Status>
          </li>
        ))}
      </ul>
      <IssueIndex tasks={tasks} run={run} events={events} />
      {overlapsOf(run).map((overlap) => (
        <p key={overlap}>{overlap}</p>
      ))}
      <ul class="swarm-list swarm-tasks">
        {tasks.map((task) => (
          <TaskCard
            key={task.id}
            task={task}
            tasks={tasks}
            run={run}
            events={events}
            result={result}
            messageCount={messageCount}
            now={now}
            busy={busy}
            onStop={onStop}
            onMove={move}
            onSteer={onSteer}
          />
        ))}
      </ul>
    </>
  );
}
