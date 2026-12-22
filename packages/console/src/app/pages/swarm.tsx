import type { SwarmApprovalView, SwarmRunView } from '@agentkit-mcp/core/console-api';
import { ChangeOutcome, KeyValues, Locked, Panel, RefreshButton, Resource, Status, useNow } from '../components.js';
import { holds } from '../format.js';
import { href, segment } from '../router.js';
import { useChange, useConsole, useResource } from '../state.js';
import {
  abilitiesLabel,
  formatMoney,
  groupRuns,
  limitLabel,
  privacyLabel,
  progressLabel,
  runStatus,
  titleOf,
} from '../swarm.js';
import { readRuns } from '../swarm-feed.js';
import { Ago, ConfirmButton, MANAGE_SWARM } from './swarm-parts.js';

const REFRESH_MS = 30_000;
const PAGE_SIZE = 50;

function RunCard({ run, now }: { run: SwarmRunView; now: number }) {
  const { label, tone } = runStatus(run);
  const { spend } = run;
  return (
    <li class="swarm-card">
      <div class="swarm-card-head">
        <a href={href(`/swarm/${segment(run.runId)}`)}>{titleOf(run.goal)}</a>
        <Status tone={tone}>{label}</Status>
      </div>
      <p class="meta">
        {run.repository ? `${run.repository} · ` : ''}
        {progressLabel(run.assignments)}
      </p>
      <p class="meta">
        {formatMoney(spend.actualMicros)} spent, {formatMoney(spend.heldMicros)} reserved of{' '}
        {formatMoney(spend.capMicros)}
      </p>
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
}: {
  approval: SwarmApprovalView;
  now: number;
  busy: boolean;
  onDecide: (decision: 'approved' | 'denied') => void;
}) {
  const { terms } = approval;
  const { repository } = terms;
  return (
    <li class="swarm-card">
      <h3>{titleOf(terms.goal)}</h3>
      {titleOf(terms.goal) === terms.goal ? null : <p class="swarm-text">{terms.goal}</p>}
      <KeyValues
        items={[
          [
            'Repository',
            repository ? `${repository.repository}, from ${repository.baseBranch}` : 'None: it only researches',
          ],
          ...(repository
            ? [['Issue', repository.issue === null ? 'None' : `#${repository.issue}`] as [string, string]]
            : []),
          [
            'Most it can cost',
            `${formatMoney(terms.capMicros)}${approval.simulated ? ' (test prices, no charge)' : ''}`,
          ],
          ['Time limit', limitLabel(terms.maxDurationMs)],
          ['Privacy', privacyLabel(terms.privacy)],
          ['It may', abilitiesLabel(terms.capabilities)],
          ['Model', `${terms.model.model} (${terms.model.provider})`],
          ['Asked by', approval.clientId],
        ]}
      />
      {terms.instructions && terms.instructions !== terms.goal ? (
        <details class="swarm-more">
          <summary>Full instructions</summary>
          <p class="swarm-text">{terms.instructions}</p>
        </details>
      ) : null}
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
      </div>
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
      <p>The request then appears here for you to approve, with its maximum cost.</p>
    </div>
  );
}

function SwarmHome() {
  const { client } = useConsole();
  const now = useNow();
  const runs = useResource(() => readRuns(client, PAGE_SIZE), [], REFRESH_MS);
  const approvals = useResource(() => client.get('GET /swarm/approvals'), [], REFRESH_MS);
  const controls = useResource(() => client.get('GET /swarm/controls'), [], REFRESH_MS);
  const change = useChange<string>();
  const busy = change.busy !== null;
  const reload = () => {
    runs.reload();
    approvals.reload();
    controls.reload();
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
          : 'Declined. Nothing was started.';
      return answer.ok ? { ...answer, data: said } : answer;
    });
  const stopAll = () =>
    act('Stop everything', async () => {
      const answer = await client.post('POST /swarm/controls/stop');
      return answer.ok
        ? {
            ...answer,
            data: `Stopped ${answer.data.runs} ${answer.data.runs === 1 ? 'run' : 'runs'}.`,
          }
        : answer;
    });
  const lift = () =>
    act('Allow new runs', async () => {
      const answer = await client.post('POST /swarm/controls/resume');
      return answer.ok ? { ...answer, data: 'New runs can start again. Stopped runs stay stopped.' } : answer;
    });
  const stoppedAt = controls.last?.data.stoppedAt ?? null;
  const requests = approvals.last?.data.approvals ?? [];
  const nothingToStop = requests.length === 0 && runs.last?.data.runs.length === 0;

  return (
    <>
      <div class="panel-head">
        <h1>Swarm</h1>
        <RefreshButton onClick={reload} busy={runs.loading || approvals.loading || controls.loading} />
      </div>
      {change.last ? (
        <ChangeOutcome label={change.last.label} result={change.last.result} success={(said) => said} />
      ) : null}
      {stoppedAt !== null ? (
        <div class="notice notice-warn" role="status">
          <strong>Everything is stopped.</strong>
          <div>
            You stopped Swarm <Ago value={stoppedAt} now={now} />. No new run can start.
          </div>
          <button type="button" class="primary" disabled={busy} onClick={lift}>
            Allow new runs again
          </button>
        </div>
      ) : null}
      {requests.length > 0 ? (
        <Panel
          title={requests.length === 1 ? 'Waiting for your approval' : `Waiting for your approval (${requests.length})`}
        >
          <ul class="swarm-list">
            {requests.map((approval) => (
              <StartRequest
                key={approval.approvalId}
                approval={approval}
                now={now}
                busy={busy}
                onDecide={(decision) => decide(approval, decision)}
              />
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
              {data.runs.length === PAGE_SIZE ? <p class="meta">These are the {PAGE_SIZE} newest runs.</p> : null}
            </>
          );
        }}
      </Resource>
      {controls.last && stoppedAt === null && !nothingToStop ? (
        <ConfirmButton
          label="Stop everything"
          keepLabel="Keep going"
          busy={busy}
          consequences="Every run stops, including ones waiting for you, and no new run can start until you allow it. Finished work is kept. Stopped runs cannot continue."
          onConfirm={stopAll}
        />
      ) : null}
    </>
  );
}

export function SwarmPage() {
  const { session } = useConsole();
  if (holds(session.scopes, MANAGE_SWARM)) return <SwarmHome />;
  return (
    <>
      <h1>Swarm</h1>
      <Locked scope={MANAGE_SWARM} what="Swarm" />
    </>
  );
}
