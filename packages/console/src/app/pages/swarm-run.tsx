import type { SwarmResultView, SwarmRunView } from '@agentkit-mcp/core/console-api';
import { useState } from 'preact/hooks';
import { ChangeOutcome, KeyValues, Locked, Panel, Resource, Status, useNow } from '../components.js';
import { holds } from '../format.js';
import { href } from '../router.js';
import { useChange, useConsole, useResource } from '../state.js';
import {
  agentStatus,
  canResume,
  contentStateOf,
  describeEvent,
  diffsIn,
  effectLink,
  formatMoney,
  isContentGone,
  lastActivity,
  lastCheckpointAt,
  limitLabel,
  neededFrom,
  openRequests,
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
import { FilesPanel } from './swarm-files.js';
import {
  Ago,
  APP_STOPPED,
  Budget,
  ConfirmButton,
  DiffView,
  MANAGE_SWARM,
  OutputView,
  RaiseCap,
  STOP_APP,
  StopApp,
} from './swarm-parts.js';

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
          {checkedAt === null ? 'Nothing was read yet.' : 'This is the last known state; the run may be further along.'}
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

function Agents({ run, events, now }: { run: SwarmRunView; events: SwarmEvent[]; now: number }) {
  if (run.assignments.length === 0) return <p class="empty-state">No agent has started yet.</p>;
  return (
    <ul class="swarm-list">
      {run.assignments.map((agent) => {
        const { label, tone } = agentStatus(agent.state);
        const activity = lastActivity(events, agent.id);
        const output = events
          .filter((event) => event.assignmentId === agent.id && event.text !== null)
          .map((event) => event.text)
          .join('\n');
        return (
          <li key={agent.id} class="swarm-card">
            <div class="swarm-card-head">
              <strong>{titleOf(agent.title)}</strong>
              <Status tone={tone}>{label}</Status>
            </div>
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
          </li>
        );
      })}
    </ul>
  );
}

function Timeline({ events, now, deleted }: { events: SwarmEvent[]; now: number; deleted: boolean }) {
  const [shown, setShown] = useState(TIMELINE_ROWS);
  if (events.length === 0) {
    return <p class="empty-state">{deleted ? 'The activity log of this run was deleted.' : 'No activity yet.'}</p>;
  }
  const steps = timelineRows(events);
  const rows = steps.slice(-shown).reverse();
  return (
    <>
      <ol class="swarm-timeline">
        {rows.map((event) => {
          const { title, detail, tone } = describeEvent(event);
          return (
            <li key={event.seq} data-seq={event.seq} class={`swarm-event tone-${tone}`}>
              <span class="swarm-text">{title}</span>
              {detail ? <span class="meta">{detail}</span> : null}
              <span class="meta">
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

function ResultOf({ result, repository }: { result: SwarmResultView; repository: string | null }) {
  return (
    <ul class="swarm-list">
      {result.assignments.map((agent) => {
        const { label, tone } = agentStatus(agent.state);
        const diffs = diffsIn(agent.summary ?? '');
        return (
          <li key={agent.id} class="swarm-card">
            <div class="swarm-card-head">
              <strong>{titleOf(agent.title)}</strong>
              <Status tone={tone}>{label}</Status>
            </div>
            {agent.summary ? <p class="swarm-text">{proseOf(agent.summary)}</p> : null}
            {agent.reason ? <p class="meta">{reasonLabel(agent.reason)}</p> : null}
            {agent.effects.map((effect) => {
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
            {diffs.map((diff, index) => (
              <DiffView key={index} label={`Code changes of ${titleOf(agent.title)}`} diff={diff} />
            ))}
          </li>
        );
      })}
    </ul>
  );
}

type Command =
  | { action: 'pause' | 'resume' | 'cancel' | 'purge' }
  | { action: 'raise_cap'; capMicros: number }
  | { action: 'resolve_approval'; requestId: string; decision: 'approved' | 'denied' };

function RunDetail({ id }: { id: string }) {
  const { client } = useConsole();
  const now = useNow();
  const { feed, refresh } = useRunFeed(id);
  const { run, events } = feed;
  const controls = useResource(() => client.get('GET /swarm/controls'), []);
  const change = useChange<unknown>();
  const [done, setDone] = useState('');
  const gone = run !== null && isContentGone(run, now);
  const readable = run?.finished === true && !gone;
  const result = useResource(
    readable ? () => client.get('GET /swarm/runs/{runId}/result', { runId: id }) : null,
    [readable, id, run && contentStateOf(run, now)],
    60_000,
  );
  const send = async (label: string, success: string, body: Command) => {
    setDone(success);
    const answer = await change.run(label, () => client.post('POST /swarm/runs/{runId}/commands', { runId: id }, body));
    if (answer) refresh();
  };
  const stopApp = async (clientId: string) => {
    setDone(APP_STOPPED);
    await change.run(STOP_APP, () => client.post('POST /swarm/clients/{clientId}/revoke', { clientId }));
    controls.reload();
    refresh();
  };
  const back = (
    <p>
      <a href={href('/swarm')}>All runs</a>
    </p>
  );
  if (!run) {
    return (
      <>
        {back}
        <h1>Swarm run</h1>
        <ConnectionLine feed={feed} now={now} onRetry={refresh} />
      </>
    );
  }
  const { label, tone } = runStatus(run);
  const title = runTitle(run, now);
  const need = neededFrom(run);
  const appStopped = controls.last?.data.stoppedApps.some(({ clientId }) => clientId === run.clientId);
  const busy = change.busy !== null;
  const locked = feed.connection === 'lost';
  const ending = run.finished || run.cancelRequested;
  const requests = ending ? [] : openRequests(events);
  const savedAt = lastCheckpointAt(events);
  const reason = reasonLabel(run.reason);
  const diffs = run.finished ? [] : events.flatMap((event) => diffsIn(event.text ?? ''));

  return (
    <>
      {back}
      <div class="panel-head">
        <h1>{title}</h1>
        <Status tone={tone}>{label}</Status>
      </div>
      <ConnectionLine feed={feed} now={now} onRetry={refresh} />
      {change.last && !(change.last.label === DELETE_CONTENT && contentStateOf(run, now) === 'deleted') ? (
        <ChangeOutcome label={change.last.label} result={change.last.result} success={() => done} />
      ) : null}
      {!locked && (requests.length > 0 || need === 'budget') ? (
        <Panel title="What it needs from you" id="swarm-needs">
          {requests.map((request) => (
            <div key={request.requestId} class="swarm-card">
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
                    onClick={() =>
                      send(
                        decision === 'approved' ? 'Approve' : 'Decline',
                        decision === 'approved'
                          ? 'Approved. The agent continues.'
                          : 'Declined. The agent will not do it.',
                        { action: 'resolve_approval', requestId: request.requestId, decision },
                      )
                    }
                  >
                    {decision === 'approved' ? 'Approve' : 'Decline'}
                  </button>
                ))}
              </div>
            </div>
          ))}
          {need === 'budget' && run.spend.capMicros !== null ? (
            <>
              <p>
                The next step could cost more than what is left of the limit. Raise it to continue, or stop the run.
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
            </>
          ) : null}
        </Panel>
      ) : null}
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
                  <ResultOf result={data} repository={run.repository} />
                  {data.spendSettled ? null : <p class="meta">{unsettledNote(data.spend)}</p>}
                </>
              )}
            </Resource>
          ) : null}
        </Panel>
      ) : null}
      {run.finished ? (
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
      ) : null}
      <div class="grid">
        <Panel title="Agents" id="swarm-agents">
          {gone ? (
            <p class="meta">What the agents did is no longer available.</p>
          ) : (
            <>
              <p class="meta">{progressLabel(run.assignments)}</p>
              <Agents run={run} events={events} now={now} />
            </>
          )}
        </Panel>
        <Panel title="Budget" id="swarm-budget">
          <Budget spend={spendNow(run, result.last?.data)} />
          {!ending && !locked && need !== 'budget' && run.spend.capMicros !== null ? (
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
      </div>
      {diffs.length > 0 ? (
        <Panel title="Code changes so far" id="swarm-diff">
          <DiffView label="Code changes so far" diff={diffs.at(-1) ?? ''} />
        </Panel>
      ) : null}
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
        {ending || locked ? null : (
          <div class="actions swarm-controls">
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
        )}
        {appStopped || locked ? null : (
          <div class="actions swarm-controls">
            <StopApp busy={busy} onConfirm={() => stopApp(run.clientId)} />
          </div>
        )}
      </Panel>
      <Panel title="Timeline" id="swarm-timeline">
        <Timeline events={events} now={now} deleted={gone || run.content.runtimeDeletion !== null} />
      </Panel>
    </>
  );
}

export function SwarmRunPage({ id }: { id: string }) {
  const { session } = useConsole();
  if (holds(session.scopes, MANAGE_SWARM)) return <RunDetail id={id} />;
  return (
    <>
      <h1>Swarm run</h1>
      <Locked scope={MANAGE_SWARM} what="Swarm" />
    </>
  );
}
