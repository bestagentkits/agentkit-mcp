import type { SwarmRunView } from '@agentkit-mcp/core/console-api';
import { titleOf } from '../swarm.js';
import { type Task, taskStatus } from '../swarm-tasks.js';
import { anchorOf } from './swarm-tasks.js';

/** How far the tasks of a run are, at a glance; each leads to its card. */
export function TaskSummary({ run, tasks }: { run: SwarmRunView; tasks: Task[] }) {
  const done = tasks.filter(({ state }) => state === 'succeeded').length;
  const rows = tasks.map((task) => ({ task, ...taskStatus(task, tasks, run) }));
  return (
    <section class="swarm-aside-tasks">
      <div class="swarm-block-head">
        <h2>Tasks</h2>
        <span class="meta">
          {done} of {tasks.length}
        </span>
      </div>
      <div class="swarm-bar" aria-hidden="true">
        {rows.map(({ task, tone }) => (
          <span key={task.id} class={`swarm-bar-part tone-${task.state === 'pending' ? 'unknown' : tone}`} />
        ))}
      </div>
      <ul>
        {rows.map(({ task, tone, label }) => (
          <li key={task.id}>
            <span class={`swarm-mark tone-${tone}`} aria-hidden="true" />
            <a class="swarm-aside-link" href={`#${encodeURIComponent(anchorOf(task))}`}>
              {titleOf(task.title)}
            </a>
            <span class={`swarm-state tone-${tone}`}>{label}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
