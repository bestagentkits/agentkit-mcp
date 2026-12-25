import type { SwarmApprovalView, SwarmRunView } from '@agentkit-mcp/core/console-api';
import { useEffect, useState } from 'preact/hooks';
import {
  ChangeOutcome,
  FailureNotice,
  KeyValues,
  Locked,
  Panel,
  RefreshButton,
  Resource,
  Status,
  useNow,
} from '../components.js';
import { holds } from '../format.js';
import { href, segment } from '../router.js';
import { useChange, useConsole, useResource } from '../state.js';
import {
  abilitiesLabel,
  canStopAll,
  countLimits,
  groupRuns,
  isContentGone,
  limitAmount,
  limitCovers,
  limitLabel,
  modelLabel,
  privacyLabel,
  progressLabel,
  runStatus,
  runTitle,
  spendLabel,
  splitRequests,
  stoppingLabel,
  titleOf,
} from '../swarm.js';
import { RUNS_PAGE, readRuns } from '../swarm-feed.js';
import { isPreviewOpen } from '../swarm-preview.js';
import { GitHubPanel } from './swarm-github.js';
import { Ago, APP_STOPPED, ConfirmButton, MANAGE_SWARM, Plan, STOP_APP, StopApp } from './swarm-parts.js';
import { SpendingPanel } from './swarm-spending.js';

const REFRESH_MS = 30_000;

function RunCard({ run, now }: { run: SwarmRunView; now: number }) {
  const { label, tone } = runStatus(run);
  const { session } = useConsole();
  return (
    <li class="swarm-card">
      <div class="swarm-card-head">
        <a href={href(`/swarm/${segment(run.runId)}`)}>{runTitle(run, now)}</a>
        <Status tone={tone}>{label}</Status>
        {session.swarmPreview && isPreviewOpen(run) ? <Status tone="ok">Preview open</Status> : null}
      </div>
      <p class="meta">
        {run.repository ? `${run.repository} · ` : ''}
        {isContentGone(run, now) ? 'Saved content no longer available' : progressLabel(run.assignments)}
      </p>
      <p class="meta">{spendLabel(run.spend)}</p>
      <p class="meta">
        Updated <Ago value={run.updatedAt} now={now} />
        {run.stale ? ' · last known state, the service that runs it is not answering' : ''}
      </p>
    </li>
  );
}

function RunSection({ title, runs, now }: { title: string; runs: SwarmRunView[]; now: number }) {
  if (runs.length === 0) return null;
  return (
    <Panel title={title}>
      <ul class="swarm-list">
        {runs.map((run) => (
          <RunCard key={run.runId} run={run} now={now} />
        ))}
      </ul>
    </Panel>
  );
}

