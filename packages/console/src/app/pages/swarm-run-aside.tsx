import type { SwarmRunView } from '@agentkit-mcp/core/console-api';
import type { ComponentChildren } from 'preact';
import { KeyValues, Panel } from '../components.js';
import { budgetMoney, formatMoney, isContentGone, limitLabel, runTitle, simulatedCharge, titleOf } from '../swarm.js';
import { type Task, taskStatus } from '../swarm-tasks.js';
import { Ago, Budget, StopApp } from './swarm-parts.js';
import { anchorOf } from './swarm-tasks.js';

/** One segment a task, in the color of its state. */
function TaskBar({ rows }: { rows: { task: Task; tone: string }[] }) {
  return (
    <div class="swarm-bar" aria-hidden="true">
      {rows.map(({ task, tone }) => (
        <span key={task.id} class={`swarm-bar-part tone-${task.state === 'pending' ? 'unknown' : tone}`} />
      ))}
    </div>
  );
}

/**
 * The phone's line under the title: how far the work is and what it has cost. The side panel says both
 * on a wider screen, and is below the chat on a phone.
 */
export function RunGlance({ run, tasks, spend }: Pick<AsideProps, 'run' | 'tasks' | 'spend'>) {
  const done = tasks.filter(({ state }) => state === 'succeeded').length;
  const several = tasks.length > 1;
  return (
    <div class="swarm-glance">
      {several ? <TaskBar rows={tasks.map((task) => ({ task, ...taskStatus(task, tasks, run) }))} /> : null}
      <p class="meta">
        <span>{several ? `${done} of ${tasks.length} finished` : null}</span>
        <span>
          {budgetMoney(simulatedCharge(spend))}
          {spend.capMicros === null ? ' spent' : ` of ${budgetMoney(spend.capMicros)}`}
        </span>
      </p>
    </div>
  );
}

/** How far the tasks of a run are, at a glance; each leads to its card. */
function TaskSummary({ run, tasks }: { run: SwarmRunView; tasks: Task[] }) {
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
      <TaskBar rows={rows} />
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

interface AsideProps {
  run: SwarmRunView;
  tasks: Task[];
  spend: SwarmRunView['spend'];
  now: number;
  savedAt: number | null;
  busy: boolean;
  ending: boolean;
  locked: boolean;
  appStopped: boolean;
  /** Raising the limit, where that is possible now. */
  raise: ComponentChildren;
  /** What the agents work with, from their transcript. */
  insight: ComponentChildren;
  onStopApp: () => void;
}

/** The few facts a person checks while a session runs; the rest opens below them. */
export function RunAside({ run, tasks, spend, now, ...props }: AsideProps) {
  const { savedAt, busy, ending, locked, appStopped, raise, insight, onStopApp } = props;
  const gone = isContentGone(run, now);
  const { capMicros, heldMicros, unknownMicros } = spend;
  return (
    <aside class="aside swarm-aside" aria-label="Session details">
      {tasks.length > 1 && !gone ? <TaskSummary run={run} tasks={tasks} /> : null}
      {insight}
      <Panel title="Details" id="swarm-about">
        <dl class="swarm-facts">
          <div>
            <dt>Spent</dt>
            <dd>{budgetMoney(simulatedCharge(spend))}</dd>
          </div>
          <div>
            <dt>Reserved</dt>
            <dd>{budgetMoney(heldMicros)}</dd>
          </div>
          {unknownMicros > 0 ? (
            <div>
              <dt>Unconfirmed</dt>
              <dd>{budgetMoney(unknownMicros)}</dd>
            </div>
          ) : null}
          <div>
            <dt>Limit</dt>
            <dd>{capMicros === null ? 'No limit' : budgetMoney(capMicros)}</dd>
          </div>
          {raise ? <div class="swarm-facts-wide">{raise}</div> : null}
          {run.finished ? null : (
            <div>
              <dt>Time left</dt>
              <dd>{run.deadlineAt > now ? limitLabel(run.deadlineAt - now) : 'None: it is about to stop'}</dd>
            </div>
          )}
          <div>
            <dt>Saved</dt>
            <dd>{savedAt === null ? 'Nothing saved yet' : <Ago value={savedAt} now={now} />}</dd>
          </div>
          <div>
            <dt>Repository</dt>
            <dd>
              {run.repository ? (
                <a href={`https://github.com/${run.repository}`} target="_blank" rel="noopener noreferrer">
                  {run.repository}
                </a>
              ) : (
                'None'
              )}
            </dd>
          </div>
        </dl>
        <details class="swarm-more">
          <summary>Cost and run details</summary>
          <Budget spend={spend} profile={run.profile} counts={run.counts} />
          {run.reviewReserveMicros && !ending ? (
            <p class="meta">{formatMoney(run.reviewReserveMicros)} of the limit is kept for the closing review.</p>
          ) : null}
          {run.reviewStartsAt !== undefined && !ending ? (
            <p class="meta">
              {run.reviewStartsAt > now
                ? `In ${limitLabel(run.reviewStartsAt - now)} at the latest, only the closing review works.`
                : 'Only the closing review works now.'}
            </p>
          ) : null}
          {gone || runTitle(run, now) === run.goal.trim() ? null : <p class="swarm-text">{run.goal}</p>}
          <KeyValues
            items={[
              ['Started', <Ago key="started" value={run.createdAt} now={now} />],
              ...(run.finished ? [] : [['Files', 'Listed here once the run is over'] as [string, string]]),
              ['Asked by', appStopped ? `${run.clientId} (stopped: it cannot start runs)` : run.clientId],
            ]}
          />
        </details>
        {appStopped || locked ? null : (
          <div class="actions swarm-controls">
            <StopApp busy={busy} onConfirm={onStopApp} />
          </div>
        )}
      </Panel>
    </aside>
  );
}
