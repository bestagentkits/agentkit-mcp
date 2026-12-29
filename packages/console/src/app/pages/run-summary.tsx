import type { RunSummaryView } from '@agentkit-mcp/core/console-api';
import { useState } from 'preact/hooks';
import { Locked, Panel, Resource, Status, Time, useNow } from '../components.js';
import { formatTime, holds, relativeTime, type Tone } from '../format.js';
import { href } from '../router.js';
import { useConsole, useResource } from '../state.js';
import { formatMoney } from '../swarm.js';

const READ = 'observability:read';
const DAY_MS = 24 * 3_600_000;
/** Runs shown before the person asks for more. */
const FIRST = 5;

type Run = RunSummaryView['runs'][number];
type AgentRun = Extract<Run, { kind: 'agent' }>;
type Problem = AgentRun['problems'][number];

/** How a run went, in one or two words. */
export function runState(run: Run): { tone: Tone; label: string } {
  if (run.kind === 'swarm') {
    if (run.state === 'completed') return { tone: 'ok', label: 'finished' };
    if (run.state === 'waiting_approval' || run.state === 'waiting_budget')
      return { tone: 'error', label: 'needs you' };
    if (run.state === 'paused') return { tone: 'warn', label: 'paused' };
    if (run.state === 'failed') return { tone: 'error', label: 'failed' };
    return { tone: run.ongoing ? 'ok' : 'warn', label: run.ongoing ? 'working' : run.state };
  }
  if (run.workflows.some((workflow) => workflow.status === 'failed') || run.problems.length > 0) {
    return { tone: 'warn', label: 'had problems' };
  }
  return { tone: 'ok', label: run.ongoing ? 'active' : 'no problems' };
}

const times = (count: number) => (count === 1 ? '' : `, ${count} times`);
const named = ({ server, tool }: { server: string | null; tool: string }) =>
  server === null ? tool : `${tool} on ${server}`;

export const changeText = (change: AgentRun['changes'][number]) =>
  `${named(change)}${times(change.count)}${change.certain ? '' : ' (its server does not say whether it changes anything)'}`;

const OUTCOMES: Record<Problem['outcome'], string> = {
  failed: 'failed',
  refused: 'was refused and never sent',
  unclear: 'was sent, but nobody knows whether it was done; check there before it is repeated',
};
export const problemText = (problem: Problem) =>
  `${problem.kind === 'tool' || problem.kind === 'code' ? '' : `${problem.kind} `}${named(problem)} ${
    problem.kind !== 'tool' && problem.outcome === 'refused' ? 'was refused' : OUTCOMES[problem.outcome]
  }${times(problem.count)} (${problem.code})`;

export function workflowText({ name, status, count, failedStep, errorCode }: AgentRun['workflows'][number]): string {
  if (status === 'completed') return `${name} finished${times(count)}`;
  if (status === 'running') return `${name} is running${times(count)}`;
  if (status === 'blocked') return `${name} waits for an approval${times(count)}`;
  return `${name} failed${times(count)}${failedStep === null ? '' : ` at step ${failedStep}`}${errorCode === null ? '' : ` (${errorCode})`}`;
}

/**
 * The Overview's answer to "what happened while I was away" (ADR 0062): first what waits for the
 * person, then one line per run that opens to what it changed and what went wrong.
 */
