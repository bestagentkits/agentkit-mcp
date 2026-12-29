import type { SwarmResultView, SwarmRunView } from '@agentkit-mcp/core/console-api';
import { type ComponentChildren, Fragment } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { ChangeOutcome, type InputEvent, KeyValues, Locked, Panel, Resource, Status, useNow } from '../components.js';
import { holds } from '../format.js';
import { href } from '../router.js';
import { saveFile } from '../save-file.js';
import { type ResourceState, useChange, useConsole, useResource } from '../state.js';
import {
  agentStatus,
  canResume,
  contentStateOf,
  describeEvent,
  diffsIn,
  formatMoney,
  isContentGone,
  lastActivity,
  lastCheckpointAt,
  limitLabel,
  messagesSent,
  needsBudget,
  outputOf,
  progressLabel,
  proseOf,
  raiseBound,
  reasonLabel,
  runStatus,
  runTitle,
  type SwarmEvent,
  spendNow,
  timelineRows,
  titleOf,
  unsettledNote,
} from '../swarm.js';
import { type RunFeed, useRunFeed } from '../swarm-feed.js';
import { hasGraph } from '../swarm-graph.js';
import { viewedResult } from '../swarm-inbox.js';
import { isPreviewOpen, previewedAgents } from '../swarm-preview.js';
import { canReport, readReport } from '../swarm-report.js';
import { checksNote, latestDiffs, nameOf, requestsOf, type Task, tasksOf } from '../swarm-tasks.js';
import { SwarmChat } from './swarm-chat.js';
import { AgentExtras } from './swarm-detail.js';
import { FilesPanel } from './swarm-files.js';
import { TaskGraph } from './swarm-graph.js';
import { LiveOutputPanel } from './swarm-live.js';
import {
  Ago,
  APP_STOPPED,
  Budget,
  ConfirmButton,
  DiffView,
  MANAGE_SWARM,
  OutputView,
  Plan,
  RaiseCap,
  STOP_APP,
  StopApp,
} from './swarm-parts.js';
import { PreviewPanel } from './swarm-preview.js';
import { TaskSummary } from './swarm-run-aside.js';
import { type Tab, TabList, TabPane } from './swarm-run-tabs.js';
import { EffectLines, TaskLink, Tasks } from './swarm-tasks.js';

const TIMELINE_ROWS = 50;
const DELETE_CONTENT = 'Delete saved content';

/** One line that never lets an old page pass for a live one. */
function ConnectionLine({ feed, now, onRetry }: { feed: RunFeed; now: number; onRetry: () => void }) {
  const { connection, checkedAt, failure } = feed;
  if (connection === 'lost' && failure) {
    const denied = failure.kind === 'denied' || failure.kind === 'signed_out';
    return (
      <div class="notice notice-error" role="alert">
        <strong>{denied ? 'Sign in again to see this run.' : 'This run is gone.'}</strong>
        <div>
          {denied
            ? 'This sign-in may no longer open it. Sign out, then sign in again.'
            : 'It does not exist any more, or its records were deleted.'}
        </div>
      </div>
    );
  }
  if (connection === 'reconnecting') {
    return (
      <div class="notice notice-warn" role="status">
        <strong>Reconnecting…</strong>
        <div>
          {failure?.code === 'event_gap'
            ? 'Some activity is missing. Trying again from the last confirmed step.'
            : checkedAt === null
              ? 'Nothing was read yet.'
              : 'This is the last known state; the run may be further along.'}
          {checkedAt === null ? null : (
            <>
              {' '}
              Last checked <Ago value={checkedAt} now={now} />.
            </>
          )}
        </div>
        <button type="button" onClick={onRetry}>
          Try now
        </button>
      </div>
    );
  }
  if (connection === 'loading') return <p class="meta">Loading the run…</p>;
  if (feed.run?.stale) {
    return (
      <div class="notice notice-warn" role="status">
        The service that runs your agents is not answering. This is the last known state.
      </div>
    );
  }
  if (connection === 'ended') return null;
  const last = feed.events.at(-1);
  return (
    <p class="meta" role="status">
      {last ? (
        <>
          Connected. Last activity <Ago value={last.at} now={now} />.
        </>
      ) : (
        'Connected. No activity yet.'
      )}
    </p>
  );
}

