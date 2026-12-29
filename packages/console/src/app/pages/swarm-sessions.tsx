import type { SwarmApprovalView } from '@agentkit-mcp/core/console-api';
import type { ComponentChildren } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { ChangeOutcome, FailureNotice, RefreshButton, Resource, useNow } from '../components.js';
import { Icon } from '../icons.js';
import { href } from '../router.js';
import { useShellData } from '../shell/data.js';
import { useChange, useConsole, useResource } from '../state.js';
import { canStopAll, isContentGone, runStatus, runTitle, splitRequests, stoppingLabel } from '../swarm.js';
import { readRuns } from '../swarm-feed.js';
import { type InboxItem, runInbox } from '../swarm-inbox.js';
import { Ago, APP_STOPPED, ConfirmButton, STOP_APP } from './swarm-parts.js';
import { ApprovedRequest, StartRequest } from './swarm-requests.js';
import { RunRow } from './swarm-run-row.js';

const REFRESH_MS = 30_000;
const EXAMPLE = 'Use Swarm to research three alternatives to our billing provider and summarize them.';

function Group({ title, count, children }: { title: string; count: number; children: ComponentChildren }) {
  return (
    <section class="swarm-group">
      <div class="swarm-group-head">
        <h2>{title}</h2>
        <span class="swarm-count">{count}</span>
      </div>
      {children}
    </section>
  );
}

function RunGroup({ title, runs, now }: { title: string; runs: InboxItem[]; now: number }) {
  if (runs.length === 0) return null;
  return (
    <Group title={title} count={runs.length}>
      <ul class="swarm-list swarm-rows">
        {runs.map((item) => (
          <RunRow key={item.run.runId} item={item} now={now} />
        ))}
      </ul>
    </Group>
  );
}

function EmptyState() {
  const [copied, setCopied] = useState('');
  return (
    <div class="empty-hero">
      <span class="row-icon accent" aria-hidden="true">
        <Icon name="swarm" />
      </span>
      <h2>No runs yet</h2>
      <p>Runs start from chat. In an AI app connected to this gateway, say for example:</p>
      <div class="swarm-example">
        <p>“{EXAMPLE}”</p>
        <button
          type="button"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(EXAMPLE);
              setCopied('Copied.');
            } catch {
              setCopied('Select the sentence and copy it.');
            }
          }}
        >
          Copy example
        </button>
        <span role="status" class="meta">
          {copied}
        </span>
      </div>
      <p>Open a session to follow progress, review changes and send directions.</p>
      <div class="actions">
        <a class="button-primary" href={href('/swarm', { view: 'providers' })}>
          Choose a model
        </a>
        <a class="button" href={href('/swarm/github')}>
          Connect a repository
        </a>
      </div>
    </div>
  );
}