export function RunSummaryPanel({
  generation,
  listed = [],
}: {
  generation: number;
  /** Kinds of need the page already lists above, so they are not said twice. */
  listed?: readonly string[];
}) {
  const { client, session } = useConsole();
  const now = useNow();
  const read = holds(session.scopes, READ);
  const [days, setDays] = useState(1);
  const [all, setAll] = useState(false);
  const summary = useResource(
    read
      ? () => client.get('GET /observability/runs', {}, { since: new Date(Date.now() - days * DAY_MS).toISOString() })
      : null,
    // Read when the page opens, and on Refresh: the answer is made from every record of the window.
    [read, days, generation],
  );
  return (
    <Panel
      title="What your agents did"
      id="runs"
      actions={
        read ? (
          <label>
            Show{' '}
            <select value={String(days)} onChange={(event) => setDays(Number(event.currentTarget.value))}>
              <option value="1">the last 24 hours</option>
              <option value="7">the last 7 days</option>
            </select>
          </label>
        ) : undefined
      }
    >
      {!read ? (
        <Locked scope={READ} what="The summary of your agents' work" />
      ) : (
        <Resource state={summary} now={now} label="what your agents did">
          {({ needsYou: everyNeed, runs, partialReasons, retentionDays }) => {
            const needsYou = everyNeed.filter((need) => !listed.includes(need.kind));
            return (
              <>
                {needsYou.length > 0 ? (
                  <div class="notice notice-warn">
                    <strong>Needs you</strong>
                    <ul>
                      {needsYou.map((need) => (
                        <li key={need.kind}>
                          <a href={need.url === null ? href('') : new URL(need.url).pathname}>{need.message}</a>
                          {need.names.length > 0 ? <span class="meta"> {need.names.join(', ')}</span> : null}
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
                {runs.length === 0 ? (
                  <p class="empty-state">
                    No agent worked in the last {days === 1 ? '24 hours' : `${days} days`}.
                    {everyNeed.length === 0 ? ' Nothing waits for you.' : ''}
                  </p>
                ) : (
                  <ul class="run-list">
                    {runs.slice(0, all ? undefined : FIRST).map((run, n) => (
                      <li key={`${run.kind} ${run.startedAt} ${run.kind === 'agent' ? `${run.app} ${n}` : run.url}`}>
                        <RunItem run={run} now={now} />
                      </li>
                    ))}
                  </ul>
                )}
                {runs.length > FIRST ? (
                  <button type="button" onClick={() => setAll(!all)} aria-expanded={all}>
                    {all ? 'Show fewer' : `Show ${runs.length - FIRST} more`}
                  </button>
                ) : null}
                {partialReasons.includes('retention') ? (
                  <p class="meta">
                    Older activity is gone: this gateway keeps records for {retentionDays} day
                    {retentionDays === 1 ? '' : 's'}.
                  </p>
                ) : null}
                {partialReasons.includes('group_limit') ? (
                  <p class="meta">
                    {runs.length > 0
                      ? `Only the latest ${runs.length} runs are listed.`
                      : 'You have more service clients than this page reads, so some of their work may be missing.'}
                  </p>
                ) : null}
                {partialReasons.includes('record_limit') ? (
                  <p class="meta">Too much happened to read all of it: the oldest activity is left out.</p>
                ) : null}
              </>
            );
          }}
        </Resource>
      )}
    </Panel>
  );
}

function RunItem({ run, now }: { run: Run; now: number }) {
  const { tone, label } = runState(run);
  return (
    <details>
      <summary>
        <span>{run.headline}</span>{' '}
        <span class="run-facts">
          <Status tone={tone}>{label}</Status>{' '}
          <time dateTime={run.lastActivityAt} title={formatTime(run.lastActivityAt) ?? undefined} class="meta">
            {relativeTime(run.lastActivityAt, now)}
          </time>
        </span>
      </summary>
      <p class="meta">
        From <Time value={run.startedAt} now={now} /> to <Time value={run.lastActivityAt} now={now} />
      </p>
      {run.kind === 'swarm' ? (
        <>
          {run.spentMicros === null ? null : (
            <p>Spent {formatMoney(run.spentMicros)} (simulated, AgentKit charges nothing).</p>
          )}
          {run.url === null ? null : <a href={new URL(run.url).pathname}>Open this run</a>}
        </>
      ) : (
        <>
          <Items title="Workflows" items={run.workflows.map(workflowText)} />
          <Items title="Changed" items={run.changes.map(changeText)} />
          <Items title="Problems" items={run.problems.map(problemText)} />
          {run.calls.waited > 0 ? (
            <p>
              {run.calls.waited === 1 ? '1 call was' : `${run.calls.waited} calls were`} held for your approval.{' '}
              <a href={href('/approvals')}>Approvals</a>
            </p>
          ) : null}
        </>
      )}
    </details>
  );
}

function Items({ title, items }: { title: string; items: readonly string[] }) {
  if (items.length === 0) return null;
  return (
    <>
      <h3>{title}</h3>
      <ul>
        {items.map((item) => (
          <li key={item}>{item}</li>
        ))}
      </ul>
    </>
  );
}