function Agents({
  run,
  events,
  result,
  now,
}: {
  run: SwarmRunView;
  events: SwarmEvent[];
  result: ResourceState<SwarmResultView>;
  now: number;
}) {
  if (run.assignments.length === 0) return <p class="empty-state">No agent has started yet.</p>;
  const messageCount = messagesSent(events);
  return (
    <ul class="swarm-list">
      {run.assignments.map((agent) => {
        const checks = run.finished || run.cancelRequested ? null : checksNote(agent);
        const { label, tone } = checks ? { label: checks.label, tone: 'ok' as const } : agentStatus(agent.state, run);
        const activity = lastActivity(events, agent.id);
        const output = outputOf(events, agent.id);
        return (
          <li key={agent.id} class="swarm-card">
            <div class="swarm-card-head">
              <strong>{titleOf(agent.title)}</strong>
              <Status tone={tone}>{label}</Status>
            </div>
            {checks ? <p class="meta">{checks.note}</p> : null}
            <p class="meta">
              {activity ? (
                <>
                  {titleOf(proseOf(activity.text ?? ''))} · <Ago value={activity.at} now={now} />
                </>
              ) : (
                (reasonLabel(agent.reason) ?? 'Nothing reported yet')
              )}
            </p>
            {activity && agent.reason ? <p class="meta">{reasonLabel(agent.reason)}</p> : null}
            {output ? (
              <details class="swarm-more">
                <summary>Output</summary>
                <OutputView label={`Output of ${titleOf(agent.title)}`} text={output} />
              </details>
            ) : null}
            <AgentExtras
              run={run}
              agentId={agent.id}
              title={run.assignments.length > 1 ? titleOf(agent.title) : ''}
              messageCount={messageCount}
              result={result}
              now={now}
            />
          </li>
        );
      })}
    </ul>
  );
}

/** The steps of the run. With several tasks each step names its task, and one task can be followed alone. */
function Timeline({
  events,
  tasks,
  now,
  deleted,
}: {
  events: SwarmEvent[];
  tasks: Task[];
  now: number;
  deleted: boolean;
}) {
  const [shown, setShown] = useState(TIMELINE_ROWS);
  const [only, setOnly] = useState('');
  if (events.length === 0) {
    return <p class="empty-state">{deleted ? 'The activity log of this run was deleted.' : 'No activity yet.'}</p>;
  }
  const several = tasks.length > 1;
  const steps = timelineRows(only ? events.filter(({ assignmentId }) => assignmentId === only) : events);
  const rows = steps.slice(-shown).reverse();
  return (
    <>
      {several ? (
        <div class="filters">
          <label class="field">
            Show
            <select value={only} onChange={(event: InputEvent) => setOnly(event.currentTarget.value)}>
              <option value="">All tasks</option>
              {tasks.map((task) => (
                <option key={task.id} value={task.id}>
                  {titleOf(task.title)}
                </option>
              ))}
            </select>
          </label>
        </div>
      ) : null}
      {rows.length === 0 ? <p class="empty-state">No activity yet.</p> : null}
      <ol class="swarm-timeline">
        {rows.map((event) => {
          const { title, detail, tone } = describeEvent(event);
          const task = several && !only ? tasks.find(({ id }) => id === event.assignmentId) : undefined;
          return (
            <li key={event.seq} data-seq={event.seq} class={`swarm-event tone-${tone}`}>
              <span class="swarm-text">{title}</span>
              {detail ? <span class="meta">{detail}</span> : null}
              <span class="meta">
                {task ? `${titleOf(task.title)} · ` : ''}
                <Ago value={event.at} now={now} />
              </span>
            </li>
          );
        })}
      </ol>
      {steps.length > shown ? (
        <button type="button" onClick={() => setShown(shown + TIMELINE_ROWS)}>
          Show earlier
        </button>
      ) : null}
    </>
  );
}