/** Exactly what a yes allows, and nothing the person has to look up. */
function StartRequest({
  approval,
  now,
  busy,
  onDecide,
  onStopApp,
}: {
  approval: SwarmApprovalView;
  now: number;
  busy: boolean;
  onDecide: (decision: 'approved' | 'denied') => void;
  onStopApp: () => void;
}) {
  const { terms } = approval;
  const { repository } = terms;
  return (
    <li class="swarm-card">
      <h3>{titleOf(terms.goal)}</h3>
      {titleOf(terms.goal) === terms.goal ? null : <p class="swarm-text">{terms.goal}</p>}
      {approval.plan ? <Plan lines={approval.plan} /> : null}
      <KeyValues
        items={[
          [
            'Repository',
            repository ? `${repository.repository}, from ${repository.baseBranch}` : 'None: it only researches',
          ],
          ...(repository && !terms.tasks
            ? [['Issue', repository.issue === null ? 'None' : `#${repository.issue}`] as [string, string]]
            : []),
          [
            'Limit',
            `${limitAmount(terms.capMicros)}${approval.simulated ? ' (test prices, AgentKit charges nothing)' : ''}`,
          ],
          ...countLimits(terms),
          ['Time limit', limitLabel(terms.maxDurationMs)],
          ['Privacy', privacyLabel(terms.privacy)],
          ['It may', abilitiesLabel(terms.capabilities)],
          ['Model', modelLabel(terms.model)],
          ['Asked by', approval.clientId],
        ]}
      />
      {terms.tasks?.map(({ id, title, instructions }) =>
        instructions ? (
          <details key={id} class="swarm-more">
            <summary>What the agent gets: {titleOf(title)}</summary>
            <p class="swarm-text">{instructions}</p>
          </details>
        ) : null,
      )}
      {terms.instructions && terms.instructions !== terms.goal && !terms.tasks ? (
        <details class="swarm-more">
          <summary>Full instructions</summary>
          <p class="swarm-text">{terms.instructions}</p>
        </details>
      ) : null}
      {repository && terms.capabilities.includes('repo.publish_draft') ? (
        <p class="meta">
          {terms.tasks
            ? 'Each draft pull request has the title of its issue, links to it and shows its change'
            : repository.issue === null
              ? 'The draft pull request shows the change, the start of the goal'
              : 'The draft pull request has the title of the issue, links to it and shows the change'}{' '}
          and the agent’s summary, checks, open points and cost to everyone who can read {repository.repository}.
          {terms.capabilities.includes('repo.update_draft')
            ? ' When its checks fail, the agent may push further commits to that draft, within the same limit. Nothing is merged or marked ready.'
            : ''}
        </p>
      ) : null}
      <p class="meta">{limitCovers(terms.capabilities.includes('sandbox.exec'))}</p>
      <p class="meta">
        Asked <Ago value={approval.createdAt} now={now} />. The request ends{' '}
        {approval.expiresAt > now ? `in ${limitLabel(approval.expiresAt - now)}` : 'now; ask your agent to try again'}.
      </p>
      <div class="actions">
        <button type="button" class="primary" disabled={busy} onClick={() => onDecide('approved')}>
          Approve
        </button>
        <button type="button" disabled={busy} onClick={() => onDecide('denied')}>
          Decline
        </button>
        <StopApp busy={busy} onConfirm={onStopApp} />
      </div>
    </li>
  );
}

/** Allowed but not started: money it may still spend, so it stays in sight until an agent uses it. */
function ApprovedRequest({ approval, now }: { approval: SwarmApprovalView; now: number }) {
  const { terms } = approval;
  return (
    <li class="swarm-card">
      <h3>{titleOf(terms.goal)}</h3>
      <p class="meta">
        {terms.repository ? `${terms.repository.repository} · ` : ''}
        Limit {limitAmount(terms.capMicros)}
        {countLimits(terms).map(([name, amount]) => ` · ${name}: ${amount}`)}
        {approval.simulated ? ' (test prices, AgentKit charges nothing)' : ''}
      </p>
      <p class="meta">
        Asked by {approval.clientId}.{' '}
        {approval.expiresAt > now
          ? `Your approval ends in ${limitLabel(approval.expiresAt - now)} if it is not used.`
          : 'Your approval ended unused.'}
      </p>
    </li>
  );
}

function EmptyState() {
  return (
    <div class="empty-state">
      <p>
        <strong>No runs yet.</strong>
      </p>
      <p>Runs start from chat. In an AI app connected to this gateway, say for example:</p>
      <p>“Use Swarm to research three alternatives to our billing provider and summarize them.”</p>
      <p>The run starts and appears here. You can set a limit for what runs may cost under Spending.</p>
    </div>
  );
}