/** Every run of the person, the ones that need them first. */
export function SessionsPage() {
  const { client, session } = useConsole();
  const shell = useShellData();
  const now = useNow();
  const [search, setSearch] = useState('');
  const [onlyUpdates, setOnlyUpdates] = useState(false);
  const [pages, setPages] = useState(1);
  // The shell already reads the newest page; only older pages are read here.
  const older = useResource(pages > 1 ? () => readRuns(client, pages) : null, [pages > 1], REFRESH_MS);
  useEffect(() => {
    if (pages > 2) older.reload();
  }, [pages]);
  const runs = pages > 1 && older.result ? older : shell.runs;
  const approvals = shell.swarmApprovals;
  const controls = useResource(() => client.get('GET /swarm/controls'), [], REFRESH_MS);
  const change = useChange<string>();
  const busy = change.busy !== null;
  const refreshShared = () => {
    shell.runs.reload();
    shell.swarmApprovals.reload();
    shell.limits.reload();
  };
  const reload = () => {
    refreshShared();
    if (pages > 1) older.reload();
    controls.reload();
  };
  // This page is the list itself, so it reads more often than the shell does, and at once on arrival.
  useEffect(() => {
    if (shell.runs.result) refreshShared();
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') refreshShared();
    }, REFRESH_MS);
    return () => window.clearInterval(timer);
  }, []);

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
        <h1>Sessions</h1>
        <RefreshButton onClick={reload} busy={runs.loading || approvals.loading || controls.loading} />
        {session.swarmGitHubTriggers ? (
          <a class="button" href={href('/swarm/triggers')}>
            GitHub rules
          </a>
        ) : null}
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
        <Group title="Waiting for your approval" count={waiting.length}>
          <p class="swarm-group-note">
            Your agents ask only when a run would pass a limit you set, or when little of today’s limit is left. An
            approval counts for this one run and does not change your limits.
          </p>
          <ul class="swarm-list swarm-rows">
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
        </Group>
      ) : null}
      {approved.length > 0 ? (
        <Group title="Approved, waiting for your agent to start" count={approved.length}>
          <ul class="swarm-list swarm-rows">
            {approved.map((approval) => (
              <ApprovedRequest key={approval.approvalId} approval={approval} now={now} />
            ))}
          </ul>
        </Group>
      ) : null}
      {approvals.result && !approvals.result.ok ? (
        <Resource state={approvals} now={now} label="requests to start">
          {() => null}
        </Resource>
      ) : null}
      {/* The inbox must never fall back to an older list after its owner loses access. */}
      <Resource state={{ ...runs, last: undefined }} now={now} label="runs">
        {(data) => {
          if (data.runs.length === 0 && !data.more) return requests.length > 0 ? null : <EmptyState />;
          const term = search.trim().toLowerCase();
          const matching = data.runs.filter(
            (run) =>
              !term ||
              [runTitle(run, now), isContentGone(run, now) ? '' : run.repository, runStatus(run).label].some((t) =>
                t?.toLowerCase().includes(term),
              ),
          );
          const { needsYou, blocked, active, finished, history } = runInbox(session, matching, now);
          const updates = needsYou.length + blocked.length + finished.length;
          const plus = data.more ? '+' : '';
          return (
            <section class="swarm-inbox" aria-label="Run inbox">
              <div class="swarm-toolbar">
                <fieldset class="pills">
                  <legend class="visually-hidden">Which sessions to show</legend>
                  <button type="button" aria-pressed={!onlyUpdates} onClick={() => setOnlyUpdates(false)}>
                    All sessions{' '}
                    <span>
                      {matching.length}
                      {plus}
                    </span>
                  </button>
                  <button type="button" aria-pressed={onlyUpdates} onClick={() => setOnlyUpdates(true)}>
                    Updates only <span>{updates}</span>
                  </button>
                </fieldset>
                <p role="status" class="meta">
                  {updates === 0
                    ? 'No pending updates'
                    : `Decisions ${needsYou.length} · Problems ${blocked.length} · Outcomes ${finished.length}`}
                  {data.more ? ` across ${data.runs.length} loaded runs` : ''}
                </p>
                <input
                  type="search"
                  aria-label="Search sessions"
                  placeholder="Find a goal, repository or status"
                  value={search}
                  onInput={(e) => setSearch(e.currentTarget.value)}
                />
              </div>
              {matching.length === 0 ? <p class="empty-state">No matching sessions in this list.</p> : null}
              <RunGroup title="Needs you" runs={needsYou} now={now} />
              <RunGroup title="Problems to review" runs={blocked} now={now} />
              {!onlyUpdates ? <RunGroup title="Active" runs={active} now={now} /> : null}
              <RunGroup title="Finished" runs={onlyUpdates ? finished : [...finished, ...history]} now={now} />
              {data.runs.some((run) => run.spend.simulated) ? (
                <p class="swarm-group-note">Costs are test prices. AgentKit charges nothing.</p>
              ) : null}
              {data.more ? (
                <p class="swarm-group-note">
                  <button type="button" disabled={runs.loading || older.loading} onClick={() => setPages(pages + 1)}>
                    {older.loading ? 'Loading…' : 'Show older runs'}
                  </button>
                </p>
              ) : null}
            </section>
          );
        }}
      </Resource>
      {stoppedApps.length > 0 ? (
        <Group title="Stopped apps" count={stoppedApps.length}>
          <p class="swarm-group-note">These apps cannot start runs until you allow them again.</p>
          <ul class="swarm-list swarm-rows">
            {stoppedApps.map((app) => (
              <li key={app.clientId} class="swarm-card swarm-row">
                <div class="swarm-row-main">
                  <span>{app.clientId}</span>
                  <span class="meta">
                    Stopped <Ago value={app.stoppedAt} now={now} />
                  </span>
                </div>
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
        </Group>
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
        <div class="swarm-stop-all">
          <ConfirmButton
            label="Stop everything"
            keepLabel="Keep going"
            busy={busy}
            consequences="Every run stops, including ones waiting for you, approvals no agent used yet are taken back, and no new run can start until you allow it. Finished work is kept. Stopped runs cannot continue."
            onConfirm={stopAll}
          />
        </div>
      ) : null}
    </>
  );
}