/** What came of each issue or task and what to do next, also where nobody reviewed it. */
function Outcome({ outcome, tasks }: { outcome: NonNullable<SwarmResultView['outcome']>; tasks: Task[] }) {
  return (
    <>
      <p>
        <strong>{outcome.message}</strong>
      </p>
      <ul>
        {outcome.tasks.map((task) => (
          <li key={task.id}>
            {titleOf(tasks.find(({ id }) => id === task.id)?.title ?? task.title)}: {task.next}
          </li>
        ))}
      </ul>
      {outcome.continueCall ? (
        <p>
          To go on with the rest, ask your agent: “Continue what is unfinished in this run.” What is finished is not
          paid for again. Files and a spending limit you gave have to be named again.
        </p>
      ) : null}
    </>
  );
}

function ReportDownload({ run }: { run: SwarmRunView }) {
  const { client, onSignedOut, session } = useConsole();
  const transfer = useRef<AbortController | null>(null);
  const [working, setWorking] = useState(false);
  const [failed, setFailed] = useState(false);
  useLayoutEffect(
    () => () => {
      transfer.current?.abort();
      transfer.current = null;
    },
    [client, session, run.runId],
  );
  const download = async () => {
    if (transfer.current) return;
    const controller = new AbortController();
    transfer.current = controller;
    setWorking(true);
    setFailed(false);
    try {
      const spec = await readReport(client, run, controller.signal);
      if (controller.signal.aborted) return;
      if (spec === 'signed_out') onSignedOut();
      else if (!spec) setFailed(true);
      else saveFile(JSON.stringify(spec, null, 2), 'application/json', 'swarm-report.json');
    } catch {
      if (!controller.signal.aborted) setFailed(true);
    } finally {
      if (transfer.current === controller) {
        transfer.current = null;
        setWorking(false);
      }
    }
  };
  return (
    <div class="swarm-controls">
      <p class="meta">Save counts of assignments, draft PRs and outputs for AK Render. Nothing is uploaded.</p>
      <button type="button" onClick={download} disabled={working}>
        {working ? 'Preparing report…' : 'Download report (JSON)'}
      </button>
      {failed ? <p role="alert">Report unavailable. Refresh the run and check your access.</p> : null}
    </div>
  );
}

function ResultOf({ result, run, tasks }: { result: SwarmResultView; run: SwarmRunView; tasks: Task[] }) {
  const several = result.assignments.length > 1;
  // With several tasks the Tasks tab has their state and reason, so what they wrote and their links are left.
  const shown = several
    ? result.assignments.filter(({ summary, effects }) => summary || effects.length > 0)
    : result.assignments;
  if (shown.length === 0) return <p class="empty-state">No task wrote a result.</p>;
  return (
    <ul class="swarm-list">
      {shown.map((agent) => {
        const { label, tone } = agentStatus(agent.state, run);
        const diffs = diffsIn(agent.summary ?? '');
        const title = titleOf(tasks.find((task) => task.id === agent.id)?.title ?? agent.title);
        return (
          <li key={agent.id} class="swarm-card">
            <div class="swarm-card-head">
              <strong>{title}</strong>
              {several ? null : <Status tone={tone}>{label}</Status>}
            </div>
            {agent.summary ? <p class="swarm-text">{proseOf(agent.summary)}</p> : null}
            {several || !agent.reason ? null : <p class="meta">{reasonLabel(agent.reason)}</p>}
            <EffectLines effects={agent.effects} repository={run.repository} />
            {diffs.map((diff, index) => (
              <DiffView key={index} label={`Code changes of ${title}`} diff={diff} />
            ))}
          </li>
        );
      })}
    </ul>
  );
}

type Command =
  | { action: 'pause' | 'resume' | 'cancel' | 'purge' }
  | { action: 'steer'; text: string; issue?: number; requestId: string }
  | { action: 'stop_issue'; issue: number }
  | { action: 'move_issue'; issue: number; before?: number }
  | { action: 'raise_cap'; capMicros: number }
  | { action: 'resolve_approval'; requestId: string; decision: 'approved' | 'denied' };

interface RunPageProps {
  id: string;
  files?: boolean;
}