function SwarmHome({ back }: { back: URLSearchParams | undefined }) {
  const { client, session } = useConsole();
  const now = useNow();
  const [pages, setPages] = useState(1);
  const runs = useResource(() => readRuns(client, pages), [], REFRESH_MS);
  // Read again rather than anew, so the runs already on the page stay while older ones load.
  useEffect(() => {
    if (pages > 1) runs.reload();
  }, [pages]);
  const approvals = useResource(() => client.get('GET /swarm/approvals', {}, { limit: RUNS_PAGE }), [], REFRESH_MS);
  const controls = useResource(() => client.get('GET /swarm/controls'), [], REFRESH_MS);
  const limits = useResource(() => client.get('GET /swarm/limits'), [], REFRESH_MS);
  const change = useChange<string>();
  const busy = change.busy !== null;
  const reload = () => {
    runs.reload();
    approvals.reload();
    controls.reload();
    limits.reload();
  };
  /** Send one change; the answer becomes the sentence shown, and the page reads itself again. */
  const act = async (label: string, send: Parameters<typeof change.run>[1]) => {
    if (await change.run(label, send)) reload();
  };
  const decide = (approval: SwarmApprovalView, decision: 'approved' | 'denied') =>
    act(decision === 'approved' ? 'Approve' : 'Decline', async () => {
      const answer = await client.post(
        'POST /swarm/approvals/{approvalId}/decision',
        { approvalId: approval.approvalId },
        { decision },
      );
      const said =
        decision === 'approved'
          ? 'Approved. Tell your agent to go ahead; the run appears here once it starts.'
          : 'Declined. This request starts nothing. Your agent is told when it asks again.';
      return answer.ok ? { ...answer, data: said } : answer;
    });
  const stopAll = () =>
    act('Stop everything', async () => {
      const answer = await client.post('POST /swarm/controls/stop');
      return answer.ok ? { ...answer, data: stoppingLabel(answer.data.runs) } : answer;
    });
  const lift = () =>
    act('Allow new runs', async () => {
      const answer = await client.post('POST /swarm/controls/resume');
      return answer.ok
        ? { ...answer, data: 'Agents can start new runs again without asking you. Stopped runs stay stopped.' }
        : answer;
    });
  const stopApp = (clientId: string) =>
    act(STOP_APP, async () => {
      const answer = await client.post('POST /swarm/clients/{clientId}/revoke', { clientId });
      return answer.ok ? { ...answer, data: APP_STOPPED } : answer;
    });
  const allowApp = (clientId: string) =>
    act('Allow again', async () => {
      const answer = await client.post('POST /swarm/clients/{clientId}/allow', { clientId });
      return answer.ok
        ? { ...answer, data: 'This app can start runs again. The runs you stopped stay stopped.' }
        : answer;
    });
  // Only the latest answer says that Swarm is stopped: an older one may be out of date, and must not hide the stop button.
  const known = controls.result?.ok ? controls.result.data : undefined;
  const stoppedAt = known?.stoppedAt ?? null;
  const stoppedApps = controls.last?.data.stoppedApps ?? [];
  const requests = approvals.last?.data.approvals ?? [];
  const { waiting, approved } = splitRequests(requests);

  return (
    <>
      <div class="panel-head">
        <h1>Swarm</h1>
        <RefreshButton
          onClick={reload}
          busy={runs.loading || approvals.loading || controls.loading || limits.loading}
        />
      </div>
      {change.last ? (
        <ChangeOutcome label={change.last.label} result={change.last.result} success={(said) => said} />
      ) : null}
      {stoppedAt !== null ? (
        <div class="notice notice-warn" role="status">
          <strong>Swarm is stopped: no new run can start.</strong>
          <div>
            You stopped Swarm <Ago value={stoppedAt} now={now} />. Runs that were going are told to stop; each one below
            says when it has.
          </div>
          <button type="button" class="primary" disabled={busy} onClick={lift}>
            Allow new runs again
          </button>
        </div>
      ) : null}
      {waiting.length > 0 ? (
        <Panel
          title={waiting.length === 1 ? 'Waiting for your approval' : `Waiting for your approval (${waiting.length})`}
        >
          <p>
            Your agents ask only when a run would pass a limit you set, or when little of today’s limit is left. An
            approval counts for this one run and does not change your limits.
          </p>
          <ul class="swarm-list">
            {waiting.map((approval) => (
              <StartRequest
                key={approval.approvalId}
                approval={approval}
                now={now}
                busy={busy}
                onDecide={(decision) => decide(approval, decision)}
                onStopApp={() => stopApp(approval.clientId)}
              />
            ))}
          </ul>
        </Panel>
      ) : null}
      {approved.length > 0 ? (
        <Panel title="Approved, waiting for your agent to start">
          <ul class="swarm-list">
            {approved.map((approval) => (
              <ApprovedRequest key={approval.approvalId} approval={approval} now={now} />
            ))}
          </ul>
        </Panel>
      ) : null}
      {approvals.result && !approvals.result.ok ? (
        <Resource state={approvals} now={now} label="requests to start">
          {() => null}
        </Resource>
      ) : null}
      <Resource state={runs} now={now} label="runs">
        {(data) => {
          const groups = groupRuns(data.runs);
          if (data.runs.length === 0) return requests.length > 0 ? null : <EmptyState />;
          return (
            <>
              <RunSection title="Needs you" runs={groups.needsYou} now={now} />
              <RunSection title="Active" runs={groups.active} now={now} />
              <RunSection title="Finished" runs={groups.finished} now={now} />
              {data.more ? (
                <p>
                  <button type="button" disabled={runs.loading} onClick={() => setPages(pages + 1)}>
                    {runs.loading ? 'Loading…' : 'Show older runs'}
                  </button>
                </p>
              ) : null}
            </>
          );
        }}
      </Resource>
      <SpendingPanel limits={limits} now={now} onChanged={reload} />
      {stoppedApps.length > 0 ? (
        <Panel title="Stopped apps">
          <p>These apps cannot start runs until you allow them again.</p>
          <ul class="swarm-list">
            {stoppedApps.map((app) => (
              <li key={app.clientId} class="swarm-card">
                <p>{app.clientId}</p>
                <p class="meta">
                  Stopped <Ago value={app.stoppedAt} now={now} />
                </p>
                <button
                  type="button"
                  disabled={busy}
                  aria-label={`Allow again: ${app.clientId}`}
                  onClick={() => allowApp(app.clientId)}
                >
                  Allow again
                </button>
              </li>
            ))}
          </ul>
        </Panel>
      ) : null}
      {session.swarmGitHub ? <GitHubPanel back={back} now={now} /> : null}
      {session.swarmGitHubTriggers ? (
        <Panel title="Work from GitHub">
          <p>
            Let a label or a comment on an issue start work, within limits you set.{' '}
            <a href={href('/swarm/triggers')}>Manage rules for GitHub issues</a>
          </p>
        </Panel>
      ) : null}
      {controls.result && !controls.result.ok ? (
        <>
          <p>
            The console could not check whether Swarm is stopped.
            {controls.last?.data.stoppedAt ? (
              <>
                {' '}
                It was stopped when last checked, <Ago value={controls.last.receivedAt} now={now} />.
              </>
            ) : null}{' '}
            You can still stop everything.
          </p>
          <FailureNotice failure={controls.result} onRetry={controls.reload} />
        </>
      ) : null}
      {canStopAll(known) ? (
        <ConfirmButton
          label="Stop everything"
          keepLabel="Keep going"
          busy={busy}
          consequences="Every run stops, including ones waiting for you, approvals no agent used yet are taken back, and no new run can start until you allow it. Finished work is kept. Stopped runs cannot continue."
          onConfirm={stopAll}
        />
      ) : null}
    </>
  );
}

/** `back` is set on the page that connects GitHub, with what GitHub added to its address, if anything. */
export function SwarmPage({ back }: { back?: URLSearchParams }) {
  const { session } = useConsole();
  if (holds(session.scopes, MANAGE_SWARM)) return <SwarmHome back={back} />;
  return (
    <>
      <h1>Swarm</h1>
      <Locked scope={MANAGE_SWARM} what="Swarm" />
    </>
  );
}
