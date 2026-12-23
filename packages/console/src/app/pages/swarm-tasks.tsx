import type { SwarmRunView } from '@agentkit-mcp/core/console-api';
import { Status } from '../components.js';
import {
  effectLink,
  formatMoney,
  lastActivity,
  lastCheckpointAt,
  progressLabel,
  proseOf,
  type SwarmEvent,
  titleOf,
} from '../swarm.js';
import { type Task, taskCounts, taskStatus } from '../swarm-tasks.js';
import { Ago, OutputView } from './swarm-parts.js';

const anchorOf = (task: Pick<Task, 'id'>) => `task-${task.id}`;

/** The name of a task, leading to it further down or up the same page. */
export const TaskLink = ({ task }: { task: Task }) => (
  <a href={`#${encodeURIComponent(anchorOf(task))}`}>{titleOf(task.title)}</a>
);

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
  now,
}: {
  task: Task;
  tasks: Task[];
  run: SwarmRunView;
  events: SwarmEvent[];
  now: number;
}) {
  const { label, tone, note, on } = taskStatus(task, tasks, run);
  const title = titleOf(task.title);
  const own = events.filter(({ assignmentId }) => assignmentId === task.id);
  const activity = lastActivity(own, task.id);
  const savedAt = task.state === 'succeeded' ? null : lastCheckpointAt(own);
  const output = own.flatMap(({ text }) => (text === null ? [] : [text])).join('\n');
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
      {task.actualMicros === null ? null : <p class="meta">Cost: {formatMoney(task.actualMicros)}</p>}
      {output ? (
        <details class="swarm-more">
          <summary aria-label={`Output of ${title}`}>Output</summary>
          <OutputView label={`Output of ${title}`} text={output} />
        </details>
      ) : null}
    </li>
  );
}

/** Every task of a run that has several: how far they are together, then one card for each in the order given. */
export function Tasks({
  run,
  tasks,
  events,
  now,
}: {
  run: SwarmRunView;
  tasks: Task[];
  events: SwarmEvent[];
  now: number;
}) {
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
      <ul class="swarm-list swarm-tasks">
        {tasks.map((task) => (
          <TaskCard key={task.id} task={task} tasks={tasks} run={run} events={events} now={now} />
        ))}
      </ul>
    </>
  );
}