function RunDetail({ id, files }: RunPageProps) {
  const { client, session } = useConsole();
  const now = useNow();
  const { feed, refresh } = useRunFeed(id);
  const { run, events } = feed;
  const controls = useResource(() => client.get('GET /swarm/controls'), []);
  const change = useChange<unknown>();
  const [done, setDone] = useState('');
  const [chosen, setChosen] = useState(files ? 'files' : 'chat');
  /** The task a link led to, shown once its tab is. */
  const [target, setTarget] = useState<string | null>(null);
  useLayoutEffect(() => {
    if (target === null) return;
    const card = document.getElementById(target);
    card?.focus();
    card?.scrollIntoView({ block: 'start' });
    setTarget(null);
  }, [target]);
  // A link to a task, from anywhere on the page, shows the tab its card is in. A card already shown
  // keeps the browser's own way there.
  useEffect(() => {
    const followTask = (event: MouseEvent) => {
      const to = (event.target as Element).closest('a')?.getAttribute('href');
      if (!to?.startsWith('#task-')) return;
      const card = decodeURIComponent(to.slice(1));
      if (!document.getElementById(card)?.closest('[hidden]')) return;
      event.preventDefault();
      setChosen('tasks');
      setTarget(card);
    };
    document.addEventListener('click', followTask);
    return () => document.removeEventListener('click', followTask);
  }, []);
  const gone = run !== null && isContentGone(run, now);
  const readable = run?.finished === true && !gone;
  const result = useResource(
    readable ? () => client.get('GET /swarm/runs/{runId}/result', { runId: id }) : null,
    [readable, id, run && contentStateOf(run, now)],
    60_000,
  );
  useEffect(() => {
    if (run?.runId === id && result.result?.ok && feed.connection === 'ended') {
      viewedResult(session, run, result.result.data, Date.now());
    }
  }, [session, id, run, result.result, feed.connection]);
  const send = async (label: string, success: string, body: Command) => {
    setDone(success);
    const answer = await change.run(label, () => client.post('POST /swarm/runs/{runId}/commands', { runId: id }, body));
    if (answer) refresh();
    return answer?.ok ? (answer.data as SwarmRunView) : null;
  };
  const stopApp = async (clientId: string) => {
    setDone(APP_STOPPED);
    await change.run(STOP_APP, () => client.post('POST /swarm/clients/{clientId}/revoke', { clientId }));
    controls.reload();
    refresh();
  };
  const steer = async (text: string, requestId: string, issue?: number) =>
    (await send(
      'Send new directions',
      'Sent. The agent reads it at its next step; the timeline shows if it could not be delivered.',
      { action: 'steer', text, requestId, ...(issue === undefined ? {} : { issue }) },
    )) !== null;
  const header = (title: string, extra?: ComponentChildren, actions?: ComponentChildren) => (
    <div class="panel-head">
      <div class="swarm-crumbs">
        <a href={href('/swarm')}>Sessions</a>
        <span aria-hidden="true">›</span>
        <h1>{title}</h1>
        {extra}
      </div>
      {actions}
    </div>
  );
  if (!run) {
    return (
      <>
        {header('Session')}
        <ConnectionLine feed={feed} now={now} onRetry={refresh} />
      </>
    );
  }
  const { label, tone } = runStatus(run);
  const title = runTitle(run, now);
  const tasks = tasksOf(run, result.last?.data);
  const several = tasks.length > 1;
  const needsMoney = needsBudget(run);
  const canRaise = run.spend.capMicros !== null && run.spend.capMicros < raiseBound(run);
  const appStopped = controls.last?.data.stoppedApps.some(({ clientId }) => clientId === run.clientId);
  const busy = change.busy !== null;
  const locked = feed.connection === 'lost';
  const changeNotice =
    change.last && !(change.last.label === DELETE_CONTENT && contentStateOf(run, now) === 'deleted') ? (
      <ChangeOutcome label={change.last.label} result={change.last.result} success={() => done} />
    ) : null;
  const filePanel = run.finished ? (
    <FilesPanel
      key={run.runId}
      run={run}
      result={result}
      now={now}
      busy={busy}
      locked={locked}
      onGone={refresh}
      onDelete={() =>
        send(DELETE_CONTENT, 'Deletion requested. The Files section shows when everything is gone.', {
          action: 'purge',
        })
      }
    />
  ) : null;
  const ending = run.finished || run.cancelRequested;
  const requests = requestsOf(run, events);
  const savedAt = lastCheckpointAt(events);
  const reason = reasonLabel(run.reason);
  const diffs = run.finished ? [] : latestDiffs(events);
  const agentsShown = !(several && !gone);
  const previewed =
    session.swarmPreview === true &&
    run.profile === 'coding' &&
    !gone &&
    !locked &&
    (previewedAgents(run).length > 0 || run.mayPreview === true);
  const tabs: Tab[] = [
    { id: 'chat', label: 'Chat' },
    { id: 'tasks', label: several ? 'Tasks' : 'Agents', note: several ? tasks.length : undefined },
    ...(previewed ? [{ id: 'preview', label: 'Preview', note: isPreviewOpen(run) ? 'open' : undefined }] : []),
    ...(diffs.length > 0 ? [{ id: 'changes', label: 'Changes', note: diffs.length }] : []),
    ...(run.finished ? [{ id: 'files', label: 'Files' }] : []),
    { id: 'timeline', label: 'Timeline' },
  ];
  const active = tabs.some(({ id }) => id === chosen) ? chosen : 'chat';

  return (
    <>
      {header(
        title,
        <Status tone={tone}>{label}</Status>,
        ending || locked ? null : (
          <div class="actions">
            {canResume(run) ? (
              <button
                type="button"
                class="primary"
                disabled={busy}
                onClick={() => send('Resume', 'Resumed.', { action: 'resume' })}
              >
                Resume
              </button>
            ) : (
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  send('Pause', 'Pausing. Work already under way finishes its step first.', { action: 'pause' })
                }
              >
                Pause
              </button>
            )}
            <ConfirmButton
              label="Stop this run"
              keepLabel="Keep it running"
              busy={busy}
              consequences={
                run.privacy === 'private'
                  ? 'Its agents stop and cannot continue. This run is private, so its results and files are deleted at once. What it cost stays on record.'
                  : 'Its agents stop and cannot continue. What they saved is kept.'
              }
              onConfirm={() => send('Stop this run', 'Stopping. Its agents are being told now.', { action: 'cancel' })}
            />
          </div>
        ),
      )}
      <div class="with-aside swarm-run">
        <div class="swarm-main">
          <ConnectionLine feed={feed} now={now} onRetry={refresh} />
          {changeNotice}
          {!locked && (requests.length > 0 || needsMoney) ? (
            <Panel title="What it needs from you" id="swarm-needs">
              {requests.map((request) => {
                const asking = several ? tasks.find(({ id }) => id === request.assignmentId) : undefined;
                const answers = { approved: 'Approve', denied: 'Decline' };
                return (
                  <div key={request.requestId} class="swarm-card">
                    {asking ? (
                      <h3>
                        <TaskLink task={asking} />
                      </h3>
                    ) : null}
                    <p class="swarm-text">{request.action}</p>
                    <p class="meta">
                      Asked <Ago value={request.at} now={now} />
                    </p>
                    <div class="actions">
                      {(['approved', 'denied'] as const).map((decision) => (
                        <button
                          key={decision}
                          type="button"
                          class={decision === 'approved' ? 'primary' : undefined}
                          disabled={busy}
                          aria-label={asking ? `${answers[decision]}: ${titleOf(asking.title)}` : undefined}
                          onClick={() =>
                            send(
                              answers[decision],
                              decision === 'approved'
                                ? 'Approved. The agent continues.'
                                : 'Declined. The agent will not do it.',
                              { action: 'resolve_approval', requestId: request.requestId, decision },
                            )
                          }
                        >
                          {answers[decision]}
                        </button>
                      ))}
                    </div>
                  </div>
                );
              })}
              {needsMoney && run.spend.capMicros !== null ? (
                <div class={several ? 'swarm-card' : undefined}>
                  {several
                    ? tasks
                        .filter(({ state }) => state === 'waiting_budget')
                        .map((task) => (
                          <h3 key={task.id}>
                            <TaskLink task={task} />
                          </h3>
                        ))
                    : null}
                  <p>
                    The next step could cost more than what is left of the limit.{' '}
                    {canRaise
                      ? 'Raise it to continue, or stop the run.'
                      : 'You cannot raise this limit. You can stop the run.'}
                  </p>
                  <RaiseCap
                    key={run.spend.capMicros}
                    capMicros={run.spend.capMicros}
                    maxMicros={raiseBound(run)}
                    busy={busy}
                    onRaise={(capMicros) =>
                      send('Raise the limit', `The limit is now ${formatMoney(capMicros)}.`, {
                        action: 'raise_cap',
                        capMicros,
                      })
                    }
                  />
                </div>
              ) : null}
            </Panel>
          ) : null}
          <TabList tabs={tabs} active={active} onSelect={setChosen} />
          <TabPane id="chat" active={active}>
            {run.finished ? (
              <Panel title="Result" id="swarm-result">
                {reason ? <p>{reason}</p> : null}
                {gone ? (
                  <p class="meta">
                    {contentStateOf(run, now) === 'deleted'
                      ? 'What the agents wrote was deleted.'
                      : 'What the agents wrote is being deleted.'}
                  </p>
                ) : null}
                {readable ? (
                  <Resource state={result} now={now} label="result">
                    {(data) => (
                      <>
                        {data.outcome ? <Outcome outcome={data.outcome} tasks={tasks} /> : null}
                        <ResultOf result={data} run={run} tasks={tasks} />
                        {data.spendSettled ? null : <p class="meta">{unsettledNote(data.spend)}</p>}
                        {!busy &&
                        feed.connection === 'ended' &&
                        run.runId === id &&
                        result.result?.ok &&
                        canReport(run, data, now) ? (
                          <ReportDownload key={id} run={run} />
                        ) : null}
                      </>
                    )}
                  </Resource>
                ) : null}
              </Panel>
            ) : null}
            {run.plan && !run.finished && !gone ? (
              <Panel title="Plan" id="swarm-plan">
                <Plan lines={run.plan} />
              </Panel>
            ) : null}
            {!locked && !gone && run.content.runtimeDeletion === null && (
              <SwarmChat
                key={id}
                run={run}
                tasks={tasks}
                now={now}
                busy={busy}
                events={feed.historyExpired ? [] : events}
                expired={feed.historyExpired === true}
                steer={steer}
                result={result.result?.ok ? result.result.data : undefined}
              />
            )}
          </TabPane>
          <TabPane id="tasks" active={active}>
            {hasGraph(tasks) && !gone ? (
              <Panel title="Task graph" id="swarm-graph">
                <TaskGraph key={run.runId} run={run} tasks={tasks} />
              </Panel>
            ) : null}
            {several && !gone ? (
              <Panel title="Tasks" id="swarm-tasks">
                <Tasks
                  run={run}
                  tasks={tasks}
                  events={events}
                  result={result}
                  now={now}
                  busy={busy}
                  onStop={
                    locked
                      ? null
                      : (what, issue) =>
                          send(`Stop ${what}`, 'Stopping it. The others go on.', { action: 'stop_issue', issue })
                  }
                  onSteer={locked ? null : (issue, text, requestId) => steer(text, requestId, issue)}
                  onMove={
                    locked
                      ? null
                      : async (task, before) => {
                          if (task.number === undefined) return null;
                          const what = nameOf(task, run);
                          const name = `${what[0]?.toUpperCase()}${what.slice(1)}`;
                          const after = await send(
                            `${before ? 'Move up' : 'Move to the end'} ${what}`,
                            `${name} ${before ? `now comes before ${nameOf(before, run)}` : 'is now last'}. Nothing was started by this.`,
                            { action: 'move_issue', issue: task.number, ...(before ? { before: before.number } : {}) },
                          );
                          return after?.lastSeq ?? null;
                        }
                  }
                />
              </Panel>
            ) : null}
            {agentsShown ? (
              <Panel title="Agents" id="swarm-agents">
                {gone ? (
                  <p class="meta">What the agents did is no longer available.</p>
                ) : (
                  <>
                    <p class="meta">{progressLabel(run.assignments)}</p>
                    <Agents run={run} events={events} result={result} now={now} />
                  </>
                )}
              </Panel>
            ) : null}
          </TabPane>
          {previewed ? (
            <TabPane id="preview" active={active}>
              <PreviewPanel run={run} onChanged={refresh} />
            </TabPane>
          ) : null}
          {diffs.length > 0 ? (
            <TabPane id="changes" active={active}>
              {diffs.length > 0 ? (
                <Panel title="Code changes so far" id="swarm-diff">
                  {(several ? diffs : diffs.slice(-1)).map(([id, diff]) => {
                    const title = several && titleOf(tasks.find((task) => task.id === id)?.title ?? '');
                    return (
                      <Fragment key={id}>
                        {title ? <h3>{title}</h3> : null}
                        <DiffView label={title ? `Code changes so far: ${title}` : 'Code changes so far'} diff={diff} />
                      </Fragment>
                    );
                  })}
                </Panel>
              ) : null}
            </TabPane>
          ) : null}
          {filePanel ? (
            <TabPane id="files" active={active}>
              {filePanel}
            </TabPane>
          ) : null}
          <TabPane id="timeline" active={active}>
            {session.swarmLiveOutput && run.profile === 'coding' && !gone && !locked ? (
              <LiveOutputPanel run={run} />
            ) : null}
            <Panel title="Timeline" id="swarm-timeline">
              {feed.historyExpired && !gone ? (
                <p class="empty-state">The activity log has expired. You can still review the run summary.</p>
              ) : (
                <Timeline
                  events={events}
                  tasks={tasks}
                  now={now}
                  deleted={gone || run.content.runtimeDeletion !== null}
                />
              )}
            </Panel>
          </TabPane>
        </div>
        <aside class="aside swarm-aside" aria-label="Session details">
          {several && !gone ? <TaskSummary run={run} tasks={tasks} /> : null}
          <Panel title="Budget" id="swarm-budget">
            <Budget spend={spendNow(run, result.last?.data)} profile={run.profile} counts={run.counts} />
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
            {!ending && !locked && !needsMoney && canRaise && run.spend.capMicros !== null ? (
              <details class="swarm-more">
                <summary>Raise the limit</summary>
                <RaiseCap
                  key={run.spend.capMicros}
                  capMicros={run.spend.capMicros}
                  maxMicros={raiseBound(run)}
                  busy={busy}
                  onRaise={(capMicros) =>
                    send('Raise the limit', `The limit is now ${formatMoney(capMicros)}.`, {
                      action: 'raise_cap',
                      capMicros,
                    })
                  }
                />
              </details>
            ) : null}
          </Panel>
          <Panel title="About this run" id="swarm-about">
            {gone || title === run.goal.trim() ? null : <p class="swarm-text">{run.goal}</p>}
            <KeyValues
              items={[
                [
                  'Repository',
                  run.repository ? (
                    <a href={`https://github.com/${run.repository}`} target="_blank" rel="noopener noreferrer">
                      {run.repository}
                    </a>
                  ) : (
                    'None'
                  ),
                ],
                ['Started', <Ago key="started" value={run.createdAt} now={now} />],
                ...(run.finished
                  ? []
                  : [
                      [
                        'Time left',
                        run.deadlineAt > now ? limitLabel(run.deadlineAt - now) : 'None: it is about to stop',
                      ] as [string, string],
                      ['Files', 'Listed here once the run is over'] as [string, string],
                    ]),
                [
                  'Last saved progress',
                  savedAt === null ? 'Nothing saved yet' : <Ago key="saved" value={savedAt} now={now} />,
                ],
                ['Asked by', appStopped ? `${run.clientId} (stopped: it cannot start runs)` : run.clientId],
              ]}
            />
            {appStopped || locked ? null : (
              <div class="actions swarm-controls">
                <StopApp busy={busy} onConfirm={() => stopApp(run.clientId)} />
              </div>
            )}
          </Panel>
        </aside>
      </div>
    </>
  );
}

export function SwarmRunPage(props: RunPageProps) {
  const { session } = useConsole();
  if (holds(session.scopes, MANAGE_SWARM)) return <RunDetail {...props} />;
  return (
    <>
      <div class="panel-head">
        <h1>Session</h1>
      </div>
      <Locked scope={MANAGE_SWARM} what="Swarm" />
    </>
  );
}
